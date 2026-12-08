import { expect, test } from "bun:test";
import { Sub2ApiRuntimeService } from "./sub2api-runtime-service";
import type { Sub2ApiClient } from "./sub2api-client";
import type { ModelSyncPolicy } from "./model-sync-policy";

const deepSeekPolicy: ModelSyncPolicy = {
  automaticDisabledPlatforms: ["deepseek", "opencode_go", "command_code"],
  canonicalModels: {
    "deepseek-v4.1-flash": {
      aliases: ["DeepSeek-V4.1-Flash-1017", "DeepSeek-V4.1-Flash", "deepseek-v4.1-flash-1017"],
    },
  },
};

test("syncs upstream models through native bulk merge without replacing account credentials", async () => {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  let mapping: Record<string, string> = {};
  const client = {
    mutate: async (method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ method, path, body });
      if (path.endsWith("/models/sync-upstream")) {
        return { models: ["claude-sonnet-5", " claude-haiku-4-5-20251001 ", "claude-sonnet-5"] };
      }
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1520] };
    },
    getAccount: async () => ({ credentials: { base_url: "https://hyueapi.com", pool_mode: false, model_mapping: mapping }, credentials_status: { has_api_key: true } }),
  } as unknown as Sub2ApiClient;

  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.syncUpstreamModels([1520], 120000);

  expect(calls.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "POST", path: "/admin/accounts/1520/models/sync-upstream" },
    { method: "POST", path: "/admin/accounts/bulk-update" },
  ]);
  expect(calls[1]?.body).toEqual({
    account_ids: [1520],
    credentials: { model_mapping: {
      "claude-haiku-4-5-20251001": "claude-haiku-4-5-20251001",
      "claude-sonnet-5": "claude-sonnet-5",
    } },
  });
  expect(output).toEqual(expect.objectContaining({ ok: true, persisted: true, writeMode: "native-bulk-merge" }));
  expect(output.results).toEqual([expect.objectContaining({ accountId: 1520, modelCount: 2, persisted: true, writeMode: "native-bulk-merge", persistedModelCount: 2 })]);
});

test("merges a single model alias and preserves the other mapping keys and credentials", async () => {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  let mapping: Record<string, string> = { "kiro-opus-5-5": "kiro-opus-5-5", "claude-opus-5-5": "claude-opus-5-5" };
  const client = {
    getAccount: async () => ({ credentials: { base_url: "https://api.laoliimage2.win", model_mapping: { ...mapping } } }),
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ path, body });
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1524] };
    },
  } as unknown as Sub2ApiClient;
  const output = await new Sub2ApiRuntimeService(client).updateModelAlias(1524, "kiro-opus-5-5", "claude-opus-5-5", 120000);
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", body: {
    account_ids: [1524],
    credentials: { model_mapping: { "claude-opus-5-5": "claude-opus-5-5", "kiro-opus-5-5": "claude-opus-5-5" } },
  } }]);
  expect(output).toEqual(expect.objectContaining({
    ok: true, accountId: 1524, model: "kiro-opus-5-5",
    previousTarget: "kiro-opus-5-5", target: "claude-opus-5-5", mappingKeyCount: 2,
    rollback: { model: "kiro-opus-5-5", target: "kiro-opus-5-5" },
  }));
});

test("adds a missing alias key when the same upstream model is already mapped", async () => {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  let mapping: Record<string, string> = { "DeepSeek-V4.1-Flash": "DeepSeek-V4.1-Flash" };
  const client = {
    getAccount: async () => ({ credentials: { base_url: "https://qianfan.baidubce.com/v2", model_mapping: { ...mapping } } }),
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ path, body });
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1554] };
    },
  } as unknown as Sub2ApiClient;
  const output = await new Sub2ApiRuntimeService(client).updateModelAlias(1554, "deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 120000);
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", body: {
    account_ids: [1554],
    credentials: { model_mapping: { "DeepSeek-V4.1-Flash": "DeepSeek-V4.1-Flash", "deepseek-v4.1-flash": "DeepSeek-V4.1-Flash" } },
  } }]);
  expect(output).toEqual(expect.objectContaining({
    ok: true, accountId: 1554, model: "deepseek-v4.1-flash", previousTarget: null, created: true,
    target: "DeepSeek-V4.1-Flash", mappingKeyCount: 2, rollback: { deleteModel: "deepseek-v4.1-flash" },
  }));
});

