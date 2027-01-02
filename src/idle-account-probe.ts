import { fingerprintSampler, idleFingerprintWindow } from "./fingerprint-sampling";
import { boundedErrorMessage } from "./operation-error";
import type { AppConfig, UpstreamSchedulingV2Scope } from "./config";
import type { Sub2ApiReadClient, Sub2ApiReadPriority } from "./sub2api-read-executor";
import type { Sub2ApiRuntimeService } from "./sub2api-runtime-service";
import type { MathProbeCacheMode } from "./probe-math";
import { selectIdleProbeModel, selectIdleProbeModels } from "./idle-probe-models";
export { selectIdleProbeModel, selectIdleProbeModels } from "./idle-probe-models";
import { ProbeRefillShortfall, type ProbeIsolationScope, type ProbeIsolationService, type ProbeMonitorBalance } from "./probe-isolation";

const mappingKeysSql = `ARRAY(SELECT jsonb_object_keys(
  CASE WHEN jsonb_typeof(a.credentials->'model_mapping') = 'object'
    THEN a.credentials->'model_mapping' ELSE '{}'::jsonb END))`;

const idleProbeCandidatesSql = `
WITH target_accounts AS MATERIALIZED (
  SELECT a.id::int AS account_id, a.name AS account_name, a.platform,
    COALESCE(jsonb_typeof(a.credentials->'model_mapping') = 'object', false) AS model_mapping_configured,
    a.priority::int AS priority, a.status AS account_status, a.schedulable, a.concurrency,
    a.rate_limit_reset_at, a.overload_until, a.temp_unschedulable_until,
    COALESCE(array_agg(DISTINCT all_binding.group_id::int ORDER BY all_binding.group_id::int)
      FILTER (WHERE all_binding.group_id IS NOT NULL), '{}') AS group_ids,
    ${mappingKeysSql} AS model_mapping_keys
  FROM accounts a
  LEFT JOIN account_groups all_binding ON all_binding.account_id = a.id
  WHERE a.deleted_at IS NULL
    AND LOWER(TRIM(COALESCE(a.type, ''))) <> 'oauth'
    AND a.platform = $1
    AND ($7::boolean OR (
      a.status = 'active'
      AND COALESCE(a.schedulable, false) = true
      AND EXISTS (
        SELECT 1 FROM account_groups eligible
        WHERE eligible.account_id = a.id
          AND eligible.group_id = ANY(string_to_array($2, ',')::bigint[])
      )
    ))
    AND ($5::text IS NULL OR a.id = ANY(string_to_array($5, ',')::bigint[]))
  GROUP BY a.id, a.name, a.platform, a.priority, a.status, a.schedulable,
    a.rate_limit_reset_at, a.overload_until, a.temp_unschedulable_until, a.credentials
), probe_groups AS (
  SELECT ta.account_id, g.id AS group_id
  FROM target_accounts ta
  JOIN groups g ON g.deleted_at IS NULL
    AND g.platform = ta.platform
    AND g.name IN (
      CONCAT('api2business-probe-', ta.account_id::text),
      CONCAT('api2business-probe-', ta.platform, '-', ta.account_id::text)
    )
), usage_events AS (
  SELECT ta.account_id, u.created_at, u.cache_read_tokens, u.group_id
  FROM target_accounts ta
  JOIN usage_logs u ON u.account_id = ta.account_id
    AND u.created_at >= NOW() - INTERVAL '8 hours'
  UNION ALL
  SELECT pg.account_id, u.created_at, u.cache_read_tokens, u.group_id
  FROM probe_groups pg
  JOIN usage_logs u ON u.account_id IS NULL
    AND u.group_id = pg.group_id
    AND u.created_at >= NOW() - INTERVAL '8 hours'
), cache_evidence AS (
  -- Only records whose upstream actually returned a cache field can prove a miss.
  -- Unknown cache evidence must never be treated as zero, otherwise a provider that
  -- omits the field would silently lose its full cache prefix.
  SELECT ta.account_id,
    COUNT(*) FILTER (WHERE u.cache_read_tokens IS NOT NULL)::int AS cache_known_samples,
    COUNT(*) FILTER (WHERE u.cache_read_tokens > 0)::int AS cache_hit_samples
  FROM target_accounts ta
  LEFT JOIN usage_logs u ON u.account_id = ta.account_id
    AND u.created_at >= NOW() - INTERVAL '24 hours'
  GROUP BY ta.account_id
  UNION ALL
  SELECT pg.account_id,
    COUNT(*) FILTER (WHERE u.cache_read_tokens IS NOT NULL)::int AS cache_known_samples,
    COUNT(*) FILTER (WHERE u.cache_read_tokens > 0)::int AS cache_hit_samples
  FROM probe_groups pg
  JOIN usage_logs u ON u.account_id IS NULL
    AND u.group_id = pg.group_id
    AND u.created_at >= NOW() - INTERVAL '24 hours'
  GROUP BY pg.account_id
), cache_by_account AS (
  SELECT account_id, SUM(cache_known_samples)::int AS cache_known_samples,
    SUM(cache_hit_samples)::int AS cache_hit_samples
  FROM cache_evidence GROUP BY account_id
), platform_cache AS (
  SELECT COALESCE(SUM(cache_known_samples), 0)::int AS platform_cache_known_samples,
    COALESCE(SUM(cache_hit_samples), 0)::int AS platform_cache_hit_samples
  FROM cache_evidence
), business_activity AS (
  SELECT ta.account_id, COUNT(DISTINCT COALESCE(NULLIF(u.request_id,''), 'row:' || u.id::text))
    FILTER (WHERE u.created_at >= NOW() - ($11::int * INTERVAL '1 second'))::int AS request_count
  FROM target_accounts ta
  JOIN usage_logs u ON u.account_id = ta.account_id
    AND u.created_at >= NOW() - (GREATEST($11::int, $13::int) * INTERVAL '1 second')
  LEFT JOIN api_keys k ON k.id = u.api_key_id
  LEFT JOIN users owner ON owner.id = COALESCE(u.user_id,k.user_id)
  LEFT JOIN groups g ON g.id = u.group_id
  WHERE $11::int > 0 AND u.created_at <= NOW()
    AND (owner.email='monitor-user@sub2api.platform-infra.local'
      OR lower(owner.email) LIKE 'api2business-probe-%@sub2api.platform-infra.local'
      OR lower(k.name) LIKE 'api2business-probe-%' OR lower(g.name) LIKE 'api2business-probe-%'
      OR u.api_key_id = ANY(string_to_array($12, ',')::bigint[])) IS NOT TRUE
  GROUP BY ta.account_id
), error_events AS (
  SELECT ta.account_id, o.created_at, o.group_id, o.error_message, o.error_phase,
    o.error_type, o.error_body, o.upstream_error_message, o.upstream_error_detail
  FROM target_accounts ta
  JOIN ops_error_logs o ON o.account_id = ta.account_id
    AND o.created_at >= NOW() - INTERVAL '8 hours'
  UNION ALL
  SELECT pg.account_id, o.created_at, o.group_id, o.error_message, o.error_phase,
    o.error_type, o.error_body, o.upstream_error_message, o.upstream_error_detail
  FROM probe_groups pg
  JOIN ops_error_logs o ON o.account_id IS NULL
    AND o.group_id = pg.group_id
    AND o.created_at >= NOW() - INTERVAL '8 hours'
), sample_counts AS (
  SELECT account_id, COUNT(*)::int AS available_sample_count
  FROM (
    SELECT account_id, created_at FROM usage_events
    UNION ALL
    SELECT account_id, created_at
    FROM error_events
    WHERE (
      LOWER(COALESCE(error_message, '')) LIKE ANY (ARRAY[
        '%upstream service temporarily unavailable%', '%upstream request failed%',
        '%bad gateway%', '%gateway timeout%', '%error code: 502%',
        '%error code: 503%', '%error code: 504%', '%error code: 524%'
      ])
      OR error_phase = 'upstream'
      OR LOWER(COALESCE(error_type, '')) LIKE '%upstream%'
    )
    AND NOT (LOWER(CONCAT_WS(' ', error_message, error_body,
      upstream_error_message, upstream_error_detail)) LIKE ANY (ARRAY[
      '%insufficient_balance%', '%insufficient account balance%',
      '%balance is insufficient%', '%余额不足%', '%额度不足%'
    ]))
  ) all_samples
  GROUP BY account_id
), recent_usage AS (
  SELECT account_id FROM usage_events
  WHERE created_at >= NOW() - ($3::int * INTERVAL '1 second')
  GROUP BY account_id
), recent_errors AS (
  SELECT account_id FROM error_events
  WHERE created_at >= NOW() - ($3::int * INTERVAL '1 second')
  GROUP BY account_id
), recent_activity AS (
  SELECT account_id, MAX(created_at) AS latest_at
  FROM (
    SELECT account_id, created_at, group_id FROM usage_events
    UNION ALL
    SELECT account_id, created_at, group_id FROM error_events
  ) all_activity
  WHERE NOT $9::boolean OR EXISTS (SELECT 1 FROM probe_groups pg
    WHERE pg.account_id = all_activity.account_id AND pg.group_id = all_activity.group_id)
  GROUP BY account_id
)
SELECT ta.account_id, ta.account_name, ta.platform, ta.priority,
  ta.account_status, ta.schedulable, ta.rate_limit_reset_at,
  ta.overload_until, ta.temp_unschedulable_until, ta.group_ids,
  ta.model_mapping_keys, ta.model_mapping_configured, ta.concurrency,
  COALESCE(sc.available_sample_count, 0)::int AS available_sample_count,
  COALESCE(cb.cache_known_samples, 0)::int AS cache_known_samples,
  COALESCE(cb.cache_hit_samples, 0)::int AS cache_hit_samples,
  pc.platform_cache_known_samples, pc.platform_cache_hit_samples,
  CASE WHEN $13::int > 0 THEN ba.account_id IS NULL END AS business_idle,
  COALESCE(ba.request_count, 0)::int AS hot_account_request_count
FROM target_accounts ta
LEFT JOIN sample_counts sc ON sc.account_id = ta.account_id
LEFT JOIN recent_usage ru ON ru.account_id = ta.account_id
LEFT JOIN recent_errors re ON re.account_id = ta.account_id
LEFT JOIN recent_activity ra ON ra.account_id = ta.account_id
LEFT JOIN cache_by_account cb ON cb.account_id = ta.account_id
LEFT JOIN business_activity ba ON ba.account_id = ta.account_id
CROSS JOIN platform_cache pc
-- Explicit plans retain mismatches for skip reporting. Filter scheduled rounds before LIMIT.
WHERE $6::boolean OR (
  ($9::boolean OR COALESCE(sc.available_sample_count, 0) < 100 OR ru.account_id IS NULL OR re.account_id IS NULL)
  AND (NOT ta.model_mapping_configured OR EXISTS (
    SELECT 1 FROM unnest(ta.model_mapping_keys) AS m(name)
    WHERE lower(trim(m.name)) IN (SELECT jsonb_array_elements_text($8::jsonb))
  ))
)
ORDER BY CASE WHEN $9::boolean THEN ($10::jsonb -> ta.account_id::text ->> 'tested')::boolean END ASC NULLS FIRST,
  CASE WHEN $9::boolean AND ($10::jsonb -> ta.account_id::text ->> 'tested')::boolean IS FALSE
    THEN ($10::jsonb -> ta.account_id::text ->> 'score')::numeric END DESC NULLS LAST,
  COALESCE(ra.latest_at, '-infinity'::timestamptz), ta.account_id
LIMIT CASE WHEN $11::int > 0 THEN NULL ELSE $4::int END
`;

