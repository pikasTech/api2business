import type { AppConfig } from "./config";
import { detectLaneLock } from "./lane-lock";
import { terminalPolicyExistsSql, usageRequestMatchesSql } from "./request-terminal-policy";
import { customerBillingLimitSql, hasCustomerBillingLimitEvidence } from "./scoring-error-policy";
import type {
  Sub2ApiReadClient,
  Sub2ApiReadPriority,
} from "./sub2api-read-executor";

type Row = Record<string, unknown>;

const RESPONSE_EVIDENCE_LIMIT = 512;

function probePredicateSql(apiKeyName: string, userEmail: string, groupName: string): string {
  return `(
    LOWER(COALESCE(${apiKeyName}, '')) LIKE 'api2business-probe-%'
    OR LOWER(COALESCE(${userEmail}, '')) LIKE 'api2business-probe-%@%'
    OR LOWER(COALESCE(${userEmail}, '')) = 'monitor-user@sub2api.platform-infra.local'
    OR LOWER(COALESCE(${groupName}, '')) LIKE 'api2business-probe-%'
  )`;
}

function sanitizeResponseEvidence(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  return raw
    .replace(/bearer\s+[A-Za-z0-9._~+\/-]+/giu, "Bearer [redacted]")
    .replace(/(api[_ -]?key|authorization|token|secret|password)\s*[:=]\s*[^,\s}]+/giu, "$1=[redacted]")
    .slice(0, RESPONSE_EVIDENCE_LIMIT);
}

export function projectResponseEvidence(row: Row): Row {
  const sources = [
    ["upstreamErrorDetail", row.upstream_error_detail],
    ["upstreamErrorMessage", row.upstream_error_message],
    ["errorBody", row.error_body],
    ["errorMessage", row.error_message],
    ["systemLogText", row.system_log_text],
  ] as const;
  const source = sources.find(([, value]) => String(value ?? "").trim());
  const summary = source ? sanitizeResponseEvidence(source[1]) : null;
  const systemSummary = sanitizeResponseEvidence(row.system_log_text);
  return {
    available: summary !== null,
    source: source?.[0] ?? null,
    length: source ? String(source[1] ?? "").length : 0,
    summary,
    truncated: summary !== null && String(source?.[1] ?? "").length > RESPONSE_EVIDENCE_LIMIT,
    systemEvent: systemSummary,
  };
}

const stablePhraseSql = `
JSONB_BUILD_OBJECT(
  'selectedModelAtCapacity', LOWER(message_text) LIKE '%selected model is at capacity%',
  'insufficientBalance', LOWER(message_text) LIKE '%insufficient account balance%'
    OR LOWER(message_text) LIKE '%insufficient credits%',
  'insufficientCredits', LOWER(message_text) LIKE '%insufficient credits%',
  'modelNotFound', LOWER(message_text) LIKE '%model_not_found%',
  'noAvailableChannel', LOWER(message_text) LIKE '%no available channel for model%',
  'upstreamRequestFailed', LOWER(message_text) LIKE '%upstream request failed%',
  'upstreamServiceUnavailable', LOWER(message_text) LIKE '%upstream service temporarily unavailable%',
  'highDemand', LOWER(message_text) LIKE '%currently experiencing high demand%',
  'serviceTemporarilyUnavailable', LOWER(message_text) LIKE '%service temporarily unavailable%',
  'badGateway', LOWER(message_text) LIKE '%bad gateway%',
  'gatewayTimeout', LOWER(message_text) LIKE '%gateway timeout%',
  'upstreamTimeout', LOWER(message_text) LIKE '%upstream timeout%',
  'unexpectedEof', LOWER(message_text) LIKE '%unexpected eof%',
  'streamInterrupted', LOWER(message_text) LIKE '%upstream response stream was interrupted%',
  'originIncompleteResponse', LOWER(message_text) LIKE '%origin web server returned an invalid or incomplete response%',
  'laneLocked', LOWER(message_text) LIKE '%our free model is holding this lane shut locally%'
    OR (
      LOWER(message_text) LIKE '%free usage limit reached%'
      AND (
        COALESCE(upstream_status_code, status_code) = 429
        OR LOWER(message_text) LIKE '%opencode%'
      )
    ),
  'errorCode502', LOWER(message_text) LIKE '%error code: 502%',
  'errorCode504', LOWER(message_text) LIKE '%error code: 504%',
  'statusCode502', LOWER(message_text) LIKE '%status code: 502%',
  'statusCode504', LOWER(message_text) LIKE '%status code: 504%',
  'contains502', message_text LIKE '%502%',
  'contains504', message_text LIKE '%504%',
  'contains524', message_text LIKE '%524%'
)`;

