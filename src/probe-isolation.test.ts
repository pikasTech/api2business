import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { testDirectory } from "./test-directory";
import type { AppConfig } from "./config";
import { ProbeIsolationService } from "./probe-isolation";
import { MATH_PROBE_SYSTEM_PROMPT, PROBE_CACHE_HISTORY, PROBE_CACHE_PREFIX_FINGERPRINT } from "./probe-math";

type Row = Record<string, unknown>;

interface FakeState {
  groups: Row[];
  users: Row[];
  keys: Row[];
  account: Row;
  groupCreates: Row[];
  keyCreates: Row[];
  userUpdates: Row[];
  balanceAdds: Array<{ userId: number; amountUsd: number; notes: string }>;
  accountUpdates: Row[];
  accountLookup: Record<number, Row>;
  requestTimeouts: Array<{ path: string; timeoutMs: number }>;
  keyDeletes: number[];
  rejectKeyCreateOnce?: string;
}

function answerFromPrompt(prompt: string): number {
  const match = /^(\d+) \+ (\d+)$/u.exec(prompt);
  if (!match) throw new Error(`unexpected math probe prompt: ${prompt}`);
  return Number(match[1]) + Number(match[2]);
}

function finalChatQuestion(body: unknown): string {
  const messages = (body as { messages: Array<{ role: string; content: string }> }).messages;
  return String(messages.at(-1)?.content);
}

function finalResponsesQuestion(body: unknown): string {
  const input = (body as { input: Array<{ role: string; content: string }> }).input;
  return String(input.at(-1)?.content);
}

function chatMathStream(answer: number): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: String(answer) } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

function responsesMathStream(answer: number): string {
  return [
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: String(answer) })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
  ].join("");
}

class FakeClient {
  constructor(private readonly state: FakeState) {}

  fork() { return new FakeClient(this.state); }

  async request<T>(path: string, _init?: unknown, _authenticate?: boolean, timeoutMs?: number): Promise<T> {
    if (timeoutMs !== undefined) this.state.requestTimeouts.push({ path, timeoutMs });
    if (path.startsWith("/admin/groups?")) return { items: this.state.groups, total: this.state.groups.length, page: 1, page_size: 100, pages: 1 } as T;
    if (/^\/admin\/groups\/\d+$/u.test(path)) return this.state.groups.find((item) => Number(item.id) === Number(path.split("/").at(-1))) as T;
    if (path.startsWith("/admin/users?")) return { items: this.state.users, total: this.state.users.length, page: 1, page_size: 100, pages: 1 } as T;
    if (/^\/admin\/users\/\d+$/u.test(path)) return this.state.users.find((item) => Number(item.id) === Number(path.split("/").at(-1))) as T;
    if (path.startsWith("/keys?")) return { items: this.state.keys, total: this.state.keys.length, page: 1, page_size: 100, pages: 1 } as T;
    throw new Error(`unexpected request ${path}`);
  }

  async mutate<T>(method: string, path: string, body: unknown, _key?: string, timeoutMs?: number): Promise<T> {
    if (timeoutMs !== undefined) this.state.requestTimeouts.push({ path: `${method} ${path}`, timeoutMs });
    const payload = body as Row;
    if (method === "POST" && path === "/admin/groups") {
      this.state.groupCreates.push(payload);
      const group = { id: 51, status: "active", ...payload };
      this.state.groups.push(group);
      return group as T;
    }
    if (method === "PUT" && path === "/admin/groups/51") {
      Object.assign(this.state.groups[0]!, payload);
      return this.state.groups[0] as T;
    }
    if (method === "POST" && path === "/admin/users") {
      const user = { id: 61, status: "active", ...payload };
      this.state.users.push(user);
      return user as T;
    }
    if (method === "PUT" && path === "/admin/users/61") {
      this.state.userUpdates.push(payload);
      Object.assign(this.state.users[0]!, payload);
      return this.state.users[0] as T;
    }
    if (method === "POST" && path === "/keys") {
      if (this.state.rejectKeyCreateOnce) {
        const message = this.state.rejectKeyCreateOnce;
        this.state.rejectKeyCreateOnce = undefined;
        throw new Error(message);
      }
      this.state.keyCreates.push(payload);
      const key = { id: 71, key: payload.custom_key ?? "sk-server-generated-fixture", status: "active", ...payload };
      this.state.keys.push(key);
      return key as T;
    }
    if (method === "PUT" && path === "/keys/71") {
      Object.assign(this.state.keys[0]!, payload);
      return this.state.keys[0] as T;
    }
    if (method === "DELETE" && /^\/keys\/\d+$/u.test(path)) {
      const keyId = Number(path.split("/").at(-1));
      this.state.keys = this.state.keys.filter((item) => Number(item.id) !== keyId);
      this.state.keyDeletes.push(keyId);
      return { ok: true } as T;
    }
    throw new Error(`unexpected mutation ${method} ${path}`);
  }

