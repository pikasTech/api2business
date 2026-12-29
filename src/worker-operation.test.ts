import { expect, test } from "bun:test";
import { createWorkerOperationExecutor } from "./worker-operation";

function services(overrides: Record<string, unknown> = {}) {
  const completed: string[] = [];
  const cached: Array<Record<string, unknown>> = [];
  const synchronized: Array<Record<string, unknown>> = [];
  const upstreams = {
    claimOperation: () => null,
    completeOperation: (id: string) => { completed.push(id); return { ok: true }; },
    configuredUnprobedFallbackRate: () => 0.1,
    create: async () => ({ ok: true, account: { id: 42 }, warnings: [] }),
    usage: async () => ({ ok: true, results: [{ accountId: 42 }], apiAmountUsdTotal: 3 }),
    synchronizeDetectedRates: async (_results: unknown[], options: Record<string, unknown> = {}) => {
      synchronized.push(options);
      return { ok: true };
    },
    update: async () => ({ ok: true }),
    recharge: async () => ({ ok: true }),
    ensureProbeIsolation: async () => ({ ok: true }),
    applyTemplate: async () => ({ ok: true }),
    initialize: async () => ({ ok: true, operation: "initialize", targetCount: 1, verifiedCount: 1, failedCount: 0,
      accounts: [{ accountId: 42, platform: "openai", scope: "codex", automaticProbeEnabled: true, ok: true,
        templateVerified: true, responsesMode: "force_responses", responsesVerified: true, probeReady: true, groupId: 99 }] }),
    syncModels: async (ids: number[]) => ({ ok: true, persisted: true, accountIds: ids,
      results: ids.map((accountId) => ({ accountId, persisted: true, persistedModelCount: 18 })), failures: [] }),
    ...overrides,
  };
  const operations = {
    setUpstreamUsageCache: async (results: Array<Record<string, unknown>>) => { cached.push(...results); },
    sampleOAuthRuntime: async () => ({ ok: true }),
    samplePoolQuality: async () => ({ ok: true }),
    runV2AutomaticPriorityPlan: async (scope: string, recentCallLimit: number) => ({ ok: true, scope, recentCallLimit }),
    runIdleProbe: async () => ({ attempted: 1, succeeded: 1, failed: 0, ok: true }),
  };
  return {
    value: {
      dispatcher: { executeDirect: async () => ({ ok: true }) },
      scores: { refresh: async () => ({ ok: true }) },
      operations,
      imports: {}, lifecycle: {}, upstreams, temporal: null,
    },
    completed, cached, synchronized, operations, upstreams,
  };
}

test("worker executor routes V2 priority automation with its scope", async () => {
  const fixture = services();
  const execute = createWorkerOperationExecutor(fixture.value as never);
  const result = await execute({ operationId: "v2-automation", command: { kind: "priority.automation.v2.run", scope: "codex", recentCallLimit: 1000 } }) as Record<string, unknown>;
  expect(result).toEqual({ ok: true, scope: "codex", recentCallLimit: 1000 });
});

test("worker executor preserves create detection, rate synchronization, and completion", async () => {
  const fixture = services({
    claimOperation: () => ({
      action: "create",
      input: { baseUrl: "https://example.com", apiKey: "sk-test", suffix: "one", rateCnyPerApiUsd: 1, rateWasSpecified: false },
    }),
  });
  const execute = createWorkerOperationExecutor(fixture.value as never);
  const result = await execute({ operationId: "create-1", command: { kind: "upstream.operation", operationId: "create-1" } }) as Record<string, unknown>;
  expect(result.detection).toBeTruthy();
  expect(result).toMatchObject({ ok: true, status: "ready", modelSync: { ok: true },
    onboarding: { verifiedCount: 1, probeVerifiedCount: 1 } });
  expect(fixture.synchronized).toEqual([{ fallbackRateCnyPerApiUsd: 0.1 }]);
  expect(fixture.cached).toHaveLength(1);
  expect(fixture.completed).toEqual(["create-1"]);
});

test("worker executor applies fallback rate when post-create detection fails", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const fixture = services({
    claimOperation: () => ({
      action: "create",
      input: { baseUrl: "https://example.com", apiKey: "sk-test", suffix: "one", rateCnyPerApiUsd: 1, rateWasSpecified: false },
    }),
    usage: async () => { throw new Error("probe timeout"); },
    update: async (_id: number, input: Record<string, unknown>) => { updates.push(input); return { ok: true }; },
  });
  const execute = createWorkerOperationExecutor(fixture.value as never);
  const result = await execute({ operationId: "create-2", command: { kind: "upstream.operation", operationId: "create-2" } }) as Record<string, unknown>;
  expect(updates).toEqual([{ rateCnyPerApiUsd: 0.1 }]);
  expect(String((result.warnings as string[])[0])).toContain("已回退费率 0.1");
  expect(fixture.completed).toEqual(["create-2"]);
});

test("recovered creation skips quota detection but still completes initialization", async () => {
  const fixture = services({
    claimOperation: () => ({ action: "create", input: { rateWasSpecified: true } }),
    create: async () => ({ ok: true, account: { id: 42 }, skipDetection: true }),
    usage: async () => { throw new Error("recovered accounts must not repeat quota detection"); },
  });
  const result = await createWorkerOperationExecutor(fixture.value as never)({
    operationId: "recovered", command: { kind: "upstream.operation", operationId: "recovered" },
  });
  expect(result).toMatchObject({ ok: true, status: "ready", onboarding: { probeVerifiedCount: 1 } });
  expect(result).not.toHaveProperty("detection");
  expect(fixture.completed).toEqual(["recovered"]);
});