function enrichmentSelectSql(source: string): string {
  return `
  SELECT
    o.*,
    a.name AS account_name,
    u.email AS user_email,
    u.role AS user_role,
    k.name AS api_key_name,
    k.deleted_at IS NOT NULL AS api_key_deleted,
    g.name AS group_name,
    COALESCE(o.error_message, '') || ' ' ||
      COALESCE(o.error_body, '') || ' ' ||
      COALESCE(o.upstream_error_message, '') || ' ' ||
      COALESCE(o.upstream_error_detail, '') AS message_text,
    EXISTS (
      SELECT 1 FROM usage_logs success
      WHERE ${usageRequestMatchesSql("success.request_id", "o.request_id")}
    ) AND NOT ${terminalPolicyExistsSql("o.request_id")} AS recovered,
    EXISTS (
      SELECT 1 FROM ops_system_logs failover
      WHERE failover.request_id = o.request_id
        AND LOWER(failover.message) LIKE '%upstream_failover_switching%'
    ) AS failover_observed
  FROM ops_error_logs o
  LEFT JOIN accounts a ON a.id = o.account_id
  LEFT JOIN api_keys k ON k.id = o.api_key_id
  LEFT JOIN users u ON u.id = o.user_id
  LEFT JOIN groups g ON g.id = o.group_id
`;
}

const baseProjectionSql = `
WITH enriched AS (${enrichmentSelectSql("ops_error_logs o")})`;

const projectionColumnsSql = `
  id,
  request_id,
  user_id,
  user_email,
  user_role,
  api_key_name,
  api_key_deleted,
  COALESCE(api_key_prefix, attempted_key_prefix) AS api_key_prefix,
  account_id,
  account_name,
  platform,
  CASE
    WHEN COALESCE(requested_model, '') <> '' THEN requested_model
    ELSE model
  END AS model,
  upstream_model,
  inbound_endpoint,
  upstream_endpoint,
  group_id,
  group_name,
  request_type,
  stream,
  error_phase,
  error_type,
  severity,
  COALESCE(upstream_status_code, status_code, 0) AS display_status_code,
  status_code AS recorded_status_code,
  upstream_status_code,
  provider_error_code,
  provider_error_type,
  is_business_limited,
  error_message,
  error_body,
  upstream_error_message,
  upstream_error_detail,
  COALESCE((
    SELECT STRING_AGG(l.message, ' ' ORDER BY l.created_at, l.id)
    FROM ops_system_logs l
    WHERE l.request_id = enriched.request_id
  ), '') AS system_log_text,
  CASE
    WHEN ${customerBillingLimitSql("enriched")} THEN 'quota'
    WHEN LOWER(COALESCE(error_phase, '')) = 'auth' THEN 'auth'
    WHEN LOWER(COALESCE(error_phase, '')) = 'routing' THEN 'service_unavailable'
    WHEN LOWER(COALESCE(error_phase, '')) IN ('account_auth', 'upstream', 'network') THEN 'upstream'
    WHEN LOWER(COALESCE(error_phase, '')) = 'internal' THEN 'internal'
    WHEN LOWER(COALESCE(error_phase, '')) = 'request'
      AND LOWER(COALESCE(error_type, '')) = 'rate_limit_error' THEN 'rate_limit'
    WHEN LOWER(COALESCE(error_phase, '')) = 'request'
      AND LOWER(COALESCE(error_type, '')) IN ('billing_error', 'subscription_error') THEN 'quota'
    WHEN LOWER(COALESCE(error_phase, '')) = 'request'
      AND LOWER(COALESCE(error_type, '')) = 'invalid_request_error' THEN 'invalid_request'
    WHEN LOWER(COALESCE(error_phase, '')) = 'request'
      AND LOWER(COALESCE(error_type, '')) = 'cyber_policy' THEN 'cyber'
    ELSE 'other'
  END AS category,
  recovered,
  failover_observed,
  ${probePredicateSql("api_key_name", "user_email", "group_name")} AS probe,
  created_at,
  ${stablePhraseSql} AS stable_phrases
`;

