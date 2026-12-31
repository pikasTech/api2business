import { expect, test } from "bun:test";
import type { AppConfig } from "./config";
import { loadConfig } from "./config";
import { IdleAccountProbeService, idleProbeCandidatesSql, idleProbeCoverageSql, idleProbeRequestJitterMs, idleProbeRollingUsageSql, PROBE_COMPACT_CACHE_MIN_KNOWN_SAMPLES, selectIdleProbeModel, selectIdleProbeModels, selectProbeCacheMode } from "./idle-account-probe";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { ProbeRefillShortfall } from "./probe-isolation";
import { errorResponse } from "./http";

const config = {
  sub2api: {
    idleProbe: {
      enabled: true, intervalSeconds: 60, idleSeconds: 60, model: "gpt-6.1-sol", reasoningEffort: "low",
      candidateLimit: 20, concurrency: 4, accountTimeoutMs: 120000, roundTimeoutSeconds: 300,
      requestJitterMinMs: 0, requestJitterMaxMs: 0,
      provisionCandidateLimit: 1, provisionTimeoutSeconds: 120,
      isolation: {
        enabled: true,
        gatewayBaseUrl: "https://gateway.example.com/v1",
        groupNamePrefix: "api2business-probe-",
        groupRateMultiplier: 1,
        userBalance: 100,
        secretFile: ".state/idle-probe/probe-keys.json",
      },
    },
    priorityPlan: { platform: "openai", eligibleGroupIds: [2, 3] },
  },
} as unknown as AppConfig;

function reads(rows: Array<Record<string, unknown>>, queries: unknown[][] = []): Sub2ApiReadClient {
  return {
    query: async <Row extends Record<string, unknown>>(input: { parameters: unknown[] }) => {
      queries.push(input.parameters);
      return {
        rows: rows as Row[], queueDurationMs: 0, queryDurationMs: 1, totalDurationMs: 1,
        queryStartedAt: new Date().toISOString(), queryCompletedAt: new Date().toISOString(),
        deduplicated: false, cached: false,
      };
    },
    status: () => ({}) as ReturnType<Sub2ApiReadClient["status"]>,
  };
}

test("unknown, disabled and blank scope are input errors, never default or server failures", async () => {
  const settings = loadConfig("config/api2business.example.yaml");
  const scheduling = settings.operations.upstreamSchedulingV2!;
  scheduling.enabled = true;
  scheduling.scopes.disabled = { ...scheduling.scopes.codex!, enabled: false };
  const queries: unknown[][] = [];
  const service = new IdleAccountProbeService(settings, reads([], queries), null);
  for (const scope of ["unknown", "disabled", "", "  ", "__proto__", "x".repeat(90)]) {
    for (const query of [() => service.coverage(120, "manual", scope), () => service.plan([], "manual", scope)]) {
      const error = await query().then(() => null, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      const response = errorResponse(error);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "idle_probe_scope_unavailable" });
    }
  }
  expect(queries).toEqual([]);
});

test("valid scope uses its configured filters and real query errors remain server errors", async () => {
  const settings = loadConfig("config/api2business.example.yaml");
  const scheduling = settings.operations.upstreamSchedulingV2!;
  scheduling.enabled = true;
  const base = Object.values(scheduling.scopes)[0]!;
  scheduling.scopes.check = { ...base, enabled: true, eligibleGroupIds: [17, 18], idleProbeModels: ["chosen"] };
  const queries: unknown[][] = [];
  const service = new IdleAccountProbeService(settings, reads([
    { account_id: 1, coverage_required: true, model_mapping_keys: ["other"] },
    { account_id: 2, coverage_required: true, model_mapping_keys: ["chosen"], record_count: 2 },
    { account_id: 3, coverage_required: true, model_mapping_keys: ["chosen"], record_count: 0 },
  ], queries), null);
  expect(await service.coverage(120, "manual", "check")).toMatchObject({
    ok: false, targetCount: 2, coveredCount: 1, missingCount: 1, modelSkippedAccountIds: [1],
  });
  expect(queries).toEqual([[120,"17,18",base.platform]]);
  const broken = new IdleAccountProbeService(settings, {
    ...reads([]), query: async () => { throw new Error("idle probe scope is unavailable: downstream"); },
  }, null);
  const failure = await broken.coverage(120,"manual","check").catch((error: unknown) => error);
  expect(errorResponse(failure).status).toBe(500);
});

test("idle probe selects only normal schedulable API-key accounts", async () => {
  expect(idleProbeCandidatesSql).toContain("LOWER(TRIM(COALESCE(a.type, ''))) <> 'oauth'");
  expect(idleProbeCandidatesSql).toContain("a.status = 'active'");
  expect(idleProbeCandidatesSql).toContain("COALESCE(a.schedulable, false) = true");
  expect(idleProbeCandidatesSql).toContain("JOIN usage_logs");
  expect(idleProbeCandidatesSql).toContain("JOIN ops_error_logs");
  expect(idleProbeCandidatesSql).toContain("WITH target_accounts AS MATERIALIZED");
  expect(idleProbeCandidatesSql).toContain("probe_groups AS");
  expect(idleProbeCandidatesSql).toContain("recent_activity AS");
  expect(idleProbeCandidatesSql).not.toContain("CROSS JOIN LATERAL");
  expect(idleProbeCandidatesSql).toContain("available_sample_count");
  expect(idleProbeCandidatesSql).toContain("insufficient_balance");
  expect(idleProbeCandidatesSql).toContain("upstream_error_detail");
  expect(idleProbeCandidatesSql).toContain("$7::boolean OR (");
  expect(idleProbeCandidatesSql).toContain("NOT ta.model_mapping_configured");
  expect(idleProbeCandidatesSql).toContain("model_mapping_configured");
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, temp_unschedulable_until: null,
    available_sample_count: 4, group_ids: { 0: 2, 1: 3, 2: 51 },
  }]), null);
  const plan = await service.plan();
  expect(plan.databaseQueries).toBe(2);
  expect(plan.candidates).toEqual([{
    accountId: 369, accountName: "upstream plus 0.05", platform: "openai", priority: 300,
    status: "active", schedulable: true, hadRuntimeBlock: false, availableSampleCount: 4,
    groupIds: [2, 3, 51], probeModel: "gpt-6.1-sol", probeModels: ["gpt-6.1-sol"],
    probeCacheKnownSamples: 0, probeCacheHitSamples: 0, probeCachePlatformHitSamples: 0,
    probeCacheMode: "compact",
  }]);
});