test("repairs an alias that still points to an obsolete upstream name", async () => {
  let mapping: Record<string, string> = {
    "deepseek-v4.1-flash": "deepseek-v4-flash",
    "deepseek-v4-pro": "deepseek-v4-pro",
  };
  const client = {
    getAccount: async () => ({ credentials: { model_mapping: { ...mapping } } }),
    mutate: async (_method: string, _path: string, body?: Record<string, unknown>) => {
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1554] };
    },
  } as unknown as Sub2ApiClient;
  const output = await new Sub2ApiRuntimeService(client).updateModelAlias(
    1554, "deepseek-v4.1-flash", "deepseek-v4.1-flash", 120000,
  );
  expect(mapping["deepseek-v4.1-flash"]).toBe("deepseek-v4.1-flash");
  expect(output).toEqual(expect.objectContaining({
    ok: true, previousTarget: "deepseek-v4-flash", target: "deepseek-v4.1-flash", persisted: true,
  }));
});

test("rejects a same-key alias only after confirming the persisted value is unchanged", async () => {
  let reads = 0;
  const client = {
    getAccount: async () => {
      reads += 1;
      return { credentials: { model_mapping: { "deepseek-v4.1-flash": "deepseek-v4.1-flash" } } };
    },
    mutate: async () => ({ success: 1, failed: 0, success_ids: [1554] }),
  } as unknown as Sub2ApiClient;
  await expect(new Sub2ApiRuntimeService(client).updateModelAlias(
    1554, "deepseek-v4.1-flash", "deepseek-v4.1-flash", 120000,
  )).rejects.toThrow("already maps to itself");
  expect(reads).toBe(1);
});

test("refuses to invent an alias for an upstream model the account never mapped", async () => {
  let mapping: Record<string, string> = { "gpt-6.1-sol": "gpt-6.1-sol" };
  const client = {
    getAccount: async () => ({ credentials: { model_mapping: { ...mapping } } }),
    mutate: async () => ({ success: 1, failed: 0, success_ids: [479] }),
  } as unknown as Sub2ApiClient;
  await expect(new Sub2ApiRuntimeService(client).updateModelAlias(479, "deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 120000))
    .rejects.toThrow("no model mapping key");
});

test("failed upstream model discovery preserves the last available model mapping", async () => {
  const mapping = { "gpt-6.1-sol": "gpt-6.1-sol" };
  const writes: string[] = [];
  const client = {
    getAccount: async () => ({ credentials: { model_mapping: mapping } }),
    mutate: async (_method: string, path: string) => {
      writes.push(path);
      throw new Error("upstream model list HTTP 503");
    },
  } as unknown as Sub2ApiClient;
  await expect(new Sub2ApiRuntimeService(client).syncUpstreamModels([479]))
    .rejects.toThrow("upstream model list HTTP 503");
  expect(writes).toEqual(["/admin/accounts/479/models/sync-upstream"]);
  expect(mapping).toEqual({ "gpt-6.1-sol": "gpt-6.1-sol" });
});

test("continues a multi-account model sync after one account fails", async () => {
  const mappings: Record<number, Record<string, string>> = {};
  const client = {
    getAccount: async (id: number) => ({
      id,
      platform: "gemini",
      credentials: { base_url: "https://example.test", model_mapping: { ...(mappings[id] ?? {}) } },
    }),
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      const accountId = Number(path.match(/accounts\/(\d+)\//u)?.[1] ?? (body?.account_ids as number[] | undefined)?.[0]);
      if (path.endsWith("/models/sync-upstream")) {
        if (accountId === 2) throw new Error("upstream model list HTTP 503 sk-should-not-leak");
        return { models: ["gemini-4-argon"] };
      }
      mappings[accountId] = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [accountId] };
    },
  } as unknown as Sub2ApiClient;

  const output = await new Sub2ApiRuntimeService(client)
    .syncUpstreamModels([1, 2], 120000, undefined, { continueOnError: true });

  expect(output.ok).toBe(false);
  expect(output.results).toEqual([expect.objectContaining({ accountId: 1, persisted: true })]);
  expect(output.failures).toEqual([{
    accountId: 2,
    ok: false,
    error: "upstream model list HTTP 503 [REDACTED]",
  }]);
});

test("syncs DeepSeek aliases under the canonical model key", async () => {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  let mapping: Record<string, string> = {
    "DeepSeek-V4.1-Flash": "DeepSeek-V4.1-Flash",
    "deepseek-v4.1-flash": "deepseek-v4.1-flash",
  };
  const client = {
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ path, body });
      if (path.endsWith("/models/sync-upstream")) {
        return { models: ["DeepSeek-V4.1-Flash", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash"] };
      }
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1620] };
    },
    getAccount: async () => ({
      id: 1620,
      platform: "deepseek",
      priority: 100,
      credentials: { base_url: "https://deepseek.example", model_mapping: mapping },
    }),
  } as unknown as Sub2ApiClient;

  const output = await new Sub2ApiRuntimeService(client).syncUpstreamModels([1620], 120000, deepSeekPolicy);
  expect((calls[1]?.body?.credentials as Record<string, unknown>).model_mapping).toEqual({
    "deepseek-v4.1-flash": "deepseek-v4.1-flash",
  });
  expect(output.results).toEqual([expect.objectContaining({
    accountId: 1620,
    platform: "deepseek",
    mappingAfter: { "deepseek-v4.1-flash": "deepseek-v4.1-flash" },
    canonicalMappings: [{ canonical: "deepseek-v4.1-flash", value: "deepseek-v4.1-flash" }],
  })]);
});

