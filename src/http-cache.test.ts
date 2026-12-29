import { expect, test } from "bun:test";
import { apiCacheRefreshRequested, createHandler, frontendStaticCacheHeaders, isApiResponseCacheable, readApiCache, refreshThenReadApiCache } from "./http";

const get = (pathname: string) => new Request(`https://api2business.example${pathname}`);

test("ranking validates ordinary cached reads and refreshes after authentication", async () => {
  type Dependencies = Parameters<typeof createHandler>;
  let cacheReads = 0;
  let dispatches = 0;
  const handler = createHandler(
    { dispatch: async () => { dispatches++; return {}; } } as unknown as Dependencies[0],
    { webAuth: { cookieName: "test_session" } } as Dependencies[1],
    { password: "password", apiKey: "test-key", sessionSecret: "test-secret" },
    "legacy-token", false,
    { getApiCache: async () => { cacheReads++; return null; } } as unknown as Dependencies[5],
    {} as Dependencies[6], {} as Dependencies[7], {} as Dependencies[8],
    {} as Dependencies[9], {} as Dependencies[10], {} as Dependencies[11],
  );
  for (const query of ["days=8", "days=", "excludeInternal=bad", "excludeInternal="]) {
    for (const refresh of [false, true]) {
      const headers = { authorization: "Bearer test-key", ...(refresh ? { "x-api2business-refresh": "1" } : {}) };
      const response = await handler(new Request(`https://api2business.example/api/ranking?${query}`, { headers }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("days must be") });
    }
    expect((await handler(get(`/api/ranking?${query}`))).status).toBe(401);
  }
  expect(cacheReads).toBe(0);
  expect(dispatches).toBe(0);
  for (const query of ["", "?days=7&excludeInternal=true", "?days=30&excludeInternal=false"]) {
    const response = await handler(new Request(`https://api2business.example/api/ranking${query}`, {
      headers: { authorization: "Bearer test-key" },
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-api2business-cache")).toBe("miss");
  }
  expect(cacheReads).toBe(3);
  expect(dispatches).toBe(0);
});

test("frontend static resources are never stored across deployments", () => {
  expect(frontendStaticCacheHeaders()).toMatchObject({
    "cache-control": "private, no-store, max-age=0, must-revalidate",
    pragma: "no-cache",
    expires: "0",
    "surrogate-control": "no-store",
  });
});

test("only hashed build outputs are cached by the L1 browser", async () => {
  const config = await Bun.file(new URL("../vite.config.ts", import.meta.url)).text();
  expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(config)).not.toThrow();
  expect(config).toContain("frontendNoStoreHeaders");
  expect(config).toContain('"Cache-Control": "private, no-store, max-age=0, must-revalidate"');
  expect(config).toContain("headers: frontendNoStoreHeaders");
  expect(config).toContain("preview: { ...listener, headers: {} }");
  expect(config).toContain("if (assets.has(path))");
  expect(config).toContain("Object.entries(frontendNoStoreHeaders)");
  expect(config).toContain('pathname === "/upstream-scheduling-v2"');
});

test("persistent snapshot APIs bypass the generic response cache", () => {
  for (const pathname of [
    "/api/admin/gateway/service-policy",
    "/api/admin/read-status",
    "/api/admin/scheduling-runtime?group=3&platform=openai",
    "/api/observability/report",
    "/api/observability/reports/123",
    "/api/upstreams/pool-quality",
    "/api/upstreams/pool-quality/errors?page=1",
    "/api/upstreams/quota-summary",
    "/api/upstreams/wallet-reconciliation?days=1",
    "/api/upstreams/usage-cache?accountIds=1,2",
    "/api/upstreams/quota-monitor-usage?accountIds=1,2",
    "/api/upstreams/recharge-candidates",
    "/api/oauth/runtime-summary",
    "/api/admin/errors/diagnose?limit=1000",
    "/api/admin/errors/request-id",
    "/api/operations/priority-history",
    "/api/operations/idle-probe/history?page=1",
    "/api/operations/idle-probe/summary",
    "/api/operations/idle-probe?scope=grok",
  ]) {
    expect(isApiResponseCacheable(get(pathname))).toBeFalse();
  }
});

test("ordinary API reads keep the generic response cache while upstream reads stay live", () => {
  expect(isApiResponseCacheable(get("/api/upstreams"))).toBeFalse();
  expect(isApiResponseCacheable(get("/api/operations/ledger"))).toBeTrue();
  expect(isApiResponseCacheable(get("/api/ranking"))).toBeTrue();
});

test("an ordinary API read returns the stored cache and does not refresh it", async () => {
  const stored = new Map<string, { status: number; headers: Record<string, string>; body: string; cached_at: string }>();
  stored.set("ranking", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: "{\"ok\":true,\"ranking\":{\"queryCompletedAt\":\"old\"}}",
    cached_at: "old",
  });
  const response = await readApiCache("ranking", async (key) => stored.get(key) ?? null);
  expect(response.headers.get("x-api2business-cache")).toBe("hit");
  expect(await response.text()).toContain("old");
  expect(apiCacheRefreshRequested(new Request("https://api2business.example/api/ranking"))).toBeFalse();
  expect(apiCacheRefreshRequested(new Request("https://api2business.example/api/ranking", {
    headers: { "x-api2business-refresh": "1" },
  }))).toBeTrue();
});

test("a cache miss does not compute a live result", async () => {
  const response = await readApiCache("missing", async () => null);
  expect(response.headers.get("x-api2business-cache")).toBe("miss");
  expect(await response.json()).toMatchObject({ ok: false, error: "缓存尚未刷新" });
});

test("an explicit refresh writes the cache and returns that cache", async () => {
  const stored = new Map<string, { status: number; headers: Record<string, string>; body: string; cached_at: string }>();
  stored.set("ranking", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: "{\"ok\":true,\"ranking\":{\"queryCompletedAt\":\"2026-09-23T01:18:06.000Z\"}}",
    cached_at: "2026-09-23T01:18:06.000Z",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let readbacks = 0;
  let refreshes = 0;
  const inflight = new Map();
  const pending = refreshThenReadApiCache(
    "ranking",
    inflight,
    async () => {
      refreshes += 1;
      await gate;
      return Response.json({ ok: true, ranking: { queryCompletedAt: "2026-09-23T03:40:00.000Z" } });
    },
    async (key) => { readbacks++; return stored.get(key) ?? null; },
    async (key, status, headers, body) => {
      stored.set(key, { status, headers, body, cached_at: "2026-09-23T03:40:00.000Z" });
    },
  );
  const joined = refreshThenReadApiCache(
    "ranking",
    inflight,
    async () => {
      refreshes += 1;
      return Response.json({ ok: true, ranking: { queryCompletedAt: "other" } });
    },
    async (key) => { readbacks++; return stored.get(key) ?? null; },
    async () => { throw new Error("second refresh must wait for the first write"); },
  );
  release();
  const [first, second] = await Promise.all([pending, joined]);
  expect(refreshes).toBe(1);
  expect(readbacks).toBe(1);
  expect(first.headers.get("x-api2business-cache")).toBe("refreshed");
  expect(await first.text()).toContain("2026-09-23T03:40:00.000Z");
  expect(await second.text()).toContain("2026-09-23T03:40:00.000Z");
  expect(stored.get("ranking")?.body).toContain("2026-09-23T03:40:00.000Z");
});

test("a failed cache refresh returns the error and keeps the previous cache", async () => {
  const stored = new Map<string, { status: number; headers: Record<string, string>; body: string; cached_at: string }>();
  stored.set("ranking", {
    status: 200,
    headers: {},
    body: "{\"ok\":true,\"ranking\":{\"queryCompletedAt\":\"old\"}}",
    cached_at: "old",
  });
  const response = await refreshThenReadApiCache(
    "ranking",
    new Map(),
    async () => Response.json({ ok: false, error: "查询失败" }, { status: 500 }),
    async (key) => stored.get(key) ?? null,
    async () => { throw new Error("failed refresh must not replace the cache"); },
  );
  expect(response.status).toBe(500);
  expect(await response.text()).toContain("查询失败");
  expect(stored.get("ranking")?.body).toContain("old");
});
