import { expect, test } from "bun:test";
import { AccountScoreService, type ScoreSnapshotStore } from "./account-score-service";

function fixture(status: "ready" | "refreshing" | "stale") {
  const row: Record<string, unknown> = {
    schema_version: "api-key-platform-ttft-v2",
    payload: {
      cacheVersion: "api-key-platform-ttft-v2",
      ok: true,
      status: "ready",
      refreshedAt: "2026-08-05T01:00:00.000Z",
      refreshStartedAt: null,
      nextRefreshAt: "2099-08-05T01:05:00.000Z",
      window: "最近 1,000 次",
      groups: [],
      accounts: [],
      error: null,
      source: "postgresql-recent-account-calls",
    },
    refresh_started_at: status === "refreshing" ? "2026-08-05T01:04:00.000Z" : null,
    last_error: status === "stale" ? "temporary query failure" : null,
  };
  const store = {
    async getSnapshot() { return row; },
    async beginSnapshotRefresh() {},
    async completeSnapshot() {},
    async failSnapshotRefresh() {},
  } satisfies ScoreSnapshotStore;
  const config = { monitor: { recentCallLimit: 1000 } } as never;
  return new AccountScoreService(config, "/tmp/api2business-unused-score-cache.json", {} as never, null, store);
}

test("shared PostgreSQL score snapshot survives process-local empty state", async () => {
  const state = await fixture("ready").state();
  expect(state).toMatchObject({ ok: true, status: "ready", refreshedAt: "2026-08-05T01:00:00.000Z" });
});

test("shared score snapshot exposes refresh without clearing the successful payload", async () => {
  const state = await fixture("refreshing").state();
  expect(state).toMatchObject({ ok: true, status: "refreshing", refreshedAt: "2026-08-05T01:00:00.000Z" });
});

test("shared score snapshot keeps the last success after a failed refresh", async () => {
  const state = await fixture("stale").state();
  expect(state).toMatchObject({ ok: true, status: "stale", refreshedAt: "2026-08-05T01:00:00.000Z", error: "temporary query failure" });
});

test("failed refresh preserves the payload but rejects the refresh operation", async () => {
  let stored: Record<string, unknown> = {
    schema_version: "api-key-platform-ttft-v2",
    payload: {
      cacheVersion: "api-key-platform-ttft-v2",
      ok: true,
      status: "ready",
      refreshedAt: "2026-08-05T01:00:00.000Z",
      refreshStartedAt: null,
      nextRefreshAt: "2099-08-05T01:05:00.000Z",
      window: "最近 1,000 次",
      groups: [],
      accounts: [],
      error: null,
      source: "postgresql-recent-account-calls",
    },
    refresh_started_at: null,
    last_error: null,
  };
  const store = {
    async getSnapshot() { return stored; },
    async beginSnapshotRefresh() { stored.refresh_started_at = "2026-08-05T01:04:00.000Z"; },
    async completeSnapshot() {},
    async failSnapshotRefresh(_key: string, _schema: string, error: string) {
      stored.refresh_started_at = null;
      stored.last_error = error;
    },
  } satisfies ScoreSnapshotStore;
  const config = {
    monitor: { recentCallLimit: 1000, recentCallOptions: [1000], refreshIntervalMinutes: 5 },
    sub2api: {
      scorePolicy: {}, grokScorePolicy: {}, scoreSamplePolicy: {},
      priorityPlan: { eligibleGroupIds: [] }, grokPriorityPlan: { eligibleGroupIds: [] },
    },
  };
  const service = new AccountScoreService(
    config as never,
    "/tmp/api2business-unused-score-cache.json",
    {} as never,
    { async query() { throw new Error("database unavailable"); } } as never,
    store,
  );
  await expect(service.refresh(1000)).rejects.toThrow("database unavailable");
  await expect(service.refreshSummary()).rejects.toThrow("database unavailable");
  await expect(service.state()).resolves.toMatchObject({
    ok: true,
    status: "stale",
    refreshedAt: "2026-08-05T01:00:00.000Z",
    error: "database unavailable",
  });
});

