import { expect, test } from "bun:test";
import { loadConfig } from "./config";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { findAccountId, formatRate, formatUpstreamName, normalizeBaseUrl, parseUpstreamName, UpstreamManagementService, validateCapacity, validateGroupIds, validatePriority, validateRate, validateSuffix } from "./upstream-management";
import { providerActualCostUsd, upstreamCostBasisSql } from "./upstream-cost-sql";

test("quota cost basis follows native supplier standard cost", () => {
  expect(upstreamCostBasisSql("usage")).toBe("COALESCE(usage.total_cost, 0)");
});

test("provider actual cost removes downstream selling multiplier only with live rate evidence", () => {
  expect(providerActualCostUsd(14.861467, 1.2)).toBeCloseTo(17.8337604, 9);
  expect(providerActualCostUsd(214.4581706, null)).toBeNull();
});

test("quota query derates each billed row before applying the live upstream rate", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain("SUM(u.actual_cost / NULLIF(u.rate_multiplier, 0))");
  expect(source).toContain("saleRateMissingCount");
  expect(source).toContain("usage_buckets");
  expect(source).toContain("floor(extract(epoch FROM u.created_at) / 300)");
});

test("upstream names preserve historical six-decimal rates", () => {
  expect(normalizeBaseUrl("https://api.example.com/")).toBe("https://api.example.com");
  expect(normalizeBaseUrl("http://127.0.0.1:19094/v1")).toBe("http://127.0.0.1:19094/v1");
  expect(formatRate(0.045)).toBe("0.045");
  expect(formatUpstreamName("https://api.example.com/", "plus", 0.045)).toBe("https://api.example.com plus 0.045");
  expect(parseUpstreamName("https://api.example.com plus 0.045", "https://api.example.com")).toEqual({
    suffix: "plus",
    rateCnyPerApiUsd: 0.045,
  });
});

test("account rows recover the rate suffix when a wallet proxy changes base URL", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain('parseUpstreamName(String(row.name ?? ""), baseUrl) ?? parseUpstreamNameTail');
});

test("upstream inputs reject unsafe URLs, suffixes, and rates", () => {
  expect(() => normalizeBaseUrl("http://api.example.com")).toThrow("HTTPS URL");
  expect(() => normalizeBaseUrl("https://user:pass@api.example.com")).toThrow("HTTPS URL");
  expect(() => validateSuffix("plus space")).toThrow("后缀");
  expect(() => validateRate(0.0000001)).toThrow("6 位小数");
});

test("runtime mutation results can expose the account ID inside items", () => {
  expect(findAccountId({
    ok: true,
    operation: "create",
    items: [{ accountId: 123, actual: { accountId: 456 } }],
  })).toBe(123);
});

test("runtime mutation results accept account-shaped and nested data IDs", () => {
  expect(findAccountId({ ok: true, account: { id: 307 } })).toBe(307);
  expect(findAccountId({ ok: true, data: { account: { account_id: "308" } } })).toBe(308);
});

test("runtime upstream settings validate priority, capacity, and pool selection", () => {
  expect(validatePriority(1)).toBe(1);
  expect(validateCapacity(16)).toBe(16);
  expect(validateGroupIds([3, 2, 3])).toEqual([2, 3]);
  expect(() => validatePriority(0)).toThrow("初始优先级");
  expect(() => validateCapacity(0)).toThrow("并发容量");
  expect(() => validateGroupIds([])).toThrow("号池");
});

test("upstream creation bootstrap rate is YAML-owned", () => {
  const config = loadConfig("config/api2business.example.yaml");
  expect(config.operations.upstreamManagement.createBootstrapRateCnyPerApiUsd).toBe(1);
  expect(config.operations.upstreamManagement.unprobedFallbackRateCnyPerApiUsd).toBe(0.1);
});

test("scope capacity update applies every member and verifies native readback", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  let queryCount = 0;
  const queries: Array<Record<string, unknown>> = [];
  const reads = {
    query: async (input: Record<string, unknown>) => {
      queries.push(input);
      queryCount += 1;
      return { rows: queryCount === 1
        ? [
          { id: 1627, name: "free-a", platform: "openai", concurrency: 8, status: "active", schedulable: true },
          { id: 1628, name: "free-b", platform: "openai", concurrency: 1, status: "active", schedulable: true },
        ]
        : [
          { id: 1627, name: "free-a", platform: "openai", concurrency: 1, status: "active", schedulable: true },
          { id: 1628, name: "free-b", platform: "openai", concurrency: 1, status: "active", schedulable: true },
        ] };
    },
  } as unknown as Sub2ApiReadClient;
  const calls: Array<{ accountIds: number[]; concurrency: number; timeoutMs?: number }> = [];
  const runtime = {
    setAccountConcurrency: async (accountIds: number[], concurrency: number, timeoutMs?: number) => {
      calls.push({ accountIds, concurrency, timeoutMs });
      return { configured: accountIds.length };
    },
  } as never;
  const service = new UpstreamManagementService(config, reads, null, runtime);

  const result = await service.updateScopeCapacity("opencode-free");

  expect(calls).toEqual([{ accountIds: [1627, 1628], concurrency: 1, timeoutMs: 120000 }]);
  expect(result).toMatchObject({
    ok: true,
    scope: "opencode-free",
    capacity: 1,
    accountCount: 2,
    changedCount: 1,
    verifiedCount: 2,
  });
  expect(queries).toHaveLength(2);
  expect(queries[0]?.parameters).toEqual(["697", "openai"]);
});