export function idleProbeRequestJitterMs(minimumMs: number, maximumMs: number, random = Math.random): number {
  return minimumMs + Math.floor(random() * (maximumMs - minimumMs + 1));
}

export interface IdleProbeCandidate {
  accountId: number;
  accountName: string;
  platform: string;
  priority: number;
  status: string;
  schedulable: boolean;
  hadRuntimeBlock: boolean;
  availableSampleCount: number;
  groupIds: number[];
  probeModel: string;
  probeModels: string[];
  concurrency?: number;
  probeCacheMode?: MathProbeCacheMode;
  probeCacheKnownSamples?: number;
  probeCacheHitSamples?: number;
  probeCachePlatformHitSamples?: number;
  selection?: "hot" | "recovery" | "rotation";
  hotAccountRequestCount?: number;
  businessIdle?: boolean;
  recovering?: boolean;
}

// SQL has already filtered bindings/models and ordered the entire eligible pool by rotation.
export function selectHotProbes(pool: IdleProbeCandidate[], recovering: Set<number>, limit: number, scope: UpstreamSchedulingV2Scope) {
  const selected = new Map<number, IdleProbeCandidate>();
  const reserve = (rows: IdleProbeCandidate[], count: number, selection: IdleProbeCandidate["selection"]) => {
    for (const row of rows) {
      if (count <= 0 || selected.size >= limit) break;
      if (selected.has(row.accountId)) continue;
      selected.set(row.accountId, {...row, selection, ...(recovering.has(row.accountId) ? {recovering:true} : {})});
      count--;
    }
  };
  reserve(pool.filter(row => recovering.has(row.accountId)), scope.hotAccountRecoverySlots!, "recovery");
  reserve(pool.filter(row => !recovering.has(row.accountId) && row.hotAccountRequestCount! >= scope.hotAccountMinimumRequests!)
    .sort((a,b) => b.hotAccountRequestCount! - a.hotAccountRequestCount!), scope.hotAccountProbeSlots!, "hot");
  reserve(pool, limit, "rotation");
  return [...selected.values()];
}

