import { attributedInternalUpstreamFailureSql, explicitUpstreamErrorSql, modelRoutingPatternsSql, nonScoreableBillingErrorPatternsSql } from "./scoring-error-policy";

type Row = Record<string, unknown>;

// Only return reason codes to the score service. Never copy error bodies into snapshots.
// Gateway errors store the raw client ID. Usage records store "client:" + that ID.
export const candyAttributionSql = `
candy_evidence AS MATERIALIZED (
  SELECT p.account_id, p.fact_index,
    CASE
      WHEN o.account_id IS NOT NULL AND o.account_id <> p.account_id THEN 'unknown'
      WHEN o.id IS NOT NULL AND lower(concat_ws(' ', o.error_message, o.error_body,
        o.upstream_error_message, o.upstream_error_detail)) LIKE ANY (${modelRoutingPatternsSql}) THEN 'routing'
      WHEN o.account_id IS NULL AND o.error_phase IN ('request', 'business') AND o.error_type = 'billing_error' THEN
        CASE WHEN lower(concat_ws(' ', o.error_message, o.error_body))
          LIKE ANY (${nonScoreableBillingErrorPatternsSql}) THEN 'billing' ELSE 'platform-billing' END
      WHEN o.account_id IS NULL AND o.error_phase = 'routing' THEN 'routing'
      WHEN o.account_id = p.account_id AND ${explicitUpstreamErrorSql("o")} THEN
        CASE WHEN lower(concat_ws(' ', o.upstream_error_message, o.upstream_error_detail))
          LIKE ANY (${nonScoreableBillingErrorPatternsSql}) THEN 'upstream-billing' ELSE 'upstream-http' END
      WHEN o.account_id = p.account_id AND ${attributedInternalUpstreamFailureSql("o")} THEN 'upstream-http'
      WHEN o.account_id = p.account_id AND o.error_phase = 'upstream' AND o.status_code >= 500
        AND o.upstream_status_code IS NULL AND o.upstream_error_message IS NOT NULL THEN 'upstream-link'
      WHEN o.id IS NOT NULL THEN 'unknown'
      WHEN NOT p.reachability_only AND EXISTS (
        SELECT 1 FROM usage_logs u
        WHERE u.request_id = COALESCE(NULLIF(p.client_request_id,''), p.request_id)
          AND u.account_id = p.account_id AND u.group_id = p.group_id
      ) THEN 'reply'
      ELSE 'unknown'
    END AS cause
  FROM jsonb_to_recordset($9::jsonb) AS p(
    account_id bigint, group_id bigint, fact_index int, request_id text, client_request_id text,
    reachability_only boolean, quality_ok boolean, mode text, trigger_type text
  )
  LEFT JOIN LATERAL (
    SELECT o.* FROM ops_error_logs o
    WHERE o.group_id = p.group_id
      AND (o.request_id = NULLIF(p.request_id,'')
        OR (NULLIF(p.request_id,'') IS NULL AND o.client_request_id = NULLIF(regexp_replace(p.client_request_id, '^client:', ''),'')))
      AND (NULLIF(p.client_request_id,'') IS NULL OR NULLIF(o.client_request_id,'') IS NULL
        OR o.client_request_id = regexp_replace(p.client_request_id, '^client:', ''))
      AND o.error_type IS DISTINCT FROM 'failover_event'
      AND (o.status_code >= 400 OR o.upstream_status_code >= 400)
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT 1
  ) o ON true
  WHERE p.mode = 'codex-candy' AND p.trigger_type = 'automatic'
    AND (p.quality_ok IS NOT TRUE OR p.reachability_only)
), candy_causes AS (
  SELECT account_id, jsonb_object_agg(fact_index, cause) AS causes
  FROM candy_evidence GROUP BY account_id
)`;

export function attributeCandy(facts: Row[], rows: Row[]) {
  const sources = new Map(rows.map(row => [Number(row.account_id), row.causes as Row | null]));
  return facts.map((fact, index) => {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic"
        || (fact.quality_ok === true && !fact.reachability_only)) return fact;
    return { ...fact, cause: sources.get(Number(fact.account_id))?.[index] ?? "unknown" };
  });
}