const candidateErrorsSql = `
candidate_errors AS MATERIALIZED (
  SELECT
    o.*,
    COALESCE(o.request_id, 'error:' || o.id::text) AS request_key,
    ${probePredicateSql("probe_key.name", "probe_owner.email", "probe_group.name")} AS probe
  FROM ops_error_logs o
  LEFT JOIN api_keys probe_key ON probe_key.id = o.api_key_id
  LEFT JOIN users probe_owner ON probe_owner.id = o.user_id
  LEFT JOIN groups probe_group ON probe_group.id = o.group_id
  WHERE (COALESCE(o.status_code, 0) >= 400
    OR COALESCE(o.upstream_status_code, 0) >= 400
    OR o.error_type = 'cyber_policy')
    AND ($2::timestamptz IS NULL OR o.created_at >= $2::timestamptz)
    AND ($3::timestamptz IS NULL OR o.created_at < $3::timestamptz)
)`;

const errorListSql = `
WITH ${candidateErrorsSql}, selected_errors AS MATERIALIZED (
  SELECT *
  FROM candidate_errors
  WHERE NOT probe
  ORDER BY created_at DESC, id DESC
  LIMIT $1
), usage_recovery_keys AS MATERIALIZED (
  SELECT DISTINCT e.request_key
  FROM selected_errors e
  JOIN usage_logs success ON success.request_id = e.request_id
  WHERE e.request_id IS NOT NULL
  UNION
  SELECT DISTINCT e.request_key
  FROM selected_errors e
  JOIN ops_system_logs identity_log ON identity_log.request_id = e.request_id
  JOIN usage_logs success
    ON success.request_id = 'client:' || NULLIF(identity_log.extra->>'client_request_id', '')
  WHERE e.request_id IS NOT NULL
), terminal_policy_keys AS MATERIALIZED (
  SELECT DISTINCT e.request_key
  FROM selected_errors e
  JOIN ops_error_logs terminal ON terminal.request_id = e.request_id
  WHERE e.request_id IS NOT NULL
    AND terminal.error_phase = 'request' AND terminal.error_type = 'cyber_policy'
  UNION
  SELECT DISTINCT e.request_key
  FROM selected_errors e
  JOIN ops_system_logs identity_log ON identity_log.request_id = e.request_id
  JOIN ops_error_logs terminal
    ON terminal.request_id = 'client:' || NULLIF(identity_log.extra->>'client_request_id', '')
  WHERE e.request_id IS NOT NULL
    AND terminal.error_phase = 'request' AND terminal.error_type = 'cyber_policy'
), system_log_evidence AS MATERIALIZED (
  SELECT
    evidence.request_id,
    STRING_AGG(evidence.message, ' ' ORDER BY evidence.created_at, evidence.id) AS system_log_text,
    BOOL_OR(LOWER(evidence.message) LIKE '%upstream_failover_switching%') AS failover_observed
  FROM ops_system_logs evidence
  WHERE evidence.request_id IN (
    SELECT request_id FROM selected_errors WHERE request_id IS NOT NULL
  )
  GROUP BY evidence.request_id
), enriched AS (
  SELECT
    o.*,
    a.name AS account_name,
    owner.email AS user_email,
    owner.role AS user_role,
    k.name AS api_key_name,
    k.deleted_at IS NOT NULL AS api_key_deleted,
    request_group.name AS group_name,
    COALESCE(o.error_message, '') || ' ' ||
      COALESCE(o.error_body, '') || ' ' ||
      COALESCE(o.upstream_error_message, '') || ' ' ||
      COALESCE(o.upstream_error_detail, '') AS message_text,
    COALESCE(log_evidence.system_log_text, '') AS system_log_text,
    EXISTS (
      SELECT 1 FROM usage_recovery_keys recovered_key
      WHERE recovered_key.request_key = o.request_key
    ) AND NOT EXISTS (
      SELECT 1 FROM terminal_policy_keys terminal_key
      WHERE terminal_key.request_key = o.request_key
    ) AS recovered,
    COALESCE(log_evidence.failover_observed, false) AS failover_observed
  FROM selected_errors o
  LEFT JOIN accounts a ON a.id = o.account_id
  LEFT JOIN api_keys k ON k.id = o.api_key_id
  LEFT JOIN users owner ON owner.id = o.user_id
  LEFT JOIN groups request_group ON request_group.id = o.group_id
  LEFT JOIN system_log_evidence log_evidence ON log_evidence.request_id = o.request_id
)
SELECT ${projectionColumnsSql}
FROM enriched
ORDER BY created_at DESC, id DESC
`;