  async addBalance(userId: number, amountUsd: number, notes: string) {
    this.state.balanceAdds.push({ userId, amountUsd, notes });
    const user = this.state.users.find((item) => Number(item.id) === userId);
    if (user) user.balance = Number(user.balance ?? 0) + amountUsd;
    return user as never;
  }

  async getAccount(accountId?: number, timeoutMs?: number) {
    if (timeoutMs !== undefined) this.state.requestTimeouts.push({ path: "get-account", timeoutMs });
    return accountId === undefined ? this.state.account : this.state.accountLookup[accountId] ?? this.state.account;
  }

  async listGroupAccounts(groupId: number, _platform?: string, timeoutMs?: number) {
    if (timeoutMs !== undefined) this.state.requestTimeouts.push({ path: "list-group-accounts", timeoutMs });
    return Array.isArray(this.state.account.group_ids) && this.state.account.group_ids.includes(groupId)
      ? [{ id: this.state.account.id }]
      : [];
  }
}

function fixture() {
  const rootDirectory = testDirectory();
  const state: FakeState = {
    groups: [],
    users: [],
    keys: [],
    account: { id: 42, platform: "openai", type: "apikey", group_ids: [2] },
    groupCreates: [],
    keyCreates: [],
    userUpdates: [],
    balanceAdds: [],
    accountUpdates: [],
    accountLookup: {},
    requestTimeouts: [],
    keyDeletes: [],
  };
  const config = {
    rootDirectory,
    sub2api: {
      requestTimeoutMs: 10000,
      idleProbe: {
        roundTimeoutSeconds: 300,
        concurrency: 10,
        isolation: {
          enabled: true,
          gatewayBaseUrl: "https://gateway.example.com/v1",
          groupNamePrefix: "api2business-probe-",
          groupRateMultiplier: 1,
          userBalance: 100,
          secretFile: ".state/idle-probe/probe-keys.json",
        },
      },
    },
    operations: {
      upstreamManagement: { mutationTimeoutMs: 120000, groupIds: [2, 3] },
    },
  } as AppConfig;
  const client = new FakeClient(state);
  const runtime = {
    configureApiKeyAccounts: async (accountIds: number[], patch: Row) => {
      expect(accountIds).toEqual([42]);
      state.accountUpdates.push(patch);
      Object.assign(state.account, { group_ids: patch.group_ids });
    },
  };
  return { rootDirectory, state, client, service: new ProbeIsolationService(config, client as never, runtime as never) };
}

test("probe isolation creates one private internal-ID group and redacts every secret", async () => {
  const { rootDirectory, state, service } = fixture();
  const result = await service.ensure(42);

  expect(result).toEqual({ accountId: 42, groupId: 51, keyCreated: true });
  expect(JSON.stringify(result)).not.toMatch(/apiKey|email|password|sk-/u);
  expect(state.groupCreates).toEqual([expect.objectContaining({
    name: "api2business-probe-42",
    is_exclusive: true,
    rate_multiplier: 1,
  })]);
  expect(String(state.groupCreates[0]?.name)).not.toContain("gateway.example.com");
  expect(state.keyCreates).toEqual([expect.objectContaining({ name: "api2business-probe-42", group_id: 51 })]);
  expect(state.users).toEqual([expect.objectContaining({
    email: "monitor-user@sub2api.platform-infra.local",
    username: "monitor-user",
    balance: 100,
  })]);
  expect(state.accountUpdates).toEqual([expect.objectContaining({ group_ids: [2, 3, 51] })]);
  expect(state.requestTimeouts.length).toBeGreaterThan(0);
  expect(state.requestTimeouts.every(({ timeoutMs }) => timeoutMs > 100000 && timeoutMs <= 120000)).toBe(true);

  const secretPath = join(rootDirectory, ".state/idle-probe/probe-keys.json");
  expect(statSync(secretPath).mode & 0o777).toBe(0o600);
  const secret = JSON.parse(readFileSync(secretPath, "utf8")) as Row;
  expect(JSON.stringify(secret)).toContain("sk-server-generated-fixture");
  expect(state.keyCreates[0]).not.toHaveProperty("custom_key");
});

