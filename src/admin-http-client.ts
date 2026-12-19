import type { AppConfig, HttpCliTarget } from "./config";
import type { OperationRequest } from "./contracts";
import { readSecret } from "./secrets";
import type {
  Sub2ApiReadRequest,
  Sub2ApiReadResult,
} from "./sub2api-read-executor";
import { apiKeyTemplatePolicy } from "./converted-api-key-policy";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function firstRuleDifference(actual: unknown[], expected: unknown[]): {
  index: number;
  actual: unknown;
  expected: unknown;
} | null {
  const length = Math.max(actual.length, expected.length);
  for (let index = 0; index < length; index += 1) {
    const actualRule = actual[index];
    const expectedRule = expected[index];
    if (canonicalJson(actualRule) !== canonicalJson(expectedRule)) {
      return { index, actual: actualRule ?? null, expected: expectedRule ?? null };
    }
  }
  return null;
}

function declaredTemplateRule(rule: unknown): unknown {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return rule;
  const row = rule as Record<string, unknown>;
  return {
    error_code: row.error_code,
    keywords: row.keywords,
    duration_minutes: row.duration_minutes,
    description: row.description,
  };
}

function templateMetadata(rule: unknown): Record<string, unknown> {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return {};
  return Object.fromEntries(Object.entries(rule).filter(([key]) => ![
    "error_code", "keywords", "duration_minutes", "description",
  ].includes(key)));
}

export class AdminHttpClient {
  private readonly token: string;