test("scope capacity update skips native writes when every member is already aligned", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  let queryCount = 0;
  const reads = {
    query: async () => {
      queryCount += 1;
      return { rows: [
        { id: 1627, name: "free-a", platform: "openai", concurrency: 1, status: "active", schedulable: true },
        { id: 1628, name: "free-b", platform: "openai", concurrency: 1, status: "active", schedulable: true },
      ] };
    },
  } as unknown as Sub2ApiReadClient;
  const runtime = {
    setAccountConcurrency: async () => {
      throw new Error("aligned capacity must not write");
    },
  } as never;
  const service = new UpstreamManagementService(config, reads, null, runtime);

  const result = await service.updateScopeCapacity("opencode-free");

  expect(result).toMatchObject({
    ok: true,
    mutation: false,
    accountCount: 2,
    changedCount: 0,
    verifiedCount: 2,
    mutationResult: null,
  });
  expect(queryCount).toBe(1);
});

test("quota monitor excludes wallets from owning YAML", () => {
  const config = loadConfig("config/api2business.example.yaml");
  expect(config.operations.upstreamManagement.quotaMonitor.excludedWalletKeys).toContain("https://sub.api2business.com");
});

test("upstream create worker probes quota and synchronizes the detected rate", async () => {
  const source = await Bun.file(new URL("./worker.ts", import.meta.url)).text();
  const createBranch = source.slice(
    source.indexOf('if (pending.action === "create")'),
    source.indexOf('else if (pending.action === "update")'),
  );
  expect(createBranch).toContain("await upstreams.usage([accountId])");
  expect(createBranch).toContain("await upstreams.synchronizeDetectedRates");
  expect(createBranch).toContain("pending.input.rateWasSpecified");
  expect(createBranch).toContain("unprobedFallbackRateCnyPerApiUsd");
  expect(createBranch).toContain("await upstreams.update(accountId");
  expect(createBranch).toContain("await internal.upstreamUsageCache");
  expect(createBranch).toContain("result.detection = detected");
});

test("detected rate synchronization requires queued readback", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const synchronization = source.slice(
    source.indexOf("  async synchronizeDetectedRates("),
    source.indexOf("  async applyTemplate("),
  );
  expect(synchronization).toContain("await this.accountQuery(result.accountId)");
  expect(synchronization).toContain("探测费率写入后排队回读不一致");
  expect(synchronization).toContain("探测失败回退费率写入后排队回读不一致");
  expect(synchronization).toContain("未取得有效正倍率，已回退为");
});

test("upstream identity ignores the temporary rate for the same URL and suffix", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const identityQuery = source.slice(
    source.indexOf("  private async accountQueryByIdentity("),
    source.indexOf("  private async walletAccounts("),
  );
  expect(identityQuery).toContain("parseUpstreamName(name, baseUrl)?.suffix");
  expect(identityQuery).toContain("a.name LIKE RTRIM($2::text, '/') || ' ' || $3::text || ' %'");
});

test("account imports and scheduled sampling keep independent failure boundaries", async () => {
  const source = await Bun.file(new URL("./worker.ts", import.meta.url)).text();
  const workflows = await Bun.file(new URL("./workflows.ts", import.meta.url)).text();
  const temporal = await Bun.file(new URL("./temporal-client.ts", import.meta.url)).text();
  const importBranch = source.slice(
    source.indexOf('if (command.kind === "account.import")'),
    source.indexOf('if (command.kind === "account.lifecycle.detect")'),
  );
  expect(source).toContain('{ kind: "oauth.runtime.sample" }');
  expect(importBranch).toContain('job.state === "succeeded"');
  expect(importBranch).toContain("temporalGateway.submit");
  expect(importBranch).toContain("postImportOAuthSample");
  expect(importBranch).not.toContain("await operations.sampleOAuthRuntime()");
  expect(source).toContain('if (command.kind === "upstream.quota.sample")');
  expect(source).toContain('if (command.kind === "upstream.usage.sample")');
  expect(source).toContain('if (command.kind === "pool.quality.sample")');
  expect(workflows).toContain("Promise.allSettled");
  expect(workflows).toContain('{ kind: "oauth.runtime.sample" }');
  expect(workflows).toContain('{ kind: "upstream.usage.sample" }');
  expect(workflows).toContain('{ kind: "pool.quality.sample" }');
  expect(workflows).toContain("await sleep(input.intervalMs)");
  expect(temporal).toContain('`${legacyWorkflowId}-v3`');
  expect(temporal).toContain('`${legacyWorkflowId}-v2`');
  expect(source).not.toMatch(/await temporal\./u);
});