test("explicit model mappings skip accounts with no probe-model intersection", async () => {
  const probeCalls: number[] = [];
  const isolation = {
    bindingLookup: () => () => { throw new Error("model mismatch must skip before binding lookup"); },
    ensure: async () => { throw new Error("model mismatch must not repair bindings"); },
    ensureMonitorBalance: async () => { throw new Error("model mismatch must not check probe balance"); },
    probe: async (accountId: number) => { probeCalls.push(accountId); return { qualityOk: true, ordinaryLogRecorded: true }; },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 1664, account_name: "astra-only", platform: "openai", priority: 1,
    account_status: "active", schedulable: true, group_ids: [51],
    model_mapping_keys: ["gpt-6.3-astra"], model_mapping_configured: true,
  }]), {} as never, isolation as never);

  expect(await service.plan([1664], "automatic")).toMatchObject({
    candidates: [], modelSkippedAccountIds: [1664],
  });
  expect(await service.run([1664], 1)).toMatchObject({
    ok: true, skipped: true, reason: "no-matching-probe-model",
    attempted: 0, succeeded: 0, failed: 0, planned: 0, ready: 0,
    modelSkippedAccountIds: [1664], repairFailures: [], unreadyAccountIds: [],
  });
  expect(probeCalls).toEqual([]);
});

test("an absent model mapping retains the configured default, while an empty mapping skips", () => {
  expect(selectIdleProbeModels([], "gpt-6.1-sol", ["gpt-6.1-sol"], false)).toEqual(["gpt-6.1-sol"]);
  expect(selectIdleProbeModels([], "gpt-6.1-sol", ["gpt-6.1-sol"], true)).toEqual([]);
});

test("idle probe prefers gpt-6.1-sol, then Terra, from the account model whitelist", () => {
  expect(selectIdleProbeModel(["gpt-5.6-terra", "gpt-6.1-sol"], "gpt-6.1-sol")).toBe("gpt-6.1-sol");
  expect(selectIdleProbeModel(["gpt-5.6-sol", "gpt-5.5"], "gpt-5.6-terra")).toBe("gpt-5.6-sol");
  expect(selectIdleProbeModel(["gpt-5.6-terra", "gpt-5.6-sol"], "gpt-5.6-terra")).toBe("gpt-5.6-terra");
  expect(selectIdleProbeModel(["gpt-5.5"], "gpt-5.6-terra")).toBeNull();
  expect(selectIdleProbeModel([], "gpt-5.6-terra")).toBe("gpt-5.6-terra");
});

test("idle probe falls back to the platform whitelist instead of an arbitrary JSONB key", () => {
  const preferred = ["gpt-6.1-sol", "gpt-5.6-terra", "gpt-5.6-sol"];
  expect(selectIdleProbeModel(["zzz-custom", "aaa-custom"], "gpt-6.1-sol", preferred)).toBeNull();
  expect(selectIdleProbeModel(["gpt-5.6-terra", "gpt-6.1-sol"], "gpt-6.1-sol", preferred)).toBe("gpt-6.1-sol");
  expect(selectIdleProbeModel(["G1-CUSTOM", "gpt-5.6-sol"], "gpt-6.1-sol", preferred)).toBe("gpt-5.6-sol");
});

test("idle probe keeps the full whitelist order for bounded model fallback", () => {
  const preferred = ["gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash"];
  expect(selectIdleProbeModels(
    ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-4-argon"],
    "gemini-4-argon",
    preferred,
  )).toEqual(["gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash"]);
  expect(selectIdleProbeModels(["legacy-model"], "gemini-4-argon", preferred)).toEqual([]);
  expect(selectIdleProbeModels([], "gemini-4-argon", preferred)).toEqual(["gemini-4-argon"]);
});

test("idle probe prefers the newest Gemini alias present in the account mapping", () => {
  const preferred = [
    "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash",
    "gemini-3.1-pro-preview", "gemini-3-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash",
  ];
  expect(selectIdleProbeModel(
    ["gemini-3.8-flash", "gemini-4-argon", "gemini-4-hydrogen"],
    "gemini-2.5-pro",
    preferred,
  )).toBe("gemini-4-argon");
  expect(selectIdleProbeModel(
    ["gemini-2.5-pro", "gemini-3.1-pro-preview", "gemini-4-argon"],
    "gemini-2.5-pro",
    preferred,
  )).toBe("gemini-4-argon");
  expect(selectIdleProbeModel(
    ["gemini-2.5-pro", "gemini-3.1-pro-preview"],
    "gemini-2.5-pro",
    preferred,
  )).toBe("gemini-3.1-pro-preview");
  expect(selectIdleProbeModel(
    ["legacy-gemini"],
    "gemini-4-argon",
    preferred,
  )).toBeNull();
});