test("rank returns the last successful snapshot when a refresh cannot start", async () => {
  const stored: Record<string, unknown> = {
    schema_version: "api-key-platform-ttft-v2",
    payload: {
      cacheVersion: "api-key-platform-ttft-v2",
      ok: true,
      status: "ready",
      refreshedAt: "2026-08-05T01:00:00.000Z",
      refreshStartedAt: null,
      nextRefreshAt: "2026-08-05T01:05:00.000Z",
      window: "最近 1,000 次",
      groups: [],
      accounts: [{
        accountId: 478,
        accountName: "https://rapidapi.cc pro",
        platform: "openai",
        accountType: "apikey",
        status: "active",
        schedulable: true,
        priority: 195,
        groupIds: [2],
        groupNames: ["自用"],
        successRequests: 51,
        failureRequests: 0,
        attributedRequests: 51,
        failoverRequests: 0,
        firstTokenSamples: 0,
        selectedCalls: 51,
        score: 72.3,
      }],
      error: null,
      source: "postgresql-recent-account-calls",
    },
    refresh_started_at: null,
    last_error: null,
  };
  const store = {
    async getSnapshot() { return stored; },
    async beginSnapshotRefresh() { throw Object.assign(new Error("snapshot begin timed out"), { name: "operations_read_timeout" }); },
    async completeSnapshot() {},
    async failSnapshotRefresh(_key: string, _schema: string, error: string) {
      stored.last_error = error;
    },
  } satisfies ScoreSnapshotStore;
  const config = {
    monitor: { recentCallLimit: 1000, recentCallOptions: [1000], refreshIntervalMinutes: 5 },
    sub2api: {
      scorePolicy: {}, grokScorePolicy: {}, scoreSamplePolicy: {},
      priorityPlan: { eligibleGroupIds: [2] }, grokPriorityPlan: { eligibleGroupIds: [2] },
    },
    operations: { upstreamSchedulingV2: { enabled: true, scopes: {} } },
  };
  const service = new AccountScoreService(config as never, "/tmp/api2business-unused-score-cache.json", {} as never, null, store);
  const ranked = await service.rank(1000);
  expect(ranked).toMatchObject({
    ok: true,
    status: "stale",
    accountCount: 1,
    refreshError: "snapshot begin timed out",
  });
  expect((ranked.accounts as Array<Record<string, unknown>>)[0]?.score).toBe(72.3);
});