test("failover template uses the Sub2API native error_code schema", async () => {
  const config = await Bun.file(new URL("../config/api2business.example.yaml", import.meta.url)).text();
  const codexTemplate = await Bun.file(new URL("../config/failover-templates/codex.yaml", import.meta.url)).text();
  const parsed = loadConfig("config/api2business.example.yaml");
  const badResponseRule = parsed.operations.upstreamManagement.failoverRules.find(
    (rule) => rule.error_code === 400
      && rule.keywords.includes("bad_response_status_code")
      && rule.keywords.includes("openai_error"),
  );
  const unsupportedInputTypeRule = parsed.operations.upstreamManagement.failoverRules.find(
    (rule) => rule.error_code === 400
      && rule.keywords.includes("This input item type is not supported"),
  );
  const openAIErrorRules = parsed.operations.upstreamManagement.failoverRules.filter(
    (rule) => rule.keywords.includes("openai_error"),
  );
  expect(codexTemplate).toContain("errorCode: 502");
  expect(codexTemplate).toContain("Upstream HTTP/2 stream failed");
  expect(codexTemplate).toContain("Upstream connection or response failed");
  expect(codexTemplate).toContain("errorCode: 524");
  const laneLockRule = parsed.operations.upstreamManagement.failoverRules.find(
    (rule) => rule.error_code === 429 && rule.keywords.includes("Free usage limit reached"),
  );
  expect(laneLockRule?.keywords).toContain("our free model is holding this lane shut locally");
  expect(laneLockRule?.duration_minutes).toBe(30);
  expect(badResponseRule?.duration_minutes).toBe(3);
  expect(unsupportedInputTypeRule?.duration_minutes).toBe(3);
  expect(openAIErrorRules.map((rule) => rule.error_code)).toEqual([400]);
  const nonstreamUnavailableRule = parsed.operations.upstreamManagement.failoverRulesByPlatform.openai.find(
    (rule) => rule.error_code === 400 && rule.keywords.includes("当前分组无支持非流请求账号，请切换为流式请求。"),
  );
  expect(nonstreamUnavailableRule?.duration_minutes).toBe(3);
  const nonstreamDisabledRule = parsed.operations.upstreamManagement.failoverRulesByPlatform.openai.find(
    (rule) => rule.error_code === 400 && rule.keywords.includes(
      "Non-streaming requests are disabled. Set stream=true; Gemini clients must use streamGenerateContent.",
    ),
  );
  expect(nonstreamDisabledRule?.duration_minutes).toBe(3);
  const nonstreamUnavailableBody = JSON.stringify({ error: {
    message: "当前分组无支持非流请求账号，请切换为流式请求。",
    type: "nonstream_unavailable",
  } }).toLowerCase();
  expect(parsed.operations.upstreamManagement.failoverRulesByPlatform.openai.find((rule) =>
    rule.error_code === 400 && rule.keywords.some((keyword) =>
      nonstreamUnavailableBody.includes(keyword.toLowerCase())))
  ).toBe(nonstreamUnavailableRule);
  expect(parsed.operations.upstreamManagement.failoverRules
    .find((rule) => rule.error_code === 400)?.keywords)
    .not.toContain("ran out of room in the model's context window");
  expect(parsed.operations.upstreamManagement.failoverRules
    .flatMap((rule) => rule.keywords))
    .not.toContain("no available accounts");
  expect(parsed.operations.upstreamManagement.failoverRules
    .flatMap((rule) => rule.keywords))
    .not.toContain("gpt-5.6-luna");
  expect(codexTemplate).not.toContain("input must be a list");
  expect(codexTemplate).not.toContain("input exceeds the context window of this model");
  expect(codexTemplate).not.toContain("context_length_exceeded");
  expect(codexTemplate).not.toContain("maximum context length");
  const expectedModelRule = parsed.operations.upstreamManagement.failoverRules.find(
    (rule) => rule.error_code === 404 && rule.keywords.includes("model_not_found"),
  );
  expect(expectedModelRule?.keywords).toContain("model_not_found");
  expect(expectedModelRule?.keywords).toContain("not supported by any configured account");
  expect(expectedModelRule?.duration_minutes).toBe(3);
  expect(badResponseRule?.keywords).toContain("unknown provider for model gpt-6.1-sol");
  expect(badResponseRule?.keywords).toContain("Model gpt-5.4-mini has not been priced by the administrator yet.");
  expect(badResponseRule?.keywords).toContain("Only stream_options.include_usage is supported by this channel.");
  expect(codexTemplate).not.toContain("statusCode:");
  expect(codexTemplate).not.toMatch(/errorCode: 503[\s\S]*model_not_found/u);
  const serviceUnavailableRule = parsed.operations.upstreamManagement.failoverRules.find(
    (rule) => rule.error_code === 503 && rule.keywords.includes("service temporarily unavailable"),
  );
  expect(serviceUnavailableRule?.duration_minutes).toBe(3);
  expect(codexTemplate).toContain("description: 上游明确返回模型能力或 Provider 不支持、非流能力不可用、模型尚未定价、模型容量、工具调用上下文缺失、临时过载、包装层故障或供应商上下文空间故障；仅匹配完整稳定正文");
});

