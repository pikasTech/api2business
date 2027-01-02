import { galleryKeyName, probeUserSql } from "./probe-identity";
import { fundingSql, fundingParameter, type WechatPricing } from "./wechat-revenue";
import type { Sub2ApiReadClient, Sub2ApiReadPriority } from "./sub2api-read-executor";

import { priceColumns, requestPriceDeltaSql } from "./wallet-review";
import { rateEventsSql } from "./observability-sql";

type Row = Record<string, unknown>;

type UsageScope = "cost" | "ranking" | "trend" | "margin";
function needsFunding(scope:UsageScope) {
  return scope==="ranking" || scope==="trend";
}

function rateIntervals(review:boolean, scope:UsageScope, param="$6") {
  const margin = scope==="margin";
  return `
WITH ${needsFunding(scope) ? fundingSql(param)+"," : ""} ${rateEventsSql(review,!margin)}, intervals AS MATERIALIZED (
  SELECT account_id,at,rate_cny,wallet_rate_cny,${margin ? "" : "cost_source,day_rate,"}${review ? "p.*," : ""}
    LEAD(at) OVER (PARTITION BY account_id ORDER BY at,rate_cny) AS next_at
  FROM rate_events
  ${review ? `LEFT JOIN LATERAL jsonb_to_record(review) AS p(${priceColumns.slice(2)}, unverified boolean) ON true` : ""}
)`;
}

const uncoveredWrite = `k.pread IS NOT NULL AND u.model=ANY(k.models) AND u.created_at>=k.since
    AND (k.expires IS NULL OR u.created_at<k.expires) AND u.cache_creation_tokens>0`;

function pricedRows(start: string, end: string, review:boolean, details:boolean, scope:UsageScope) {
  const margin = scope === "margin";
  return `SELECT u.created_at,u.user_id,u.request_id,u.id,u.input_tokens,u.output_tokens,u.actual_cost,
    ${needsFunding(scope) ? "u.actual_cost*f.delta AS sales_delta," : ""}
    ${scope === "trend" ? `COALESCE(a.name='${galleryKeyName}',false) AS is_iq,` : ""}
    ${details ? "u.account_id,u.model,u.rate_multiplier," : ""}
    ${margin ? `u.group_id,u.cache_read_tokens,u.cache_read_cost,k.rate_cny,
      (k.unverified OR (${uncoveredWrite})) AS unverified,` : ""}
    ${margin ? "" : `CASE WHEN k.day_rate>0 AND u.actual_cost>=0 AND u.rate_multiplier>0
      THEN (u.actual_cost/NULLIF(u.rate_multiplier,0)${review ? ` + COALESCE(${requestPriceDeltaSql},0)` : ""})*k.day_rate
      END AS day_cost,
      CASE WHEN k.rate_cny IS NOT NULL THEN
        ${review ? `CASE WHEN ${uncoveredWrite}
          THEN 'fallback' ELSE COALESCE(k.cost_source,'fallback') END` : "COALESCE(k.cost_source,'fallback')"}
      END AS cost_source,`}
    k.rate_cny IS NULL AND k.wallet_rate_cny>0 AS wallet_only,
    ${review ? `CASE WHEN u.actual_cost>=0 AND u.rate_multiplier>0 THEN (${requestPriceDeltaSql})*k.rate_cny END` : "0::float8"} AS review_delta,
    CASE WHEN k.rate_cny=0 THEN 0
      WHEN u.actual_cost>=0 AND u.rate_multiplier>0
      AND COALESCE(k.rate_cny,u.rate_multiplier*k.wallet_rate_cny)>0
      THEN u.actual_cost / NULLIF(u.rate_multiplier,0)*COALESCE(k.rate_cny,u.rate_multiplier*k.wallet_rate_cny)
    END AS cost_cny
  FROM usage_logs u
  ${!needsFunding(scope) ? "" : `LEFT JOIN funding_rates f ON f.user_id=u.user_id AND f.delta<>0 AND u.created_at>=f.used_at
    AND (f.next_at IS NULL OR u.created_at<f.next_at)`}
  LEFT JOIN intervals k ON k.account_id=u.account_id AND u.created_at>=k.at
    AND (k.next_at IS NULL OR u.created_at<k.next_at)
  LEFT JOIN api_keys a ON a.id=u.api_key_id
  LEFT JOIN groups g ON g.id=u.group_id
  WHERE u.created_at >= ${start} AND u.created_at < ${end}
    AND u.user_id IS NOT NULL
    AND (u.api_key_id IS NULL OR u.api_key_id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text($5::text::jsonb)))
    AND ((LOWER(COALESCE(a.name,'')) NOT LIKE 'api2business-probe-%'
      AND LOWER(COALESCE(g.name,'')) NOT LIKE 'api2business-probe-%')
      ${scope === "trend" ? `OR u.user_id IN (SELECT u.id FROM users u WHERE ${probeUserSql})` : ""})`;
}