test("rank refreshes the shared snapshot and both reads return the policy score", async () => {
  const policy = {
    reliabilityWeight: 48,
    failoverWeight: 10,
    latencyWeight: 37,
    baselineWeight: 5,
    failureZeroScoreRate: 0.2,
    failureBurstCallLimit: 100,
    failoverZeroScoreRate: 0.2,
    ttftFullScoreMs: 5_000,
    ttftZeroScoreMs: 55_000,
    ttftPriorScore: 25,
  };
  const plan = { eligibleGroupIds: [2], procurementAdvice: { billingErrorPatterns: [] } };
  const config = {
    monitor: { recentCallLimit: 1000, recentCallOptions: [500, 1000], refreshIntervalMinutes: 5 },
    sub2api: {
      scorePolicy: policy,
      grokScorePolicy: policy,
      scoreSamplePolicy: { retentionHours: 8, decayBucketSize: 100, decayStep: 0.1, minimumWeight: 0.1 },
      priorityPlan: plan,
      grokPriorityPlan: plan,
    },
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          "opencode-free": {
            enabled: true,
            platform: "openai",
            eligibleGroupIds: [697],
            features: { scoreRead: true },
          },
        },
      },
    },
  };
  let stored: Record<string, unknown> | null = null;
  let queriedLimit = 0;
  let queries = 0, snapshotReads = 0;
  const store = {
    async getSnapshot() { snapshotReads++; return stored; },
    async beginSnapshotRefresh() {},
    async completeSnapshot(_key: string, _schema: string, payload: Record<string, unknown>) { stored = { schema_version: "api-key-platform-ttft-v2", payload, refresh_started_at: null, last_error: null }; },
    async failSnapshotRefresh() {},
  } satisfies ScoreSnapshotStore;
  const reads = {
    async query(input: { parameters: unknown[] }) {
      queries += 1;
      queriedLimit = Number(input.parameters[0]);
      return {
        rows: [{
          account_id: 478,
          account_name: "https://rapidapi.cc pro",
          platform: "openai",
          account_type: "apikey",
          status: "active",
          schedulable: true,
          priority: 195,
          group_ids: [2],
          group_names: ["自用"],
          success_requests: 51,
          failure_requests: 0,
          attributed_requests: 51,
          failover_requests: 0,
          first_token_samples: 0,
          selected_calls: 51,
        }, {
          account_id: 479,
          account_name: "https://claude.example plus",
          platform: "anthropic",
          account_type: "apikey",
          status: "active",
          schedulable: true,
          priority: 196,
          group_ids: [119],
          group_names: ["Claude"],
          success_requests: 12,
          failure_requests: 0,
          attributed_requests: 12,
          failover_requests: 0,
          first_token_samples: 0,
          selected_calls: 12,
        }, {
          account_id: 480,
          account_name: "opencode-a",
          platform: "opencode_go",
          account_type: "apikey",
          status: "active",
          schedulable: true,
          priority: 300,
          group_ids: [191],
          group_names: ["opencode 自用"],
          success_requests: 5,
          failure_requests: 0,
          attributed_requests: 5,
          failover_requests: 0,
          first_token_samples: 0,
          selected_calls: 5,
        }, {
          account_id: 481,
          account_name: "opencode-free-a",
          platform: "openai",
          account_type: "apikey",
          status: "active",
          schedulable: true,
          priority: 400,
          group_ids: [697],
          group_names: ["opencode-free"],
          success_requests: 4,
          failure_requests: 0,
          attributed_requests: 4,
          failover_requests: 0,
          first_token_samples: 0,
          selected_calls: 4,
        }],
        cached: false,
        queueDurationMs: 1,
        queryDurationMs: 2,
        queryStartedAt: "2026-09-23T03:00:00.000Z",
        queryCompletedAt: "2026-09-23T03:00:01.000Z",
        deduplicated: true,
      };
    },
  };
  const service = new AccountScoreService(config as never, "/tmp/api2business-unused-score-cache.json", {} as never, reads as never, store);
  const ranked = await service.rank(1000, null, null);
  expect(snapshotReads).toBe(1);
  const snapshot = await service.state();
  expect(queriedLimit).toBe(1000);
  expect(ranked.recentCallLimit).toBe(1000);
  expect(ranked.accountCount).toBe(4);
  expect((ranked.accounts as Array<Record<string, unknown>>).some((row) => row.platform === "anthropic")).toBe(true);
  expect((ranked.accounts as Array<Record<string, unknown>>).some((row) => row.platform === "opencode_go")).toBe(true);
  expect((ranked.accounts as Array<Record<string, unknown>>).some((row) => row.accountId === 481)).toBe(true);
  expect((ranked.accounts as Array<Record<string, unknown>>)[0]?.score).toBe(72.3);
  expect(snapshot.accounts[0]?.score).toBe(72.3);
  expect(snapshot.accounts[0]?.score).toBe((ranked.accounts as Array<Record<string, unknown>>)[0]?.score);
  const latest = await service.readLatest();
  expect(queries).toBe(1);
  expect(queriedLimit).toBe(1000);
  expect(latest.accounts[0]?.score).toBe(72.3);
  expect(latest.accounts[0]?.score).toBe(snapshot.accounts[0]?.score);
  await Promise.all([service.refresh(),service.refreshAfterWrite()]);
  expect(queries).toBe(3);
  const before = snapshotReads;
  const [first, second] = await Promise.all([service.refreshSummary(),service.refreshSummary()]);
  expect(queries).toBe(4);
  expect(snapshotReads).toBe(before);
  expect(first).toEqual({ok:true, refreshedAt:expect.any(String), accountCount:4});
  expect(second).toEqual(first);
  expect((await service.readLatest()).accounts).toHaveLength(4);
});