test("rejects model sync when a non-mapping account field changes", async () => {
  let mapping: Record<string, string> = {};
  let reads = 0;
  const client = {
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      if (path.endsWith("/models/sync-upstream")) return { models: ["deepseek-v4.1-flash"] };
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1621] };
    },
    getAccount: async () => {
      reads += 1;
      return {
        id: 1621,
        platform: "deepseek",
        priority: reads === 3 ? 99 : 100,
        credentials: { base_url: "https://deepseek.example", model_mapping: mapping },
      };
    },
  } as unknown as Sub2ApiClient;

  await expect(new Sub2ApiRuntimeService(client).syncUpstreamModels([1621], 120000, deepSeekPolicy))
    .rejects.toThrow("changed non-mapping account fields");
});

test("accepts upstream metadata refreshed by model discovery without relaxing the mapping-write check", async () => {
  let mapping: Record<string, string> = {};
  let reads = 0;
  const client = {
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      if (path.endsWith("/models/sync-upstream")) return { models: ["deepseek-v4.1-flash"] };
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1623] };
    },
    getAccount: async () => {
      reads += 1;
      return {
        id: 1623,
        platform: "deepseek",
        priority: 100,
        extra: reads === 1 ? { upstream_model_metadata: { synced_at: "before" } } : { upstream_model_metadata: { synced_at: "after" } },
        credentials: { base_url: "https://deepseek.example", model_mapping: mapping },
      };
    },
  } as unknown as Sub2ApiClient;
  const output = await new Sub2ApiRuntimeService(client).syncUpstreamModels([1623], 120000, deepSeekPolicy);
  expect(output).toEqual(expect.objectContaining({ ok: true, persisted: true }));
  expect(reads).toBe(3);
});

test("persists temporary aliases pointing at the canonical upstream value", async () => {
  let mapping: Record<string, string> = {};
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    mutate: async (_method: string, path: string, body?: Record<string, unknown>) => {
      if (path.endsWith("/models/sync-upstream")) {
        return { models: ["DeepSeek-V4.1-Flash", "deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash"] };
      }
      calls.push(body ?? {});
      mapping = ((body?.credentials as Record<string, unknown>).model_mapping ?? {}) as Record<string, string>;
      return { success: 1, failed: 0, success_ids: [1622] };
    },
    getAccount: async () => ({
      id: 1622,
      platform: "command_code",
      credentials: { base_url: "https://command.example", model_mapping: mapping },
    }),
  } as unknown as Sub2ApiClient;
  const transitional: ModelSyncPolicy = {
    ...deepSeekPolicy,
    canonicalModels: {
      "deepseek-v4.1-flash": {
        ...deepSeekPolicy.canonicalModels["deepseek-v4.1-flash"]!,
        retainAliasesUntil: "2999-01-01T00:00:00Z",
      },
    },
  };
  const output = await new Sub2ApiRuntimeService(client).syncUpstreamModels([1622], 120000, transitional);
  expect(calls[0]?.credentials).toEqual({ model_mapping: {
    "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
    "DeepSeek-V4.1-Flash-1017": "deepseek/deepseek-v4.1-flash",
    "DeepSeek-V4.1-Flash": "deepseek/deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash",
  } });
  expect(output.results).toEqual([expect.objectContaining({
    mappingAfter: {
      "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
      "DeepSeek-V4.1-Flash-1017": "deepseek/deepseek-v4.1-flash",
      "DeepSeek-V4.1-Flash": "deepseek/deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash",
    },
    canonicalMappings: [{ canonical: "deepseek-v4.1-flash", value: "deepseek/deepseek-v4.1-flash" }],
  })]);
});