test("worker executor surfaces model mapping sync failure as partial", async () => {
  const fixture = services({
    claimOperation: () => ({ action: "create", input: { rateWasSpecified: true } }),
    syncModels: async () => ({
      ok: false,
      failures: [{ accountId: 42, error: "upstream /models unavailable" }],
    }),
  });
  const result = await createWorkerOperationExecutor(fixture.value as never)({
    operationId: "model-sync-failure",
    command: { kind: "upstream.operation", operationId: "model-sync-failure" },
  }) as Record<string, unknown>;
  expect(result).toMatchObject({
    ok: false,
    status: "partial",
    modelSync: { accountId: 42, ok: false, error: "upstream /models unavailable" },
    onboarding: { probeVerifiedCount: 1 },
  });
  expect((result.warnings as string[]).join(" ")).toContain("模型映射同步未完成");
  expect(fixture.completed).toEqual(["model-sync-failure"]);
});

test("successful OpenAI OAuth imports do not submit an automatic API Key cutoff", async () => {
  const submitted: Array<Record<string, unknown>> = [];
  const execute = createWorkerOperationExecutor({
    imports: {
      runWorker: async () => ({
        id: "import-1",
        state: "succeeded",
        source: { platform: "openai", accountType: "oauth" },
      }),
    },
    temporal: { submit: async (command: Record<string, unknown>) => {
      submitted.push(command);
      return { ok: true, workflowId: `workflow-${submitted.length}`, runId: `run-${submitted.length}`, state: "submitted" };
    } },
  } as never);

  const result = await execute({ operationId: "operation-1", command: { kind: "account.import", jobId: "import-1" } }) as Record<string, unknown>;

  expect(submitted).toEqual([
    { kind: "oauth.runtime.sample" },
  ]);
  expect(result.postImportApiKeyCutoff).toBeNull();
});

test("API Key imports do not trigger the OAuth post-import cutoff", async () => {
  const submitted: Array<Record<string, unknown>> = [];
  const execute = createWorkerOperationExecutor({
    imports: {
      runWorker: async () => ({
        id: "import-2",
        state: "succeeded",
        source: { platform: "openai", accountType: "apikey" },
      }),
    },
    temporal: { submit: async (command: Record<string, unknown>) => {
      submitted.push(command);
      return { ok: true, workflowId: "workflow-1", runId: "run-1", state: "submitted" };
    } },
  } as never);

  await execute({ operationId: "operation-2", command: { kind: "account.import", jobId: "import-2" } });

  expect(submitted).toEqual([{ kind: "oauth.runtime.sample" }]);
});

test("public recovery OAuth imports do not trigger the API Key cutoff", async () => {
  const submitted: Array<Record<string, unknown>> = [];
  const execute = createWorkerOperationExecutor({
    imports: {
      runWorker: async () => ({
        id: "import-recovery",
        state: "succeeded",
        source: { platform: "openai", accountType: "oauth" },
        settings: { cutoffTrigger: "public-recovery" },
      }),
    },
    temporal: { submit: async (command: Record<string, unknown>) => {
      submitted.push(command);
      return { ok: true, workflowId: "workflow-recovery", runId: "run-recovery", state: "submitted" };
    } },
  } as never);

  await execute({ operationId: "operation-recovery", command: { kind: "account.import", jobId: "import-recovery" } });

  expect(submitted).toEqual([{ kind: "oauth.runtime.sample" }]);
});

test("refresh only after automatic hot plans and never repeat paid probes on refresh failure", async () => {
  let refreshes = 0, probes = 0;
  const run = createWorkerOperationExecutor({
    operations:{runIdleProbe:async () => ({priority: ++probes === 1 ? {} : {planId:"fast"}})},
    scores:{refreshAfterWrite:async () => {
      if (++refreshes === 2) throw Error("unavailable sk-private");
      return {ok:true};
    }},
  } as never);
  const execute = (operationId:string) => run({operationId,command:{kind:"account.idle-probe.run",scope:"codex",accountIds:[],rounds:1}});
  await execute("auto:idle-probe:1");
  await execute("manual");
  expect(refreshes).toBe(0);
  await execute("auto:idle-probe:2");
  expect(refreshes).toBe(1);
  expect(await execute("auto:idle-probe:3")).toMatchObject({priority:{planId:"fast"},scoreRefresh:{ok:false,error:"unavailable [REDACTED]"}});
  expect(probes).toBe(4);
});

test("only scheduled score refreshes request a compact receipt", async () => {
  const full = {ok:true, accounts:[{accountId:1}]};
  const receipt = {ok:true, accountCount:1};
  const execute = createWorkerOperationExecutor({scores:{
    refresh:async () => full, refreshSummary:async () => receipt,
  }} as never);
  expect(await execute({operationId:"manual",command:{kind:"scores.refresh"}})).toEqual(full);
  expect(await execute({operationId:"timer",command:{kind:"scores.refresh",summary:true}})).toEqual(receipt);
});
