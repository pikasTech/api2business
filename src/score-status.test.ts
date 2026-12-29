import { expect, test } from "bun:test";
import { AccountScoreService } from "./account-score-service";
import { OperationsStore } from "./operations-store";

for (const prepare of [false, true]) test.skipIf(!process.env.TEST_OPERATIONS_POOL)(`score status preserves times and freshness without accounts (prepare=${prepare})`, async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const store = new OperationsStore(url, undefined, prepare);
  const key = crypto.randomUUID();
  const version = "api-key-platform-ttft-v2";
  const config = { monitor: { recentCallLimit: 1000 } } as never;
  let fullReads = 0;
  const service = new AccountScoreService(config, "/unused-score-cache.json", {} as never, null, {
    getSnapshot: async () => { fullReads++; return store.getSnapshot(key); },
    getScoreStatus: () => store.getScoreStatus(key),
    beginSnapshotRefresh: store.beginSnapshotRefresh.bind(store),
    completeSnapshot: store.completeSnapshot.bind(store),
    failSnapshotRefresh: store.failSnapshotRefresh.bind(store),
  });
  const now = new Date().toISOString();
  const payload = {
    cacheVersion: version, status: "ready", refreshedAt: now, nextRefreshAt: "2099-01-01T00:00:00Z",
    accounts: [{ accountId: 7, platform: "grok", details: "x".repeat(500000) }], groups: ["test"],
  };
  try {
    await store.migrate();
    expect((await service.readStatus()).status).toBe("unavailable");
    await store.beginSnapshotRefresh(key, version, now);
    expect((await service.readStatus()).status).toBe("refreshing");
    await store.completeSnapshot(key, version, payload, now);
    const projected = await store.getScoreStatus(key);
    expect(Object.keys(projected?.payload).sort()).toEqual(["cacheVersion", "nextRefreshAt", "refreshedAt", "status"]);
    const check = async (status: "ready" | "stale" | "refreshing") => {
      const before = fullReads;
      const result = await service.readStatus();
      expect(fullReads).toBe(before);
      const full = await service.state();
      expect(full.accounts).toHaveLength(1);
      expect(result).toEqual({ status, refreshedAt: full.refreshedAt, nextRefreshAt: full.nextRefreshAt });
      expect(result.status).toBe(full.status);
    };
    await check("ready");
    await store.beginSnapshotRefresh(key, version, now);
    await check("refreshing");
    await store.failSnapshotRefresh(key, version, "unavailable");
    await check("stale");
    await store.completeSnapshot(key, version, { ...payload, nextRefreshAt: "2001-01-01" }, now);
    await check("stale");
  } finally {
    await store.close();
  }
});