  constructor(private readonly config: AppConfig, private readonly target: HttpCliTarget) {
    if ("envKey" in target.adminToken) {
      const value = process.env[target.adminToken.envKey];
      if (!value) throw new Error(`HTTP CLI target requires env ${target.adminToken.envKey}`);
      this.token = value;
    } else {
      this.token = readSecret(config, target.adminToken);
    }
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = this.config.sub2api.requestTimeoutMs): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    if (init.body) headers.set("content-type", "application/json");
    let response: Response;
    try {
      response = await fetch(`${this.target.baseUrl.replace(/\/$/u, "")}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Api2Business API transport failed for ${path}: ${message}`, { cause: error });
    }
    let payload: { ok?: boolean; error?: string } | null;
    try {
      payload = await response.json();
    } catch (cause) {
      throw new Error(`Api2Business API ${path} returned HTTP ${response.status}: ${cause instanceof SyntaxError ? 'invalid JSON' : 'response read failed'}`, { cause });
    }
    if (!response.ok || !payload) {
      const detail = payload?.error ? `: ${payload.error}` : "";
      throw new Error(`Api2Business API ${path} returned HTTP ${response.status}${detail}`);
    }
    return payload as T;
  }

  gatewayServicePolicy(confirm: boolean): Promise<Record<string, unknown>> {
    return this.request("/api/admin/gateway/service-policy", confirm ? { method: "POST", body: JSON.stringify({ confirm: true }) } : {} , 60000);
  }

  status(): Promise<Record<string, unknown>> { return this.request("/api/admin/status"); }
  backendCheck(): Promise<Record<string, unknown>> { return this.request("/api/admin/backend-check"); }
  draw(): Promise<Record<string, unknown>> { return this.request("/api/admin/draw", { method: "POST" }); }
  reset(draws: number, includeRecords: boolean): Promise<Record<string, unknown>> {
    return this.request("/api/admin/reset", { method: "POST", body: JSON.stringify({ draws, includeRecords }) });
  }
  records(limit: number): Promise<Record<string, unknown>> { return this.request(`/api/admin/records?limit=${limit}`); }
  deleteRecord(id: string): Promise<Record<string, unknown>> { return this.request(`/api/admin/records/${encodeURIComponent(id)}`, { method: "DELETE" }); }
  creditTest(execute: boolean): Promise<Record<string, unknown>> { return this.request("/api/admin/credit-test", { method: "POST", body: JSON.stringify({ execute }) }); }
  serviceStatus(): Promise<Record<string, unknown>> { return this.request("/api/status"); }
  scores(): Promise<Record<string, unknown>> { return this.request("/api/scores"); }
  upstreamSchedulingV2Scopes(): Promise<Record<string, unknown>> {
    return this.request("/api/v2/upstream-scheduling/scopes");
  }
  upstreamSchedulingV2Snapshot(scope?: string | null, refresh = false): Promise<Record<string, unknown>> {
    const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    // Ordinary reads use the persisted read model and let the API refresh stale data
    // in the background. Explicit --refresh is reserved for an operator-requested
    // bounded refresh so the management API remains below its latency target.
    return this.request(`/api/v2/upstream-scheduling/snapshot${query}`, {
      headers: refresh ? { "x-api2business-refresh": "1", "cache-control": "no-cache" } : { "cache-control": "no-cache" },
    }, refresh ? 120000 : 30000);
  }
  upstreamSchedulingV2Plan(scope?: string | null): Promise<Record<string, unknown>> {
    const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    return this.request(`/api/v2/upstream-scheduling/plan${query}`, {}, 60000);
  }
  upstreamSchedulingV2PriorityRun(operationId: string, scope: string, recentCallLimit: number): Promise<Record<string, unknown>> {
    return this.request("/api/internal/execute-worker-operation", {
      method: "POST",
      body: JSON.stringify({
        operationId,
        command: { kind: "priority.automation.v2.run", scope, recentCallLimit },
      }),
    }, 120000);
  }
  upstreamSchedulingV2ModelSyncPlan(scope?: string | null, accountIds: number[] = []): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (scope) query.set("scope", scope);
    if (accountIds.length) query.set("accountIds", accountIds.join(","));
    return this.request(`/api/v2/upstream-scheduling/model-sync/plan?${query}`, {}, 60000);
  }
  upstreamSchedulingV2ModelSyncRun(scope?: string | null, accountIds: number[] = []): Promise<Record<string, unknown>> {
    const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    return this.request(`/api/v2/upstream-scheduling/model-sync/run${query}`, {
      method: "POST", body: JSON.stringify({ accountIds }),
    }, 120000);
  }
  upstreamSchedulingV2ModelSyncHistory(scope?: string | null, page = 1): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ page: String(page) });
    if (scope) query.set("scope", scope);
    return this.request(`/api/v2/upstream-scheduling/model-sync?${query}`);
  }
  poolQuality(platform = "codex"): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ platform });
    return this.request(`/api/upstreams/pool-quality?${query}`, {}, 60000);
  }
  rankScores(recentCallLimit: number, accountSelector: string | null, groupSelector: string | null): Promise<Record<string, unknown>> {
    return this.request("/api/scores/rank", {
      method: "POST",
      body: JSON.stringify({ recentCallLimit, accountSelector, groupSelector }),
    }, 60000);
  }
  idleProbePlan(accountIds: number[], scope?: string | null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (accountIds.length > 0) query.set("accountIds", accountIds.join(","));
    if (scope) query.set("scope", scope);
    return this.request(`/api/operations/idle-probe${query.toString() ? `?${query}` : ""}`);
  }
  idleProbeHistory(page: number, scope?: string | null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ page: String(page) });
    if (scope) query.set("scope", scope);
    return this.request(`/api/operations/idle-probe/history?${query}`);
  }
  idleProbeCoverage(windowMinutes: number, scope?: string | null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ windowMinutes: String(windowMinutes) });
    if (scope) query.set("scope", scope);
    return this.request(`/api/operations/idle-probe/coverage?${query}`);
  }
  idleProbeRun(accountIds: number[], rounds: number, scope?: string | null): Promise<Record<string, unknown>> {
    return this.request("/api/operations/idle-probe", {
      method: "POST",
      body: JSON.stringify({ accountIds, rounds, ...(scope ? { scope } : {}) }),
    });
  }
  idleProbeReconcile(accountIds: number[], scope?: string | null): Promise<Record<string, unknown>> {
    return this.request("/api/operations/idle-probe/reconcile", {
      method: "POST",
      body: JSON.stringify({ accountIds, ...(scope ? { scope } : {}) }),
    });
  }
  ranking(): Promise<Record<string, unknown>> { return this.request("/api/ranking"); }
  lottery(): Promise<Record<string, unknown>> { return this.request("/api/lottery"); }
  workflowSubmit(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/admin/workflows", { method: "POST", body: JSON.stringify({ command }) });
  }
  workflowStatus(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/admin/workflows/${encodeURIComponent(id)}`);
  }
  upstreams(page: number, search: string | null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ page: String(page) });
    if (search) query.set("search", search);
    return this.request(`/api/upstreams?${query}`);
  }
  upstreamCreate(input: Record<string, unknown>, operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams", {
      method: "POST",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ ...input, operationId }),
    }, 30000);
  }
  upstreamUpdate(id: number, input: Record<string, unknown>, operationId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/${id}`, {
      method: "PATCH",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ ...input, operationId }),
    }, 30000);
  }
  upstreamScopeCapacity(scope: string, capacity: number): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/capacity", {
      method: "POST",
      body: JSON.stringify({ scope, capacity }),
    }, 120000);
  }
  upstreamRecharge(id: number, amountCny: number, operationId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/${id}/recharge`, {
      method: "POST",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ amountCny, operationId }),
    }, 30000);
  }
  upstreamRecover(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/recover", { method: "POST", headers: { "Idempotency-Key": operationId }, body: JSON.stringify({ accountIds, operationId }) }, 30000);
  }
  upstreamPause(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/pause", { method: "POST", headers: { "Idempotency-Key": operationId }, body: JSON.stringify({ accountIds, operationId }) }, 30000);
  }
  upstreamJob(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/jobs/${encodeURIComponent(id)}`);
  }
  upstreamBenchmarks(accountIds: number[] = []): Promise<Record<string, unknown>> {
    const query = accountIds.length ? `?accountIds=${encodeURIComponent(accountIds.join(","))}` : "";
    return this.request(`/api/upstreams/benchmarks${query}`);
  }
  upstreamBenchmark(id: number, model: string): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/${id}/benchmark`, { method: "POST", body: JSON.stringify({ model }) });
  }

  upstreamBenchmarkDetail(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/benchmarks/${encodeURIComponent(id)}`);
  }

  upstreamBenchmarkHistory(id: number, limit = 20): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/${id}/benchmarks?limit=${limit}`);
  }
  upstreamUsage(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/usage", {
      method: "POST",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ accountIds, operationId }),
    }, 30000);
  }
  upstreamModelsSync(accountIds: number[]): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/models-sync", {
      method: "POST", body: JSON.stringify({ accountIds }),
    }, 120000);
  }
  upstreamModelAlias(input: { accountId: number; model: string; target: string }): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/model-alias", {
      method: "POST", body: JSON.stringify(input),
    }, 120000);
  }
  upstreamUsageCache(results: Array<Record<string, unknown>>, apiAmountUsdTotal: number | null = null, recordSample = false): Promise<Record<string, unknown>> {
    return this.request("/api/internal/upstream-usage-cache", {
      method: "POST",
      body: JSON.stringify({ results, apiAmountUsdTotal, recordSample }),
    });
  }
  upstreamUsageCacheRead(accountIds: number[]): Promise<Record<string, unknown>> {
    const query = accountIds.length ? `?accountIds=${encodeURIComponent(accountIds.join(","))}` : "";
    return this.request(`/api/upstreams/usage-cache${query}`);
  }
  quotaMonitorSnapshot(): Promise<Record<string, unknown>> { return this.request("/api/upstreams/quota-monitor-snapshot", {}, 60000); }
  quotaMonitorSample(): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/quota-monitor/sample", { method: "POST" }, 30000);
  }
  quotaMonitorUsage(accountIds: number[]): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/quota-monitor-usage?accountIds=${accountIds.join(",")}`, {}, 60000);
  }
  walletFlow(days: number, details: boolean): Promise<Record<string, unknown>> {
    return this.request(`/api/upstreams/wallet-flow?days=${days}&details=${details}`);
  }
  upstreamQuotaSummary(): Promise<Record<string, unknown>> { return this.request("/api/upstreams/quota-summary"); }
  upstreamRechargeCandidates(): Promise<Record<string, unknown>> { return this.request("/api/upstreams/recharge-candidates?all=true"); }
  oauthRuntimeSummary(profile: "codex" | "grok"): Promise<Record<string, unknown>> {
    return this.request(`/api/oauth/runtime-summary?profile=${profile}`);
  }
  upstreamUsageCacheRestore(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/usage-cache/restore", {
      method: "POST", body: JSON.stringify(input),
    });
  }
  upstreamTemplate(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/template", {
      method: "POST",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ accountIds, operationId }),
    }, 30000);
  }
  async upstreamTemplateCheck(accountIds: number[]): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds)].sort((left, right) => left - right);
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error("upstream template check requires positive account IDs");
    const query = await this.sub2ApiRead<Record<string, unknown>>({
      key: `upstream-template-check:${ids.length ? ids.join(",") : "all"}`,
      kind: "upstream-template-check",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `SELECT a.id, LOWER(a.platform) AS platform,
          a.credentials->>'base_url' AS base_url,
          COALESCE((a.credentials->>'pool_mode')::boolean, false) AS pool_mode,
          COALESCE((a.credentials->>'temp_unschedulable_enabled')::boolean, false) AS temp_enabled,
          COALESCE(a.credentials->'temp_unschedulable_rules', jsonb_build_array()) AS temp_rules
        FROM accounts a
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND LOWER(a.platform) IN ('openai', 'anthropic', 'grok', 'deepseek', 'opencode_go', 'command_code', 'gemini')
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND ($1::text = '' OR a.id = ANY(string_to_array($1::text, $2::text)::bigint[]))
        ORDER BY a.id`,
      parameters: [ids.join(","), ","],
    });
    const skipped: Array<{ accountId: number; platform: string; reason: string }> = [];
    const verified: number[] = [];
    const misaligned: Array<Record<string, unknown>> = [];
    const management = this.config.operations.upstreamManagement;
    for (const row of query.rows) {
      const accountId = Number(row.id);
      const platform = String(row.platform ?? "").toLowerCase();
      const rules = (management.failoverRulesByPlatform as Record<string, Parameters<typeof apiKeyTemplatePolicy>[3]>)[platform] ?? [];
      if (rules.length === 0) {
        skipped.push({ accountId, platform, reason: "platform-has-no-failover-template" });
        continue;
      }
      const expected = apiKeyTemplatePolicy(management.convertedApiKeyPolicy, platform, row.base_url, rules);
      let actualRules: unknown = row.temp_rules;
      if (typeof actualRules === "string") {
        try { actualRules = JSON.parse(actualRules); }
        catch {
          misaligned.push({ accountId, platform, rulesAligned: false, reason: "invalid-template-json" });
          continue;
        }
      }
      actualRules ??= [];
      const rulesAligned = canonicalJson(actualRules) === canonicalJson(expected.rules);
      const declaredRulesAligned = Array.isArray(actualRules)
        && canonicalJson(actualRules.map(declaredTemplateRule)) === canonicalJson(expected.rules);
      const ruleMetadata = Array.isArray(actualRules)
        ? actualRules.map(templateMetadata).filter((row) => Object.keys(row).length > 0)
        : [];
      const poolAligned = expected.poolMode === undefined || Boolean(row.pool_mode) === expected.poolMode;
      const tempAligned = Boolean(row.temp_enabled) === expected.tempUnschedulableEnabled;
      if (declaredRulesAligned && poolAligned && tempAligned) {
        verified.push(accountId);
      } else {
        const ruleDifference = Array.isArray(actualRules)
          ? firstRuleDifference(actualRules.map(declaredTemplateRule), expected.rules)
          : null;
        misaligned.push({
          accountId,
          platform,
          converted: expected.converted,
          poolMode: row.pool_mode,
          expectedPoolMode: expected.poolMode,
          tempEnabled: row.temp_enabled,
          expectedTempEnabled: expected.tempUnschedulableEnabled,
          ruleCount: Array.isArray(actualRules) ? actualRules.length : null,
          expectedRuleCount: expected.rules.length,
          rulesAligned: declaredRulesAligned,
          ...(rulesAligned !== declaredRulesAligned ? { exactRulesAligned: rulesAligned } : {}),
          ...(ruleDifference ? { ruleDifference } : {}),
          ...(ruleMetadata.length > 0 ? { nonTemplateRuleMetadata: ruleMetadata } : {}),
        });
      }
    }
    return {
      ok: misaligned.length === 0,
      mutation: false,
      operation: "template-check",
      requestedAccountIds: ids,
      targetCount: query.rows.length,
      verifiedCount: verified.length,
      misalignedCount: misaligned.length,
      skippedCount: skipped.length,
      verified,
      misaligned,
      skipped,
      queueDurationMs: query.queueDurationMs,
      queryDurationMs: query.queryDurationMs,
      valuesRedacted: true,
    };
  }
  upstreamInitialize(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/initialize", {
      method: "POST", headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ accountIds, operationId }),
    }, 30000);
  }
  upstreamIsolation(accountIds: number[], operationId: string): Promise<Record<string, unknown>> {
    return this.request("/api/upstreams/isolation", {
      method: "POST",
      headers: { "Idempotency-Key": operationId },
      body: JSON.stringify({ accountIds, operationId }),
    }, 30000);
  }
  priorityHistory(accountId?: number | null): Promise<Record<string, unknown>> {
    const query = accountId == null ? "" : `?account=${accountId}`;
    return this.request(`/api/operations/priority-history${query}`);
  }
  accountImport(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/account-import/jobs", { method: "POST", body: JSON.stringify(input) }, 30000);
  }
  accountImportStatus(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/account-import/jobs/${encodeURIComponent(id)}`);
  }
  bugTeamPurchaseOptions(): Promise<Record<string, unknown>> {
    return this.request("/api/bugteam/purchase/options");
  }
  bugTeamCostSummary(): Promise<Record<string, unknown>> {
    return this.request("/api/bugteam/cost-monitor?hours=6");
  }
  bugTeamCostSample(): Promise<Record<string, unknown>> {
    return this.request("/api/bugteam/cost-monitor/sample", { method: "POST" });
  }
  bugTeamPurchaseImport(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/bugteam/purchase/jobs", {
      method: "POST", body: JSON.stringify(input),
    }, 30000);
  }
  bugTeamPurchaseImportStatus(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/bugteam/purchase/jobs/${encodeURIComponent(id)}`);
  }
  accountImportWorkerJob(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/account-import-jobs/${encodeURIComponent(id)}`);
  }
  updateAccountImportWorkerJob(id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/account-import-jobs/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify(patch),
    });
  }
  bugTeamPurchaseWorkerJob(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/bugteam-purchase-jobs/${encodeURIComponent(id)}`);
  }
  updateBugTeamPurchaseWorkerJob(id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/bugteam-purchase-jobs/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify(patch),
    });
  }
  accountLifecycleDetect(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/account-lifecycle/jobs", { method: "POST", body: JSON.stringify(input) }, 30000);
  }
  accountLifecycleStatus(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/account-lifecycle/jobs/${encodeURIComponent(id)}`);
  }
  accountLifecycleWorkerJob(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/account-lifecycle-jobs/${encodeURIComponent(id)}`);
  }
  updateAccountLifecycleWorkerJob(id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/account-lifecycle-jobs/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify(patch),
    });
  }
  accountLifecycleSettle(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/account-lifecycle/jobs/${encodeURIComponent(id)}/settle`, { method: "POST", body: "{}" }, 30000);
  }
  inspectAccounts(accountIds: number[]): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/inspect", {
      method: "POST", body: JSON.stringify({ accountIds }),
    }, 60000);
  }
  disableLunaForAccounts(accountIds: number[], confirm: boolean): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/disable-luna", {
      method: "POST", body: JSON.stringify({ accountIds, confirm }),
    }, 60000);
  }
  deleteAccounts(accountIds: number[], confirm: boolean): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/delete", {
      method: "POST", body: JSON.stringify({ accountIds, confirm }),
    }, 60000);
  }
  accountBatchEconomics(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/economics", {
      method: "POST",
      body: JSON.stringify(input),
    }, 60000);
  }
  accountImportEconomics(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/import-economics", {
      method: "POST",
      body: JSON.stringify(input),
    }, 60000);
  }
  oauthPoolEconomics(profile: "codex" | "grok" = "codex"): Promise<Record<string, unknown>> {
    return this.request("/api/admin/accounts/oauth-economics", {
      method: "POST",
      body: JSON.stringify({ profile }),
    }, 60000);
  }
  alipayRevenue(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/admin/payments/alipay-revenue", {
      method: "POST",
      body: JSON.stringify(input),
    }, 60000);
  }
  addCash(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/api/operations/cash", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
  userBalanceLiability(): Promise<Record<string, unknown>> {
    return this.request("/api/admin/users/balance-liability", {}, 60000);
  }
  dailyProfitFacts(day: string): Promise<Record<string, unknown>> {
    return this.request("/api/admin/profit/daily-facts", {
      method: "POST",
      body: JSON.stringify({ day }),
    }, 60000);
  }
  dailyProfit(day: string): Promise<Record<string, unknown>> {
    return this.request("/api/admin/profit/daily", {
      method: "POST",
      body: JSON.stringify({ day }),
    }, 60000);
  }
  ledger(period?: string, page = 1): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ page: String(page) });
    if (period) query.set("period", period);
    return this.request(`/api/operations/ledger?${query.toString()}`, {}, 60000);
  }
  webPerformance(start?: string | null, end?: string | null, cpu = false): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (start) query.set("start",start);
    if (end) query.set("end",end);
    if (cpu) query.set("profile", "cpu");
    return this.request("/api/observability/web-performance" + (query.size ? "?" + query : ""), {}, cpu ? 90000 : 60000);
  }
  observationReport(start?: string | null, end?: string | null): Promise<Record<string, unknown>> {
    const query=new URLSearchParams();
    if (start) query.set("start",start);
    if (end) query.set("end",end);
    return this.request(`/api/observability/report?${query}`,{},60000);
  }
  observationConsumptionStalls(start?: string | null,end?: string | null): Promise<Record<string,unknown>> {
    const query=new URLSearchParams();
    if (start) query.set("start",start);
    if (end) query.set("end",end);
    return this.request(`/api/observability/consumption-stalls?${query}`,{},60000);
  }
  observationCosts(start?: string | null,end?: string | null): Promise<Record<string,unknown>> {
    const query=new URLSearchParams();
    if (start) query.set("start",start);
    if (end) query.set("end",end);
    return this.request(`/api/observability/costs?${query}`,{},60000);
  }
  observationProbeCosts(days = 7,end?: string | null): Promise<Record<string,unknown>> {
    const query=new URLSearchParams({days:String(days)});
    if (end) query.set("end",end);
    return this.request(`/api/observability/probe-costs?${query}`,{},60000);
  }
  observationGet(id: string): Promise<Record<string, unknown>> {
    return this.request(`/api/observability/reports/${encodeURIComponent(id)}`);
  }
  readStatus(): Promise<Record<string, unknown>> {
    return this.request("/api/admin/read-status");
  }
  schedulingRuntime(group: string, platform: string): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ group, platform });
    return this.request(`/api/admin/scheduling-runtime?${query}`);
  }
  errorAggregate(
    limit: number,
    top: number,
    account: string | null,
    group: string | null,
    model: string | null,
    start: string | null = null,
    end: string | null = null,
  ): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({
      limit: String(limit),
      top: String(top),
    });
    if (account) query.set("account", account);
    if (group) query.set("group", group);
    if (model) query.set("model", model);
    if (start) query.set("start", start);
    if (end) query.set("end", end);
    return this.request(`/api/admin/errors/aggregate?${query}`, {}, 60000);
  }
  errorDiagnose(
    limit: number,
    top: number,
    account: string | null,
    group: string | null,
    model: string | null,
    failoverRequestIds: string[] | null = null,
    start: string | null = null,
    end: string | null = null,
  ): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ limit: String(limit), top: String(top) });
    if (account) query.set("account", account);
    if (group) query.set("group", group);
    if (model) query.set("model", model);
    if (failoverRequestIds !== null) query.set("failoverRequestIds", failoverRequestIds.join(","));
    if (start) query.set("start", start);
    if (end) query.set("end", end);
    return this.request(`/api/admin/errors/diagnose?${query}`, {}, 60000);
  }
  errorList(limit: number, start: string | null = null, end: string | null = null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (start) query.set("start", start);
    if (end) query.set("end", end);
    return this.request(`/api/admin/errors?${query}`, {}, 60000);
  }
  errorRequest(requestId: string): Promise<Record<string, unknown>> {
    return this.request(
      `/api/admin/errors/${encodeURIComponent(requestId)}`,
      {},
      60000,
    );
  }
  externalCutoffMatches(limit: number): Promise<Record<string, unknown>> {
    return this.request(`/api/admin/external-cutoff/matches?limit=${limit}`, {}, 60000);
  }
  cooldownDiagnosis(limit: number, since: string, until: string, account: string | null, model: string | null): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ limit: String(limit), since, until });
    if (account) query.set("account", account);
    if (model) query.set("model", model);
    return this.request(`/api/admin/errors/cooldowns?${query}`, {}, 60000);
  }
  userImpact(
    start: string,
    end: string,
    affectedOnly: boolean,
  ): Promise<Record<string, unknown>> {
    return this.request("/api/admin/users/impact", {
      method: "POST",
      body: JSON.stringify({ start, end, affectedOnly }),
    }, 60000);
  }
  async executeOperation(operation: OperationRequest): Promise<unknown> {
    const response = await this.request<Record<string, unknown>>(
      "/api/internal/execute-operation",
      { method: "POST", body: JSON.stringify(operation) },
      60000,
    );
    if (response.operationId !== operation.operationId) {
      throw new Error("Api2Business internal operation response identity mismatch");
    }
    return response.result;
  }
  sub2ApiRead<Row extends Record<string, unknown>>(
    request: Sub2ApiReadRequest,
  ): Promise<Sub2ApiReadResult<Row>> {
    return this.request("/api/internal/sub2api-read", {
      method: "POST",
      body: JSON.stringify(request),
    }, this.config.sub2api.scoreDatabase.queueTimeoutMs + this.config.sub2api.scoreDatabase.statementTimeoutMs + 10000);
  }
  upstreamOperation(operationId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/upstream-operations/${encodeURIComponent(operationId)}`);
  }
  completeUpstreamOperation(operationId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/internal/upstream-operations/${encodeURIComponent(operationId)}/complete`, {
      method: "POST",
      body: "{}",
    });
  }
}