test("idle probe reconciliation repairs a persisted private group removed by a bulk account update", async () => {
  const ensured: number[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    ensure: async (accountId: number) => {
      ensured.push(accountId);
      return { accountId, groupId: 51, keyCreated: false };
    },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, available_sample_count: 4, group_ids: [2, 3],
  }]), null, isolation as never);

  expect(await service.reconcile()).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
  expect(ensured).toEqual([369]);
});

test("idle probe reconciliation skips a persisted binding still present in the database", async () => {
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    ensure: async () => { throw new Error("must not reconcile an intact binding"); },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, available_sample_count: 4, group_ids: [2, 3, 51],
  }]), null, isolation as never);

  expect(await service.reconcile()).toMatchObject({ attempted: 0, succeeded: 0, failed: 0 });
});

test("explicit manual reconciliation is not truncated by the automatic provision limit", async () => {
  const ensured: number[] = [];
  const isolation = {
    bindingLookup: () => () => null,
    ensure: async (accountId: number) => {
      ensured.push(accountId);
      return { accountId, groupId: accountId + 100, keyCreated: true };
    },
  };
  const service = new IdleAccountProbeService(config, reads([
    {
      account_id: 28, account_name: "upstream-28", platform: "openai", priority: 300,
      account_status: "active", schedulable: true, available_sample_count: 4, group_ids: [2, 3],
    },
    {
      account_id: 29, account_name: "upstream-29", platform: "openai", priority: 300,
      account_status: "active", schedulable: true, available_sample_count: 4, group_ids: [2, 3],
    },
  ]), null, isolation as never);

  expect(await service.reconcile([28, 29])).toMatchObject({ attempted: 2, succeeded: 2, failed: 0 });
  expect(ensured).toEqual([28, 29]);
});

test("explicit manual reconciliation includes an error OpenAI API-key account", async () => {
  const ensured: number[] = [];
  const isolation = {
    bindingLookup: () => () => null,
    ensure: async (accountId: number) => {
      ensured.push(accountId);
      return { accountId, groupId: 146, keyCreated: true };
    },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 46, account_name: "upstream-46", platform: "openai", priority: 300,
    account_status: "error", schedulable: false, available_sample_count: 4, group_ids: [2, 3],
  }]), null, isolation as never);

  expect(await service.reconcile([46])).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
  expect(ensured).toEqual([46]);
});

test("idle probe usage follows monitor-user owned API keys", () => {
  expect(idleProbeRollingUsageSql).toContain("owner.email = 'monitor-user@sub2api.platform-infra.local'");
  expect(idleProbeRollingUsageSql).toContain("JOIN probe_keys p ON p.id = u.api_key_id");
  expect(idleProbeRollingUsageSql).toContain("JOIN probe_keys p ON p.id = o.api_key_id");
  expect(idleProbeRollingUsageSql).toContain("monitor_account.balance AS monitor_balance_usd");
  expect(idleProbeRollingUsageSql).toContain("NOW() AS monitor_balance_queried_at");
});

test("idle probe summary exposes only normalized monitor balance state", async () => {
  const service = new IdleAccountProbeService(config, reads([{
    success_requests: 8,
    error_requests: 2,
    sampled_accounts: 3,
    consumed_api_amount_usd: "0.125",
    first_sample_at: "2026-09-19T09:00:00.000Z",
    latest_sample_at: "2026-09-19T10:00:00.000Z",
    monitor_balance_usd: "1.75",
    monitor_balance_queried_at: "2026-09-19T10:00:01.000Z",
  }]), null);

  expect(await service.summary()).toEqual({
    rolling24Hours: {
      windowHours: 24,
      successRequests: 8,
      errorRequests: 2,
      requestAttempts: 10,
      sampledAccounts: 3,
      consumedApiAmountUsd: 0.125,
      firstSampleAt: "2026-09-19T09:00:00.000Z",
      latestSampleAt: "2026-09-19T10:00:00.000Z",
      source: "ordinary-usage-logs-probe-users",
    },
    monitorAccount: {
      balanceUsd: 1.75,
      status: "available",
      queriedAt: "2026-09-19T10:00:01.000Z",
    },
  });
});

test("idle probe summary marks zero balance depleted and invalid balance unknown", async () => {
  const depleted = new IdleAccountProbeService(config, reads([{ monitor_balance_usd: "0" }]), null);
  expect((await depleted.summary()).monitorAccount).toMatchObject({ balanceUsd: 0, status: "depleted" });

  const unknown = new IdleAccountProbeService(config, reads([{ monitor_balance_usd: "not-a-number" }]), null);
  expect((await unknown.summary()).monitorAccount).toMatchObject({ balanceUsd: null, status: "unknown" });
});

test("automatic idle probe planning uses one queued database query", async () => {
  let queries = 0;
  const client = reads([]);
  const query = client.query.bind(client);
  client.query = async (request) => {
    queries += 1;
    return await query(request);
  };
  const service = new IdleAccountProbeService(config, client, null);

  expect(await service.plan([], "automatic")).toMatchObject({
    databaseQueries: 1,
    rolling24Hours: null,
  });
  expect(queries).toBe(1);
});

test("idle probe request jitter includes both configured boundaries", () => {
  expect(idleProbeRequestJitterMs(1000, 3000, () => 0)).toBe(1000);
  expect(idleProbeRequestJitterMs(1000, 3000, () => 0.999999)).toBe(3000);
});