export function pricedUsage(review:boolean,details:boolean,scope:UsageScope="ranking") {
  return `${rateIntervals(review,scope)}, priced AS (
    ${pricedRows("$1::timestamptz", "$2::timestamptz",review,details,scope)}
  )`;
}
export const pricedUsageSql = pricedUsage(false,false,"cost");

// Keep exact DISTINCT request counts in the per-user row. Detail rows are
// aggregated separately within the same snapshot only on explicit request.
export const detailSelect = "GROUPING(l.account_id)=0 AS is_detail,l.account_id,l.model,l.rate_multiplier,";
export const detailGroup = ", GROUPING SETS ((),(l.account_id,l.model,l.rate_multiplier))";

export const usageAggregatesSql = `
    COUNT(*)::int AS usage_records,
    COUNT(*) FILTER (WHERE l.actual_cost IS NULL)::int AS missing_billed,
    COUNT(l.cost_cny)::int AS matched_records,
    SUM(l.actual_cost) FILTER (WHERE l.cost_cny IS NOT NULL) AS matched_billed,
    SUM(l.cost_cny) + COALESCE(SUM(l.review_delta),0) AS known_cost,
    COALESCE(SUM(l.review_delta),0) AS review_delta,
    COUNT(l.cost_cny) FILTER (WHERE l.wallet_only)::int AS wallet_rate_records,
    SUM(l.cost_cny) FILTER (WHERE l.wallet_only) AS wallet_rate_cost,
    COALESCE(SUM(l.actual_cost), 0)::numeric AS actual_cost,
    COUNT(DISTINCT COALESCE(l.request_id, 'usage:' || l.id::text))::int AS requests,
    COALESCE(SUM(l.input_tokens + l.output_tokens), 0)::bigint AS tokens
`;

// Only user reports need the evidence split. The pause query keeps its
// independent reliability checks and never receives same-day estimates.
export const rankingAggregatesSql = `${usageAggregatesSql},
    SUM(l.sales_delta) AS sales_delta,
    SUM(l.sales_delta) FILTER (WHERE l.cost_cny IS NOT NULL) AS matched_delta,
    SUM(l.sales_delta) FILTER (WHERE l.cost_source='detected' AND l.cost_cny IS NOT NULL) AS detected_delta,
    COUNT(l.day_cost)::int AS day_records, SUM(l.day_cost) AS day_cost,
    SUM(l.actual_cost) FILTER (WHERE l.day_cost IS NOT NULL) AS day_billed,
    COUNT(l.cost_cny) FILTER (WHERE l.cost_source='detected')::int AS detected_records,
    SUM(l.actual_cost) FILTER (WHERE l.cost_source='detected' AND l.cost_cny IS NOT NULL) AS detected_billed,
    SUM(l.cost_cny + COALESCE(l.review_delta,0)) FILTER (WHERE l.cost_source='detected') AS detected_cost,
    COUNT(l.cost_cny) FILTER (WHERE l.cost_source='contract')::int AS contract_records,
    SUM(l.cost_cny) FILTER (WHERE l.cost_source='contract') AS contract_cost
`;