// A compact prefix is a cost measure for accounts or platforms without observed
// cache benefit. If the platform has any cache hit, only accounts with enough
// explicit zero-hit samples are compacted; unknown account evidence keeps the
// full prefix so an existing hit rate cannot regress.
export const PROBE_COMPACT_CACHE_MIN_KNOWN_SAMPLES = 20;

export function selectProbeCacheMode(
  knownSamples: number,
  hitSamples: number,
  platformHitSamples: number,
): MathProbeCacheMode {
  const known = Number.isFinite(knownSamples) ? Math.max(0, Math.trunc(knownSamples)) : 0;
  const hits = Number.isFinite(hitSamples) ? Math.max(0, Math.trunc(hitSamples)) : 0;
  const platformHits = Number.isFinite(platformHitSamples)
    ? Math.max(0, Math.trunc(platformHitSamples))
    : 0;
  if (hits > 0) return "full";
  if (platformHits === 0) return "compact";
  return known >= PROBE_COMPACT_CACHE_MIN_KNOWN_SAMPLES ? "compact" : "full";
}


function nextProbeModelMayHelp(response: Record<string, unknown>): boolean {
  const status = Number(response.httpStatus);
  if (status === 400 || status === 404) return true;
  return status >= 200 && status < 300 && response.answerClassification === "empty";
}

function numericIds(value: unknown): number[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.match(/\d+/gu) ?? []
      : value && typeof value === "object"
        ? Object.values(value as Record<string, unknown>)
      : [];
  return values.map(Number).filter((candidate) => Number.isSafeInteger(candidate) && candidate > 0);
}

export const idleProbeRollingUsageSql = `
WITH monitor_account AS (
  SELECT owner.balance
  FROM users owner
  WHERE owner.email = 'monitor-user@sub2api.platform-infra.local'
    AND owner.deleted_at IS NULL
  LIMIT 1
), probe_keys AS (
  SELECT k.id
  FROM api_keys k
  JOIN users owner ON owner.id = k.user_id
  WHERE owner.email = 'monitor-user@sub2api.platform-infra.local'
    AND owner.deleted_at IS NULL
    AND k.deleted_at IS NULL
    AND k.name LIKE 'api2business-probe-%'
), usage AS (
  SELECT COUNT(*)::int AS success_requests,
    COALESCE(SUM(u.actual_cost), 0)::numeric AS consumed_api_amount_usd,
    MIN(u.created_at) AS first_sample_at,
    MAX(u.created_at) AS latest_sample_at,
    COUNT(DISTINCT u.account_id)::int AS sampled_accounts
  FROM usage_logs u
  JOIN probe_keys p ON p.id = u.api_key_id
  WHERE u.created_at >= NOW() - INTERVAL '24 hours'
), errors AS (
  SELECT COUNT(*)::int AS error_requests,
    MAX(o.created_at) AS latest_error_at
  FROM ops_error_logs o
  JOIN probe_keys p ON p.id = o.api_key_id
  WHERE o.created_at >= NOW() - INTERVAL '24 hours'
)
SELECT usage.*, errors.error_requests, errors.latest_error_at,
  monitor_account.balance AS monitor_balance_usd,
  NOW() AS monitor_balance_queried_at
FROM usage
CROSS JOIN errors
LEFT JOIN monitor_account ON true
`;