test("imports Grok OAuth through native batch create and preserves Grok fields", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return { success: 1, failed: 0, results: [{ id: 451, success: true }] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.importAccounts({
    operationKey: "grok-import-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{ name: "grok-a", platform: "grok", type: "oauth", credentials: { account_id: "grok-a", access_token: "token" } }] }),
    priority: 1, capacity: 16, groupIds: [6], proxyId: 14, proxyCandidateIds: [14], perAccountProxy: false,
  });
  expect(calls[0]?.path).toBe("/admin/accounts/batch");
  expect(calls[0]?.body).toEqual({ accounts: [expect.objectContaining({ platform: "grok", type: "oauth", priority: 1, concurrency: 16, load_factor: 1, proxy_id: 14, group_ids: [6] })] });
  expect(output).toEqual(expect.objectContaining({ ok: true, result: expect.objectContaining({ createdIds: [451], failed: 0 }) }));
});

test("keeps OpenAI OAuth on the codex-session import endpoint", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    return { failed: 0, items: [{ index: 1, account_id: 452, action: "created" }] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.importAccounts({
    operationKey: "openai-import-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{ name: "codex-a", platform: "openai", type: "oauth", credentials: { access_token: "token" } }] }),
    priority: 1, capacity: 16, rateMultiplier: 1000, groupIds: [2, 3], proxyId: 14, proxyCandidateIds: [14], perAccountProxy: false,
  });
  expect(calls[0]).toEqual(expect.objectContaining({
    path: "/admin/accounts/import/codex-session",
    body: expect.objectContaining({
      update_existing: true,
      load_factor: 1000,
      contents: [expect.any(String)],
    }),
    timeoutMs: 120000,
  }));
  const imported = JSON.parse((calls[0]!.body.contents as string[])[0]!);
  expect(imported.model_mapping).toMatchObject({ "gpt-5.2": "gpt-5.2", "gpt-6.1-sol": "gpt-6.1-sol" });
  expect(imported.model_mapping).not.toHaveProperty("gpt-4o-audio-preview");
  expect(imported.model_mapping).not.toHaveProperty("gpt-4o-realtime-preview");
  expect(calls[1]).toEqual(expect.objectContaining({
    path: "/admin/accounts/bulk-update",
    body: expect.objectContaining({ account_ids: [452] }),
    timeoutMs: 120000,
  }));
});

test("persists the default OpenAI OAuth model mapping after codex-session import", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    if (path === "/admin/accounts/import/codex-session") return { failed: 0, items: [{ index: 1, account_id: 456, action: "created" }] };
    return { success: 1, failed: 0, success_ids: [456] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.importAccounts({
    operationKey: "openai-model-mapping-persist-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{ platform: "openai", type: "oauth", credentials: { access_token: "token" } }] }),
    priority: 1, capacity: 16, rateMultiplier: 1000, groupIds: [2, 3], proxyId: 0,
    proxyCandidateIds: [0], perAccountProxy: false,
  });
  expect(calls[1]).toEqual(expect.objectContaining({
    path: "/admin/accounts/bulk-update",
    body: expect.objectContaining({
      account_ids: [456],
      credentials: { model_mapping: expect.objectContaining({ "gpt-5.6": "gpt-5.6" }) },
    }),
  }));
  expect((calls[1]?.body.credentials as Record<string, unknown>).model_mapping).not.toHaveProperty("gpt-5.6-luna");
});

test("uses native batch create when OpenAI preflight proves every account is new", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    return { success: 1, failed: 0, results: [{ id: 453, success: true }] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.importAccounts({
    operationKey: "openai-create-only-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{
      name: "codex-new", platform: "openai", type: "oauth",
      credentials: { access_token: "token", refresh_token: "refresh", chatgpt_user_id: "user-new" },
    }] }),
    priority: 1, capacity: 16, groupIds: [2, 3], proxyId: 14,
    proxyCandidateIds: [14], perAccountProxy: false, createOnly: true,
  });
  expect(calls[0]).toEqual(expect.objectContaining({
    path: "/admin/accounts/batch",
    body: { accounts: [expect.objectContaining({
      platform: "openai", type: "oauth", priority: 1, concurrency: 16,
      load_factor: 1, proxy_id: 14, group_ids: [2, 3], confirm_mixed_channel_risk: true,
      credentials: expect.objectContaining({
        model_mapping: expect.not.objectContaining({ "gpt-5.6-luna": expect.anything() }),
      }),
      extra: expect.objectContaining({ access_token_sha256: expect.any(String), import_source: "api2business-batch" }),
    })] },
    timeoutMs: 120000,
  }));
  expect(calls[1]).toEqual(expect.objectContaining({
    path: "/admin/accounts/bulk-update",
    body: expect.objectContaining({ account_ids: [453] }),
    timeoutMs: 120000,
  }));
  expect(output).toEqual(expect.objectContaining({
    ok: true,
    result: expect.objectContaining({ createdIds: [453], createdCount: 1, failed: 0 }),
  }));
});

