import type { Sub2ApiReadClient, Sub2ApiReadPriority } from "./sub2api-read-executor";

import { observedRateEventsSql } from "./observability-sql";

type Row = Record<string, unknown>;

const rateIntervals = `
WITH ${observedRateEventsSql}, intervals AS MATERIALIZED (
  SELECT account_id, at, rate_cny, wallet_rate_cny,
    LEAD(at) OVER (PARTITION BY account_id ORDER BY at,rate_cny) AS next_at
  FROM rate_events
)`;

function pricedRows(start: string, end: string) {
  return `SELECT l.created_at,l.user_id,l.request_id,l.id,l.input_tokens,l.output_tokens,l.actual_cost,
    r.rate_cny IS NULL AND r.wallet_rate_cny>0 AS wallet_only,
    CASE WHEN r.rate_cny=0 THEN 0
      WHEN l.actual_cost>=0 AND l.rate_multiplier>0
      AND COALESCE(r.rate_cny,l.rate_multiplier*r.wallet_rate_cny)>0
      THEN l.actual_cost / NULLIF(l.rate_multiplier,0)*COALESCE(r.rate_cny,l.rate_multiplier*r.wallet_rate_cny)
    END AS cost_cny
  FROM usage_logs l
  LEFT JOIN intervals r ON r.account_id=l.account_id AND l.created_at>=r.at
    AND (r.next_at IS NULL OR l.created_at<r.next_at)
  LEFT JOIN api_keys k ON k.id=l.api_key_id
  LEFT JOIN groups g ON g.id=l.group_id
  WHERE l.created_at >= ${start} AND l.created_at < ${end}
    AND l.user_id IS NOT NULL
    AND (l.api_key_id IS NULL OR l.api_key_id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text($5::text::jsonb)))
    AND LOWER(COALESCE(k.name,'')) NOT LIKE 'api2business-probe-%'
    AND LOWER(COALESCE(g.name,'')) NOT LIKE 'api2business-probe-%'`;
}

export const pricedUsageSql = `${rateIntervals}, priced AS (
  ${pricedRows("$1::timestamptz", "$2::timestamptz")}
)`;

export const usageAggregatesSql = `
    COUNT(*)::int AS usage_records,
    COUNT(*) FILTER (WHERE l.actual_cost IS NULL)::int AS missing_billed,
    COUNT(l.cost_cny)::int AS matched_records,
    SUM(l.actual_cost) FILTER (WHERE l.cost_cny IS NOT NULL) AS matched_billed,
    SUM(l.cost_cny) AS known_cost,
    COUNT(l.cost_cny) FILTER (WHERE l.wallet_only)::int AS wallet_rate_records,
    SUM(l.cost_cny) FILTER (WHERE l.wallet_only) AS wallet_rate_cost,
    COALESCE(SUM(l.actual_cost), 0)::numeric AS actual_cost,
    COUNT(DISTINCT COALESCE(l.request_id, 'usage:' || l.id::text))::int AS requests,
    COALESCE(SUM(l.input_tokens + l.output_tokens), 0)::bigint AS tokens
`;

// With a one-day leaderboard the daily series already contains every metric
// needed today. Keep admin costs in the daily series only. Multi-day rankings
// still require a single DISTINCT request count across all of their dates.
function rankingSql(byDay: boolean) {
  // Bound each DISTINCT sort and index scan to one local day. A 23- or
  // 25-hour day is still one bucket; the rate intervals are shared.
  const source = byDay ? `${rateIntervals}, days AS (
    SELECT ($1::timestamptz AT TIME ZONE $6)::date + i AS local_day
    FROM generate_series(0, (($2::timestamptz - interval '1 microsecond') AT TIME ZONE $6)::date
      - ($1::timestamptz AT TIME ZONE $6)::date) AS calendar(i)
  ), usage AS (
    SELECT d.local_day, totals.*
    FROM days d CROSS JOIN LATERAL (
      SELECT l.user_id, ${usageAggregatesSql}
      FROM (${pricedRows("d.local_day::timestamp AT TIME ZONE $6", "(d.local_day+1)::timestamp AT TIME ZONE $6")}) l
      GROUP BY l.user_id
    ) totals
  )` : `${pricedUsageSql}, usage AS (
    SELECT l.user_id, ${usageAggregatesSql}
    FROM priced l GROUP BY l.user_id
  )`;
  return `${source}, recharges AS (
  SELECT
    o.user_id,
    COALESCE(SUM(o.pay_amount), 0)::numeric AS recharge_cny
  FROM payment_orders o
  WHERE o.status = 'COMPLETED'
    AND COALESCE(o.paid_at, o.completed_at, o.created_at) >= $4::timestamptz
    AND COALESCE(o.paid_at, o.completed_at, o.created_at) < $2::timestamptz
  GROUP BY o.user_id
)
SELECT
  ${byDay ? "to_char(usage.local_day,'YYYY-MM-DD') AS date," : ""}
  u.id AS user_id,
  u.username,
  u.email,
  u.role,
  u.status,
  ${byDay ? "CASE WHEN usage.local_day=($4::timestamptz AT TIME ZONE $6)::date THEN u.balance END AS balance" : "u.balance"},
  usage.actual_cost,
  usage.usage_records, usage.missing_billed, usage.matched_records, usage.matched_billed, usage.known_cost,
  usage.requests,
  usage.wallet_rate_records, usage.wallet_rate_cost, usage.tokens,
  COALESCE(recharges.recharge_cny, 0)::numeric AS recharge_cny
FROM usage
JOIN users u ON u.id = usage.user_id
LEFT JOIN recharges ON recharges.user_id = u.id
  ${byDay ? "AND usage.local_day=($4::timestamptz AT TIME ZONE $6)::date" : ""}
WHERE u.deleted_at IS NULL
  ${byDay ? "" : "AND LOWER(COALESCE(u.role, '')) <> 'admin'"}
  AND u.email <> 'monitor-user@sub2api.platform-infra.local'
  AND u.email NOT LIKE 'api2business-probe-%@sub2api.platform-infra.local'
ORDER BY usage.actual_cost DESC, u.id
`;
}

export const userRankingQuery = rankingSql(false);
const dailyUsageQuery = rankingSql(true);

// Keep the five shared placeholders in one place, including the empty rate
// series used by callers that only need usage and billed amounts.
export function userRankingParameters(
  startUtc: string, endUtc: string, todayStartUtc: string, rates: Row[] = [], relayIds: number[] = [],
): string[] {
  return [startUtc, endUtc, JSON.stringify(rates), todayStartUtc, JSON.stringify(relayIds)];
}

export async function collectUserRanking(
  reads: Sub2ApiReadClient,
  startUtc: string,
  endUtc: string,
  todayStartUtc: string,
  priority: Sub2ApiReadPriority = "manual",
  rates: Row[] = [],
  relayIds: number[] = [],
  trendTimezone?: string,
) {
  const parameters = userRankingParameters(startUtc, endUtc, todayStartUtc, rates, relayIds);
  if (trendTimezone) parameters.push(trendTimezone);
  return await reads.query<Row>({
    key: JSON.stringify(["users.daily-ranking", startUtc, endUtc, todayStartUtc, trendTimezone]),
    kind: "users.daily-ranking",
    sql: trendTimezone ? dailyUsageQuery : userRankingQuery,
    parameters,
    ...(trendTimezone ? { setupStatements: ["SET LOCAL jit = off", "SET LOCAL random_page_cost = 1"] } : {}),
    priority,
    cacheMode: "bypass-cache",
  });
}
