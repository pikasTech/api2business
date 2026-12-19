import { stagedUsage } from "./oauth-history";

// Both plans use exactly the same distinct set of current and archived IDs.
// On a spread-out Grok history, one bitmap can read shared heap pages once.
// Small OAuth pools keep the existing per-target join.
function statement(grok: boolean, staged = false) {
  const match = grok
    ? "WHERE usage.account_id = ANY(ARRAY(SELECT account_id FROM usage_targets))"
    : "JOIN usage_targets target ON target.account_id = usage.account_id";
  return `
WITH cost_input AS (
  SELECT account_id, cost_cny
  FROM unnest(
    COALESCE(string_to_array(NULLIF($1::text, ''), ',')::bigint[], '{}'::bigint[]),
    COALESCE(string_to_array(NULLIF($2::text, ''), ',')::numeric[], '{}'::numeric[])
  ) AS item(account_id, cost_cny)
), excluded_accounts AS (
  SELECT account_id
  FROM unnest(
    COALESCE(string_to_array(NULLIF($3::text, ''), ',')::bigint[], '{}'::bigint[])
  ) AS item(account_id)
), current_accounts AS (
  SELECT
    a.id,
    COALESCE(NULLIF($6::text, ''), NULLIF(LOWER(a.credentials->>'plan_type'), ''), 'unknown') AS plan_type,
    a.status,
    COALESCE(a.schedulable, false) AS schedulable,
    a.rate_limit_reset_at,
    a.overload_until,
    a.temp_unschedulable_until,
    CASE
      WHEN a.rate_limit_reset_at IS NOT NULL
        AND a.rate_limit_reset_at > NOW() THEN 'rate_limited'
      WHEN a.status = 'active'
        AND COALESCE(a.schedulable, false)
        AND (a.overload_until IS NULL OR a.overload_until <= NOW())
        AND (a.temp_unschedulable_until IS NULL OR a.temp_unschedulable_until <= NOW())
        THEN 'normal'
      ELSE 'error'
    END AS state_bucket
  FROM accounts a
  WHERE a.deleted_at IS NULL
    AND LOWER(a.platform) = $4::text
    AND (NULLIF($5::text, '') IS NULL OR LOWER(a.type) = $5::text)
    AND NOT EXISTS (SELECT 1 FROM excluded_accounts excluded WHERE excluded.account_id = a.id)
), cost_scope AS (
  SELECT
    cost.account_id,
    cost.cost_cny,
    current_account.id IS NOT NULL AS is_current,
    account.id IS NOT NULL AS account_exists,
    CASE
      WHEN current_account.id IS NOT NULL THEN current_account.plan_type
      ELSE COALESCE(NULLIF(LOWER(account.credentials->>'plan_type'), ''), 'unknown')
    END AS plan_type
  FROM cost_input cost
  LEFT JOIN current_accounts current_account ON current_account.id = cost.account_id
  LEFT JOIN accounts account ON account.id = cost.account_id
  WHERE NOT EXISTS (SELECT 1 FROM excluded_accounts excluded WHERE excluded.account_id = cost.account_id)
), usage_targets AS (
  SELECT id AS account_id FROM current_accounts
  UNION
  SELECT account_id FROM cost_scope WHERE NOT is_current
), usage_totals AS (
${staged ? stagedUsage : `  SELECT
    usage.account_id,
    COUNT(*)::bigint AS request_count,
    COALESCE(SUM(usage.input_tokens + usage.output_tokens), 0)::bigint AS token_count,
    COALESCE(SUM(usage.actual_cost), 0)::numeric AS api_amount_usd,
    MIN(usage.created_at) AS first_used_at,
    MAX(usage.created_at) AS last_used_at
  FROM usage_logs usage
  ${match}
  GROUP BY usage.account_id
`}
), group_rows AS (
  SELECT
    'pool'::text AS scope,
    current_account.plan_type,
    COUNT(*)::int AS account_count,
    COUNT(*) FILTER (WHERE cost.account_id IS NOT NULL OR $7::numeric >= 0)::int AS matched_cost_account_count,
    COUNT(*) FILTER (WHERE cost.account_id IS NULL AND $7::numeric < 0)::int AS missing_cost_account_count,
    COUNT(*)::int AS present_account_count,
    0::int AS orphaned_account_count,
    ARRAY_AGG(current_account.id ORDER BY current_account.id) AS account_ids,
    ARRAY_AGG(current_account.id ORDER BY current_account.id) FILTER (WHERE cost.account_id IS NULL AND $7::numeric < 0) AS missing_cost_account_ids,
    COUNT(usage.account_id)::int AS usage_account_count,
    COALESCE(SUM(COALESCE(cost.cost_cny, NULLIF($7::numeric, -1))), 0)::numeric AS acquisition_cost_cny,
    COALESCE(SUM(usage.request_count), 0)::bigint AS request_count,
    COALESCE(SUM(usage.token_count), 0)::bigint AS token_count,
    COALESCE(SUM(usage.api_amount_usd), 0)::numeric AS api_amount_usd,
    COALESCE(
      SUM(usage.api_amount_usd) FILTER (
        WHERE current_account.state_bucket IN ('rate_limited', 'error')
      ),
      0
    )::numeric AS unavailable_api_amount_usd,
    MIN(usage.first_used_at) AS first_used_at,
    MAX(usage.last_used_at) AS last_used_at,
    COUNT(*) FILTER (WHERE current_account.state_bucket = 'normal')::int AS normal_count,
    COUNT(*) FILTER (WHERE current_account.state_bucket = 'rate_limited')::int AS rate_limited_count,
    COUNT(*) FILTER (WHERE current_account.state_bucket = 'error')::int AS error_count
  FROM current_accounts current_account
  LEFT JOIN cost_scope cost ON cost.account_id = current_account.id
  LEFT JOIN usage_totals usage ON usage.account_id = current_account.id
  GROUP BY current_account.plan_type
  UNION ALL
  SELECT
    'archived'::text AS scope,
    cost.plan_type,
    COUNT(*)::int AS account_count,
    COUNT(*)::int AS matched_cost_account_count,
    0::int AS missing_cost_account_count,
    COUNT(*) FILTER (WHERE cost.account_exists)::int AS present_account_count,
    COUNT(*) FILTER (WHERE NOT cost.account_exists)::int AS orphaned_account_count,
    ARRAY_AGG(cost.account_id ORDER BY cost.account_id) AS account_ids,
    ARRAY[]::bigint[] AS missing_cost_account_ids,
    COUNT(usage.account_id)::int AS usage_account_count,
    COALESCE(SUM(cost.cost_cny), 0)::numeric AS acquisition_cost_cny,
    COALESCE(SUM(usage.request_count), 0)::bigint AS request_count,
    COALESCE(SUM(usage.token_count), 0)::bigint AS token_count,
    COALESCE(SUM(usage.api_amount_usd), 0)::numeric AS api_amount_usd,
    0::numeric AS unavailable_api_amount_usd,
    MIN(usage.first_used_at) AS first_used_at,
    MAX(usage.last_used_at) AS last_used_at,
    0::int AS normal_count,
    0::int AS rate_limited_count,
    0::int AS error_count
  FROM cost_scope cost
  LEFT JOIN usage_totals usage ON usage.account_id = cost.account_id
  WHERE NOT cost.is_current
  GROUP BY cost.plan_type
), health_scope AS (
  SELECT
    current_account.*
  FROM current_accounts current_account
), health_row AS (
  SELECT
    COUNT(*)::int AS account_count,
    COUNT(*) FILTER (WHERE state_bucket = 'normal')::int AS normal_count,
    COUNT(*) FILTER (WHERE state_bucket = 'rate_limited')::int AS rate_limited_count,
    COUNT(*) FILTER (WHERE state_bucket = 'error')::int AS error_count,
    COUNT(*) FILTER (WHERE status = 'active')::int AS active_count,
    COUNT(*) FILTER (WHERE schedulable)::int AS schedulable_count,
    COUNT(*) FILTER (WHERE rate_limit_reset_at IS NOT NULL AND rate_limit_reset_at > NOW())::int AS active_rate_limit_count,
    COUNT(*) FILTER (WHERE overload_until IS NOT NULL AND overload_until > NOW())::int AS active_overload_count,
    COUNT(*) FILTER (WHERE temp_unschedulable_until IS NOT NULL AND temp_unschedulable_until > NOW())::int AS active_temp_unschedulable_count
  FROM health_scope
)
SELECT
  'group'::text AS row_kind,
  rows.scope,
  rows.plan_type,
  rows.account_count,
  rows.matched_cost_account_count,
  rows.missing_cost_account_count,
  rows.present_account_count,
  rows.orphaned_account_count,
  rows.account_ids,
  rows.missing_cost_account_ids,
  rows.usage_account_count,
  rows.acquisition_cost_cny,
  rows.request_count,
  rows.token_count,
  rows.api_amount_usd,
  rows.unavailable_api_amount_usd,
  rows.first_used_at,
  rows.last_used_at,
  rows.normal_count,
  rows.rate_limited_count,
  rows.error_count,
  NULL::int AS active_count,
  NULL::int AS schedulable_count,
  NULL::int AS active_rate_limit_count,
  NULL::int AS active_overload_count,
  NULL::int AS active_temp_unschedulable_count
FROM group_rows rows
UNION ALL
SELECT
  'health'::text AS row_kind,
  'pool'::text AS scope,
  NULL::text AS plan_type,
  health.account_count,
  NULL::int,
  NULL::int,
  NULL::int,
  NULL::int,
  NULL::bigint[],
  NULL::bigint[],
  NULL::int,
  NULL::numeric,
  NULL::bigint,
  NULL::bigint,
  NULL::numeric,
  NULL::numeric,
  NULL::timestamptz,
  NULL::timestamptz,
  health.normal_count,
  health.rate_limited_count,
  health.error_count,
  health.active_count,
  health.schedulable_count,
  health.active_rate_limit_count,
  health.active_overload_count,
  health.active_temp_unschedulable_count
FROM health_row health
`;
}

export const oauthEconomicsSql = statement(false);
const grokSql = statement(true);
export const grokSampleSql = statement(true, true);

export function oauthEconomicsQuery(profile: "codex" | "grok") {
  return profile === "grok"
    ? { sql: grokSql, setupStatements: ["SET LOCAL jit = off", "SET LOCAL random_page_cost = 2"] }
    : { sql: oauthEconomicsSql };
}