export const errorProbeCountQuery = `
WITH ${candidateErrorsSql}
SELECT COUNT(*)::int AS probe_rows_excluded
FROM candidate_errors
WHERE probe
`;

const errorGetSql = `
${baseProjectionSql}
SELECT ${projectionColumnsSql}
FROM enriched
WHERE request_id = $1
ORDER BY created_at, id
`;

function integer(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function maskedIdentity(row: Row): string {
  const raw = String(row.user_email ?? "");
  if (!raw) return "unknown";
  return `${raw.slice(0, 3)}***`;
}

function timestamp(value: unknown, timezone: string): string | null {
  if (!(value instanceof Date)) return null;
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).format(value).replace(" ", "T");
}

export function projectErrorDetailRow(row: Row, timezone: string): Row {
  const laneLock = detectLaneLock({
    statusCode: integer(row.display_status_code),
    messageText: [
      row.error_message,
      row.error_body,
      row.upstream_error_message,
      row.upstream_error_detail,
      row.system_log_text,
    ].map((value) => String(value ?? "")).join(" "),
  });
  const stablePhrases = {
    ...(typeof row.stable_phrases === "object" && row.stable_phrases !== null
      ? row.stable_phrases as Row
      : {}),
    ...(laneLock ? { laneLocked: true } : {}),
  };
  return {
    recordId: String(row.id ?? ""),
    requestId: row.request_id ?? null,
    user: maskedIdentity(row),
    apiKeyName: row.api_key_name ?? null,
    apiKeyDeleted: row.api_key_deleted === true,
    apiKeyPrefix: row.api_key_prefix ?? null,
    accountId: integer(row.account_id),
    accountName: row.account_name ?? null,
    platform: row.platform ?? null,
    model: row.model ?? null,
    upstreamModel: row.upstream_model ?? null,
    inboundEndpoint: row.inbound_endpoint ?? null,
    upstreamEndpoint: row.upstream_endpoint ?? null,
    groupId: integer(row.group_id),
    groupName: row.group_name ?? null,
    requestType: integer(row.request_type),
    stream: row.stream === true,
    phase: row.error_phase ?? null,
    errorType: row.error_type ?? null,
    severity: row.severity ?? null,
    statusCode: integer(row.display_status_code),
    recordedStatusCode: integer(row.recorded_status_code),
    upstreamStatusCode: integer(row.upstream_status_code),
    providerErrorCode: row.provider_error_code ?? null,
    providerErrorType: row.provider_error_type ?? null,
    businessLimited: hasCustomerBillingLimitEvidence(row),
    category: laneLock ? "lane_locked" : row.category ?? "other",
    recovered: row.recovered === true,
    failoverObserved: row.failover_observed === true,
    probe: row.probe === true,
    internalIdentity:
      row.probe === true
      || String(row.user_role ?? "").toLowerCase() === "admin",
    customerVisible:
      row.probe !== true
      && String(row.user_role ?? "").toLowerCase() !== "admin"
      && (
        (integer(row.recorded_status_code) ?? 0) >= 400 ||
        (integer(row.upstream_status_code) ?? 0) >= 400 ||
        String(row.error_type ?? "").toLowerCase() === "cyber_policy"
      ),
    stablePhrases,
    laneLock,
    responseEvidence: projectResponseEvidence(row),
    createdAt: timestamp(row.created_at, timezone),
  };
}