test("usage target discovery uses one queued database read", async () => {
  const originalFetch = globalThis.fetch;
  let databaseQueries = 0;
  globalThis.fetch = (async () => new Response(JSON.stringify({ mode: "unrestricted", usage: { total_tokens: 5 } }))) as unknown as typeof fetch;
  try {
    const config = loadConfig("config/api2business.example.yaml");
    const reads = {
      async query() {
        databaseQueries += 1;
        return {
          rows: [{ id: 8, name: "example", base_url: "https://api.example.com/v1", api_key: "sk-secret" }],
          queueDurationMs: 1,
          queryDurationMs: 2,
          totalDurationMs: 3,
          queryStartedAt: new Date().toISOString(),
          queryCompletedAt: new Date().toISOString(),
          deduplicated: false,
          cached: false,
        };
      },
      status() { throw new Error("not used"); },
    } as unknown as Sub2ApiReadClient;
    const service = new UpstreamManagementService(config, reads);
    const result = await service.usage([8, 9]);
    expect(databaseQueries).toBe(1);
    expect(result.databaseQueries).toBe(1);
    expect(result.targetCount).toBe(1);
    expect(result.unresolvedRequestedAccountIds).toEqual([9]);
    expect(JSON.stringify(result)).not.toContain("sk-secret");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("usage isolates non-HTTPS targets and continues querying supported accounts", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    return new Response(JSON.stringify({ mode: "unrestricted", usage: { total_tokens: 5 } }));
  }) as unknown as typeof fetch;
  try {
    const config = loadConfig("config/api2business.example.yaml");
    const reads = {
      async query() {
        return {
          rows: [
            { id: 1, name: "insecure", base_url: "http://api.example.com/v1", api_key: "sk-internal", status: "active", schedulable: true, account_api_amount_usd_total: "0" },
            { id: 2, name: "public", base_url: "https://api.example.com/v1", api_key: "sk-public", status: "active", schedulable: true, account_api_amount_usd_total: "1" },
            { id: 3, name: "loopback", base_url: "http://127.0.0.1:19094/v1", api_key: "sk-loopback", status: "active", schedulable: true, account_api_amount_usd_total: "0" },
          ],
          queueDurationMs: 1,
          queryDurationMs: 2,
          totalDurationMs: 3,
          queryStartedAt: new Date().toISOString(),
          queryCompletedAt: new Date().toISOString(),
          deduplicated: false,
          cached: false,
        };
      },
      status() { throw new Error("not used"); },
    } as unknown as Sub2ApiReadClient;
    const result = await new UpstreamManagementService(config, reads).usage([]);
    expect(result).toMatchObject({ ok: true, targetCount: 3, succeeded: 2, failed: 1 });
    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({
      accountId: 1,
      ok: false,
      error: "base_url 必须是没有凭据、查询参数和片段的 HTTPS URL",
    });
    expect(results[1]).toMatchObject({ accountId: 2, ok: true });
    expect(results[2]).toMatchObject({ accountId: 3, ok: true });
    expect(fetchCount).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain("sk-public");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("usage target query pre-aggregates usage before joining accounts", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain("WITH usage_totals AS (");
  expect(source).toContain("GROUP BY usage.account_id");
  expect(source).not.toContain("LEFT JOIN usage_logs usage ON usage.account_id = a.id");
});

test("rolling upstream output excludes OAuth usage", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toMatch(/LOWER\(a\.type\)\s*=\s*'apikey'/u);
  expect(source).toContain('upstreamCostBasisSql("usage")');
  expect(source).not.toContain("SUM(usage.total_cost)");
  expect(source).toContain("actual_cost is the user/API-key charge");
});

test("template application verifies persisted runtime fields through the queued reader", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain("upstream-template-verify");
  expect(source).toContain("runtime-template-readback-mismatch");
  expect(source).toContain("verifiedCount");
});

test("template application covers CommandCode accounts with its own rules", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain('normalized === "command_code"');
  expect(source).toContain("rulesByPlatform[normalized]");
});

test("template application skips a platform only when that platform has no rules", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  expect(source).toContain("LOWER(a.platform) IN ('openai', 'anthropic', 'grok', 'deepseek', 'opencode_go', 'command_code', 'gemini')");
  expect(source).toContain('reason: "platform-has-no-failover-template"');
  expect(source).toContain("skippedCount: skipped.length");
});

test("template application writes Grok rules without touching another platform", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform;
  const calls: Array<{ ids: number[]; platform?: string }> = [];
  const readResult = {
    queueDurationMs: 0,
    queryDurationMs: 0,
    totalDurationMs: 0,
    queryStartedAt: "",
    queryCompletedAt: "",
    deduplicated: false,
    cached: false,
  };
  const reads = {
    query: async (input: { kind?: string }) => ({
      ...readResult,
      rows: String(input.kind).includes("verify")
        ? [
          { id: 10, pool_mode: false, temp_enabled: true, temp_rules: rules.openai },
          { id: 1530, pool_mode: true, temp_enabled: true, temp_rules: rules.grok },
        ]
        : [
          { id: 10, platform: "openai" },
          { id: 1530, platform: "grok" },
        ],
    }),
    status: () => ({
      owner: "native-api",
      applicationName: "api2business-read-broker",
      connectionLimit: 1,
      queueDepth: 0,
      manualQueueDepth: 0,
      automaticQueueDepth: 0,
      active: false,
      activeKind: null,
      activeStartedAt: null,
      totalQueries: 0,
      deduplicatedQueries: 0,
      cacheHits: 0,
      queueTimeouts: 0,
      queryTimeouts: 0,
      connectionRecycles: 0,
      failedQueries: 0,
      maximumObservedDatabaseConcurrency: 0,
      lastCompletedAt: null,
      lastError: null,
    }),
  } as const;
  const runtime = {
    applyApiKeyFailoverTemplates: async (ids: number[], _timeoutMs?: number, platform?: string) => {
      calls.push({ ids, platform });
      return { accountIds: ids };
    },
  };
  const service = new UpstreamManagementService(
    config,
    reads as unknown as Sub2ApiReadClient,
    null,
    runtime as unknown as ConstructorParameters<typeof UpstreamManagementService>[3],
  );
  await expect(service.applyTemplate([10, 1530])).resolves.toMatchObject({
    ok: true,
    targetCount: 2,
    appliedCount: 2,
    skippedCount: 0,
    verifiedCount: 2,
    misalignedCount: 0,
  });
  expect(calls).toEqual([
    { ids: [10], platform: "openai" },
    { ids: [1530], platform: "grok" },
  ]);
});