test("idle probe keeps a missing http status as null in model attempts", async () => {
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async () => ({
      classification: "error", answerClassification: "not_assessed", errorMarker: "request-timeout",
      httpStatus: null, ordinaryLogRecorded: false, qualityOk: false,
    }),
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
  }]), {} as never, isolation as never);
  const result = await service.run([369], 1);
  expect(result.failed).toBe(1);
  expect((result.results as Array<Record<string, unknown>>)[0].modelAttempts).toMatchObject([
    { httpStatus: null, errorMarker: "request-timeout" },
  ]);
});

test("idle probe skips a concurrent round and uses the full per-account timeout", async () => {
  let calls = 0;
  let observedTimeoutMs = 0;
  let release = () => {};
  let markStarted = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async (_accountId: number, _model: string, timeoutMs: number) => {
      calls += 1;
      observedTimeoutMs = timeoutMs;
      markStarted();
      await gate;
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const runtime = {};
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
  }]), runtime as never, isolation as never);
  const first = service.run([369], 1);
  await started;
  const skipped = await service.run([369], 1);
  expect(skipped).toMatchObject({ skipped: true, reason: "in-flight" });
  expect(typeof skipped.runningSince).toBe("string");
  expect(typeof skipped.runningForMs).toBe("number");
  expect(Number(skipped.runningForMs)).toBeGreaterThanOrEqual(0);
  release();
  expect(observedTimeoutMs).toBe(120000);
  expect(await first).toMatchObject({
    planned: 1,
    ready: 1,
    unreadyAccountIds: [],
    attempted: 1,
    succeeded: 1,
    failed: 0,
    evidence: "isolated-user-api-key-responses-request",
    ordinaryLogRecorded: true,
  });
  expect(calls).toBe(1);
});

test("idle probe keeps concurrent rounds independent across scheduling scopes", async () => {
  let calls = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const isolation = {
    bindingLookup: () => (accountId: number) => ({ accountId, groupId: 51, keyCreated: false }),
    probe: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const scopedConfig = {
    ...config,
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          codex: { enabled: true, platform: "openai", eligibleGroupIds: [2], features: { idleProbe: true } },
          claude: { enabled: true, platform: "openai", eligibleGroupIds: [2], features: { idleProbe: true } },
        },
      },
    },
  } as unknown as AppConfig;
  const service = new IdleAccountProbeService(scopedConfig, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
  }]), {} as never, isolation as never);

  const first = service.run([369], 1, "codex");
  await Bun.sleep(1);
  const second = service.run([369], 1, "claude");
  expect(await second).toMatchObject({ skipped: false, attempted: 1, succeeded: 1 });
  release();
  expect(await first).toMatchObject({ skipped: false, attempted: 1, succeeded: 1 });
});

test("idle probe falls back to the next mapped model only for model-scoped failures", async () => {
  const modelConfig = {
    ...config,
    sub2api: {
      ...config.sub2api,
      idleProbe: {
        ...config.sub2api.idleProbe,
        platformModels: { openai: ["gpt-6.1-sol", "gpt-5.6-terra"] },
      },
    },
  } as unknown as AppConfig;
  const attempts: string[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async (_accountId: number, model: string) => {
      attempts.push(model);
      return model === "gpt-6.1-sol"
        ? { classification: "alive", answerClassification: "empty", httpStatus: 200,
            ordinaryLogRecorded: true, qualityOk: false }
        : { classification: "alive", answerClassification: "correct", httpStatus: 200,
            ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const service = new IdleAccountProbeService(modelConfig, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
    model_mapping_keys: ["gpt-5.6-terra", "gpt-6.1-sol"],
  }]), {} as never, isolation as never);

  const output = await service.run([369], 1);
  expect(output).toMatchObject({ ok: true, attempted: 1, succeeded: 1, failed: 0 });
  expect(attempts).toEqual(["gpt-6.1-sol", "gpt-5.6-terra"]);
  expect((output.results as Array<Record<string, unknown>>)[0]).toMatchObject({
    model: "gpt-5.6-terra",
    ok: true,
    modelAttempts: [
      { attempt: 1, model: "gpt-6.1-sol", ok: false, httpStatus: 200, answerClassification: "empty" },
      { attempt: 2, model: "gpt-5.6-terra", ok: true, httpStatus: 200, answerClassification: "correct" },
    ],
  });
});

test("idle probe does not burn alternate models on rate limits or upstream failures", async () => {
  const modelConfig = {
    ...config,
    sub2api: {
      ...config.sub2api,
      idleProbe: {
        ...config.sub2api.idleProbe,
        platformModels: { openai: ["gpt-6.1-sol", "gpt-5.6-terra"] },
      },
    },
  } as unknown as AppConfig;
  const attempts: string[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async (_accountId: number, model: string) => {
      attempts.push(model);
      return { classification: "rate-limited", answerClassification: "not_assessed", httpStatus: 429,
        ordinaryLogRecorded: true, qualityOk: false };
    },
  };
  const service = new IdleAccountProbeService(modelConfig, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
    model_mapping_keys: ["gpt-5.6-terra", "gpt-6.1-sol"],
  }]), {} as never, isolation as never);

  expect(await service.run([369], 1)).toMatchObject({ ok: false, attempted: 1, succeeded: 0, failed: 1 });
  expect(attempts).toEqual(["gpt-6.1-sol"]);
});

test("Codex prefers Astra over older mapped models in every configured group and without a mapping", async () => {
  const settings = loadConfig("config/api2business.example.yaml");
  const groups = settings.operations.upstreamSchedulingV2!.scopes.codex!.eligibleGroupIds;
  const queries: unknown[][] = [];
  const rows = groups.map(group => ({
    account_id: group, platform: "openai", group_ids: [group], account_status: "active", schedulable: true,
    model_mapping_keys: ["gpt-6.1-sol", "gpt-5.6-terra", "gpt-6.2-sol", "gpt-6.3-astra"],
  }));
  const service = new IdleAccountProbeService(settings, reads([...rows, {
    ...rows[0], account_id: 9999, model_mapping_keys: [], model_mapping_configured: false,
  }], queries), null);
  const plan = await service.plan([], "automatic", "codex");
  expect(queries[0]?.[1]).toBe(groups.join(","));
  expect(plan).toMatchObject({
    model: "gpt-6.3-astra",
    candidates: [...groups, 9999].map(accountId => ({ accountId, probeModel: "gpt-6.3-astra" })),
  });
});