test("keeps access-token-only OpenAI imports on the session normalization path", async () => {
  const calls: string[] = [];
  const client = { mutate: async (_method: string, path: string) => {
    calls.push(path);
    return { failed: 0, items: [{ index: 1, account_id: 454, action: "created" }] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.importAccounts({
    operationKey: "openai-access-only-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{
      name: "codex-access-only", platform: "openai", type: "oauth",
      credentials: { access_token: "token", chatgpt_user_id: "user-access-only" },
    }] }),
    priority: 1, capacity: 16, groupIds: [2, 3], proxyId: 14,
    proxyCandidateIds: [14], perAccountProxy: false, createOnly: true,
  });
  expect(calls).toEqual(["/admin/accounts/import/codex-session", "/admin/accounts/bulk-update"]);
});

test("keeps public-recovery OAuth imports unchanged when Luna restriction is disabled", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { failed: 0, items: [{ index: 1, account_id: 455, action: "created" }] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.importAccounts({
    operationKey: "public-recovery-import-test",
    importTimeoutMs: 120000,
    disableLunaByDefault: false,
    content: JSON.stringify({ accounts: [{ name: "recovered", platform: "openai", type: "oauth", credentials: { access_token: "token" } }] }),
    priority: 1, capacity: 16, rateMultiplier: 1000, groupIds: [2, 3], proxyId: 0,
    proxyCandidateIds: [0], perAccountProxy: false,
  });
  const contents = calls[0]?.body.contents as string[];
  expect(contents).toHaveLength(1);
  expect(JSON.parse(contents[0]!)).not.toHaveProperty("model_mapping");
});

test("disables Luna only for verified OpenAI OAuth accounts", async () => {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const client = {
    getAccount: async (id: number) => ({ id, platform: "openai", type: "oauth" }),
    mutate: async (method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ method, path, body });
      return { success: 2, failed: 0, success_ids: [1478, 1479] };
    },
  } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const result = await runtime.disableLunaForOpenAIOAuthAccounts([1479, 1478], 120000);
  expect(result).toMatchObject({ accountIds: [1478, 1479], configured: 2, lunaEnabled: false });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual(expect.objectContaining({
    method: "POST",
    path: "/admin/accounts/bulk-update",
    body: expect.objectContaining({ account_ids: [1478, 1479] }),
  }));
  const mapping = (calls[0]!.body!.credentials as Record<string, unknown>).model_mapping as Record<string, string>;
  expect(mapping).not.toHaveProperty("gpt-5.6-luna");
});

test("does not mutate non-OpenAI-OAuth accounts when disabling Luna", async () => {
  const calls: string[] = [];
  const runtime = new Sub2ApiRuntimeService({
    getAccount: async () => ({ platform: "openai", type: "apikey" }),
    mutate: async (_method: string, path: string) => { calls.push(path); return {}; },
  } as unknown as Sub2ApiClient);
  await expect(runtime.disableLunaForOpenAIOAuthAccounts([1480])).rejects.toThrow("not an OpenAI OAuth account");
  expect(calls).toEqual([]);
});

test("imports API-key accounts with load factor without changing billing multiplier", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return { account_created: 1, account_failed: 0 };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.importAccounts({
    operationKey: "api-key-import-test",
    importTimeoutMs: 120000,
    content: JSON.stringify({ accounts: [{ name: "api-key-a", platform: "openai", type: "apikey", credentials: { api_key: "redacted" } }] }),
    priority: 1, capacity: 16, rateMultiplier: 1000, groupIds: [3], proxyId: 14, proxyCandidateIds: [14], perAccountProxy: false,
  });
  expect(calls).toEqual([{ path: "/admin/accounts/data", body: expect.objectContaining({
    data: { accounts: [expect.objectContaining({ load_factor: 1000, credentials: expect.objectContaining({ api_key: "redacted" }) })], proxies: [] },
  }) }]);
  expect((calls[0]?.body.data as { accounts: Array<Record<string, unknown>> }).accounts[0]).not.toHaveProperty("rate_multiplier");
});

test("API-key creation uses the native batch endpoint and YAML-owned mutation timeout", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    return { id: 455 };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.createApiKeyAccount({ credentials: { api_key: "redacted" } }, "create-key", 120000);
  expect(calls).toEqual([{ path: "/admin/accounts/batch", body: {
    accounts: [expect.objectContaining({
      confirm_mixed_channel_risk: true,
      credentials: expect.objectContaining({ api_key: "redacted", temp_unschedulable_enabled: true }),
    })],
  }, timeoutMs: 120000 }]);
});