test("template application separates converted DeepSeek from ordinary DeepSeek", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform.deepseek;
  let convertedRules: unknown = [];
  let regularRules: unknown = rules;
  const calls: Array<{ ids: number[]; platform?: string; policy?: { converted?: boolean; poolMode?: boolean; tempUnschedulableEnabled?: boolean; rules?: unknown[] } }> = [];
  const readResult = {
    queueDurationMs: 0,
    queryDurationMs: 0,
    totalDurationMs: 0,
    queryStartedAt: "",
    queryCompletedAt: "",
    deduplicated: false,
    cached: false,
  };
  const reads = {
    query: async (input: { kind?: string }) => ({
      ...readResult,
      rows: String(input.kind).includes("verify")
        ? [
          { id: 480, pool_mode: false, temp_enabled: true, temp_rules: regularRules },
          { id: 1554, pool_mode: true, temp_enabled: false, temp_rules: convertedRules },
        ]
        : [
          { id: 480, platform: "deepseek", base_url: "https://api.deepseek.com" },
          { id: 1554, platform: "deepseek", base_url: "https://sub.api2business.com" },
        ],
    }),
    status: () => ({
      owner: "native-api", applicationName: "api2business-read-broker", connectionLimit: 1,
      queueDepth: 0, manualQueueDepth: 0, automaticQueueDepth: 0, active: false,
      activeKind: null, activeStartedAt: null, totalQueries: 0, deduplicatedQueries: 0,
      cacheHits: 0, queueTimeouts: 0, queryTimeouts: 0, connectionRecycles: 0,
      failedQueries: 0, maximumObservedDatabaseConcurrency: 0, lastCompletedAt: null, lastError: null,
    }),
  } as const;
  const runtime = {
    applyApiKeyFailoverTemplates: async (ids: number[], _timeoutMs?: number, platform?: string, policy?: typeof calls[number]["policy"]) => {
      calls.push({ ids, platform, policy });
      return { accountIds: ids };
    },
  };
  const service = new UpstreamManagementService(
    config,
    reads as unknown as Sub2ApiReadClient,
    null,
    runtime as unknown as ConstructorParameters<typeof UpstreamManagementService>[3],
  );

  await expect(service.applyTemplate([480, 1554])).resolves.toMatchObject({
    ok: true,
    targetCount: 2,
    appliedCount: 2,
    verifiedCount: 2,
    misalignedCount: 0,
  });
  expect(calls).toEqual(expect.arrayContaining([
    expect.objectContaining({
      ids: [480], platform: "deepseek",
      policy: expect.objectContaining({ converted: false, poolMode: false, tempUnschedulableEnabled: true }),
    }),
    expect.objectContaining({
      ids: [1554], platform: "deepseek",
      policy: expect.objectContaining({ converted: true, poolMode: true, tempUnschedulableEnabled: false, rules: [] }),
    }),
  ]));
  regularRules = JSON.stringify(rules.map(rule => ({ ...rule, scope:"model" })));
  for (const [invalid,reason] of [["{private-invalid","invalid-template-json"],["null","invalid-template-shape"],
    [{}, "invalid-template-shape"],[[null],"invalid-template-shape"]]) {
    convertedRules = invalid;
    const readback = await service.applyTemplate([480,1554]);
    expect(readback).toMatchObject({ok:false, verified:[480], misaligned:[{accountId:1554,reason,rulesAligned:false}]});
    expect(JSON.stringify(readback)).not.toContain("private-invalid");
  }
});

test("updating a converted DeepSeek account restores pool mode and disables temporary scheduling", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const calls: Array<{ ids: number[]; patch: Record<string, unknown>; platform?: string }> = [];
  const row = {
    id: "1554", name: "https://sub.api2business.com plus 1", platform: "deepseek", type: "apikey",
    status: "active", schedulable: true, priority: 1, concurrency: 16, proxy_id: 0,
    base_url: "https://sub.api2business.com", pool_mode: false, group_ids: ["131"], group_names: ["deepseek"],
  };
  const reads = {
    query: async () => ({ rows: [row], queueDurationMs: 0, queryDurationMs: 0, totalDurationMs: 0,
      queryStartedAt: "", queryCompletedAt: "", deduplicated: false, cached: false }),
  } as unknown as Sub2ApiReadClient;
  const runtime = {
    configureApiKeyAccounts: async (ids: number[], patch: Record<string, unknown>, _timeoutMs?: number, platform?: string) => {
      calls.push({ ids, patch, platform });
      return { ok: true };
    },
  };
  const service = new UpstreamManagementService(
    config,
    reads,
    null,
    runtime as unknown as ConstructorParameters<typeof UpstreamManagementService>[3],
  );

  await service.update(1554, { groupIds: [131, 192] });

  expect(calls[0]).toMatchObject({
    ids: [1554],
    platform: "deepseek",
    patch: {
      group_ids: [131, 192],
      credentials: {
        pool_mode: true,
        temp_unschedulable_enabled: false,
        temp_unschedulable_rules: [],
      },
    },
  });
});