test("UltraFast selects gpt-6.2-sol when an account does not map gpt-6.3-astra", async () => {
  const ultraConfig = loadConfig("config/api2business.example.yaml");
  const attempts: string[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 1660, groupId: 737, keyCreated: false }),
    probe: async (_accountId: number, model: string) => {
      attempts.push(model);
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true, httpStatus: 200 };
    },
  };
  const service = new IdleAccountProbeService(ultraConfig, reads([{
    account_id: 1660, account_name: "https://zoowyoo.xyz uf 0.2", platform: "openai",
    priority: 300, account_status: "active", schedulable: true, group_ids: [727, 737],
    model_mapping_keys: ["gpt-6.2-sol", "gpt-6.2-astra"],
  }]), {} as never, isolation as never);

  const plan = await service.plan([], "manual", "codex");
  expect(plan).toMatchObject({
    model: "gpt-6.3-astra",
    candidates: [{ accountId: 1660, probeModel: "gpt-6.2-sol", probeModels: ["gpt-6.2-sol"] }],
  });
  expect(await service.run([1660], 1, "codex")).toMatchObject({
    ok: true, attempted: 1, succeeded: 1, failed: 0,
    results: [{ accountId: 1660, model: "gpt-6.2-sol" }],
  });
  expect(attempts).toEqual(["gpt-6.2-sol"]);
});

test("UltraFast falls back from gpt-6.3-astra to gpt-6.2-sol on a model-scoped 404", async () => {
  const ultraConfig = loadConfig("config/api2business.example.yaml");
  const attempts: string[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 1661, groupId: 738, keyCreated: false }),
    probe: async (_accountId: number, model: string) => {
      attempts.push(model);
      return model === "gpt-6.3-astra"
        ? { classification: "error", httpStatus: 404, ordinaryLogRecorded: true, qualityOk: false }
        : { classification: "alive", httpStatus: 200, ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const service = new IdleAccountProbeService(ultraConfig, reads([{
    account_id: 1661, account_name: "https://xixiapi.cc uf 0.2", platform: "openai",
    priority: 128, account_status: "active", schedulable: true, group_ids: [727, 738],
    model_mapping_keys: ["gpt-6.3-astra", "gpt-6.2-sol"],
  }]), {} as never, isolation as never);

  const output = await service.run([1661], 1, "codex");
  expect(output).toMatchObject({ ok: true, attempted: 1, succeeded: 1, failed: 0 });
  expect(attempts).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
  expect((output.results as Array<Record<string, unknown>>)[0]).toMatchObject({
    model: "gpt-6.2-sol",
    modelAttempts: [
      { attempt: 1, model: "gpt-6.3-astra", ok: false, httpStatus: 404 },
      { attempt: 2, model: "gpt-6.2-sol", ok: true, httpStatus: 200 },
    ],
  });
});

test("idle probe reconciles the monitor wallet before a round", async () => {
  let balanceChecks = 0;
  const isolation = {
    ensureMonitorBalance: async () => {
      balanceChecks += 1;
      return { userId: 61, balanceUsd: 100, targetBalanceUsd: 100, replenished: balanceChecks === 1, observedAt: new Date().toISOString() };
    },
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async () => ({ classification: "alive", ordinaryLogRecorded: true, qualityOk: true }),
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
  }]), {} as never, isolation as never);

  expect(await service.run([369], 2)).toMatchObject({
    ok: true,
    monitorBalance: { userId: 61, balanceUsd: 100, replenished: true },
  });
  expect(balanceChecks).toBe(2);
});

test("idle probe does not claim an ordinary log when the gateway never responds", async () => {
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async () => ({ classification: "error", ordinaryLogRecorded: false, errorMarker: "request-timeout" }),
  };
  const runtime = { recoverAccounts: async () => {} };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [51],
  }]), runtime as never, isolation as never);

  expect(await service.run([369], 1)).toMatchObject({
    ok: false,
    attempted: 1,
    succeeded: 0,
    failed: 1,
    ordinaryLogRecorded: false,
  });
});

test("idle probe repairs a removed private group binding before probing", async () => {
  let probes = 0;
  let ensures = 0;
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    ensure: async (accountId: number) => {
      ensures += 1;
      return { accountId, groupId: 51, keyCreated: false };
    },
    probe: async () => {
      probes += 1;
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [2],
  }]), {} as never, isolation as never);

  expect(await service.run([369], 1)).toMatchObject({
    ok: true,
    attempted: 1,
    succeeded: 1,
    ready: 1,
    repairedAccountIds: [369],
    repairFailures: [],
    unreadyAccountIds: [],
    ordinaryLogRecorded: true,
  });
  expect(ensures).toBe(1);
  expect(probes).toBe(1);
});

test("idle probe exposes a binding repair failure instead of only marking it unready", async () => {
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    ensure: async () => { throw new Error("探活隔离账号绑定阶段失败：write timeout sk-secret-value"); },
    probe: async () => ({ classification: "alive", ordinaryLogRecorded: true, qualityOk: true }),
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [2],
  }]), {} as never, isolation as never);

  expect(await service.run([369], 1)).toMatchObject({
    ok: false,
    attempted: 0,
    ready: 0,
    repairedAccountIds: [],
    repairFailures: [{ accountId: 369, error: "探活隔离账号绑定阶段失败：write timeout [REDACTED]" }],
    unreadyAccountIds: [369],
  });
});