async function query(
  reads: Sub2ApiReadClient,
  key: string,
  kind: string,
  sqlText: string,
  params: unknown[],
  priority: Sub2ApiReadPriority,
) {
  return await reads.query<Row>({
    key,
    kind,
    sql: sqlText,
    parameters: params,
    priority,
    cacheMode: "prefer-cache",
  });
}

export async function collectErrorListFromDatabase(
  config: AppConfig,
  reads: Sub2ApiReadClient,
  limit: number,
  priority: Sub2ApiReadPriority = "manual",
  start: string | null = null,
  end: string | null = null,
): Promise<Row> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
    throw new Error("error list limit must be an integer from 1 to 10000");
  }
  const startedAt = performance.now();
  const result = await query(
    reads,
    JSON.stringify(["errors.list", limit, start, end]),
    "errors.list",
    errorListSql,
    [limit, start, end],
    priority,
  );
  const probeResult = await query(
    reads,
    JSON.stringify(["errors.list.probe-count", start, end]),
    "errors.list",
    errorProbeCountQuery,
    [limit, start, end],
    priority,
  );
  return {
    ok: true,
    mode: "error-list-postgresql",
    limit,
    timezone: config.monitor.timezone,
    databaseQueries: (result.cached ? 0 : 1) + (probeResult.cached ? 0 : 1),
    queueDurationMs: result.queueDurationMs + probeResult.queueDurationMs,
    queryDurationMs: result.queryDurationMs + probeResult.queryDurationMs,
    totalDurationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    queryStartedAt: result.queryStartedAt,
    queryCompletedAt: result.queryCompletedAt,
    deduplicated: result.deduplicated,
    cached: result.cached,
    probeRowsExcluded: integer(probeResult.rows[0]?.probe_rows_excluded) ?? 0,
    records: result.rows
      .map((row) => projectErrorDetailRow(row, config.monitor.timezone)),
    valuesPrinted: false,
  };
}

export async function collectErrorRequestFromDatabase(
  config: AppConfig,
  reads: Sub2ApiReadClient,
  requestId: string,
  priority: Sub2ApiReadPriority = "manual",
): Promise<Row> {
  if (!requestId.trim()) throw new Error("request id is required");
  const startedAt = performance.now();
  const result = await query(
    reads,
    JSON.stringify(["errors.get", requestId.trim()]),
    "errors.get",
    errorGetSql,
    [requestId.trim()],
    priority,
  );
  if (result.rows.length === 0) throw new Error(`request id not found: ${requestId}`);
  const attempts = result.rows.map((row) => projectErrorDetailRow(row, config.monitor.timezone));
  return {
    ok: true,
    mode: "error-request-postgresql",
    requestId,
    timezone: config.monitor.timezone,
    databaseQueries: result.cached ? 0 : 1,
    queueDurationMs: result.queueDurationMs,
    queryDurationMs: result.queryDurationMs,
    totalDurationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    queryStartedAt: result.queryStartedAt,
    queryCompletedAt: result.queryCompletedAt,
    deduplicated: result.deduplicated,
    cached: result.cached,
    attempts,
    recovered: attempts.some((row) => row.recovered === true),
    customerVisible: attempts.some((row) => row.customerVisible === true),
    valuesPrinted: false,
  };
}

export const errorListQuery = errorListSql;
export const errorGetQuery = errorGetSql;