test("upstream creation preserves stable identity and exposes initialization to the worker", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const createBody = source.slice(source.indexOf("  async create(input:"), source.indexOf("  async update(id:"));
  expect(createBody).toContain("await this.runtime.configureApiKeyAccounts(");
  expect(createBody).toContain("this.probeIsolation?.get(resolvedAccountId)");
  expect(createBody).not.toContain("await this.probeIsolation.ensure(resolvedAccountId)");
  expect(createBody).toContain("const postProcess = async () =>");
  expect(createBody).toContain("settings.mutationTimeoutMs");
  expect(createBody).toContain("await postProcess();");
  expect(createBody).toContain('openai_responses_mode: "force_responses"');
  expect(createBody).toContain('onboarding: { status: "pending" }');
  expect(createBody).toContain("warnings.push");
});

test("recharge recovery covers every API-key account in the normalized wallet", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const rechargeBody = source.slice(source.indexOf("  async recharge(id:"), source.lastIndexOf("\n}"));
  expect(rechargeBody).toContain("await this.walletAccounts(account.baseUrl)");
  expect(rechargeBody).toContain("recoveredAccountIds.push(...recoveryTargets.map((candidate) => candidate.id))");
  expect(rechargeBody).toContain("walletAccountIds: walletAccounts.map");
  expect(rechargeBody).toContain("await this.runtime!.recoverAccounts(");
  expect(rechargeBody).not.toContain("await this.runtime!.recoverAccount(candidate.id)");
});

test("wallet recovery query filters the normalized wallet in SQL", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const wallet = source.slice(source.indexOf("  private async walletAccounts("), source.indexOf("  private async resolveCreatedAccount("));
  expect(wallet).toContain("regexp_replace(RTRIM(a.credentials->>'base_url', '/'), '/v1$', '') = $1::text");
  expect(wallet).toContain("parameters: [normalizeUpstreamWallet(baseUrl)]");
});

test("pause sets schedulable=false and verifies the native readback", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const pauseBody = source.slice(source.indexOf("  async pause(accountIds:"), source.indexOf("  async submitTemplate("));
  expect(pauseBody).toContain("await this.runtime.setSchedulableAccounts(ids, false");
  expect(pauseBody).toContain("readback.filter((account) => account && account.schedulable === false)");
  expect(pauseBody).toContain("上游暂停回读不一致");
  expect(pauseBody).not.toContain("DELETE FROM");
  expect(pauseBody).not.toContain("deleted_at = NOW");
});

test("new upstream runtime settings and failover template use one bulk update", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const postProcess = source.slice(source.indexOf("    const postProcess = async () =>"), source.indexOf("    await postProcess();"));
  expect(postProcess).toContain("await this.runtime.configureApiKeyAccounts(");
  expect(postProcess).toContain("temp_unschedulable_rules");
  expect(postProcess).not.toContain("applyApiKeyFailoverTemplates");
});

test("upstream update merges rename and failover template into one bulk update", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const updateBody = source.slice(source.indexOf("  async update(id:"), source.indexOf("  async recharge(id:"));
  expect(updateBody).toContain("await this.runtime.configureApiKeyAccounts([id]");
  expect(updateBody).toContain("...(name && name !== account.name ? { name } : {})");
  expect(updateBody).toContain("temp_unschedulable_rules");
  expect(updateBody).not.toContain("this.runtime.updateAccount(id");
  expect(updateBody).not.toContain("applyApiKeyFailoverTemplate(id");
});

test("detected rate synchronization uses the native bulk update API", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const synchronize = source.slice(source.indexOf("  async synchronizeDetectedRates("), source.indexOf("  async create(input:"));
  expect(synchronize).toContain("this.runtime.configureApiKeyAccounts([result.accountId], { name }");
  expect(synchronize).not.toContain("this.runtime.updateAccount(result.accountId, { name }");
});