test("API-key creation selects the failover template from the account platform", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return { id: 456 };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(
    client,
    [{ error_code: 502, keywords: ["gpt upstream"], duration_minutes: 3 }],
    { anthropic: [{ error_code: 503, keywords: ["no available accounts"], duration_minutes: 10 }] },
  );
  await runtime.createApiKeyAccount({
    platform: "anthropic",
    type: "apikey",
    credentials: { api_key: "redacted" },
  }, "create-claude-key", 120000);
  const accounts = calls[0]?.body.accounts;
  const credentials = Array.isArray(accounts) ? (accounts[0] as Record<string, unknown>).credentials as Record<string, unknown> : {};
  expect(credentials.temp_unschedulable_rules).toEqual([
    { error_code: 503, keywords: ["no available accounts"], duration_minutes: 10 },
  ]);
  expect(JSON.stringify(credentials)).not.toContain("gpt upstream");
});

test("bulk API-key configuration without credentials preserves existing template fields", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return { success: 2, failed: 0, success_ids: [486, 487] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client, [{ error_code: 503, keywords: ["overloaded"], duration_minutes: 3 }]);
  await runtime.configureApiKeyAccounts([487, 486], {
    priority: 1,
    concurrency: 16,
    proxy_id: 3,
    group_ids: [2, 3],
  }, 120000);
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", body: expect.objectContaining({
    account_ids: [486, 487],
    priority: 1,
    concurrency: 16,
    proxy_id: 3,
    group_ids: [2, 3],
    confirm_mixed_channel_risk: true,
    credentials: {},
  }) }]);
});

test("account concurrency bulk update uses native capacity and verifies the reported count", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    return { success: 2, failed: 0, success_ids: [1627, 1628] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const result = await runtime.setAccountConcurrency([1628, 1627], 1, 120000);
  expect(result).toMatchObject({ accountIds: [1627, 1628], configured: 2, concurrency: 1 });
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", timeoutMs: 120000, body: {
    account_ids: [1627, 1628],
    concurrency: 1,
  } }]);
});

test("bulk API-key isolation patch preserves existing pool and template fields", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push(body);
    return { success: 1, failed: 0, success_ids: [488] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client, [], {
    anthropic: [{ error_code: 503, keywords: ["local_capacity_exhausted"], duration_minutes: 3 }],
  });

  await runtime.configureApiKeyAccounts([488], { group_ids: [161] }, 120000, "anthropic");

  const credentials = calls[0]?.credentials as Record<string, unknown>;
  expect(credentials).toEqual({});
});

test("converted DeepSeek accounts force pool mode and disable temporary scheduling", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { success: 1, failed: 0, success_ids: [1554] };
  } } as unknown as Sub2ApiClient;
  const deepseekRules = [{ error_code: 429, keywords: ["rate limited"], duration_minutes: 3 }];
  const runtime = new Sub2ApiRuntimeService(client, [], { deepseek: deepseekRules }, {
    platforms: ["deepseek"],
    baseUrls: ["https://sub.api2business.com"],
    poolMode: true,
    tempUnschedulableEnabled: false,
  });

  await runtime.configureApiKeyAccounts([1554], {
    credentials: { base_url: "https://sub.api2business.com" },
  }, 120000, "deepseek");

  expect(calls[0]?.body.credentials).toEqual({
    base_url: "https://sub.api2business.com",
    pool_mode: true,
    temp_unschedulable_enabled: false,
    temp_unschedulable_rules: [],
  });
});

test("ordinary DeepSeek accounts retain the platform non-pool template", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { success: 1, failed: 0, success_ids: [480] };
  } } as unknown as Sub2ApiClient;
  const deepseekRules = [{ error_code: 429, keywords: ["rate limited"], duration_minutes: 3 }];
  const runtime = new Sub2ApiRuntimeService(client, [], { deepseek: deepseekRules }, {
    platforms: ["deepseek"],
    baseUrls: ["https://sub.api2business.com"],
    poolMode: true,
    tempUnschedulableEnabled: false,
  });

  await runtime.configureApiKeyAccounts([480], {
    credentials: { base_url: "https://api.deepseek.com" },
  }, 120000, "deepseek");

  expect(calls[0]?.body.credentials).toEqual({
    base_url: "https://api.deepseek.com",
    temp_unschedulable_enabled: true,
    temp_unschedulable_rules: deepseekRules,
  });
});