test("idle probe reports exhausted binding repair budget for every remaining account", async () => {
  const ensured: number[] = [];
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    ensure: async (accountId: number) => {
      ensured.push(accountId);
      return { accountId, groupId: 51, keyCreated: false };
    },
    probe: async () => ({ classification: "alive", ordinaryLogRecorded: true, qualityOk: true }),
  };
  const service = new IdleAccountProbeService(config, reads([369, 370].map((accountId) => ({
    account_id: accountId, account_name: `upstream-${accountId}`, platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [2],
  }))), {} as never, isolation as never);

  expect(await service.run([369, 370], 1)).toMatchObject({
    ok: false,
    ready: 1,
    repairedAccountIds: [369],
    repairFailures: [{ accountId: 370, error: "probe isolation repair budget exhausted" }],
    unreadyAccountIds: [370],
  });
  expect(ensured).toEqual([369]);
});

test("idle probe skips blocked accounts even when an explicit plan is stale", async () => {
  let probes = 0;
  const runtime = {};
  const isolation = {
    bindingLookup: () => () => ({ accountId: 369, groupId: 51, keyCreated: false }),
    probe: async () => { probes += 1; return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true }; },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 369, account_name: "upstream plus 0.05", platform: "openai", priority: 300,
    account_status: "error", schedulable: false,
  }]), runtime as never, isolation as never);

  expect(await service.run([369], 1)).toMatchObject({
    ok: true,
    attempted: 0,
    planned: 1,
    ready: 0,
    unreadyAccountIds: [369],
  });
  expect(probes).toBe(0);
});

test("idle probe sends every ready planned request concurrently", async () => {
  let active = 0;
  let peak = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const rows = Array.from({ length: 8 }, (_, index) => ({
    account_id: index + 1, account_name: `upstream-${index + 1}`, platform: "openai", priority: 300,
    account_status: "active", schedulable: true, group_ids: [index + 101],
  }));
  const runtime = { recoverAccounts: async () => {} };
  const isolation = {
    bindingLookup: () => (accountId: number) => ({ accountId, groupId: accountId + 100, keyCreated: false }),
    probe: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true };
    },
  };
  const service = new IdleAccountProbeService(config, reads(rows), runtime as never, isolation as never);
  const running = service.run([], 1);
  for (let waitedMs = 0; waitedMs < 100 && peak < 8; waitedMs += 5) await Bun.sleep(5);
  expect(peak).toBe(8);
  release();
  expect(await running).toMatchObject({ attempted: 8, succeeded: 8, probeConcurrency: "all-ready-candidates" });
});

test("cache mode uses platform evidence without sacrificing an observed hit", () => {
  expect(PROBE_COMPACT_CACHE_MIN_KNOWN_SAMPLES).toBe(20);
  expect(selectProbeCacheMode(0, 0, 0)).toBe("compact");
  expect(selectProbeCacheMode(19, 0, 0)).toBe("compact");
  expect(selectProbeCacheMode(20, 0, 0)).toBe("compact");
  expect(selectProbeCacheMode(0, 0, 5)).toBe("full");
  expect(selectProbeCacheMode(19, 0, 5)).toBe("full");
  expect(selectProbeCacheMode(20, 0, 5)).toBe("compact");
  expect(selectProbeCacheMode(20, 1, 5)).toBe("full");
  expect(selectProbeCacheMode(327, 255, 255)).toBe("full");
  expect(selectProbeCacheMode(Number.NaN, 0, 0)).toBe("compact");
});

test("scope idleProbeCacheMode overrides cache heuristics for plan and run", async () => {
  const scopedConfig = {
    ...config,
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          claude: {
            enabled: true, platform: "anthropic", eligibleGroupIds: [101],
            idleProbeCacheMode: "full", features: { idleProbe: true },
          },
        },
      },
    },
  } as unknown as AppConfig;
  const rows = [{
    account_id: 1, account_name: "cached", platform: "anthropic", priority: 300, account_status: "active",
    schedulable: true, group_ids: [101], cache_known_samples: 20, cache_hit_samples: 0,
    platform_cache_hit_samples: 0,
  }];
  const modes: string[] = [];
  const isolation = {
    bindingLookup: () => (accountId: number) => ({ accountId, groupId: 101, keyCreated: false }),
    probe: async (_accountId: number, _model: string, _timeout: number, _reasoning: string, mode: string) => {
      modes.push(mode);
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true, cacheMode: mode };
    },
  };
  const service = new IdleAccountProbeService(scopedConfig, reads(rows), {} as never, isolation as never);
  const plan = await service.plan([], "manual", "claude");
  expect((plan.candidates as Array<Record<string, unknown>>)[0]).toMatchObject({ accountId: 1, probeCacheMode: "full" });
  expect(await service.run([], 1, "claude")).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(modes).toEqual(["full"]);
});

