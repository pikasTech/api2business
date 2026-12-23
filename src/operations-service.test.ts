import { writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { loadConfig, type AppConfig } from "./config";
import { accountPriorityTransition, applyPlanTypeRefunds, filterAutomaticPriorityPlan, latestSuccessfulUsageByWallet, normalizeUpstreamWallet, OperationsService, upstreamBalanceRateByWallet } from "./operations-service";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { Sub2ApiRuntimeService } from "./sub2api-runtime-service";

const unusedReads = {} as Sub2ApiReadClient;

test("priority history preserves interrupted partial-write uncertainty and verified counts", async () => {
  const store = { async priorityHistory() { return [
    { id: "interrupted", status: "failed", priorities: { "41": 279 },
      result: { changes: [{ accountId: 41, profile: "codex" }] },
      apply_result: { writeMode: "interrupted-execution", verification: "unknown-partial-write",
        reason: "previous-execution-ended-before-completion" } },
    { id: "applied", status: "applied", priorities: { "41": 279 }, result: {},
      apply_result: { writeMode: "backend-api-paced", verification: "native-api-read-broker",
        completedChangedCount: 1, verifiedCount: 1 } },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({ operations: { auditLimit: 10 } } as AppConfig, store, unusedReads);
  const result = await service.priorityHistory();
  expect(result.records[0]).toMatchObject({ status: "failed", profile_statuses: { codex: "failed" },
    verification: "unknown-partial-write", verified_count: null, completed_changed_count: null,
    failure_reason: "previous-execution-ended-before-completion" });
  expect(result.records[1]).toMatchObject({ status: "applied", verified_count: 1,
    completed_changed_count: 1, verification: "native-api-read-broker" });
});

test("priority history account filter returns one transition and hides other accounts", async () => {
  const store = { async priorityHistory() { return [
    { id: "round-1", status: "applied", created_at: "2026-10-21T08:42:00.000Z",
      priorities: { "1534": 100, "41": 200 },
      result: { changes: [
        { accountId: 1534, profile: "codex", beforePriority: 132, desiredPriority: 100, change: -32, priorityMode: "dynamic", score: 80.1, failureRate: 0.02, candyPromotion:{passed:3, required:3} },
        { account_id: 41, profile: "codex", before_priority: 200, desired_priority: 210, change: 10 },
      ] },
      apply_result: { writeMode: "backend-api-paced", verification: "native-api-read-broker", completedChangedCount: 2, verifiedCount: 2 } },
    { id: "round-2", status: "applied", created_at: "2026-10-21T13:53:00.000Z",
      priorities: { "41": 210 },
      result: { changes: [{ accountId: 41, profile: "codex", beforePriority: 200, desiredPriority: 210 }] },
      apply_result: {} },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({ operations: { auditLimit: 10 } } as AppConfig, store, unusedReads);
  expect(accountPriorityTransition([{ account_id: "1534", before_priority: "237", desired_priority: 237, change: "noop" }], 1534))
    .toMatchObject({ before_priority: 237, desired_priority: 237, change: "noop" });
  expect(accountPriorityTransition([], 1534)).toBeNull();
  const filtered = await service.priorityHistory(1534);
  expect(filtered.account_id).toBe(1534);
  expect(filtered.transitions).toEqual([{
    created_at: "2026-10-21T08:42:00.000Z",
    status: "applied",
    profile: "codex",
    before_priority: 132,
    desired_priority: 100,
    change: -32,
    priority_mode: "dynamic",
    candy_promotion: {passed:3,required:3},
    score: 80.1,
    failure_rate: 0.02,
  }]);
  const serialized = JSON.stringify(filtered);
  expect(serialized).not.toContain("priorities");
  expect(serialized).not.toContain("\"41\"");
  expect(serialized).not.toContain("request_body");
  const summary = await service.priorityHistory();
  expect(summary).not.toHaveProperty("account_id");
  expect(summary).not.toHaveProperty("transitions");
  expect(summary.records).toHaveLength(2);
  expect(summary.records[0]).not.toHaveProperty("priorities");
  expect(summary.records[0]).not.toHaveProperty("account_change");
});

test("priority history exposes blocked score queries, duration and recovery action", async () => {
  const store = { async priorityHistory() { return [
    { id: "slow-round", status: "failed", created_by: "v2-scheduler:codex",
      priorities: {},
      result: {
        queryDurationMs: 14731.6,
        collectedAt: new Date(Date.now() - 5 * 3600_000).toISOString(),
        automationSafety: { blockedReasons: ["score-query-slow-or-unknown"] },
      },
      apply_result: { writeMode: "cycle-skipped", reason: "score-query-slow-or-unknown" } },
    { id: "error-round", status: "failed", created_by: "v2-scheduler:claude",
      priorities: {},
      result: { scoreError: "sub2api_read_query_timeout: query scores.rank exceeded 15000ms" },
      apply_result: { writeMode: "score-query-failed", reason: "score-query-failed" } },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({ operations: { auditLimit: 10 } } as AppConfig, store, unusedReads);
  const result = await service.priorityHistory();
  expect(result.records[0]).toMatchObject({
    automation_blocked_reasons: ["score-query-slow-or-unknown"],
    score_query_duration_ms: 14731.6,
    recovery_action: "inspect-score-query-and-probe-volume",
  });
  expect(Number(result.records[0]?.score_snapshot_age_seconds)).toBeGreaterThan(4 * 3600);
  expect(result.records[1]).toMatchObject({
    score_error: "sub2api_read_query_timeout: query scores.rank exceeded 15000ms",
    recovery_action: "inspect-score-refresh-error",
  });
});

test("priority history labels a deepseek-only automatic round as deepseek", async () => {
  const store = { async priorityHistory() { return [
    { id: "ds-round", status: "applied", created_by: "v2-scheduler:deepseek",
      priorities: {},
      result: { profiles: { deepseek: { changedCount: 2 } }, changes: [
        { accountId: 1536, profile: "deepseek", change: "update" },
      ] },
      apply_result: { writeMode: "backend-api-paced", verification: "native-api-read-broker", completedChangedCount: 1, verifiedCount: 1 } },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({ operations: { auditLimit: 10 } } as AppConfig, store, unusedReads);
  const result = await service.priorityHistory();
  expect(result.records[0]).toMatchObject({
    profile: "deepseek",
    profiles: ["deepseek"],
    created_by: "v2-scheduler:deepseek",
    profile_statuses: { deepseek: "applied" },
  });
});

test("priority history keeps an opencode automatic round in its own profile", async () => {
  const store = { async priorityHistory() { return [
    { id: "oc-round", status: "applied", created_by: "v2-scheduler:opencode",
      priorities: {},
      result: { profiles: {}, changes: [] },
      apply_result: { writeMode: "no-change", verification: "native-api-read-broker", completedChangedCount: 0, verifiedCount: 0 } },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({ operations: { auditLimit: 10 } } as AppConfig, store, unusedReads);
  const result = await service.priorityHistory();
  expect(result.records[0]).toMatchObject({
    profile: "opencode",
    profiles: ["opencode"],
    created_by: "v2-scheduler:opencode",
    profile_statuses: { opencode: "applied" },
  });
});

test("priority history keeps a configured custom scope without relabeling it as codex", async () => {
  const store = { async priorityHistory() { return [
    { id: "free-round", status: "applied", created_by: "v2-scheduler:opencode-free",
      priorities: {},
      result: { profiles: {}, changes: [] },
      apply_result: { writeMode: "no-change", verification: "native-api-read-broker", completedChangedCount: 0, verifiedCount: 0 } },
  ]; } } as unknown as OperationsStore;
  const service = new OperationsService({
    operations: {
      auditLimit: 10,
      upstreamSchedulingV2: { scopes: { "opencode-free": {} } },
    },
  } as unknown as AppConfig, store, unusedReads);
  const result = await service.priorityHistory();
  expect(result.records[0]).toMatchObject({
    profile: "opencode-free",
    profiles: ["opencode-free"],
    created_by: "v2-scheduler:opencode-free",
    profile_statuses: { "opencode-free": "applied" },
  });
});

test("selects the latest successful USD snapshot by normalized upstream wallet", () => {
  expect(normalizeUpstreamWallet("https://wallet.example.com/v1/")).toBe("https://wallet.example.com");
  expect(normalizeUpstreamWallet("https://billing.example.com plus 0.05")).toBe("https://billing.example.com");
  const selected = latestSuccessfulUsageByWallet([
    { account_id: 49, queried_at: "2026-08-01T10:00:00Z", result: { ok: false, baseUrl: "https://wallet.example.com/v1" },
      last_success_at: "2026-08-01T09:30:00Z", last_success_result: { ok: true, baseUrl: "https://wallet.example.com/v1", quota: { unit: "USD", remaining: 13.95879651 } } },
    { account_id: 50, queried_at: "2026-08-01T09:00:00Z", result: { ok: true, baseUrl: "https://wallet.example.com", quota: { unit: "USD", remaining: 13.95879651 } } },
    { account_id: 51, queried_at: "2026-08-01T08:00:00Z", result: { ok: true, baseUrl: "https://wallet.example.com/v1/", quota: { unit: "USD", remaining: 12 } } },
    { account_id: 52, queried_at: "2026-08-01T11:00:00Z", result: { ok: true, baseUrl: "https://unknown.example", quota: { unit: "USD", remaining: null } } },
  ]);
  expect(selected.get("https://wallet.example.com")).toMatchObject({ quota: { remaining: 13.95879651 } });
  expect(selected.has("https://unknown.example")).toBe(false);
});

test("uses a wallet-specific upstream balance conversion rate", () => {
  const overrides = { "https://billing.example.com/v1": 0.1 };
  expect(upstreamBalanceRateByWallet("https://billing.example.com", 1, overrides)).toBe(0.1);
  expect(upstreamBalanceRateByWallet("https://other.example", 1, overrides)).toBe(1);
});

test("quota monitor excludes configured wallets before persisting derived samples", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const ledgerPath = "/tmp/a2b-quota-filter-ledger.yaml";
  writeFileSync(ledgerPath, "profit:\n  upstreamBalanceCnyPerApiUsd: 1\n");
  config.operations.ledgerYamlPath = ledgerPath;
  config.operations.upstreamManagement.quotaMonitor.excludedWalletKeys = ["https://sub.api2business.com"];
  let persisted: { results: Array<Record<string, unknown>>; samples: Array<Record<string, unknown>>; total: number | null } | null = null;
  const store = {
    async getUpstreamUsageCache() { return []; },
    async setUpstreamUsageCache(results: Array<Record<string, unknown>>, samples: Array<Record<string, unknown>>, total: number | null) {
      persisted = { results, samples, total };
    },
  } as unknown as OperationsStore;
  const service = new OperationsService(config, store, unusedReads);
  await service.setUpstreamUsageCache([
    { accountId: 1, baseUrl: "https://sub.api2business.com/v1", walletKey: "https://sub.api2business.com", ok: true, status: "active", schedulable: true, provider: "deepseek", quota: { unit: "USD", remaining: 100 }, apiAmountUsdTotal: 23 },
    { accountId: 2, baseUrl: "https://other.example", walletKey: "https://other.example", ok: true, status: "active", schedulable: true, provider: "deepseek", quota: { unit: "USD", remaining: 7 }, apiAmountUsdTotal: 7 },
  ], 30, true);
  expect(persisted).not.toBeNull();
  const saved = persisted!;
  expect(saved.results).toHaveLength(2);
  expect(saved.samples).toHaveLength(1);
  expect(saved.samples[0]).toMatchObject({ walletKey: "https://other.example", walletApiAmountUsdTotal: 7 });
  expect(JSON.stringify(saved.samples)).not.toContain("sub.api2business.com");
  expect(saved.total).toBe(7);
});

test("quota summary reports a snapshot persistence warning instead of hiding it", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const store = {
    async getSnapshot() { return null; },
    async getUpstreamQuotaSamples() { return []; },
    async completeSnapshot() { throw new Error("snapshot write unavailable"); },
  } as unknown as OperationsStore;
  const service = new OperationsService(config, store, unusedReads);
  const result = await service.upstreamQuotaSummary();
  expect(result.cache).toMatchObject({ state: "refreshed", persisted: false, persistWarning: "snapshot write unavailable" });
});

test("wallet assets order actual balance observations before cache timestamps", () => {
  const results = [1, 2].map(accountId => ({ account_id: accountId,
    last_success_at: `2026-10-16T01:0${accountId}:00.000Z`,
    last_success_result: { ok: true, baseUrl: "https://wallet.example", queriedAt: "2026-10-16T01:00:00.000Z",
      walletBalance: { observedAt: `2026-10-16T00:0${3-accountId}:00.000Z`, sourceAccountId: accountId },
      quota: { unit: "USD", remaining: accountId === 1 ? 0 : 10 } } }));
  expect(latestSuccessfulUsageByWallet(results).get("https://wallet.example")).toMatchObject({ quota: { remaining: 0 } });
});

test("restores one operator-confirmed historical successful wallet snapshot", async () => {
  const restored: Array<Record<string, unknown>> = [];
  const store = {
    async restoreUpstreamUsageSuccess(accountId: number, result: Record<string, unknown>) {
      restored.push({ accountId, result });
    },
  } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const result = await service.restoreUpstreamUsageSuccess({
    accountId: 49,
    baseUrl: "https://wallet.example.com/v1",
    remainingUsd: 13.95879651,
    observedAt: "2026-10-04T16:24:14.958Z",
    confirm: true,
  });
  expect(result).toMatchObject({ mutation: true, accountId: 49, baseUrl: "https://wallet.example.com", remainingUsd: 13.95879651 });
  expect(restored[0]).toMatchObject({ accountId: 49, result: { ok: true, provider: "operator-confirmed-history" } });
  expect(restored[0]).toMatchObject({ result: { queriedAt: "2026-10-04T16:24:14.958Z",
    walletBalance: { observedAt: "2026-10-04T16:24:14.958Z", sourceAccountId: 49 } } });
  await service.restoreUpstreamUsageSuccess({ accountId: 49, baseUrl: "https://wallet.example.com", remainingUsd: -0.00203599, observedAt: "2026-10-04T16:24:14.958Z", confirm: true });
  expect(restored[1]).toMatchObject({ result: { ok: true, quota: { remaining: -0.00203599 } } });
  await expect(service.restoreUpstreamUsageSuccess({ accountId: 49, baseUrl: "https://wallet.example.com", remainingUsd: null, confirm: true })).rejects.toThrow("有限 USD");
  await expect(service.restoreUpstreamUsageSuccess({ accountId: 49, baseUrl: "https://wallet.example.com", remainingUsd: 1, confirm: true })).rejects.toThrow("原观测时间");
});

test("plan type refunds make group weighted cost equal the net total", () => {
  const groups = applyPlanTypeRefunds([
    { planType: "k12", acquisitionCostCny: 148.6, apiAmountUsd: 520.6944195 },
    { planType: "plus", acquisitionCostCny: 102.8, apiAmountUsd: 601.3187743 },
  ], [
    { planType: "k12", amountCny: 33 },
    { planType: "k12", amountCny: 27 },
  ]);
  expect(groups[0]).toMatchObject({
    grossAcquisitionCostCny: 148.6,
    procurementRefundCny: 60,
    netAcquisitionCostCny: 88.6,
  });
  expect(groups[1]).toMatchObject({
    grossAcquisitionCostCny: 102.8,
    procurementRefundCny: 0,
    netAcquisitionCostCny: 102.8,
  });
  const output = groups.reduce((sum, group) => sum + Number(group.apiAmountUsd), 0);
  const weighted = groups.reduce((sum, group) => sum + Number(group.apiAmountUsd) * Number(group.cnyPerApiUsd), 0) / output;
  expect(weighted).toBeCloseTo(191.4 / output, 12);
});

const automationSafety = {
  maximumScoreQueryDurationMs: 3000,
};

test("automatic priority plans follow per-scope feature switches", () => {
  const plan = {
    priorities: { "1": 101, "2": 102, "3": 103 },
    changedCount: 3,
    profiles: {
      codex: { changedCount: 1 },
      claude: { changedCount: 1 },
    },
    changes: [
      { accountId: 1, profile: "codex", change: "update", desiredPriority: 101 },
      { accountId: 2, profile: "claude", change: "update", desiredPriority: 102 },
    ],
  };
  const config = {
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          codex: { enabled: true, features: { priorityAutomation: true } },
          claude: { enabled: false, features: { priorityAutomation: true } },
        },
      },
    },
  } as unknown as AppConfig;

  expect(filterAutomaticPriorityPlan(plan, config)).toMatchObject({
    priorities: { "1": 101 },
    changedCount: 1,
    changes: [{ accountId: 1, profile: "codex" }],
    profiles: { codex: { changedCount: 1 } },
  });
});

test("V2 automatic priority plans persist only the requested scope", async () => {
  const created: Array<Record<string, unknown>> = [];
  const store = {
    async withPriorityOptimizationQueue<T>(operation: (lease: Record<string, unknown>) => Promise<T>) {
      return await operation({ queueName: "priority-optimization-global", queuedAt: "queued", acquiredAt: "acquired", waitMs: 0 });
    },
    async createPlan(input: Record<string, unknown>) {
      created.push(input);
      return { id: "v2-plan", expiresAt: "2026-10-03T00:15:00.000Z" };
    },
    async finishPlan() {
      return { execution_started_at: "2026-10-03T00:00:00.000Z", completed_at: "2026-10-03T00:00:01.000Z", next_run_at: null };
    },
    async audit() {},
  } as unknown as OperationsStore;
  const config = {
    operations: {
      writePolicy: { enabled: true, claudeEnabled: true },
      upstreamSchedulingV2: {
        enabled: true,
        defaultScope: "codex",
        automation: { intervalSeconds: 600, recentCallLimit: 1000 },
        scopes: {
          codex: {
            enabled: true, platform: "openai", eligibleGroupIds: [2],
            features: { scoreRead: true, planRead: true, planWrite: false, priorityAutomation: true, idleProbe: false, upstreamWrite: false },
          },
        },
      },
      planTtlMinutes: 15,
      automationJitterPercent: 0.1,
      automationSafety,
      priorityWrite: { batchSize: 3 },
    },
  } as unknown as AppConfig;
  const service = new OperationsService(config, store, unusedReads);
  let scopeArguments: unknown[] = [];
  service.v2PriorityState = async (...args: unknown[]) => {
    scopeArguments = args;
    return {
      queryDurationMs: 10,
      collectedAt: "2026-10-03T00:00:00.000Z",
      profiles: { codex: { changedCount: 0 } },
      changes: [],
      priorities: {},
      changedCount: 1,
    };
  };
  const result = await service.runV2AutomaticPriorityPlan("codex", 1000);
  expect(scopeArguments).toEqual([1000, "automatic", null, null, { platform: "openai", groupIds: [2] }]);
  expect(result).toMatchObject({ ok: true, scope: "codex", writeMode: "no-change" });
  expect(created[0]?.operator).toBe("v2-scheduler:codex");
  expect((created[0]?.result as Record<string, unknown>).profiles).toEqual({ codex: { changedCount: 0 } });
  expect(created[0]?.executionStartedAt).toBeString();
});

test("priority writes fail when the native account value remains unchanged", async () => {
  const created: Array<Record<string, unknown>> = [];
  const finished: Array<{ id: string; status: string; result: Record<string, unknown> }> = [];
  const store = {
    async withPriorityOptimizationQueue<T>(operation: (lease: Record<string, unknown>) => Promise<T>) {
      return await operation({ queueName: "priority-optimization-global", queuedAt: "queued", acquiredAt: "acquired", waitMs: 0 });
    },
    async createPlan(input: Record<string, unknown>) {
      created.push(input);
      return { id: "unchanged-priority-plan", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
    async getPlan() {
      const input = created.at(-1)!;
      return {
        status: "pending",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        priorities: input.priorities,
        result: input.result,
      };
    },
    async finishPlan(id: string, status: string, result: Record<string, unknown>) {
      finished.push({ id, status, result });
      return { execution_started_at: new Date().toISOString(), completed_at: new Date().toISOString(), next_run_at: null };
    },
    async audit() {},
  } as unknown as OperationsStore;
  let writes = 0;
  let reads = 0;
  const runtime = {
    async updatePriorities() { writes += 1; return { updated: 1 }; },
    async readAccountPriorities() {
      reads += 1;
      return [{ accountId: 1, priority: 99, accountType: "apikey" }];
    },
  } as unknown as Sub2ApiRuntimeService;
  const config = {
    operations: {
      writePolicy: { enabled: true, claudeEnabled: true },
      upstreamSchedulingV2: {
        enabled: true,
        defaultScope: "codex",
        automation: { intervalSeconds: 600, recentCallLimit: 1000 },
        scopes: {
          codex: {
            enabled: true,
            platform: "openai",
            eligibleGroupIds: [2],
            features: { scoreRead: true, planRead: true, planWrite: false, priorityAutomation: true, idleProbe: false, upstreamWrite: false },
          },
        },
      },
      planTtlMinutes: 15,
      automationJitterPercent: 0.1,
      automationSafety,
      priorityWrite: {
        batchSize: 3,
        requestTimeoutMs: 30000,
        interBatchMinimumDelayMs: 0,
        interBatchMaximumDelayMs: 0,
        maximumRetries: 0,
        retryInitialDelayMs: 0,
        retryJitterPercent: 0,
      },
      priorityVerificationTimeoutMs: 0,
      priorityVerificationPollMs: 0,
    },
  } as unknown as AppConfig;
  const service = new OperationsService(config, store, unusedReads, runtime);
  service.v2PriorityState = async () => ({
    queryDurationMs: 10,
    refreshedAt: "2026-11-29T11:00:00.000Z",
    eligibleCount: 1,
    changedCount: 1,
    priorities: { "1": 100 },
    profiles: { codex: { changedCount: 1 } },
    changes: [{ accountId: 1, profile: "codex", desiredPriority: 100, change: "update" }],
  });

  await expect(service.runV2AutomaticPriorityPlan("codex", 1000))
    .rejects.toThrow("优先级分轮写入重试耗尽，已停止后续轮次");
  expect(writes).toBe(1);
  expect(reads).toBe(2);
  expect(finished).toHaveLength(1);
  expect(finished[0]).toMatchObject({
    status: "failed",
    result: {
      completedChangedCount: 0,
      verification: "native-admin-api-read",
      batches: [{
        ok: false,
        verifiedCount: 0,
        verification: "native-admin-api-read",
        attempts: [{ verifiedCount: 0, complete: false }],
      }],
    },
  });
  expect(finished[0]?.result).not.toHaveProperty("verifiedCount");
});

test("探活记录按轮次分页，不展开普通请求明细", async () => {
  let query: number[] = [];
  const store = {
    async idleProbeHistoryPage(limit: number, offset: number) {
      query = [limit, offset];
      return [{
        operation_id: "probe-round-2", trigger_type: "automatic",
        started_at: "2026-08-04T10:00:00Z", completed_at: "2026-08-04T10:00:12Z",
        status: "partial", planned_count: 10, ready_count: 9, attempted_count: 9,
        succeeded_count: 8, failed_count: 1, unready_count: 1, duration_ms: 12000,
        error_summary: null, total_count: 11,
      }];
    },
  } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const result = await service.idleProbeHistory(2, 10);
  expect(query).toEqual([10, 10]);
  expect(result).toMatchObject({
    records: [{
      planned: 10, ready: 9, succeeded: 8, failed: 1, durationMs: 12000,
      cache: { requestCount: 9, knownCount: 0, unknownCount: 9, hitRate: null },
    }],
    cacheSummary: {
      automatic: { requestCount: 9, knownCount: 0, unknownCount: 9, hitRate: null },
      manual: { requestCount: 0, knownCount: 0, hitRate: null },
    },
    pagination: { page: 2, pageSize: 10, total: 11, totalPages: 2 },
  });
});

test("空探活轮次保持无请求状态，不写成未命中或零命中", async () => {
  const store = {
    async idleProbeHistoryPage() {
      return [{
        operation_id: "probe-round-empty", trigger_type: "automatic",
        started_at: "2026-08-04T11:00:00Z", completed_at: null,
        status: "skipped", planned_count: 0, ready_count: 0, attempted_count: 0,
        succeeded_count: 0, failed_count: 0, unready_count: 0, duration_ms: 0,
        error_summary: null, total_count: 1, request_evidence: [],
      }];
    },
  } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const result = await service.idleProbeHistory(1, 10);

  expect(result.records[0]?.cache).toMatchObject({
    requestCount: 0, knownCount: 0, hitCount: 0, missCount: 0, unknownCount: 0, hitRate: null,
  });
  expect(result.cacheSummary?.automatic).toMatchObject({ requestCount: 0, hitRate: null });
});

test("探活记录分别聚合自动与手动的已知缓存结果", async () => {
  const store = {
    async idleProbeHistoryPage() {
      return [{
        operation_id: "probe-round-auto", trigger_type: "automatic",
        started_at: "2026-08-04T10:00:00Z", completed_at: "2026-08-04T10:00:12Z",
        status: "succeeded", planned_count: 3, ready_count: 3, attempted_count: 3,
        succeeded_count: 3, failed_count: 0, unready_count: 0, duration_ms: 12000,
        error_summary: null, total_count: 2,
        request_evidence: [
          { accountId: 1, accountName: "a", cacheHit: true, cacheReadTokens: 1500, inputTokens: 2048 },
          { accountId: 2, accountName: "b", cacheHit: false, cacheReadTokens: 0, inputTokens: 2048 },
          { accountId: 3, accountName: "c", cacheHit: null, cacheReadTokens: null },
        ],
      }, {
        operation_id: "probe-round-manual", trigger_type: "manual",
        started_at: "2026-08-04T10:01:00Z", completed_at: "2026-08-04T10:01:05Z",
        status: "succeeded", planned_count: 1, ready_count: 1, attempted_count: 1,
        succeeded_count: 1, failed_count: 0, unready_count: 0, duration_ms: 5000,
        error_summary: null, total_count: 2,
        request_evidence: [
          { accountId: 4, accountName: "d", cacheHit: true, cacheReadTokens: 900, inputTokens: 1400 },
        ],
      }];
    },
  } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const result = await service.idleProbeHistory(1, 10);

  expect(result.records[0]?.cache).toMatchObject({
    knownCount: 2, hitCount: 1, missCount: 1, unknownCount: 1, hitRate: 0.5,
  });
  expect(result.cacheSummary?.automatic).toMatchObject({
    knownCount: 2, hitCount: 1, missCount: 1, unknownCount: 1, hitRate: 0.5,
  });
  expect(result.cacheSummary?.manual).toMatchObject({
    knownCount: 1, hitCount: 1, missCount: 0, unknownCount: 0, hitRate: 1,
  });
});

test("探活轮次持久化原生关联证据与数值质量事实，不保留自由响应字段", async () => {
  const evidence = { accountId: 42, groupId: 51, model: "grok-test",
    startedAt: "2026-01-01T01:00:00Z", completedAt: "2026-01-01T01:00:01Z",
    clientRequestId: "native-id", requestKind: "probe", transport: "responses",
    cachePrefixFingerprint: "prefix-fingerprint", inputTokens: 2048, outputTokens: 2,
    cacheReadTokens: 1500, cacheReadField: "input_tokens_details.cached_tokens", cacheHit: true };
  const timeoutEvidence = { ...evidence, accountId: 43, clientRequestId: null, requestId: "original-timeout-request" };
  let saved: Record<string, unknown> = {};
  const store = { async addIdleProbeRound(input: Record<string, unknown>) { saved = input; } } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const probe = (service as unknown as { idleProbe: { run: () => Promise<Record<string, unknown>> } }).idleProbe;
  probe.run = async () => ({ ok: true,
    monitorBalance: {beforeUsd:30,balanceUsd:100,replenished:true,secret:"must-not-persist"},
    monitorBalanceError:"must-not-persist", results: [
    { response: { ...evidence, apiKey: "must-not-persist", body: "must-not-persist" } },
    { response: { ...timeoutEvidence, ordinaryLogRecorded: false } },
    { response: { accountId: 43, clientRequestId: null } },
  ] });
  await service.runIdleProbe([], 1, { operationId: "original-round", triggerType: "manual", scope: "grok" });
  expect(saved.monitorBalance).toMatchObject({beforeUsd:30,balanceUsd:100,replenished:true,checkFailed:true});
  const requestEvidence = saved.requestEvidence;
  expect(Array.isArray(requestEvidence)).toBe(true);
  if (!Array.isArray(requestEvidence)) throw new Error("requestEvidence must be persisted as an array");
  expect(requestEvidence).toHaveLength(2);
  expect(requestEvidence[0]).toMatchObject({
    ...evidence,
    accountName: null,
    qualityOk: undefined,
    cacheReadTokens: 1500,
    cacheReadField: "input_tokens_details.cached_tokens",
    cacheHit: true,
    requestKind: "probe",
    cachePrefixFingerprint: "prefix-fingerprint",
  });
  expect(requestEvidence[1]).toMatchObject({ ...timeoutEvidence, qualityOk: undefined });
  expect(JSON.stringify(requestEvidence)).not.toContain("must-not-persist");
  expect(JSON.stringify(saved)).not.toContain("must-not-persist");
});

test("多批探活遇到余额拦截后恢复，只统计实际发出的题", async () => {
  const saved:Record<string,unknown>[] = [];
  const store = {async addIdleProbeRound(input:Record<string,unknown>) { saved.push(input); }} as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig,store,unusedReads);
  const probe = (service as unknown as { idleProbe:{run:()=>Promise<Record<string,unknown>>} }).idleProbe;
  for (const succeeded of [0,1]) {
    probe.run = async () => ({ok:false, planned:1+succeeded, attempted:succeeded, succeeded, failed:0,
      walletBlocked:1,monitorBalanceError:"private",monitorBalance:{balanceUsd:succeeded*100,replenished:succeeded>0}});
    await service.runIdleProbe([],1+succeeded,{operationId:"blocked"+succeeded,triggerType:"manual"});
    expect(saved.at(-1)).toMatchObject({status:succeeded ? "partial":"failed",failedCount:0,attemptedCount:succeeded,
      monitorBalance:{blocked:1,checkFailed:true},errorSummary:"平台探活账号余额不足，未发送 1 道题"});
  }
});

test("探活结果写入异常不再补写零尝试记录，执行与保存同时失败时保留两个原因", async () => {
  const saved:Record<string,unknown>[] = [];
  const store = {async addIdleProbeRound(input:Record<string,unknown>) {
    saved.push(input);
    throw new Error("storage rejected sk-fake-store");
  }} as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig,store,unusedReads);
  const probe = (service as unknown as { idleProbe:{run:()=>Promise<Record<string,unknown>>} }).idleProbe;
  const context = {operationId:"test-round",triggerType:"manual" as const};
  probe.run = async () => ({ok:true,attempted:1,succeeded:1});
  await expect(service.runIdleProbe([],1,context)).rejects.toThrow("探活已执行，结果保存未确认（test-round）storage rejected [REDACTED]");
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({attemptedCount:1,succeededCount:1});
  probe.run = async () => { throw new Error("probe failed sk-fake-request"); };
  await expect(service.runIdleProbe([],1,context)).rejects.toMatchObject({
    message:"探活失败（test-round）probe failed [REDACTED]。失败记录保存未确认，storage rejected [REDACTED]",
    errors:["probe failed [REDACTED]","storage rejected [REDACTED]"],
  });
  expect(saved).toHaveLength(2);
  expect(saved[1]).toMatchObject({status:"failed",errorSummary:"probe failed [REDACTED]"});
});

test("探活轮次把绑定修复失败写入 errorSummary", async () => {
  let saved: Record<string, unknown> = {};
  const store = { async addIdleProbeRound(input: Record<string, unknown>) { saved = input; } } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const probe = (service as unknown as { idleProbe: { run: () => Promise<Record<string, unknown>> } }).idleProbe;
  probe.run = async () => ({
    ok: false,
    planned: 1,
    ready: 0,
    attempted: 0,
    succeeded: 0,
    failed: 0,
    repairedAccountIds: [],
    repairFailures: [{ accountId: 1557, error: "探活隔离账号绑定阶段失败：write timeout" }],
    unreadyAccountIds: [1557],
    results: [],
  });
  await service.runIdleProbe([], 1, { operationId: "repair-failed-round", triggerType: "manual", scope: "deepseek" });
  expect(saved).toMatchObject({
    status: "failed",
    unreadyCount: 1,
    errorSummary: "repair account 1557: 探活隔离账号绑定阶段失败：write timeout; unready accounts: 1557",
  });
});

test("探活失败摘要保留模型尝试和空答案诊断", async () => {
  let saved: Record<string, unknown> = {};
  const store = { async addIdleProbeRound(input: Record<string, unknown>) { saved = input; } } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const probe = (service as unknown as { idleProbe: { run: () => Promise<Record<string, unknown>> } }).idleProbe;
  probe.run = async () => ({
    ok: false,
    planned: 3,
    ready: 3,
    attempted: 3,
    succeeded: 0,
    failed: 3,
    repairedAccountIds: [],
    repairFailures: [],
    unreadyAccountIds: [],
    results: [
      {
        accountId: 1614, ok: false, model: "gemini-4-argon",
        modelAttempts: [{ attempt: 1, model: "gemini-4-argon", ok: false, httpStatus: 502,
          classification: "error", answerClassification: "not_assessed", errorMarker: "upstream-error" }],
      },
      {
        accountId: 1603, ok: false, model: "gemini-4-argon",
        modelAttempts: [{ attempt: 1, model: "gemini-4-argon", ok: false, httpStatus: null,
          classification: "error", answerClassification: "not_assessed", errorMarker: "request-timeout" }],
      },
      {
        accountId: 1609, ok: false, model: "gemini-4-hydrogen",
        modelAttempts: [
          { attempt: 1, model: "gemini-4-argon", ok: false, httpStatus: 200,
            classification: "alive", answerClassification: "empty", errorMarker: null },
          { attempt: 2, model: "gemini-4-hydrogen", ok: false, httpStatus: 200,
            classification: "alive", answerClassification: "empty", errorMarker: null },
        ],
      },
    ],
  });
  await service.runIdleProbe([], 1, { operationId: "quality-failed-round", triggerType: "manual", scope: "gemini" });
  expect(saved).toMatchObject({ status: "failed" });
  expect(String(saved.errorSummary)).toBe(
    "probe account 1614: http 502 classification=error answerClassification=not_assessed errorMarker=upstream-error model=gemini-4-argon; "
    + "probe account 1603: classification=error answerClassification=not_assessed errorMarker=request-timeout model=gemini-4-argon; "
    + "probe account 1609: http 200 classification=alive answerClassification=empty model=gemini-4-hydrogen attempts=2",
  );
});

test("探活没有请求证据时明确说明缺少证据而不是泛称失败", async () => {
  let saved: Record<string, unknown> = {};
  const store = { async addIdleProbeRound(input: Record<string, unknown>) { saved = input; } } as unknown as OperationsStore;
  const service = new OperationsService({} as AppConfig, store, unusedReads);
  const probe = (service as unknown as { idleProbe: { run: () => Promise<Record<string, unknown>> } }).idleProbe;
  probe.run = async () => ({
    ok: false, planned: 1, ready: 0, attempted: 0, succeeded: 0, failed: 0,
    repairedAccountIds: [], repairFailures: [], unreadyAccountIds: [], results: [],
  });
  await service.runIdleProbe([], 1, { operationId: "no-evidence-round", triggerType: "manual", scope: "gemini" });
  expect(saved.errorSummary).toBe(
    "idle probe failed before any probe evidence was recorded; check isolation binding and worker logs",
  );
});

test("pool quality keeps successful scopes when one platform times out", async () => {
  const ledgerPath = "/tmp/a2b-pool-quality-ledger.yaml";
  writeFileSync(ledgerPath, "profit:\n  upstreamBalanceCnyPerApiUsd: 1\n");
  const config = loadConfig("config/api2business.example.yaml");
  config.operations.ledgerYamlPath = ledgerPath;
  const saved: string[] = [];
  const store = {
    async getUpstreamUsageCache() { return []; },
    async addPoolQualitySample(sample: { platform: string }) { saved.push(sample.platform); },
  } as unknown as OperationsStore;
  const usageRow = {
    id: 1, kind: "usage", request_id: "ok", account_id: 10, account_name: "account",
    base_url: "https://account", stream: true, first_token_ms: 1000, duration_ms: 2000,
    scoreable: false, failover_triggered: false,
  };
  const reads = {
    async query(input: { parameters: unknown[] }) {
      if (input.parameters[3] === "openai") {
        throw new Error("sub2api_read_query_timeout: query pool-quality-sample exceeded 15000ms");
      }
      return {
        rows: Array.from({ length: 1000 }, (_, index) => ({ ...usageRow, id: index + 1, request_id: `ok-${index}` })),
        cached: false, deduplicated: false, queueDurationMs: 0, queryDurationMs: 1,
        totalDurationMs: 1, queryStartedAt: new Date().toISOString(), queryCompletedAt: new Date().toISOString(),
      };
    },
    status() { throw new Error("not used"); },
  } as unknown as Sub2ApiReadClient;
  const service = new OperationsService(config, store, reads);
  const partial = await service.samplePoolQuality();
  expect(saved).toEqual(["claude", "grok", "deepseek", "gemini"]);
  expect(partial.ok).toBe(false);
  expect(partial.failures).toEqual([
    { platform: "codex", error: "sub2api_read_query_timeout: query pool-quality-sample exceeded 15000ms" },
    { platform: "opencode-free", error: "sub2api_read_query_timeout: query pool-quality-sample exceeded 15000ms" },
  ]);
  const failingReads = {
    async query() { throw new Error("sub2api_read_query_timeout: query pool-quality-sample exceeded 15000ms"); },
    status() { throw new Error("not used"); },
  } as unknown as Sub2ApiReadClient;
  const failing = new OperationsService(config, store, failingReads);
  saved.length = 0;
  await expect(failing.samplePoolQuality()).rejects.toThrow("codex:");
  expect(saved).toEqual([]);
});