// With a one-day leaderboard the daily series already contains every metric
// needed today. Keep admin costs in the daily series only. Multi-day rankings
// still require a single DISTINCT request count across all of their dates.
function rankingSql(byDay: boolean,review=false,details=false,includeProbes=byDay) {
  // Bound each DISTINCT sort and index scan to one local day. A 23- or
  // 25-hour day is still one bucket; the rate intervals are shared.
  const source = byDay ? `${rateIntervals(review,"trend","$7")}, days AS (
    SELECT ($1::timestamptz AT TIME ZONE $6)::date + i AS local_day
    FROM generate_series(0, (($2::timestamptz - interval '1 microsecond') AT TIME ZONE $6)::date
      - ($1::timestamptz AT TIME ZONE $6)::date) AS calendar(i)
  ), usage AS (
    SELECT d.local_day, totals.*
    FROM days d CROSS JOIN LATERAL (
      SELECT l.user_id, l.is_iq, ${details ? detailSelect : ""} ${rankingAggregatesSql}
      FROM (${pricedRows("d.local_day::timestamp AT TIME ZONE $6", "(d.local_day+1)::timestamp AT TIME ZONE $6",review,details,"trend")}) l
      GROUP BY l.user_id, l.is_iq${details ? detailGroup : ""}
    ) totals
  )` : `${pricedUsage(review,false,includeProbes ? "trend" : "ranking")}, usage AS (
    SELECT l.user_id, ${includeProbes ? "l.is_iq," : ""} ${rankingAggregatesSql}
    FROM priced l GROUP BY l.user_id${includeProbes ? ", l.is_iq" : ""}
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
), wechat AS (
  SELECT user_id,SUM(amount) AS units,SUM(cash) AS cash,
    COUNT(*) FILTER (WHERE estimated)::int AS estimated
  FROM manual_credits WHERE used_at >= $4::timestamptz
  GROUP BY user_id
)
SELECT
  ${byDay ? "to_char(usage.local_day,'YYYY-MM-DD') AS date," : ""}
  ${includeProbes ? `${probeUserSql} AS is_probe, usage.is_iq,` : ""}
  u.id AS user_id,
  u.username,
  u.email,
  u.role,
  u.status,
  ${byDay ? "CASE WHEN usage.local_day=($4::timestamptz AT TIME ZONE $6)::date THEN u.balance END AS balance" : "u.balance"},
  ${details ? "usage.is_detail,usage.account_id,usage.model,usage.rate_multiplier," : ""}
  usage.sales_delta,usage.matched_delta,usage.detected_delta,
  usage.review_delta,usage.actual_cost,usage.day_records,usage.day_cost,usage.day_billed,
  usage.detected_records,usage.detected_billed,usage.detected_cost,usage.contract_records,usage.contract_cost,
  usage.usage_records, usage.missing_billed, usage.matched_records, usage.matched_billed, usage.known_cost,
  usage.requests,
  usage.wallet_rate_records, usage.wallet_rate_cost, usage.tokens,
  COALESCE(wechat.cash,0) AS wechat_cny, COALESCE(wechat.estimated,0) AS wechat_estimated,
  COALESCE(wechat.units,0) AS wechat_units,
  COALESCE(recharges.recharge_cny, 0)::numeric AS recharge_cny
FROM usage
JOIN users u ON u.id = usage.user_id
LEFT JOIN wechat ON wechat.user_id=u.id
  ${byDay ? "AND usage.local_day=($4::timestamptz AT TIME ZONE $6)::date" : ""}
LEFT JOIN recharges ON recharges.user_id = u.id
  ${byDay ? "AND usage.local_day=($4::timestamptz AT TIME ZONE $6)::date" : ""}
WHERE u.deleted_at IS NULL
  ${includeProbes ? "" : `AND LOWER(COALESCE(u.role, '')) <> 'admin' AND NOT ${probeUserSql}`}
ORDER BY usage.actual_cost DESC, u.id
`;
}

export const userRankingQuery = rankingSql(false);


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
  trendTimezone?: string, details=false, pricing?:WechatPricing, unit?:number,
) {
  const review = rates.some(r=>r.review);
  const parameters = userRankingParameters(startUtc, endUtc, todayStartUtc, rates, relayIds);
  if (trendTimezone) parameters.push(trendTimezone);
  parameters.push(fundingParameter(pricing,unit));
  return await reads.query<Row>({
    key: JSON.stringify(["users.daily-ranking", startUtc, endUtc, todayStartUtc, trendTimezone,review,details]),
    kind: "users.daily-ranking",
    sql: rankingSql(!!trendTimezone,review,!!trendTimezone && details,true),
    parameters,
    ...(trendTimezone ? { setupStatements: ["SET LOCAL jit = off", "SET LOCAL random_page_cost = 1"] } : {}),
    priority,
    cacheMode: "bypass-cache",
  });
}