test('scoped single-tool failure does not invoke math or retry another model', async () => {
  const codex = {platform:'openai',enabled:true,eligibleGroupIds:[51],features:{idleProbe:true},idleProbeModels:['test1','test2'],idleProbeMode:'codex-custom'};
  const testConfig = {...config, operations:{upstreamSchedulingV2:{enabled:true,scopes:{codex}}}} as unknown as AppConfig;
  const attempts: string[] = [];
  const isolation = {bindingLookup: () => ()=>({accountId:307,groupId:51}), automaticToolProbe:async (_accountId:number, model:string, mode:string)=>{
    attempts.push(`${mode}/${model}`); return {qualityOk:false,ordinaryLogRecorded:true,httpStatus:200,answerClassification:'call_type_mismatch'};
  }};
  const service = new IdleAccountProbeService(testConfig,reads([{account_id:307,account_name:'test',platform:'openai',account_status:'active',schedulable:true,group_ids:[51],model_mapping_keys:['test1','test2']}]),{} as never,isolation as never);
  expect(await service.run([],1,'codex')).toMatchObject({attempted:1,failed:1});
  expect(attempts).toEqual(['codex-custom/test1']);
});

test("OpenCode Free probes only the scope model using the full prefix", async () => {
  const scopedConfig = {
    ...config,
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          "opencode-free": {
            enabled: true, platform: "openai", eligibleGroupIds: [697],
            idleProbeModels: ["deepseek-v4.1-flash"], idleProbeCacheMode: "full",
            idleProbeCandidateLimit: 1, features: { idleProbe: true },
          },
        },
      },
    },
  } as unknown as AppConfig;
  const rows = [{
    account_id: 1, account_name: "free", platform: "openai", priority: 1, account_status: "active",
    schedulable: true, group_ids: [697], model_mapping_keys: ["gpt-6.1-sol", "deepseek-v4.1-flash"],
    cache_known_samples: 20, cache_hit_samples: 0, platform_cache_hit_samples: 0,
  }];
  const attempts: Array<{ model: string; mode: string }> = [];
  const queryParameters: unknown[][] = [];
  const isolation = {
    bindingLookup: () => (accountId: number) => ({ accountId, groupId: 697, keyCreated: false }),
    probe: async (_accountId: number, model: string, _timeout: number, _reasoning: string, mode: string) => {
      attempts.push({ model, mode });
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true, cacheMode: mode };
    },
  };
  const service = new IdleAccountProbeService(scopedConfig, reads(rows, queryParameters), {} as never, isolation as never);
  const plan = await service.plan([], "manual", "opencode-free");
  expect(plan).toMatchObject({ model: "deepseek-v4.1-flash", candidateLimit: 1, candidates: [{ probeModels: ["deepseek-v4.1-flash"], probeCacheMode: "full" }] });
  expect(queryParameters.some((parameters) => parameters[3] === 1)).toBeTrue();
  expect(await service.run([], 1, "opencode-free")).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(attempts).toEqual([{ model: "deepseek-v4.1-flash", mode: "full" }]);
});

test("OpenCode Free explicit manual probes stay untruncated by the automatic limit", async () => {
  const scopedConfig = {
    ...config,
    operations: {
      upstreamSchedulingV2: {
        enabled: true,
        scopes: {
          "opencode-free": {
            enabled: true, platform: "openai", eligibleGroupIds: [697],
            idleProbeCandidateLimit: 1, features: { idleProbe: true },
          },
        },
      },
    },
  } as unknown as AppConfig;
  const queryParameters: unknown[][] = [];
  const service = new IdleAccountProbeService(scopedConfig, reads([1, 2].map((accountId) => ({
    account_id: accountId, account_name: `free-${accountId}`, platform: "openai", priority: 1,
    account_status: "active", schedulable: true, group_ids: [697],
  })), queryParameters), null);

  const plan = await service.plan([1, 2], "manual", "opencode-free");
  expect(plan).toMatchObject({ candidateLimit: 1 });
  expect(queryParameters.some((parameters) => parameters[3] === 2)).toBeTrue();
});

test("cache evidence SQL is account-scoped, 24 hours, and counts only explicit cache fields", () => {
  expect(idleProbeCandidatesSql).toContain("cache_known_samples");
  expect(idleProbeCandidatesSql).toContain("cache_hit_samples");
  expect(idleProbeCandidatesSql).toContain("COUNT(*) FILTER (WHERE u.cache_read_tokens IS NOT NULL)");
  expect(idleProbeCandidatesSql).toContain("COUNT(*) FILTER (WHERE u.cache_read_tokens > 0)");
  expect(idleProbeCandidatesSql).toContain("u.created_at >= NOW() - INTERVAL '24 hours'");
  expect(idleProbeCandidatesSql).toContain("platform_cache_hit_samples");
  expect(idleProbeCandidatesSql).not.toContain("cache_read_tokens IS NULL AS");
});

test("compact cache mode is applied only to the planned candidate and stays visible in evidence", async () => {
  const rows = [
    { account_id: 1, account_name: "cached", platform: "anthropic", priority: 300, account_status: "active",
      schedulable: true, group_ids: [101], cache_known_samples: 300, cache_hit_samples: 240,
      platform_cache_hit_samples: 240 },
    { account_id: 2, account_name: "never-cached", platform: "anthropic", priority: 300, account_status: "active",
      schedulable: true, group_ids: [102], cache_known_samples: 320, cache_hit_samples: 0,
      platform_cache_hit_samples: 240 },
    { account_id: 3, account_name: "unknown-cache", platform: "anthropic", priority: 300, account_status: "active",
      schedulable: true, group_ids: [103], cache_known_samples: 0, cache_hit_samples: 0,
      platform_cache_hit_samples: 240 },
  ];
  const modes: Array<{ accountId: number; mode: string | undefined }> = [];
  const isolation = {
    bindingLookup: () => (accountId: number) => ({ accountId, groupId: accountId + 100, keyCreated: false }),
    probe: async (accountId: number, _model: string, _timeout: number, _reasoning: string, mode: string) => {
      modes.push({ accountId, mode });
      return { classification: "alive", ordinaryLogRecorded: true, qualityOk: true, cacheMode: mode };
    },
  };
  const service = new IdleAccountProbeService(config, reads(rows), { recoverAccounts: async () => {} } as never, isolation as never);
  const result = await service.run([], 1);
  expect(result).toMatchObject({ attempted: 3, succeeded: 3 });
  expect(modes.sort((left, right) => left.accountId - right.accountId))
    .toEqual([{ accountId: 1, mode: "full" }, { accountId: 2, mode: "compact" }, { accountId: 3, mode: "full" }]);
  const candidates = (result.results as Array<Record<string, unknown>>);
  expect(candidates.every((item) => item.response
    && typeof item.response === "object")).toBe(true);
});