export const idleProbeCoverageSql = `
WITH target_accounts AS (
  SELECT a.id::int AS account_id, a.name AS account_name, a.status AS account_status,
    a.schedulable, ${mappingKeysSql} AS model_mapping_keys,
    COALESCE(jsonb_typeof(a.credentials->'model_mapping') = 'object', false) AS model_mapping_configured,
    (a.status = 'active' AND COALESCE(a.schedulable, false) = true) AS coverage_required
  FROM accounts a
  WHERE a.deleted_at IS NULL
    AND LOWER(TRIM(COALESCE(a.type, ''))) = 'apikey'
    AND a.platform = $3
    AND EXISTS (
      SELECT 1
      FROM account_groups eligible_ag
      WHERE eligible_ag.account_id = a.id
        AND eligible_ag.group_id = ANY(string_to_array($2, ',')::bigint[])
    )
), probe_keys AS (
  SELECT k.id AS api_key_id,
    SUBSTRING(k.name FROM '^api2business-probe-([0-9]+)$')::int AS account_id
  FROM api_keys k
  JOIN users owner ON owner.id = k.user_id
  WHERE owner.email = 'monitor-user@sub2api.platform-infra.local'
    AND owner.deleted_at IS NULL
    AND k.deleted_at IS NULL
    AND k.name ~ '^api2business-probe-[0-9]+$'
), recent_records AS (
  SELECT p.account_id, COUNT(*)::int AS record_count, COUNT(*) FILTER (WHERE u.id IS NOT NULL)::int AS usage_count,
    0::int AS error_count, MAX(u.created_at) AS latest_record_at
  FROM usage_logs u
  JOIN probe_keys p ON p.api_key_id = u.api_key_id
  WHERE u.created_at >= NOW() - ($1::int * INTERVAL '1 minute')
  GROUP BY p.account_id
  UNION ALL
  SELECT p.account_id, COUNT(*)::int AS record_count, 0::int AS usage_count,
    COUNT(*) FILTER (WHERE o.id IS NOT NULL)::int AS error_count, MAX(o.created_at) AS latest_record_at
  FROM ops_error_logs o
  JOIN probe_keys p ON p.api_key_id = o.api_key_id
  WHERE o.created_at >= NOW() - ($1::int * INTERVAL '1 minute')
  GROUP BY p.account_id
), aggregate AS (
  SELECT account_id, SUM(record_count)::int AS record_count,
    SUM(usage_count)::int AS usage_count, SUM(error_count)::int AS error_count,
    MAX(latest_record_at) AS latest_record_at
  FROM recent_records
  GROUP BY account_id
), business_samples AS (
  SELECT u.account_id, COUNT(*)::int AS business_sample_count,
    MAX(u.created_at) AS business_latest_at
  FROM usage_logs u
  JOIN target_accounts t ON t.account_id = u.account_id
  WHERE u.created_at >= NOW() - ($1::int * INTERVAL '1 minute')
  GROUP BY u.account_id
)
SELECT t.account_id, t.account_name, t.account_status, t.schedulable,
  t.coverage_required, t.model_mapping_keys, t.model_mapping_configured,
  COALESCE(a.record_count, 0)::int AS record_count,
  COALESCE(a.usage_count, 0)::int AS usage_count,
  COALESCE(a.error_count, 0)::int AS error_count,
  a.latest_record_at,
  COALESCE(b.business_sample_count, 0)::int AS business_sample_count,
  b.business_latest_at
FROM target_accounts t
LEFT JOIN aggregate a ON a.account_id = t.account_id
LEFT JOIN business_samples b ON b.account_id = t.account_id
ORDER BY (t.coverage_required AND a.latest_record_at IS NULL), a.latest_record_at, t.account_id
`;

export class IdleProbeScopeError extends Error {
  readonly code = "idle_probe_scope_unavailable";
  constructor() {
    super("探活作用域为空、未知或未启用，请用 upstream-scheduling-v2 scopes 查看可用作用域");
  }
}

function requestedProbeScope(config: AppConfig, name?: string) {
  if (name === undefined) return undefined;
  const scheduling = config.operations?.upstreamSchedulingV2;
  const scope = scheduling?.enabled && Object.hasOwn(scheduling.scopes, name) ? scheduling.scopes[name] : undefined;
  if (!name.trim() || !scope?.enabled) throw new IdleProbeScopeError();
  return scope;
}

export class IdleAccountProbeService {
  // Each scheduling scope has an independent round. A slow Claude/Codex/Grok
  // round must not make the other scopes report a false in-flight skip.
  private readonly runningScopes = new Set<string>();
  private readonly runningScopeStartedAt = new Map<string, number>();

  constructor(
    private readonly config: AppConfig,
    private readonly reads: Sub2ApiReadClient,
    private readonly runtime: Sub2ApiRuntimeService | null,
    private readonly isolation: ProbeIsolationService | null = null,
    private readonly scoreRows?: () => Promise<Record<string, unknown>[]>,
    private readonly probeFacts?: () => Promise<Record<string, unknown>[]>,
  ) {}