test("probe isolation detects Grok platform without adding Codex groups", async () => {
  const { rootDirectory, state, service } = fixture();
  state.account = { id: 42, platform: "grok", type: "apikey", group_ids: [62] };

  await service.ensure(42);

  expect(state.groupCreates[0]).toEqual(expect.objectContaining({ platform: "grok" }));
  expect(state.accountUpdates).toEqual([expect.objectContaining({ group_ids: [51, 62] })]);
  expect(state.requestTimeouts.some(({ path }) => path.includes("platform=grok"))).toBe(true);
  const secret = JSON.parse(readFileSync(join(rootDirectory, ".state/idle-probe/probe-keys.json"), "utf8")) as { records: Record<string, Row> };
  expect(secret.records["42"]).toMatchObject({ platform: "grok", ready: true });
});

test.each([
  ["opencode_go", 191],
  ["command_code", 193],
] as const)("probe isolation accepts the %s probe platform", async (platform, groupId) => {
  const { rootDirectory, state, service } = fixture();
  state.account = { id: 42, platform, type: "apikey", group_ids: [groupId] };

  await service.ensure(42, { platform, eligibleGroupIds: [groupId], bindingGroupIds: [] });

  expect(state.groupCreates[0]).toEqual(expect.objectContaining({ platform }));
  expect(state.accountUpdates).toEqual([expect.objectContaining({ group_ids: [51, groupId] })]);
  const secret = JSON.parse(readFileSync(join(rootDirectory, ".state/idle-probe/probe-keys.json"), "utf8")) as { records: Record<string, Row> };
  expect(secret.records["42"]).toMatchObject({ platform, ready: true });
});