test("keeps Codex and Claude templates as separate platform files", () => {
  const parsed = loadConfig("config/api2business.example.yaml");
  const codex = parsed.operations.upstreamManagement.failoverTemplates.codex;
  const claude = parsed.operations.upstreamManagement.failoverTemplates.claude;
  expect(codex.platform).toBe("openai");
  expect(claude.platform).toBe("anthropic");
  const anthropicInvalidRequestRule = claude.rules.find((rule) =>
    rule.error_code === 400 && rule.keywords.includes("请求参数或格式不正确"));
  expect(anthropicInvalidRequestRule?.duration_minutes).toBe(3);
  expect(anthropicInvalidRequestRule?.keywords).toEqual([
    "请求参数或格式不正确",
    "The request could not be processed. Please check the request parameters.",
  ]);
  const matchClaude = (status: number, body: unknown) => claude.rules.find((rule) =>
    rule.error_code === status && rule.keywords.some((keyword) =>
      JSON.stringify(body).toLowerCase().includes(keyword.toLowerCase())));
  const kiroInvalidRequest = { error: {
    code: "invalid_request",
    type: "invalid_request_error",
    message: "The request could not be processed. Please check the request parameters.",
  } };
  expect(matchClaude(400, kiroInvalidRequest)).toBe(anthropicInvalidRequestRule);
  expect(matchClaude(401, kiroInvalidRequest)).toBeUndefined();
  expect(matchClaude(400, { error: {
    type: "invalid_request_error", message: "max_tokens must be greater than zero",
  } })).toBeUndefined();
  expect(codex.rules.some((rule) => rule.keywords.includes(kiroInvalidRequest.error.message))).toBe(false);
  const codexOriginDownRule = codex.rules.find((rule) => rule.error_code === 521);
  expect(codexOriginDownRule?.duration_minutes).toBe(3);
  expect(codexOriginDownRule?.keywords).toEqual(expect.arrayContaining([
    "error code: 521",
    "status code: 521",
  ]));
  expect(codex.rules.find((rule) =>
    rule.error_code === 521 && rule.keywords.some((keyword) =>
      "error code: 521".includes(keyword.toLowerCase())))).toBe(codexOriginDownRule);
  expect(claude.rules.some((rule) => rule.keywords.includes("local_capacity_exhausted"))).toBe(true);
  expect(claude.rules.find((rule) => rule.error_code === 503)?.keywords).toEqual(expect.arrayContaining([
    "no available accounts",
    "no healthy account",
  ]));
  const accessForbiddenRule = claude.rules.find((rule) =>
    rule.error_code === 502 && rule.keywords.includes("upstream access forbidden"));
  expect(accessForbiddenRule?.duration_minutes).toBe(10);
  const forbiddenBody = JSON.stringify({ error: {
    message: "Upstream access forbidden, please contact administrator",
    type: "upstream_error",
  } }).toLowerCase();
  const firstForbiddenMatch = claude.rules.find((rule) =>
    rule.error_code === 502 && rule.keywords.some((keyword) => forbiddenBody.includes(keyword.toLowerCase())));
  expect(firstForbiddenMatch).toBe(accessForbiddenRule);
  const deletedGroupRule = claude.rules.find((rule) =>
    rule.error_code === 403 && rule.keywords.includes("API Key 所属分组已删除"));
  expect(deletedGroupRule?.duration_minutes).toBe(10);
  expect(claude.rules.find((rule) => rule.error_code === 403 && rule.keywords.some((keyword) =>
    JSON.stringify({ error: { message: "API Key 所属分组已删除" } }).toLowerCase().includes(keyword.toLowerCase()))))
    .toBe(deletedGroupRule);
  const incompleteStreamRule = claude.rules.find((rule) =>
    rule.error_code === 502 && rule.keywords.includes("Part of the response never arrived"));
  expect(incompleteStreamRule?.duration_minutes).toBe(3);
  expect(claude.rules.flatMap((rule) => rule.keywords)).toContain("api is at capacity");
  expect(claude.rules.find((rule) => rule.error_code === 520)?.duration_minutes).toBe(3);
  expect(claude.rules.flatMap((rule) => rule.keywords).some((keyword) => /gpt-/u.test(keyword))).toBe(false);
  const deepseek = parsed.operations.upstreamManagement.failoverTemplates.deepseek;
  expect(deepseek.platform).toBe("deepseek");
  const deepseekInvalidRequestRule = deepseek.rules.find((rule) =>
    rule.error_code === 400 && rule.keywords.includes("model_not_found"));
  expect(deepseekInvalidRequestRule?.keywords).toEqual(expect.arrayContaining([
    "model not found",
    "model_not_found",
    "invalid model",
  ]));
  expect(deepseekInvalidRequestRule?.keywords).not.toContain("invalid_request_error");
  expect(deepseekInvalidRequestRule?.keywords).not.toContain("请求参数错误");
  const grok = parsed.operations.upstreamManagement.failoverTemplates.grok;
  expect(grok.platform).toBe("grok");
  expect(grok.rules.some((rule) => rule.error_code === 502 && rule.keywords.includes("Upstream service temporarily unavailable"))).toBe(true);
  expect(grok.rules.flatMap((rule) => rule.keywords).some((keyword) => /gpt-/u.test(keyword))).toBe(false);
  expect(grok.rules.flatMap((rule) => rule.keywords)).not.toContain("upstream access forbidden");
  const opencode = parsed.operations.upstreamManagement.failoverTemplates.opencode;
  expect(opencode.platform).toBe("opencode_go");
  expect(opencode.rules).toHaveLength(5);
  expect(opencode.rules.some((rule) => rule.error_code === 403 && rule.keywords.includes("Workspace access denied"))).toBe(true);
  expect(opencode.rules.some((rule) => rule.error_code === 429 && rule.keywords.includes("Go usage limit exceeded"))).toBe(true);
  expect(opencode.rules.find((rule) => rule.error_code === 503)?.keywords)
    .toContain("Service temporarily unavailable");
  const gemini = parsed.operations.upstreamManagement.failoverTemplates.gemini;
  expect(gemini.platform).toBe("gemini");
  const matchGemini = (status: number, body: unknown) => gemini.rules.find((rule) =>
    rule.error_code === status && rule.keywords.some((keyword) =>
      JSON.stringify(body).toLowerCase().includes(keyword.toLowerCase())));
  expect(matchGemini(404, { error: { message: "Model gemini-4-argon is not available" } })?.duration_minutes).toBe(3);
  expect(matchGemini(400, { error: { code: 400, message: "The request could not be processed. Please check the request parameters." } })?.duration_minutes).toBe(3);
  expect(matchGemini(429, { error: { status: "RESOURCE_EXHAUSTED", message: "Too many requests. Please retry later." } })?.duration_minutes).toBe(3);
  expect(matchGemini(429, "RESOURCE_EXHAUSTED")?.duration_minutes).toBe(3);
  expect(matchGemini(502, "error code: 502")?.duration_minutes).toBe(3);
  expect(matchGemini(502, { error: { code: 404, message: 'Model "gemini-4-argon" is not supported by any configured account in this group' } })?.duration_minutes).toBe(3);
  expect(matchGemini(503, { error: { message: "No available Gemini accounts: no available accounts" } })?.duration_minutes).toBe(3);
  expect(parsed.operations.upstreamManagement.templateFiles).toEqual({
    codex: "config/failover-templates/codex.yaml",
    claude: "config/failover-templates/claude.yaml",
    grok: "config/failover-templates/grok.yaml",
    deepseek: "config/failover-templates/deepseek.yaml",
    opencode: "config/failover-templates/opencode.yaml",
    gemini: "config/failover-templates/gemini.yaml",
    commandcode: "config/failover-templates/commandcode.yaml",
  });
});