  async plan(accountIds: number[] = [], priority: Sub2ApiReadPriority = "manual", scopeName?: string): Promise<Record<string, unknown>> {
    const policy = this.config.sub2api.idleProbe;
    const explicit = [...new Set(accountIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (explicit.length !== accountIds.length) throw new Error("idle probe account IDs must be unique positive integers");
    const scope = requestedProbeScope(this.config, scopeName);
    const groupIds = scope?.eligibleGroupIds ?? this.config.sub2api.priorityPlan.eligibleGroupIds;
    const probePlatform = scope?.platform ?? this.config.sub2api.priorityPlan.platform;
    const preferredModels = scope?.idleProbeModels ?? policy.platformModels?.[probePlatform] ?? [policy.model];
    const defaultProbeModel = preferredModels[0] ?? policy.model;
    const hot = !explicit.length && scope?.hotAccountProbeSlots ? scope : undefined;
    let scoreWarning: string | undefined;
    const recovering = new Set<number>();
    const order: Record<string, unknown> = {};
    if (scope?.idleProbeMode === "codex-candy" && !explicit.length && this.scoreRows) {
      const rows = await this.scoreRows().catch(error => {
        scoreWarning = boundedErrorMessage(error);
        console.warn("Candy rotation missing score snapshot", scoreWarning);
        return [];
      });
      for (const row of rows) {
        order[String(row.accountId)] = { tested: !!row.candyAttempts, score: row.score };
        if ((row.hotQuality as {held?: boolean})?.held && !Object.hasOwn(this.config.sub2api.priorityPlan.fixedPriorities, String(row.accountId)))
          recovering.add(Number(row.accountId));
      }
    }
    const candidateLimit = scope?.idleProbeCandidateLimit ?? policy.candidateLimit;
    const idleWindow = idleFingerprintWindow(hot);
    const result = await this.reads.query<Record<string, unknown>>({
      key: JSON.stringify(["accounts.idle-probe.plan", scopeName ?? null, explicit, policy.idleSeconds, candidateLimit, preferredModels, idleWindow]),
      kind: "accounts.idle-probe.plan",
      sql: idleProbeCandidatesSql,
      parameters: [
        probePlatform,
        groupIds.join(","),
        policy.idleSeconds,
        explicit.length > 0 ? explicit.length : candidateLimit,
        explicit.length > 0 ? explicit.join(",") : null,
        explicit.length > 0,
        explicit.length > 0 && !scopeName,
        JSON.stringify(preferredModels.map((model) => model.toLowerCase())),
        scope?.idleProbeMode === "codex-candy", JSON.stringify(order),
        hot?.hotAccountWindowSeconds ?? 0, (this.config.ranking?.relayApiKeyIds ?? []).join(","), idleWindow,
      ],
      priority,
      cacheMode: "bypass-cache",
    });
    const modelSkippedAccountIds: number[] = [];
    const pool: IdleProbeCandidate[] = result.rows
      .filter((row) => explicit.length > 0 || row.account_status === "active" && row.schedulable === true)
      .flatMap((row) => {
        const probeModels = selectIdleProbeModels(
          row.model_mapping_keys, defaultProbeModel, preferredModels, row.model_mapping_configured === true || (row.model_mapping_configured == null
            && Array.isArray(row.model_mapping_keys) && row.model_mapping_keys.length > 0),
        );
        if (!probeModels[0]) {
          modelSkippedAccountIds.push(Number(row.account_id));
          return [];
        }
        return {
          accountId: Number(row.account_id),
          accountName: String(row.account_name),
          platform: String(row.platform),
          priority: Number(row.priority),
          status: String(row.account_status ?? "unknown"),
          schedulable: row.schedulable === true,
          hadRuntimeBlock: row.rate_limit_reset_at != null
            || row.overload_until != null
            || row.temp_unschedulable_until != null,
          availableSampleCount: Number(row.available_sample_count ?? 0),
          groupIds: numericIds(row.group_ids),
          probeCacheKnownSamples: Number(row.cache_known_samples ?? 0),
          probeCacheHitSamples: Number(row.cache_hit_samples ?? 0),
          probeCachePlatformHitSamples: Number(row.platform_cache_hit_samples ?? 0),
          ...(typeof row.business_idle === "boolean" ? {businessIdle:row.business_idle} : {}),
          ...(hot ? {hotAccountRequestCount: Number(row.hot_account_request_count ?? 0)} : {}),
          probeCacheMode: scope?.idleProbeMode && scope.idleProbeMode !== 'math' ? 'full' : scope?.idleProbeCacheMode ?? selectProbeCacheMode(
            Number(row.cache_known_samples ?? 0),
            Number(row.cache_hit_samples ?? 0),
            Number(row.platform_cache_hit_samples ?? 0),
          ),
          ...(scope?.fingerprintBatchSize ? {concurrency: Number(row.concurrency ?? 1)} : {}),
          probeModel: probeModels[0],
          probeModels,
        } satisfies IdleProbeCandidate;
      });
    const candidates = hot ? selectHotProbes(pool, recovering, candidateLimit, hot) : pool;
    const includeRollingUsage = priority !== "automatic";
    const rolling24Hours = includeRollingUsage ? await this.rollingUsage(priority) : null;
    return {
      ok: true,
      mutation: false,
      model: defaultProbeModel,
      idleSeconds: policy.idleSeconds,
      probeMode: scope?.idleProbeMode ?? 'math',
      candidateLimit,
      ...(scoreWarning ? {scoreWarning} : {}),
      candidates,
      modelSkippedAccountIds,
      rolling24Hours,
      databaseQueries: includeRollingUsage ? 2 : 1,
      queueDurationMs: result.queueDurationMs,
      queryDurationMs: result.queryDurationMs,
      valuesPrinted: false,
    };
  }

  async rollingUsage(priority: Sub2ApiReadPriority = "manual"): Promise<Record<string, unknown>> {
    const summary = await this.summary(priority);
    return summary.rolling24Hours as Record<string, unknown>;
  }

  async summary(priority: Sub2ApiReadPriority = "manual"): Promise<Record<string, unknown>> {
    const result = await this.reads.query<Record<string, unknown>>({
      key: "accounts.idle-probe.rolling-24-hours",
      kind: "accounts.idle-probe.rolling-24-hours",
      sql: idleProbeRollingUsageSql,
      parameters: [],
      priority,
      cacheMode: "bypass-cache",
    });
    const row = result.rows[0] ?? {};
    const successRequests = Number(row.success_requests ?? 0);
    const errorRequests = Number(row.error_requests ?? 0);
    const rawBalance = row.monitor_balance_usd;
    const balanceUsd = rawBalance === null || rawBalance === undefined ? null : Number(rawBalance);
    const normalizedBalance = balanceUsd !== null && Number.isFinite(balanceUsd) ? balanceUsd : null;
    return {
      rolling24Hours: {
        windowHours: 24,
        successRequests,
        errorRequests,
        requestAttempts: successRequests + errorRequests,
        sampledAccounts: Number(row.sampled_accounts ?? 0),
        consumedApiAmountUsd: Number(row.consumed_api_amount_usd ?? 0),
        firstSampleAt: row.first_sample_at ?? null,
        latestSampleAt: row.latest_sample_at ?? row.latest_error_at ?? null,
        source: "ordinary-usage-logs-probe-users",
      },
      monitorAccount: {
        balanceUsd: normalizedBalance,
        status: normalizedBalance === null ? "unknown" : normalizedBalance > 0 ? "available" : "depleted",
        queriedAt: row.monitor_balance_queried_at ?? null,
      },
    };
  }

  async coverage(windowMinutes = 20, priority: Sub2ApiReadPriority = "manual", scopeName?: string): Promise<Record<string, unknown>> {
    if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
      throw new Error("idle probe coverage window must be an integer from 1 to 1440 minutes");
    }
    const scheduling = this.config.operations?.upstreamSchedulingV2;
    const scope = requestedProbeScope(this.config, scopeName);
    const selectedScope = scopeName ?? scheduling?.defaultScope ?? "codex";
    const groupIds = scope?.eligibleGroupIds ?? this.config.sub2api.priorityPlan.eligibleGroupIds;
    const platform = scope?.platform ?? this.config.sub2api.priorityPlan.platform;
    const result = await this.reads.query<Record<string, unknown>>({
      key: `accounts.idle-probe.coverage:${selectedScope}:${windowMinutes}`,
      kind: "accounts.idle-probe.coverage",
      sql: idleProbeCoverageSql,
      parameters: [windowMinutes, groupIds.join(","), platform],
      priority,
      cacheMode: "bypass-cache",
    });
    const policy = this.config.sub2api.idleProbe;
    const preferredModels = scope?.idleProbeModels ?? policy.platformModels?.[platform] ?? [policy.model];
    const accounts = result.rows.map((row) => {
      const modelSkipped = row.coverage_required === true
        && (row.model_mapping_configured === true || (row.model_mapping_configured == null
          && Array.isArray(row.model_mapping_keys) && row.model_mapping_keys.length > 0))
        && !selectIdleProbeModel(row.model_mapping_keys, preferredModels[0] ?? policy.model, preferredModels, true);
      return {
        accountId: Number(row.account_id),
        accountName: String(row.account_name),
        status: String(row.account_status ?? "unknown"),
        schedulable: row.schedulable === true,
        coverageRequired: row.coverage_required === true && !modelSkipped,
        modelSkipped,
        recordCount: Number(row.record_count ?? 0),
        usageCount: Number(row.usage_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        latestRecordAt: row.latest_record_at ?? null,
        businessSampleCount: Number(row.business_sample_count ?? 0),
        businessLatestAt: row.business_latest_at ?? null,
        trafficSampled: Number(row.business_sample_count ?? 0) > 0,
        covered: row.coverage_required !== true || modelSkipped || Number(row.record_count ?? 0) > 0,
      };
    });
    const required = accounts.filter((account) => account.coverageRequired === true);
    const exempt = accounts.filter((account) => account.status === "error");
    const missing = required.filter((account) => account.covered !== true);
    const actionableMissing = missing.filter((account) => account.trafficSampled !== true);
    const trafficSampledMissing = missing.filter((account) => account.trafficSampled === true);
    return {
      ok: missing.length === 0,
      mutation: false,
      scope: selectedScope,
      platform,
      windowMinutes,
      observedAt: new Date().toISOString(),
      targetCount: required.length,
      coveredCount: required.length - missing.length,
      missingCount: missing.length,
      trafficSampledCount: required.filter((account) => account.trafficSampled === true).length,
      trafficSampledMissingCount: trafficSampledMissing.length,
      actionableMissingCount: actionableMissing.length,
      actionableMissingAccountIds: actionableMissing.map((account) => account.accountId),
      exemptErrorCount: exempt.length,
      modelSkippedAccountIds: accounts.filter((a) => a.modelSkipped).map((a) => a.accountId),
      accounts,
      missingAccountIds: missing.map((account) => account.accountId),
      source: "probe-key-attributed-usage-and-error-logs",
      databaseQueries: 1,
      queueDurationMs: result.queueDurationMs,
      queryDurationMs: result.queryDurationMs,
      valuesPrinted: false,
    };
  }

  async reconcile(accountIds: number[] = [], scopeName?: string): Promise<Record<string, unknown>> {
    if (!this.isolation) throw new Error("idle probe reconciliation requires isolated probe API key");
    const scope = scopeName ? this.config.operations.upstreamSchedulingV2?.scopes[scopeName] : undefined;
    const isolationScope: ProbeIsolationScope | undefined = scope
      ? { platform: scope.platform, eligibleGroupIds: scope.eligibleGroupIds, bindingGroupIds: [] }
      : undefined;
    const plan = await this.plan(accountIds, "automatic", scopeName);
    const planned = plan.candidates as IdleProbeCandidate[];
    const lookup = this.isolation.bindingLookup(planned.map(item => item.accountId), isolationScope);
    const candidates = planned
      .filter((candidate) => {
        const binding = lookup(candidate.accountId);
        return binding === null || !candidate.groupIds.includes(binding.groupId);
      })
      .slice(0, accountIds.length > 0
        ? accountIds.length
        : this.config.sub2api.idleProbe.provisionCandidateLimit);
    const results: Array<Record<string, unknown>> = [];
    for (const candidate of candidates) {
      try {
        const binding = await this.isolation.ensure(candidate.accountId, isolationScope);
        results.push({
          accountId: candidate.accountId,
          ok: true,
          groupId: binding.groupId,
          keyCreated: binding.keyCreated,
        });
      } catch (error) {
        results.push({
          accountId: candidate.accountId,
          ok: false,
          error: boundedErrorMessage(error),
        });
      }
    }
    return {
      ok: results.every((result) => result.ok === true),
      mutation: true,
      attempted: results.length,
      succeeded: results.filter((result) => result.ok === true).length,
      failed: results.filter((result) => result.ok === false).length,
      results,
      valuesPrinted: false,
    };
  }

  async run(accountIds: number[] = [], rounds = 1, scopeName?: string, automatic = false): Promise<Record<string, unknown>> {
    if (!this.isolation) throw new Error("idle probe execution requires isolated probe API key");
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error("idle probe rounds must be an integer from 1 to 10");
    const runningScope = scopeName ?? "codex";
    if (this.runningScopes.has(runningScope)) {
      const runningSince = this.runningScopeStartedAt.get(runningScope) ?? null;
      return {
        ok: true,
        skipped: true,
        scope: runningScope,
        reason: "in-flight",
        runningSince: runningSince === null ? null : new Date(runningSince).toISOString(),
        runningForMs: runningSince === null ? null : Date.now() - runningSince,
        hint: "wait for the running round to finish, then rerun or read accounts idle-probe history",
        valuesPrinted: false,
      };
    }
    this.runningScopes.add(runningScope);
    this.runningScopeStartedAt.set(runningScope, Date.now());
    const startedAt = Date.now();
    const policy = this.config.sub2api.idleProbe;
    const roundDeadline = startedAt + policy.roundTimeoutSeconds * 1000;
    const scope = scopeName ? this.config.operations.upstreamSchedulingV2?.scopes[scopeName] : undefined;
    const defaultProbeModel = scope?.idleProbeModels?.[0]
      ?? policy.platformModels?.[scope?.platform ?? this.config.sub2api.priorityPlan.platform]?.[0] ?? policy.model;
    const isolationScope: ProbeIsolationScope | undefined = scope
      ? { platform: scope.platform, eligibleGroupIds: scope.eligibleGroupIds, bindingGroupIds: [] }
      : undefined;
    const results: Array<Record<string, unknown>> = [];
    const modelSkippedAccountIds = new Set<number>();
    let planned = 0;
    let ready = 0;
    const repairedAccountIds = new Set<number>();
    const repairFailures: Array<{ accountId: number; error: string }> = [];
    const unreadyAccountIds = new Set<number>();
    let repairBudget = policy.provisionCandidateLimit;
    let monitorBalance: ProbeMonitorBalance | null = null;
    let replenished = false;
    let monitorBalanceError: string | null = null;
    let walletBlocked = 0;
    let scoreWarning: string | undefined;
    try {
      for (let round = 1; round <= rounds; round += 1) {
        if (Date.now() >= roundDeadline) {
          results.push({ round, skipped: true, reason: "round-timeout" });
          break;
        }
        const plan = await this.plan(accountIds, "automatic", scopeName);
        if (typeof plan.scoreWarning === "string") scoreWarning = plan.scoreWarning;
        for (const id of plan.modelSkippedAccountIds as number[]) modelSkippedAccountIds.add(id);
        const plannedCandidates = plan.candidates as IdleProbeCandidate[];
        if (plannedCandidates.length) {
          try {
            const checked = await this.isolation!.ensureMonitorBalance?.(roundDeadline) ?? null;
            if (checked) {
              replenished ||= checked.replenished;
              monitorBalance = { ...checked, replenished };
            }
          } catch (error) {
            monitorBalanceError = error instanceof ProbeRefillShortfall ? error.message : "平台探活账号余额检查失败";
            if (error instanceof ProbeRefillShortfall) {
              monitorBalance = { ...error.wallet, replenished };
              // Only a verified non-positive balance prevents this batch.
              // A missing admin read or positive reserve still allows probes.
              if (error.wallet.balanceUsd <= 0) {
                planned += plannedCandidates.length;
                walletBlocked += plannedCandidates.length;
                results.push({ round, skipped:true, reason:"monitor-balance-exhausted" });
                continue;
              }
            }
          }
        }
        const eligibleCandidates = plannedCandidates
          .filter((candidate) => candidate.status === "active" && candidate.schedulable === true);
        const plannedIds = plannedCandidates.map(item => item.accountId);
        let lookup = this.isolation.bindingLookup(plannedIds, isolationScope);
        for (const candidate of eligibleCandidates) {
          const binding = lookup(candidate.accountId);
          if (binding !== null && candidate.groupIds.includes(binding.groupId)) continue;
          if (repairBudget <= 0) {
            const error = "probe isolation repair budget exhausted";
            if (!repairFailures.some((failure) => failure.accountId === candidate.accountId && failure.error === error)) {
              repairFailures.push({ accountId: candidate.accountId, error });
            }
            unreadyAccountIds.add(candidate.accountId);
            continue;
          }
          repairBudget -= 1;
          try {
            await this.isolation!.ensure(candidate.accountId, isolationScope);
            repairedAccountIds.add(candidate.accountId);
          } catch (error) {
            repairFailures.push({ accountId: candidate.accountId, error: boundedErrorMessage(error) });
            unreadyAccountIds.add(candidate.accountId);
          }
          // Even a failed repair can have persisted intermediate state.
          lookup = this.isolation.bindingLookup(plannedIds, isolationScope);
        }
        const candidates = eligibleCandidates.filter((candidate) => {
          if (repairedAccountIds.has(candidate.accountId)) return true;
          const binding = lookup(candidate.accountId);
          return binding !== null && candidate.groupIds.includes(binding.groupId);
        });
        planned += plannedCandidates.length;
        ready += candidates.length;
        for (const candidate of plannedCandidates) {
          if (repairedAccountIds.has(candidate.accountId)) continue;
          const binding = lookup(candidate.accountId);
          if (binding === null || !candidate.groupIds.includes(binding.groupId)) {
            unreadyAccountIds.add(candidate.accountId);
          }
        }
        let sample: ReturnType<typeof fingerprintSampler> | undefined;
        if (automatic && candidates.length && scope?.hotAccountProbeSlots && scope.fingerprintHotEvery && scope.fingerprintStableEvery) {
          try {
            const facts = this.probeFacts && !plan.scoreWarning ? await this.probeFacts() : null;
            sample = fingerprintSampler(scope, facts);
          } catch (error) {
            console.warn("Fingerprint sampling missing history", boundedErrorMessage(error));
            sample = fingerprintSampler(scope, null);
          }
        }
        // 探活只执行计划中的 active + schedulable 账号，不改变账号运行状态。
        const settled = await Promise.all(candidates.map(async (candidate, position) => {
          const probeModels = candidate.probeModels;
          let model = candidate.probeModel;
          let response: Record<string, unknown> | null = null;
          const modelAttempts: Array<Record<string, unknown>> = [];
          try {
            const jitterMs = idleProbeRequestJitterMs(policy.requestJitterMinMs, policy.requestJitterMaxMs);
            await Bun.sleep(jitterMs);
            for (const [index, attemptModel] of probeModels.entries()) {
              model = attemptModel;
              const mode = scope?.idleProbeMode ?? 'math';
              const attemptResponse = mode !== 'math' && isolationScope
                ? await this.isolation!.automaticToolProbe(candidate.accountId, model, mode, isolationScope, policy.accountTimeoutMs,
                  automatic && mode === "codex-candy" && position < (scope?.fingerprintBatchSize ?? 0)
                    ? {parallelism:(candidate.concurrency ?? 1) > 2 ? 2 : 1, roundDeadline, sampling:sample?.(candidate)}
                    : undefined)
                : await this.isolation!.probe(
                candidate.accountId,
                attemptModel,
                policy.accountTimeoutMs,
                policy.reasoningEffort,
                candidate.probeCacheMode ?? "full",
              );
              response = attemptResponse;
              const attemptOk = attemptResponse.ordinaryLogRecorded === true && attemptResponse.qualityOk === true;
              const status = attemptResponse.httpStatus == null ? Number.NaN : Number(attemptResponse.httpStatus);
              modelAttempts.push({
                attempt: index + 1,
                model: attemptModel,
                ok: attemptOk,
                httpStatus: Number.isFinite(status) ? status : null,
                classification: typeof attemptResponse.classification === "string" ? attemptResponse.classification : null,
                answerClassification: typeof attemptResponse.answerClassification === "string"
                  ? attemptResponse.answerClassification : null,
                errorMarker: typeof attemptResponse.errorMarker === "string" ? attemptResponse.errorMarker : null,
              });
              if (mode !== 'math' || attemptOk || index === probeModels.length - 1
                || !nextProbeModelMayHelp(attemptResponse)) break;
            }
            return {
              accountId: candidate.accountId,
              accountName: candidate.accountName,
              model,
              modelAttempts,
              ...(automatic && candidate.selection ? {selection:candidate.selection, hotAccountRequestCount:candidate.hotAccountRequestCount, businessIdle:candidate.businessIdle} : {}),
              recoveredBeforeProbe: true,
              jitterMs,
              previousRuntimeState: {
                status: candidate.status,
                schedulable: candidate.schedulable,
                hadRuntimeBlock: candidate.hadRuntimeBlock,
              },
              ok: response?.ordinaryLogRecorded === true && response?.qualityOk === true,
              response,
            };
          } catch (error) {
            return {
              accountId: candidate.accountId,
              accountName: candidate.accountName,
              model,
              modelAttempts,
              recoveredBeforeProbe: false,
              ok: false,
              error: boundedErrorMessage(error),
            };
          }
        }));
        results.push(...settled.map((result) => ({ round, ...result })));
      }
      const succeeded = results.filter((result) => result.ok === true).length;
      const failed = results.filter((result) => result.ok === false).length;
      const ordinaryLogRecorded = results.length > 0 && results.every((result) => {
        const response = result.response;
        return response && typeof response === "object"
          && (response as Record<string, unknown>).ordinaryLogRecorded === true;
      });
      return {
        ok: failed === 0 && repairFailures.length === 0 && !walletBlocked,
        ...(walletBlocked ? { walletBlocked, reason:"monitor-balance-exhausted" } : {}),
        skipped: planned === 0 && modelSkippedAccountIds.size > 0,
        ...(planned === 0 && modelSkippedAccountIds.size > 0 ? { reason: "no-matching-probe-model" } : {}),
        modelSkippedAccountIds: [...modelSkippedAccountIds],
        model: defaultProbeModel,
        rounds,
        attempted: succeeded + failed,
        succeeded,
        failed,
        planned,
        ready,
        repairedAccountIds: [...repairedAccountIds].sort((left, right) => left - right),
        repairFailures,
        unreadyAccountIds: [...unreadyAccountIds].sort((left, right) => left - right),
        monitorBalance,
        monitorBalanceError,
        ...(scoreWarning ? {scoreWarning} : {}),
        probeConcurrency: "all-ready-candidates",
        requestJitterMs: { minimum: policy.requestJitterMinMs, maximum: policy.requestJitterMaxMs },
        durationMs: Date.now() - startedAt,
        results,
        evidence: "isolated-user-api-key-responses-request",
        ordinaryLogRecorded,
        valuesPrinted: false,
      };
    } finally {
      this.runningScopes.delete(runningScope);
      this.runningScopeStartedAt.delete(runningScope);
    }
  }
}

export { idleProbeCandidatesSql };