test("coverage excludes configured model mismatches from probe gaps", async () => {
  const service = new IdleAccountProbeService(config, reads([{
    account_id: 1664, account_name: "astra-only", account_status: "active", schedulable: true,
    coverage_required: true, model_mapping_keys: ["gpt-6.3-astra"], model_mapping_configured: true,
    record_count: 0, usage_count: 0, error_count: 0, business_sample_count: 0,
  }]), null);
  const coverage = await service.coverage();
  expect(coverage).toMatchObject({ ok: true, targetCount: 0, missingCount: 0,
    modelSkippedAccountIds: [1664] });
  expect((coverage.accounts as Array<Record<string, unknown>>)[0]).toMatchObject({
    modelSkipped: true, coverageRequired: false, covered: true,
  });
});

test("idle probe coverage distinguishes business-traffic samples from probe gaps", async () => {
  expect(idleProbeCoverageSql).toContain("business_samples AS");
  expect(idleProbeCoverageSql).toContain("business_sample_count");
  const service = new IdleAccountProbeService(config, reads([
    {
      account_id: 1496, account_name: "https://flow-node.com plus 0.15", account_status: "active",
      schedulable: true, coverage_required: true, record_count: 0, usage_count: 0, error_count: 0,
      latest_record_at: null, business_sample_count: 37, business_latest_at: "2026-11-18T09:09:00Z",
    },
    {
      account_id: 1513, account_name: "https://api.laoliimage2.win gpt-guan 0.2", account_status: "active",
      schedulable: true, coverage_required: true, record_count: 2, usage_count: 2, error_count: 0,
      latest_record_at: "2026-11-18T09:05:00Z", business_sample_count: 0, business_latest_at: null,
    },
  ]), null);
  const coverage = await service.coverage(120);
  expect(coverage.ok).toBe(false);
  expect(coverage.missingCount).toBe(1);
  expect(coverage.trafficSampledMissingCount).toBe(1);
  expect(coverage.actionableMissingCount).toBe(0);
  expect(coverage.actionableMissingAccountIds).toEqual([]);
  expect((coverage.accounts as Array<Record<string, unknown>>)[0].trafficSampled).toBe(true);
});

test("automatic fingerprint sampling respects the ready batch and never applies to manual probes", async () => {
  const codex = {platform:"openai",enabled:true,eligibleGroupIds:[51],features:{idleProbe:true},
    idleProbeModels:["target"],idleProbeMode:"codex-candy",fingerprintBatchSize:1,fingerprintThresholdPercent:95};
  const testConfig = {...config,operations:{upstreamSchedulingV2:{enabled:true,scopes:{codex}}}} as unknown as AppConfig;
  const sampled: number[] = [];
  const isolation = {bindingLookup: () => ()=>({groupId:51}),automaticToolProbe:async (id:number,...args:unknown[])=>{
    const fingerprint = args[4] as {parallelism:number;roundDeadline:number} | undefined;
    if (fingerprint?.parallelism === 2 && fingerprint.roundDeadline > Date.now()) sampled.push(id);
    return {qualityOk:false,ordinaryLogRecorded:true,httpStatus:200,answerClassification:"wrong_answer"};
  }};
  const candidates = [1,2].map(account_id=>({account_id,concurrency:4,platform:"openai",account_status:"active",
    schedulable:true,group_ids:[51],model_mapping_keys:["target"]}));
  const service = new IdleAccountProbeService(testConfig,reads(candidates),null,isolation as never);
  await service.run([],1,"codex");
  expect(sampled).toEqual([]);
  await service.run([],1,"codex",true);
  expect(sampled).toEqual([1]);
});

test.each([0, -0.5, 1, null])("only a verified exhausted probe wallet skips the batch, then rechecks (%p)", async balance => {
  let checks = 0, calls = 0;
  const isolation = {
    ensureMonitorBalance: async () => {
      checks++;
      if (checks > 1) return {balanceUsd:100, replenished:true};
      if (balance == null) throw new Error("private-admin-details");
      throw new ProbeRefillShortfall({userId:61, beforeUsd:balance, balanceUsd:balance,
        targetBalanceUsd:100, replenished:false, observedAt:new Date().toISOString()});
    },
    bindingLookup: () => () => ({accountId:369,groupId:51}),
    probe: async () => { calls++; return {classification:"alive", ordinaryLogRecorded:true, qualityOk:true}; },
  };
  const service = new IdleAccountProbeService(config, reads([{
    account_id:369, account_name:"probe", platform:"openai", priority:300,
    account_status:"active", schedulable:true, group_ids:[51],
  }]), {} as never, isolation as never);
  const output = await service.run([369], 2);
  const blocked = balance != null && balance <= 0;
  expect(checks).toBe(2);
  expect(calls).toBe(blocked ? 1 : 2);
  expect(output).toMatchObject({ok:!blocked, planned:2, attempted:calls, failed:0, succeeded:calls});
  if (blocked) expect(output.walletBlocked).toBe(1);
  expect(JSON.stringify(output)).not.toContain("private-admin-details");
});