test("bulk API-key template uses the YAML-owned mutation timeout", async () => {
  const calls: Array<{ path: string; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, _body: unknown, _key?: string, timeoutMs?: number) => {
    calls.push({ path, timeoutMs });
    return { success: 2, failed: 0 };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.applyApiKeyFailoverTemplates([478, 479], 120000);
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", timeoutMs: 120000 }]);
});

test("aligns recovered OAuth accounts with the frozen runtime configuration", async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ method, path, body, timeoutMs });
    return { success: 1, failed: 0, success_ids: [1476] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await runtime.alignRecoveredOAuthAccounts([1476], {
    priority: 1, capacity: 16, loadFactor: 1000, rateMultiplier: 1, groupIds: [2, 3], proxyId: 0,
    autoPauseOnExpired: true, status: "error", schedulable: false,
  }, 120000);
  expect(calls).toEqual([{ method: "POST", path: "/admin/accounts/bulk-update", timeoutMs: 120000, body: {
    account_ids: [1476], priority: 1, concurrency: 16, load_factor: 1000, rate_multiplier: 1,
    group_ids: [2, 3], proxy_id: 0, auto_pause_on_expired: true, status: "error", schedulable: false,
  } }]);
});

test("corrects account plan types with one native bulk credentials merge", async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ method, path, body });
    return { success: 2, failed: 0, success_ids: [400, 401] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.correctAccountPlanTypes([401, 400, 401], "k12");
  expect(calls).toEqual([{ method: "POST", path: "/admin/accounts/bulk-update", body: {
    account_ids: [400, 401], credentials: { plan_type: "k12" },
  } }]);
  expect(output).toEqual(expect.objectContaining({ accountIds: [400, 401], planType: "k12" }));
});

test("recovers a planned account batch with one native bulk request", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const runtime = new Sub2ApiRuntimeService({
    mutate: async (method: string, path: string, body: unknown) => {
      calls.push({ method, path, body });
      return { success: 3, failed: 0 };
    },
  } as never);

  expect(await runtime.recoverAccounts([9, 7, 8])).toMatchObject({ accountIds: [7, 8, 9], recovered: 3 });
  expect(calls).toEqual([{
    method: "POST",
    path: "/admin/accounts/bulk-update",
    body: { account_ids: [7, 8, 9], status: "active", schedulable: true },
  }]);
});

test("deletes accounts with one native batch request", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const runtime = new Sub2ApiRuntimeService({
    mutate: async (method: string, path: string, body: unknown, _key: string | undefined, timeoutMs: number | undefined) => {
      calls.push({ method, path, body, timeoutMs });
      return { total: 3, success: 3, failed: 0, success_ids: [9, 7, 8], failed_ids: [] };
    },
  } as never);

  expect(await runtime.deleteAccounts([9, 7, 8, 9], 60000)).toEqual({ deleted: 3, accountIds: [7, 8, 9] });
  expect(calls).toEqual([{
    method: "POST",
    path: "/admin/accounts/batch-delete",
    body: { account_ids: [7, 8, 9] },
    timeoutMs: 60000,
  }]);
});

test("updates accounts with the same priority in one native bulk request", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>, _key?: string, timeoutMs?: number) => {
    calls.push({ path, body, timeoutMs });
    return { success: 2, failed: 0, success_ids: [402, 403], failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.updatePriorities({ "403": 120, "402": 120 }, 30000);
  expect(calls).toEqual([{ path: "/admin/accounts/bulk-update", body: {
    account_ids: [402, 403], priority: 120,
  }, timeoutMs: 30000 }]);
  expect(output).toEqual({
    updated: 2,
    bulkUpdateCount: 1,
    bulkUpdates: [{ priority: 120, accountIds: [402, 403], updated: 2 }],
  });
});