test("DeepSeek probe uses Chat Completions and the configured probe model", async () => {
  const { state, service } = fixture();
  state.account = { id: 42, platform: "deepseek", type: "apikey", group_ids: [131] };
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody = "";
  let result: Record<string, unknown> = {};
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    requestUrl = String(input);
    requestBody = String(init?.body ?? "");
    const prompt = finalChatQuestion(JSON.parse(requestBody));
    return new Response(chatMathStream(answerFromPrompt(prompt)), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42, { platform: "deepseek", eligibleGroupIds: [131], bindingGroupIds: [] });
    result = await service.probe(42, "deepseek-flash", 1000);
    expect(requestUrl).toBe("https://gateway.example.com/v1/chat/completions");
    expect(JSON.parse(requestBody)).toMatchObject({
      model: "deepseek-flash",
      messages: [
        { role: "system", content: MATH_PROBE_SYSTEM_PROMPT },
        ...PROBE_CACHE_HISTORY,
        { role: "user", content: expect.stringMatching(/^\d+ \+ \d+$/u) },
      ],
      max_tokens: 256,
      stream: true,
    });
    expect(requestBody).not.toContain("max_output_tokens");
    expect(result).toMatchObject({ answerClassification: "correct", qualityOk: true, terminalStatus: "completed" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini probe uses Chat Completions and preserves the Gemini platform binding", async () => {
  const { state, service } = fixture();
  state.account = { id: 42, platform: "gemini", type: "apikey", group_ids: [665] };
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody = "";
  let result: Record<string, unknown> = {};
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    requestUrl = String(input);
    requestBody = String(init?.body ?? "");
    const prompt = finalChatQuestion(JSON.parse(requestBody));
    return new Response(chatMathStream(answerFromPrompt(prompt)), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42, { platform: "gemini", eligibleGroupIds: [665], bindingGroupIds: [] });
    result = await service.probe(42, "gemini-2.5-pro", 1000);
    expect(requestUrl).toBe("https://gateway.example.com/v1/chat/completions");
    expect(JSON.parse(requestBody)).toMatchObject({
      model: "gemini-2.5-pro",
      messages: [
        { role: "system", content: MATH_PROBE_SYSTEM_PROMPT },
        ...PROBE_CACHE_HISTORY,
        { role: "user", content: expect.stringMatching(/^\d+ \+ \d+$/u) },
      ],
      max_tokens: 256,
      stream: true,
    });
    expect(result).toMatchObject({ answerClassification: "correct", qualityOk: true, terminalStatus: "completed" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe isolation namespaces a platform after a stale cross-platform group collision", async () => {
  const { state, service } = fixture();
  state.account = { id: 42, platform: "grok", type: "apikey", group_ids: [62] };
  state.groups.push({ id: 70, name: "api2business-probe-42", platform: "openai", status: "active" });

  await service.ensure(42);

  expect(state.groupCreates[0]).toEqual(expect.objectContaining({
    name: "api2business-probe-grok-42",
    platform: "grok",
  }));
});

test("scoped Claude probing preserves Kiro membership without adding Claude MAX", async () => {
  const { state, service } = fixture();
  state.account = { id: 42, platform: "anthropic", type: "apikey", group_ids: [161] };

  await service.ensure(42, {
    platform: "anthropic",
    eligibleGroupIds: [119, 161],
    bindingGroupIds: [],
  });

  expect(state.accountUpdates).toEqual([expect.objectContaining({ group_ids: [51, 161] })]);
  expect(state.accountUpdates[0]?.group_ids).not.toContain(119);
});

test("concurrent ensure calls are idempotent and keep the target as the only group member", async () => {
  const { state, service } = fixture();
  const results = await Promise.all([service.ensure(42), service.ensure(42)]);

  expect(results[0]).toMatchObject({ accountId: 42, groupId: 51 });
  expect(results[1]).toMatchObject({ accountId: 42, groupId: 51, keyCreated: false });
  expect(state.groupCreates).toHaveLength(1);
  expect(state.keyCreates).toHaveLength(1);
  expect(state.userUpdates).toHaveLength(0);
  expect(state.accountUpdates).toHaveLength(1);
});

test("standalone provisioning resets the bounded budget between credential and account-binding stages", async () => {
  const { state, service } = fixture();
  const fake = service as unknown as { admin: { mutate: (...args: unknown[]) => Promise<unknown> } };
  const mutate = fake.admin.mutate.bind(fake.admin);
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  fake.admin.mutate = async (...args) => {
    const result = await mutate(...args);
    if (args[1] === "/keys") now += 110_000;
    return result;
  };
  try {
    await service.ensure(42);
  } finally {
    Date.now = originalNow;
  }

  const accountRead = state.requestTimeouts.find(({ path }) => path === "get-account");
  expect(accountRead?.timeoutMs).toBe(120000);
});

test("probe isolation rejects a private group shared with another upstream account", async () => {
  const { service } = fixture();
  const fake = service as unknown as { admin: { listGroupAccounts: () => Promise<Row[]> } };
  fake.admin.listGroupAccounts = async () => [{ id: 42 }, { id: 99 }];
  await expect(service.ensure(42)).rejects.toThrow("存在其他账号成员");
});

test("probe uses the ordinary gateway Responses path instead of the admin account-test API", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody = "";
  let sentRequestId = "";
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    requestUrl = String(input);
    requestBody = String(init?.body ?? "");
    sentRequestId = new Headers(init?.headers).get("x-request-id") ?? "";
    const prompt = finalResponsesQuestion(JSON.parse(requestBody));
    return new Response(responsesMathStream(answerFromPrompt(prompt)), {
      status: 200,
      headers: { "X-Client-Request-ID": "native-probe-correlation", "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    const result = await service.probe(42, "gpt-5.6-terra", 1000, "low");
    expect(result).toMatchObject({
      accountId: 42,
      groupId: 51,
      classification: "alive",
      ordinaryLogRecorded: true,
      answerClassification: "correct",
      qualityOk: true,
      terminalReceived: true,
      terminalStatus: "completed",
      finishReason: null,
    });
    expect(result).toMatchObject({ model: "gpt-5.6-terra", clientRequestId: "native-probe-correlation" });
    expect(sentRequestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.requestId).toBe(sentRequestId);
    expect(Date.parse(String(result.completedAt))).toBeGreaterThanOrEqual(Date.parse(String(result.startedAt)));
    expect(requestUrl).toBe("https://gateway.example.com/v1/responses");
    expect(requestUrl).not.toContain("/admin/accounts/");
    expect(JSON.parse(requestBody)).toMatchObject({
      model: "gpt-5.6-terra",
      instructions: MATH_PROBE_SYSTEM_PROMPT,
      input: [
        ...PROBE_CACHE_HISTORY,
        { role: "user", content: expect.stringMatching(/^\d+ \+ \d+$/u) },
      ],
      reasoning: { effort: "low" },
      max_output_tokens: 256,
      stream: true,
    });
    expect(requestBody).toContain('"stream":true');
    expect(requestBody).not.toContain('"stream":false');
    expect(result.cachePrefixFingerprint).toBe(PROBE_CACHE_PREFIX_FINGERPRINT);
    expect(result.requestKind).toBe("probe");
    expect(result.cacheReadTokens).toBeNull();
    expect(result.cacheHit).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe does not treat a completed empty response as healthy", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response([
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`,
  ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    expect(await service.probe(42, "gpt-5.6-terra", 1000)).toMatchObject({
      classification: "alive",
      answerClassification: "empty",
      qualityOk: false,
      answerRaw: "",
      ttftMs: null,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe keeps cache read unknown when the upstream omits usage", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(responsesMathStream(35), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    expect(await service.probe(42, "gpt-5.6-terra", 1000)).toMatchObject({
      cacheReadTokens: null,
      cacheReadField: null,
      cacheHit: null,
      cachePrefixFingerprint: PROBE_CACHE_PREFIX_FINGERPRINT,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe separates zero cache read from a verified cache hit", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    const cachedTokens = calls === 1 ? 0 : 1500;
    const stream = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "35" })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 2048,
            output_tokens: 2,
            input_tokens_details: { cached_tokens: cachedTokens },
          },
        },
      })}\n\n`,
    ].join("");
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    const first = await service.probe(42, "gpt-5.6-terra", 1000);
    const second = await service.probe(42, "gpt-5.6-terra", 1000);
    expect(first).toMatchObject({ cacheReadTokens: 0, cacheHit: false, cacheReadField: "input_tokens_details.cached_tokens" });
    expect(second).toMatchObject({ cacheReadTokens: 1500, cacheHit: true, cacheReadField: "input_tokens_details.cached_tokens" });
    expect(first.cachePrefixFingerprint).toBe(second.cachePrefixFingerprint);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat completions probe records prompt cache details", async () => {
  const { state, service } = fixture();
  state.account = { id: 42, platform: "deepseek", type: "apikey", group_ids: [131] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const stream = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "35" } }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 2048, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1500 } },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42, { platform: "deepseek", eligibleGroupIds: [131], bindingGroupIds: [] });
    expect(await service.probe(42, "deepseek-flash", 1000)).toMatchObject({
      cacheReadTokens: 1500,
      cacheHit: true,
      cacheReadField: "prompt_tokens_details.cached_tokens",
      inputTokens: 2048,
      outputTokens: 2,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe reports a gateway timeout without claiming an ordinary log", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    const result = await service.probe(42, "gpt-5.5", 1000);
    expect(result).toMatchObject({
      accountId: 42,
      groupId: 51,
      classification: "error",
      httpStatus: null,
      ordinaryLogRecorded: false,
      errorMarker: "request-timeout",
    });
    expect(result.requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.startedAt).toBeString();
    expect(result.completedAt).toBeString();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probe does not claim an account sample when the private group has no available account", async () => {
  const { service } = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: { message: "no available accounts" },
  }), { status: 503 })) as unknown as typeof fetch;
  try {
    await service.ensure(42);
    expect(await service.probe(42, "gpt-5.6-terra", 1000, "low")).toMatchObject({
      accountId: 42,
      groupId: 51,
      classification: "error",
      httpStatus: 503,
      ordinaryLogRecorded: false,
      errorMarker: "no-available-account",
      clientRequestId: null,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an exhausted monitor user is replenished to the configured target", async () => {
  const { state, service } = fixture();
  await service.ensure(42);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("insufficient account balance", { status: 403 })) as unknown as typeof fetch;
  try {
    expect(await service.probe(42, "gpt-5.5", 1000)).toMatchObject({
      classification: "dead",
      errorMarker: "insufficient",
      ordinaryLogRecorded: true,
    });
    expect(service.get(42)).toMatchObject({ accountId: 42, groupId: 51 });
    state.users[0]!.balance = 0;
    expect(await service.ensureMonitorBalance()).toMatchObject({
      userId: 61,
      balanceUsd: 100,
      targetBalanceUsd: 100,
      replenished: true,
    });
    expect(state.users[0]?.balance).toBe(100);
    expect(state.userUpdates).toEqual([]);
    expect(state.balanceAdds).toEqual([expect.objectContaining({ userId: 61, amountUsd: 100 })]);
    expect(service.get(42)).toMatchObject({ accountId: 42, groupId: 51 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([4.3, 50, -0.5])("shared monitor wallet at %d is topped up once across concurrent scopes", async (balance) => {
  const { state, service } = fixture();
  await service.ensure(42);
  state.users[0]!.balance = balance;
  const results = await Promise.all([service.ensureMonitorBalance(), service.ensureMonitorBalance()]);
  expect(results.map(item => item?.replenished)).toEqual([true, false]);
  expect(state.balanceAdds).toEqual([expect.objectContaining({ userId: 61, amountUsd: 100 - balance })]);
  expect(state.users[0]!.balance).toBe(100);
});

test.each([null, "", " ", false, "NaN"])("invalid monitor balance %p never triggers a credit", async (balance) => {
  const { state, service } = fixture();
  await service.ensure(42);
  state.users[0]!.balance = balance;
  await expect(service.ensureMonitorBalance()).rejects.toThrow("余额回读无效");
  expect(state.balanceAdds).toEqual([]);
});

test("a stale local monitor ID never funds a different user", async () => {
  const { state, service } = fixture();
  await service.ensure(42);
  Object.assign(state.users[0]!, { email: "other@example.com", balance: 0 });
  await expect(service.ensureMonitorBalance()).rejects.toThrow("身份回读不匹配");
  expect(state.balanceAdds).toEqual([]);
});

test("a funded monitor user is not topped up again", async () => {
  const { state, service } = fixture();
  await service.ensure(42);
  state.users[0]!.balance = 50.01;

  expect(await service.ensureMonitorBalance()).toMatchObject({
    userId: 61,
    balanceUsd: 50.01,
    targetBalanceUsd: 100,
    replenished: false,
  });
  expect(state.users[0]?.balance).toBe(50.01);
  expect(state.userUpdates).toEqual([]);
  expect(state.balanceAdds).toEqual([]);
});

test("probe isolation persists generated credentials before a remote credential-stage failure", async () => {
  const { rootDirectory, service } = fixture();
  const fake = service as unknown as { admin: { request: (path: string) => Promise<unknown> } };
  const request = fake.admin.request.bind(fake.admin);
  fake.admin.request = async (path) => {
    if (path.startsWith("/admin/users?")) throw new DOMException("The operation timed out.", "TimeoutError");
    return await request(path);
  };

  await expect(service.ensure(42)).rejects.toThrow("探活隔离专用凭据阶段失败");
  const secretPath = join(rootDirectory, ".state/idle-probe/probe-keys.json");
  expect(statSync(secretPath).mode & 0o777).toBe(0o600);
  const secret = JSON.parse(readFileSync(secretPath, "utf8")) as { records: Record<string, Row> };
  expect(secret.records["42"]).toMatchObject({ accountId: 42, groupId: 51, userId: 0 });
  expect(String(secret.records["42"]?.apiKey)).toStartWith("sk-api2business-probe-");
  expect(service.get(42)).toBeNull();
});

test("probe isolation reuses the persisted key when the API masks existing key plaintext", async () => {
  const { state, service } = fixture();
  await service.ensure(42);
  delete state.keys[0]?.key;

  expect(await service.ensure(42)).toMatchObject({ accountId: 42, groupId: 51, keyCreated: false });
  expect(state.keyCreates).toHaveLength(1);
  expect(state.requestTimeouts.some(({ path }) => path.startsWith("/keys?") && path.includes("search="))).toBe(true);
});

test("probe isolation asks Sub2API to generate every new key", async () => {
  const { rootDirectory, state, service } = fixture();

  expect(await service.ensure(42)).toMatchObject({ accountId: 42, groupId: 51, keyCreated: true });
  expect(state.keyCreates).toHaveLength(1);
  expect(state.keyCreates[0]).not.toHaveProperty("custom_key");
  const secretPath = join(rootDirectory, ".state/idle-probe/probe-keys.json");
  const secret = JSON.parse(readFileSync(secretPath, "utf8")) as { records: Record<string, Row> };
  expect(secret.records["42"]?.apiKey).toBe(state.keys[0]?.key);
});

test("probe isolation does not rotate a key for unrelated HTTP 409 conflicts", async () => {
  const { state, service } = fixture();
  state.rejectKeyCreateOnce = "Sub2API POST /keys failed: HTTP 409 idempotent request is still processing";

  await expect(service.ensure(42)).rejects.toThrow("idempotent request is still processing");
  expect(state.keyCreates).toHaveLength(0);
  expect(state.keys).toHaveLength(0);
});

test("probe isolation reclaims an inactive account probe key when the key limit is reached", async () => {
  const { rootDirectory, state, service } = fixture();
  state.keys.push({ id: 90, name: "api2business-probe-7", group_id: 50, status: "active" });
  state.accountLookup[7] = { id: 7, status: "suspended", schedulable: false };
  state.rejectKeyCreateOnce = "Sub2API POST /keys failed: HTTP 400 API_KEY_COUNT_EXCEEDED api key count limit reached";

  const result = await service.ensure(42);

  expect(result).toMatchObject({ accountId: 42, keyCreated: true });
  expect(state.keyDeletes).toEqual([90]);
  expect(state.keyCreates).toEqual([expect.objectContaining({ name: "api2business-probe-42", group_id: 51 })]);
  const secret = JSON.parse(readFileSync(join(rootDirectory, ".state/idle-probe/probe-keys.json"), "utf8")) as { records: Record<string, Row> };
  expect(secret.records["42"]).toMatchObject({ ready: true });
});

test("probe isolation keeps active account keys when the key limit is reached", async () => {
  const { state, service } = fixture();
  state.keys.push({ id: 91, name: "api2business-probe-8", group_id: 52, status: "active" });
  state.accountLookup[8] = { id: 8, status: "active", schedulable: true };
  state.rejectKeyCreateOnce = "Sub2API POST /keys failed: HTTP 400 API_KEY_COUNT_EXCEEDED api key count limit reached";

  await expect(service.ensure(42)).rejects.toThrow("api key count limit reached");
  expect(state.keyDeletes).toEqual([]);
  expect(state.keys).toEqual([expect.objectContaining({ id: 91, name: "api2business-probe-8" })]);
  expect(state.keyCreates).toHaveLength(0);
});

test("probe isolation resumes at account binding after credentials were persisted", async () => {
  const { rootDirectory, state, service } = fixture();
  const fake = service as unknown as { admin: { getAccount: () => Promise<Row> } };
  const getAccount = fake.admin.getAccount.bind(fake.admin);
  let calls = 0;
  fake.admin.getAccount = async () => {
    calls += 1;
    if (calls === 1) return state.account;
    throw new DOMException("The operation timed out.", "TimeoutError");
  };

  await expect(service.ensure(42)).rejects.toThrow("探活隔离账号绑定阶段失败");
  const secretPath = join(rootDirectory, ".state/idle-probe/probe-keys.json");
  const partial = JSON.parse(readFileSync(secretPath, "utf8")) as { records: Record<string, Row> };
  expect(partial.records["42"]).toMatchObject({ userId: 61, ready: false });
  expect(service.get(42)).toBeNull();

  fake.admin.getAccount = getAccount;
  expect(await service.ensure(42)).toMatchObject({ accountId: 42, groupId: 51, keyCreated: false });
  expect(state.keyCreates).toHaveLength(1);
});

test("an ambiguous refill response uses the authenticated readback without repeating the credit", async () => {
  const { state, client, service } = fixture();
  await service.ensure(42);
  state.users[0]!.balance = 0;
  const add = client.addBalance.bind(client);
  client.addBalance = async (...args) => {
    await add(...args);
    throw new Error("transport lost after commit");
  };
  const [first, next] = await Promise.all([service.ensureMonitorBalance(), service.ensureMonitorBalance()]);
  expect(first).toMatchObject({beforeUsd:0, balanceUsd:100, replenished:true, recoveredByReadback:true});
  expect(next).toMatchObject({balanceUsd:100, replenished:false});
  expect(state.balanceAdds).toHaveLength(1);
});

test("uncommitted credit preserves the verified shortfall and a later check can recover", async () => {
  const { state, client, service } = fixture();
  await service.ensure(42);
  state.users[0]!.balance = -2;
  const add = client.addBalance.bind(client);
  client.addBalance = async () => { throw new Error("failed"); };
  await expect(service.ensureMonitorBalance()).rejects.toMatchObject({wallet:{balanceUsd:-2, replenished:false}});
  client.addBalance = add;
  expect(await service.ensureMonitorBalance()).toMatchObject({balanceUsd:100, replenished:true});
  expect(state.balanceAdds).toHaveLength(1);
});

test("planning exposes only requested bindings, refreshed after repair and scoped by platform", async () => {
  const { service } = fixture();
  const before = service.bindingLookup([42]);
  await service.ensure(42);
  expect(before(42)).toBeNull();
  const lookup = service.bindingLookup([42, 43]);
  expect(lookup(42)).toEqual({accountId:42, groupId:51, keyCreated:false});
  expect(lookup(43)).toBeNull();
  expect(service.bindingLookup([43])(42)).toBeNull();
  expect(service.bindingLookup([42], {platform:"anthropic", eligibleGroupIds:[], bindingGroupIds:[]})(42)).toBeNull();
});

test("stable auto candy skips only successful checks, escalates same round and respects refusals",async()=>{
  const {service}=fixture();
  const scope={platform:"openai" as const,eligibleGroupIds:[2],bindingGroupIds:[]};
  const original=globalThis.fetch;
  let mode="pass",sent=0;
  globalThis.fetch=(async (_input:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    const last=body.input.at(-1);
    if(body.tool_choice==="none"){
      sent++;
      return new Response(null,{status:503});
    }
    if(mode==="refused") return new Response(null,{status:429});
    const output=last.output ? [{type:"message",role:"assistant",content:[{type:"output_text",text:last.output}]}]
      : [{type:"custom_tool_call",name:"exec",call_id:"call",input:`text('${JSON.parse(last.content).challenge}:${mode==="pass"?21:22}')`}];
    return new Response("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output}})+"\n\n",
      {headers:{"x-request-id":last.output?"receipt":"call"}});
  }) as unknown as typeof fetch;
  try {
    await service.ensure(42,scope);
    const run=()=>service.automaticToolProbe(42,"model","codex-candy",scope,3000,{
      parallelism:2,roundDeadline:Date.now()+5000,sampling:{reason:"stable",every:10,round:2,scheduled:false}});
    const pass=await run();
    expect(pass).toMatchObject({qualityOk:true,ordinaryLogRecorded:true,fingerprintSampling:{scheduled:false}});
    expect(pass.fingerprint).toBeUndefined();
    expect(sent).toBe(0);
    mode="wrong";
    expect(await run()).toMatchObject({qualityOk:false,fingerprintSampling:{reason:"candy_anomaly",scheduled:true}});
    expect(sent).toBe(1);
    mode="refused";
    expect(await run()).toMatchObject({fingerprint:{reason:"skipped_candy_http_429",requests:[]}});
    expect(sent).toBe(1);
  } finally {globalThis.fetch=original;}
});