test("CommandCode scope has its own failover template", () => {
  const parsed = loadConfig("config/api2business.example.yaml");
  const commandcode = parsed.operations.upstreamManagement.failoverTemplates.commandcode;
  expect(commandcode.platform).toBe("command_code");
  const rules = parsed.operations.upstreamManagement.failoverRulesByPlatform.command_code;
  expect(rules).toBe(commandcode.rules);
  const matchCommandCode = (status: number, body: unknown) => rules.find((rule) =>
    rule.error_code === status && rule.keywords.some((keyword) =>
      JSON.stringify(body).toLowerCase().includes(keyword.toLowerCase())));
  expect(matchCommandCode(400, {
    error: {
      code: "BAD_REQUEST",
      message: "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
      type: "invalid_request_error",
    },
  })?.duration_minutes).toBe(10);
  expect(matchCommandCode(503, { error: { message: "Service temporarily unavailable", type: "api_error" } })?.duration_minutes).toBe(3);
});

test("pause reports uncovered models without blocking the pause", async () => {
  const source = await Bun.file(new URL("./upstream-management.ts", import.meta.url)).text();
  const pauseBody = source.slice(source.indexOf("  async pause(accountIds:"), source.indexOf("  async submitTemplate("));
  expect(pauseBody).toContain("const coverageWarnings = await this.pauseCoverageWarnings(ids)");
  expect(pauseBody).toContain("coverageWarnings,");
  const coverageBody = source.slice(source.indexOf("  private async pauseCoverageWarnings("), source.indexOf("  async submitTemplate("));
  expect(coverageBody).toContain("jsonb_object_keys");
  expect(coverageBody).toContain("COALESCE(a.schedulable, false) = true");
  expect(coverageBody).toContain("uncoveredModels");
});

test('quota monitor emits the public directory once, preserving cross-group buckets, missing rates and empty accounts', async () => {
  const config = loadConfig('config/api2business.example.yaml');
  const account = { account_id: 7, name: 'fixture', platform: 'openai', base_url: 'https://test.example',
    group_names: ['GPT 混池','GPT 保不降智'], status:'active', schedulable:true, private_field: 'must-not-leak' };
  const bucket = (groupName:string, amount:number, minute:string) => ({
    sampledAt:'2026-04-04T12:'+minute+':00Z',groupName,apiAmountUsd:amount,requestCount:1,
  });
  const resultRows = [
    { ...account, group_name:'GPT 混池', actual_div_sale_usd:2, usage_buckets:[bucket('GPT 混池',2,'30')] },
    { ...account, group_name:'GPT 保不降智', actual_div_sale_usd:4, usage_buckets:JSON.stringify([bucket('GPT 保不降智',4,'25')]) },
    { ...account, account_id:8, group_name:'GPT 混池', actual_div_sale_usd:2, sale_rate_missing_count:1, usage_buckets:[bucket('GPT 混池',2,'10')] },
    { ...account, account_id:9, group_name:null, actual_div_sale_usd:null, usage_buckets:null },
  ];
  const reads = {query:async (input:{sql:string})=>{
    expect(input.sql.match(/FROM usage_logs/gu)).toHaveLength(1);
    expect(input.sql).not.toContain('api_key');
    return {rows:resultRows};
  }} as unknown as Sub2ApiReadClient;
  const service = new UpstreamManagementService(config,reads);
  const rates = new Map([[7,0.5],[8,1],[9,1]]);
  const response = await service.quotaMonitorUsage([],rates);
  expect(JSON.stringify(response)).not.toContain('must-not-leak');
  const accounts = response.accounts as {id:number;walletKey:string}[];
  expect(accounts.map(a=>a.id)).toEqual([9,8,7]);
  expect(new Set(accounts.map(a=>a.walletKey)).size).toBe(1);
  const rows = response.rows as {apiAmountUsd:number|null;usageBuckets:{apiAmountUsd:number}[]}[];
  expect(rows.map(r=>r.apiAmountUsd)).toEqual([3,null,null,0]);
  expect(rows.flatMap(r=>r.usageBuckets).map(b=>b.apiAmountUsd)).toEqual([2,1]);
  expect(await service.quotaMonitorUsage([7],rates)).not.toHaveProperty('accounts');
});