test("updates distinct priorities concurrently inside the caller batch", async () => {
  let active = 0;
  let maximumActive = 0;
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await Bun.sleep(5);
    active -= 1;
    return { success: 1, failed: 0, success_ids: body.account_ids, failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  const output = await runtime.updatePriorities({ "404": 110, "405": 120, "406": 130 });
  expect(maximumActive).toBe(3);
  expect(output).toEqual(expect.objectContaining({ updated: 3, bulkUpdateCount: 3 }));
});

test("rejects a partial native bulk priority update", async () => {
  const client = { mutate: async () => ({
    success: 1,
    failed: 1,
    success_ids: [407],
    failed_ids: [408],
  }) } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  expect(runtime.updatePriorities({ "407": 140, "408": 140 })).rejects.toThrow(
    "Sub2API bulk priority update failed for accounts 408",
  );
});

test("waits for every concurrent bulk write before reporting one failure", async () => {
  let slowWriteFinished = false;
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    const accountIds = body.account_ids as number[];
    if (accountIds[0] === 409) {
      return { success: 0, failed: 1, success_ids: [], failed_ids: [409] };
    }
    await Bun.sleep(5);
    slowWriteFinished = true;
    return { success: 1, failed: 0, success_ids: accountIds, failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);
  await expect(runtime.updatePriorities({ "409": 150, "410": 160 })).rejects.toThrow(
    "Sub2API bulk priority update failed for accounts 409",
  );
  expect(slowWriteFinished).toBe(true);
});

test("reads exact priority snapshots from the native Sub2API account endpoint", async () => {
  const calls: Array<{ accountId: number; timeoutMs?: number }> = [];
  const client = {
    getAccount: async (accountId: number, timeoutMs?: number) => {
      calls.push({ accountId, timeoutMs });
      return { id: accountId, priority: accountId + 100, type: "apikey" };
    },
  } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);

  expect(await runtime.readAccountPriorities([403, 402, 403], 30000)).toEqual([
    { accountId: 402, priority: 502, accountType: "apikey" },
    { accountId: 403, priority: 503, accountType: "apikey" },
  ]);
  expect(calls).toEqual([
    { accountId: 402, timeoutMs: 30000 },
    { accountId: 403, timeoutMs: 30000 },
  ]);
});

test("rejects malformed native priority snapshots", async () => {
  const client = {
    getAccount: async () => ({ id: 999, priority: 100, type: "apikey" }),
  } as unknown as Sub2ApiClient;
  const runtime = new Sub2ApiRuntimeService(client);

  await expect(runtime.readAccountPriorities([411])).rejects.toThrow("mismatched account for 411");
});

test("applies the OpenAI template with pool mode disabled", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { success: 1, failed: 0, success_ids: [478], failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const openaiRules = [{ error_code: 429, keywords: ["usage limit reached"], duration_minutes: 3 }];
  const runtime = new Sub2ApiRuntimeService(client, openaiRules, { openai: openaiRules });
  await runtime.applyApiKeyFailoverTemplates([478], 120000, "openai");
  expect(calls[0]?.body).toEqual({
    account_ids: [478],
    credentials: {
      pool_mode: false,
      temp_unschedulable_enabled: true,
      temp_unschedulable_rules: openaiRules,
    },
  });
});

test("applies the Grok template without writing pool mode", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { success: 1, failed: 0, success_ids: [1530], failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const grokRules = [{ error_code: 502, keywords: ["Upstream service temporarily unavailable"], duration_minutes: 3 }];
  const runtime = new Sub2ApiRuntimeService(client, [], { grok: grokRules });
  await runtime.applyApiKeyFailoverTemplates([1530], 120000, "grok");
  expect(calls[0]?.body).toEqual({
    account_ids: [1530],
    credentials: {
      temp_unschedulable_enabled: true,
      temp_unschedulable_rules: grokRules,
    },
  });
  expect((calls[0]?.body.credentials as Record<string, unknown>).pool_mode).toBeUndefined();
});

test("applies the OpenCode Go template without writing pool mode", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, _path: string, body: Record<string, unknown>) => {
    calls.push({ body });
    return { success: 1, failed: 0, success_ids: [1595], failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const opencodeRules = [
    { error_code: 403, keywords: ["Workspace access denied"], duration_minutes: 10 },
    { error_code: 429, keywords: ["Go usage limit exceeded"], duration_minutes: 3 },
  ];
  const runtime = new Sub2ApiRuntimeService(client, [], { opencode_go: opencodeRules });
  await runtime.applyApiKeyFailoverTemplates([1595], 120000, "opencode_go");
  expect(calls[0]?.body).toEqual({
    account_ids: [1595],
    credentials: {
      temp_unschedulable_enabled: true,
      temp_unschedulable_rules: opencodeRules,
    },
  });
  expect((calls[0]?.body.credentials as Record<string, unknown>).pool_mode).toBeUndefined();
});

test("applies the Claude template with pool mode and Anthropic rules", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = { mutate: async (_method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return { success: 2, failed: 0, success_ids: [518, 519], failed_ids: [] };
  } } as unknown as Sub2ApiClient;
  const claudeRules = [{ error_code: 503, keywords: ["local_capacity_exhausted"], duration_minutes: 3 }];
  const runtime = new Sub2ApiRuntimeService(client, [], { anthropic: claudeRules });

  await runtime.applyApiKeyFailoverTemplates([519, 518], 120000, "anthropic");

  expect(calls).toEqual([{
    path: "/admin/accounts/bulk-update",
    body: {
      account_ids: [518, 519],
      credentials: {
        pool_mode: true,
        temp_unschedulable_enabled: true,
        temp_unschedulable_rules: claudeRules,
      },
    },
  }]);
});