async function commandCodeSnapshot(commandPolicies: boolean) {
  const genericPolicy = {
    reliabilityWeight: 48,
    failoverWeight: 10,
    latencyWeight: 37,
    baselineWeight: 5,
    failureZeroScoreRate: 0.2,
    failureBurstCallLimit: 100,
    failoverZeroScoreRate: 0.2,
    ttftFullScoreMs: 5_000,
    ttftZeroScoreMs: 55_000,
    ttftPriorScore: 25,
  };
  const commandPolicy = {
    ...genericPolicy,
    reliabilityWeight: 60,
    failoverWeight: 15,
    latencyWeight: 25,
    baselineWeight: 0,
  };
  const genericPlan = { eligibleGroupIds: [193], procurementAdvice: { billingErrorPatterns: [] } };
  const commandPlan = {
    ...genericPlan,
    platform: "command_code",
    procurementAdvice: { billingErrorPatterns: ["commandcode policy marker"] },
  };
  const config = {
    monitor: { recentCallLimit: 1000, recentCallOptions: [500, 1000], refreshIntervalMinutes: 5 },
    sub2api: {
      scorePolicy: genericPolicy,
      grokScorePolicy: genericPolicy,
      ...(commandPolicies ? { commandCodeScorePolicy: commandPolicy } : {}),
      scoreSamplePolicy: { retentionHours: 8, decayBucketSize: 100, decayStep: 0.1, minimumWeight: 0.1 },
      priorityPlan: genericPlan,
      grokPriorityPlan: genericPlan,
      ...(commandPolicies ? { commandCodePriorityPlan: commandPlan } : {}),
    },
  };
  let stored: Record<string, unknown> | null = null;
  const store = {
    async getSnapshot() { return stored; },
    async beginSnapshotRefresh() {},
    async completeSnapshot(_key: string, _schema: string, payload: Record<string, unknown>) {
      stored = { schema_version: "api-key-platform-ttft-v2", payload, refresh_started_at: null, last_error: null };
    },
    async failSnapshotRefresh() {},
  } satisfies ScoreSnapshotStore;
  const reads = {
    async query() {
      return {
        rows: [{
          account_id: 1583,
          account_name: "commandcode01",
          platform: "command_code",
          account_type: "apikey",
          status: "error",
          schedulable: false,
          error_message: "commandcode policy marker",
          priority: 1,
          group_ids: [193],
          group_names: ["CommandCode"],
          success_requests: 20,
          failure_requests: 0,
          attributed_requests: 20,
          failover_requests: 0,
          first_token_samples: 0,
          selected_calls: 20,
        }],
        cached: false,
        queueDurationMs: 1,
        queryDurationMs: 2,
        queryStartedAt: "2026-11-23T05:00:00.000Z",
        queryCompletedAt: "2026-11-23T05:00:01.000Z",
        deduplicated: true,
      };
    },
  };
  const service = new AccountScoreService(
    config as never,
    "/tmp/api2business-unused-commandcode-score-cache.json",
    {} as never,
    reads as never,
    store,
  );
  return service.refresh(1000);
}

test("command_code projection uses its dedicated score and priority policies", async () => {
  const snapshot = await commandCodeSnapshot(true);
  expect(snapshot.accounts).toHaveLength(1);
  expect(snapshot.accounts[0]).toMatchObject({
    platform: "command_code",
    score: 81.3,
    availabilityReason: { code: "billing-depleted" },
  });
});

test("command_code projection falls back for configurations without dedicated policies", async () => {
  const snapshot = await commandCodeSnapshot(false);
  expect(snapshot.accounts).toHaveLength(1);
  expect(snapshot.accounts[0]).toMatchObject({
    platform: "command_code",
    score: 72.3,
    availabilityReason: { code: "account-error" },
  });
});
