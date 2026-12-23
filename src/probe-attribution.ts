import { attributedInternalUpstreamFailureSql, explicitUpstreamErrorSql, modelRoutingPatternsSql, nonScoreableBillingErrorPatternsSql } from "./scoring-error-policy";

type Row = Record<string, unknown>;

// Manual and automatic HTTP refusals share the same wallet and router. Ordinary
// math answers keep their own quality checks, including on legacy rounds.
export function needsProbeAttribution(fact: Row) {
  return (fact.trigger_type === "automatic" || fact.trigger_type === "manual") && (fact.quality_ok !== true || fact.reachability_only === true)
    && (fact.mode === "codex-candy" || Number(fact.http_status) >= 400 || fact.reachability_only === true);
}

// Only return reason codes to the score service. Never copy error bodies into snapshots.
// Gateway errors store the raw client ID. Usage records store "client:" + that ID.
export const probeAttributionSql = `
probe_evidence AS MATERIALIZED (
  SELECT p.account_id, p.fact_index,
    CASE WHEN o.account_id IS NULL OR o.account_id = p.account_id THEN o.id END AS error_id,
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
        AND o.upstream_status_code IS NULL
        AND lower(o.upstream_error_message) ~ '(no such host|dial (tcp|udp)|connection (refused|reset|closed)|timeout|timed out|deadline exceeded|tls handshake|unexpected eof|: eof|network is unreachable|no route to host)'
        AND lower(o.upstream_error_message) !~ 'context cancel(l)?ed' THEN
          CASE WHEN lower(o.upstream_error_message) LIKE '%no such host%' THEN 'dns'
            WHEN lower(o.upstream_error_message) ~ '(timeout|timed out|deadline exceeded)' THEN 'link-timeout'
            ELSE 'upstream-link' END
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
  WHERE p.fact_index IS NOT NULL AND p.trigger_type IN ('automatic','manual')
    AND (p.quality_ok IS NOT TRUE OR p.reachability_only)
), excluded_probe_errors AS (
  SELECT error_id FROM probe_evidence
  WHERE error_id IS NOT NULL AND cause IN ('billing','platform-billing','routing','unknown')
), probe_causes AS (
  SELECT account_id, jsonb_object_agg(fact_index, cause) AS causes
  FROM probe_evidence GROUP BY account_id
)`;

export function attributeProbes(facts: Row[], rows: Row[]) {
  const sources = new Map(rows.map(row => [Number(row.account_id), row.causes as Row | null]));
  return facts.map((fact, index) => {
    if (!needsProbeAttribution(fact)) return fact;
    return { ...fact, cause: sources.get(Number(fact.account_id))?.[index] ?? "unknown" };
  });
}
