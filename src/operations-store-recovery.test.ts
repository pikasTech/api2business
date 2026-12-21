import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { OperationsStore } from "./operations-store";
import { isRecoverableDatabaseConnectionError } from "./database-connection";
import { lowWalletRows } from "./upstream-recharge-candidates";

interface FakeSql extends Function {
  close(): Promise<void>;
}

function sqlClient(query: (sql: string) => Promise<unknown[]>): SQL {
  const client = (async (strings: TemplateStringsArray) => await query(strings.join("?"))) as unknown as FakeSql;
  Object.assign(client, {
    begin: async (mode: string, run: (transaction: FakeSql) => Promise<unknown>) => {
      expect(mode).toBe("READ ONLY");
      return await run(client);
    },
    unsafe: async (statement: string) => {
      expect(statement).toBe("SET LOCAL jit = off");
      return [];
    },
  });
  client.close = async () => undefined;
  return client as unknown as SQL;
}

test("额度历史以时间索引回读完整窗口、锚点和最近轮次，不扫描全部历史正文", async () => {
  let queryText = "";
  const store = new OperationsStore("postgres://fixture", () => sqlClient(async sql => {
    queryText = sql;
    return [];
  }));
  try {
    await store.getUpstreamQuotaSamples(9);
    expect(queryText).toContain("JOIN (");
    expect(queryText).toContain("selected_rounds USING (sampled_at)");
    expect(queryText).toContain("WITH RECURSIVE anchors");
    expect(queryText).toContain("wallet_key > previous.wallet_key");
    expect(queryText).toContain("SELECT sampled_at FROM anchors");
    expect(queryText).toContain("WHERE probe_ok=true AND remaining_usd IS NOT NULL");
    expect(queryText).toContain("ORDER BY sampled_at DESC LIMIT 13");
    expect(queryText.match(/\bUNION\b(?! ALL)/gu)).toHaveLength(2);
    expect(queryText).not.toContain("OR sampled_at IN");
  } finally { await store.close(); }
});

test("成功钱包投影保留probe_ok，低余额候选可以消费真实store返回值", async () => {
  let queryText = "";
  const store = new OperationsStore("postgres://fixture", () => sqlClient(async (sql) => {
    queryText = sql;
    const projection = sql.slice(0, sql.indexOf("FROM api2business_upstream_quota_samples"));
    return [{
      wallet_key: "https://low.example", account_id: 21,
      sampled_at: "2026-10-07T00:00:00Z", remaining_cny: 4,
      account_cost_inputs: [{ accountId: 22 }],
      ...(projection.includes("probe_ok") ? { probe_ok: true } : {}),
    }];
  }));
  try {
    const rows = await store.getLatestSuccessfulUpstreamQuotaSamples();
    expect(queryText).toContain("WHERE probe_ok=true AND remaining_cny IS NOT NULL");
    expect(lowWalletRows(rows, 10, 24).map((row) => row.account_id)).toEqual([21, 22]);
  } finally {
    await store.close();
  }
});

test("rebuilds stale operation pools once and retries cache reads", async () => {
  let mainPools = 0;
  let queuePools = 0;
  let staleQueries = 0;
  const store = new OperationsStore("postgres://fixture", (_url, max) => {
    if (max === 1) {
      queuePools += 1;
      return sqlClient(async () => []);
    }
    mainPools += 1;
    const stale = mainPools === 1;
    return sqlClient(async () => {
      if (stale) {
        staleQueries += 1;
        throw new Error("Connection closed");
      }
      return [{ cache_key: "fixture", status: 200, headers: {}, body: "{}" }];
    });
  });

  const [first, second] = await Promise.all([
    store.getApiCache("first"),
    store.getApiCache("second"),
  ]);

  expect(first?.status).toBe(200);
  expect(second?.status).toBe(200);
  expect(staleQueries).toBe(2);
  expect(mainPools).toBe(2);
  expect(queuePools).toBe(1);
  await store.close();
});

test("does not rebuild operation pools for SQL semantic errors", async () => {
  let mainPools = 0;
  const store = new OperationsStore("postgres://fixture", (_url, max) => {
    if (max === 1) return sqlClient(async () => []);
    mainPools += 1;
    return sqlClient(async () => {
      throw new Error("column missing_value does not exist");
    });
  });

  await expect(store.health()).rejects.toThrow("column missing_value does not exist");
  expect(mainPools).toBe(1);
  await store.close();
});

test("recycles Bun protocol read failures", () => {
  expect(isRecoverableDatabaseConnectionError(new Error("Failed to read data"))).toBeTrue();
  expect(isRecoverableDatabaseConnectionError(Object.assign(new Error("protocol"), { code: "ERR_POSTGRES_INVALID_MESSAGE" }))).toBeTrue();
});


test("cancels a hung history read and recovers once without recycling the priority lock pool", async () => {
  let pools = 0;
  let cancellations = 0;
  const store = new OperationsStore("postgres://fixture", (_url, _max, _prepare, role) => {
    if (role !== "history") return sqlClient(async () => []);
    const generation = ++pools;
    const client = (() => generation === 1
      ? Object.assign(new Promise<unknown[]>(() => {}), { cancel: () => { cancellations += 1; } })
      : Promise.resolve([{ id: "history" }])) as unknown as FakeSql;
    client.close = async () => undefined;
    return client as unknown as SQL;
  }, false, 5);
  try {
    expect(await store.priorityHistory(10)).toEqual([{ id: "history" }]);
    expect(cancellations).toBe(1);
    expect(pools).toBe(2);
    expect(store.connectionStatus()).toMatchObject({ readTimeouts: 1, connectionRecycles: 1, generation: 0, historyGeneration: 1 });
    await store.health();
  } finally { await store.close(); }
});

test("a permanently hung database returns a bounded error and retires the retry pool", async () => {
  let pools = 0;
  const store = new OperationsStore("postgres://fixture", (_url, max) => {
    if (max === 1) return sqlClient(async () => []);
    pools += 1;
    return sqlClient(() => new Promise(() => {}));
  }, false, 5);
  try {
    await expect(store.health()).rejects.toMatchObject({ name: "operations_read_timeout" });
    expect(pools).toBe(3);
    expect(store.connectionStatus()).toMatchObject({ readTimeouts: 2, connectionRecycles: 2 });
  } finally { await store.close(); }
});

test("concurrent failures drain one main pool with a positive driver deadline", async () => {
  let pools = 0;
  const closed: number[] = [];
  const store = new OperationsStore("postgres://fixture", (_url, max) => {
    const generation = max === 1 ? 0 : ++pools;
    const client = sqlClient(async () => {
      if (generation === 1) throw new Error("connection reset");
      return [];
    });
    client.close = async options => {
      closed.push(generation);
      if (generation === 1 && !(Number(options?.timeout) > 0)) throw new Error("unbounded close");
      await Bun.sleep(5);
    };
    return client;
  });
  try {
    await Promise.all([store.health(), store.health(), store.health()]);
    expect(closed).toEqual([1]);
    expect(pools).toBe(2);
    expect(store.connectionStatus()).toMatchObject({ connectionRecycles: 1, retirementFailures: 0 });
  } finally { await store.close(); }
});

test("failed retirement is visible without replaying an unkeyed snapshot write", async () => {
  let writes = 0;
  let first = true;
  const store = new OperationsStore("postgres://fixture", () => {
    const db = sqlClient(async () => []);
    if (!first) return db;
    first = false;
    const broken = sqlClient(async () => { writes++; throw new Error("connection reset"); });
    broken.close = async () => { throw new Error("close failed"); };
    return broken;
  });
  try {
    await expect(store.beginSnapshotRefresh("fixture", "v1", new Date().toISOString())).rejects.toThrow("connection reset");
    expect(writes).toBe(1);
    expect(store.connectionStatus().retirementFailures).toBe(1);
    await store.health();
  } finally { await store.close(); }
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL drops retired sessions even with an outstanding reservation", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url) throw new Error("missing test database URL");
  const store = new OperationsStore(url, undefined, true, 10_000);
  const lock = await store["priorityOptimizationQueueSql"].reserve();
  try {
    const [owner] = await lock`SELECT pg_backend_pid() AS pid`;
    for (let i = 0; i < 3; i++) {
      const held = await store["sql"].reserve();
      const [old] = await held`SELECT pg_backend_pid() AS pid`;
      let attempts = 0;
      await store.readWithConnectionRecovery(async () => {
        if (!attempts++) throw new Error("connection reset");
        await store.health();
      });
      // TCP close is local. PostgreSQL may still be scheduling its backend
      // exit. Observe that exit on the SAME lock connection without releasing
      // the reservation ourselves or masking a leak with a second close.
      const retired = async () => (await lock`
        SELECT pg_backend_pid() AS pid,
               EXISTS (SELECT FROM pg_stat_activity WHERE pid=${old.pid}) AS leaked`)[0];
      let result = await retired();
      const until = performance.now() + 1000;
      while (result.leaked && performance.now() < until) {
        await Bun.sleep(20);
        result = await retired();
      }
      expect(result).toMatchObject({ pid: owner.pid, leaked: false });
    }
    expect(store.connectionStatus()).toMatchObject({ connectionRecycles: 3, retirementFailures: 0 });
  } finally {
    lock.release();
    await store.close();
  }
}, 10_000);

test("历史费率读取只扫描窗口前 30 天锚点，不扫描全部历史", async () => {
  let queryText = "";
  const store = new OperationsStore("postgres://fixture", () => sqlClient(async (sql) => {
    queryText = sql;
    return [];
  }));
  try {
    await store.observedCostRates("2026-10-16T08:44:00Z", "2026-10-16T10:44:00Z");
    expect(queryText).toContain("sampled_at>=?::timestamptz - interval '30 days'");
    expect(queryText).toContain("sampled_at<?");
  } finally { await store.close(); }
});

test("历史费率锚点用哈希反连接排除已有账号，不对物化 CTE 逐行嵌套扫描", async () => {
  let queryText = "";
  const store = new OperationsStore("postgres://fixture", () => sqlClient(async (sql) => {
    queryText = sql;
    return [];
  }));
  try {
    await store.observedCostRates("2026-10-16T08:44:00Z", "2026-10-16T10:44:00Z");
    expect(queryText).toContain("raw_accounts AS MATERIALIZED");
    expect(queryText).toContain("LEFT JOIN raw_accounts r USING (account_id)");
    expect(queryText).not.toContain("NOT EXISTS (SELECT 1 FROM raw r");
  } finally { await store.close(); }
});

test("历史费率只展开窗口轮次与有界锚点轮次，不展开 30 天全部样本", async () => {
  let queryText = "";
  const store = new OperationsStore("postgres://fixture", () => sqlClient(async (sql) => {
    queryText = sql;
    return [];
  }));
  try {
    await store.observedCostRates("2026-10-16T08:44:00Z", "2026-10-16T10:44:00Z");
    expect(queryText).toContain("selected_rounds AS MATERIALIZED");
    expect(queryText).toContain("sampled_at+interval '1 microsecond' FROM selected_rounds");
    expect(queryText).toContain("s.sampled_at>=p.from_at AND s.sampled_at<p.to_at");
    expect(queryText).toContain("WITH RECURSIVE anchors AS");
    expect(queryText).toContain("wallet_key > previous.wallet_key");
    expect(queryText).toContain("SELECT DISTINCT sampled_at FROM anchors");
    expect(queryText).toContain("WHERE prior_at IS NULL");
    expect(queryText).toContain("interval '4 days'");
    expect(queryText).toContain("interval '30 days'");
    // selected_rounds already bounds expansion; a second lower bound discards its
    // older anchor rows and makes request-time valuation depend on display length.
    expect(queryText).not.toMatch(/WHERE s\.sampled_at<\? AND s\.sampled_at>=/);
    expect(queryText).not.toContain("FROM api2business_upstream_quota_samples s,");
  } finally { await store.close(); }
});

test("历史费率读取挂起后重建连接并重试，不阻断观测报告", async () => {
  let pools = 0;
  const store = new OperationsStore("postgres://fixture", (_url, _max, _prepare, role) => {
    if (role !== "rates") return sqlClient(async () => []);
    const generation = ++pools;
    return sqlClient(() => generation === 1 ? new Promise(() => {}) : Promise.resolve([{ account_id: 1495, rate_cny: 0.2 }]));
  }, false, 5);
  const main = store["sql"];
  const priority = store["priorityOptimizationQueueSql"];
  const mutations = store["pools"].get("mutations");
  try {
    expect(await store.observedCostRates("2026-10-16T08:44:00Z", "2026-10-16T10:44:00Z")).toEqual([{ account_id: 1495, rate_cny: 0.2 }]);
    expect(store.connectionStatus()).toMatchObject({ generation: 0, rateGeneration: 1, readTimeouts: 1, connectionRecycles: 1 });
    expect(pools).toBe(2);
    expect(store["sql"]).toBe(main);
    expect(store["priorityOptimizationQueueSql"]).toBe(priority);
    expect(store["pools"].get("mutations")).toBe(mutations);
    await store.health();
  } finally { await store.close(); }
});

for (const kind of ["http", "heartbeat", "retention"] as const) {
  test(`观测${kind}写入挂起有界失败，保留未确认写入且不重放`, async () => {
    let pools = 0;
    let writes = 0;
    const store = new OperationsStore("postgres://fixture", (_url, _max, _prepare, role) => {
      if (role !== "observations") return sqlClient(async () => []);
      const generation = ++pools;
      return sqlClient(async (sql) => {
        if (generation === 1 && ((kind === "http" && sql.includes("INSERT INTO api2business_http_observations")) || (kind === "heartbeat" && sql.includes("INSERT INTO api2business_observer_instances")) || (kind === "retention" && sql.includes("DELETE FROM api2business_http_observations")))) {
          writes++;
          return await new Promise(() => {});
        }
        return [];
      });
    }, false, 5);
    try {
      const operation = kind === "http" ? store.observeHttp("2026-10-16T10:44:00Z", "fixture", "/health", 200, 1) : store.observeInstance("fixture", "2026-10-16T10:44:00Z", 0, 7);
      await expect(operation).rejects.toMatchObject({ name: "operations_read_timeout" });
      expect(writes).toBe(1);
      expect(store.connectionStatus()).toMatchObject({ generation: 0, observationGeneration: 1, readTimeouts: 1, connectionRecycles: 1 });
      await store.health();
    } finally { await store.close(); }
  });
}

test('a short readiness timeout cannot retire the pool underneath an active report', async () => {
  let checks = 0;
  let finish!: (rows: unknown[]) => void;
  const report = new Promise<unknown[]>(resolve => { finish = resolve; });
  let samples = 0;
  let rejectSample!: (error: Error) => void;
  const diagnostic = new Promise<unknown[]>((_,reject) => { rejectSample = reject; });
  const store = new OperationsStore('postgres://fixture', (_url, _max, _prepare, role) => sqlClient(async sql => {
    if (role === 'history' && sql.includes('pg_stat_activity')) {
      samples++;
      return diagnostic;
    }
    if (!sql.includes('SELECT 1 AS ok')) return report;
    checks++;
    throw Object.assign(new Error('probe deadline'), { name: 'operations_read_timeout' });
  }));
  try {
    const active = store.getSnapshot('observability:fixture');
    await expect(store.health()).rejects.toMatchObject({ name: 'operations_read_timeout' });
    expect(checks).toBe(2);
    expect(samples).toBe(1);
    expect(store.connectionStatus().lastPressure).toBeNull();
    rejectSample(new Error('private error from diagnostic statement'));
    await Bun.sleep(0);
    expect(store.connectionStatus().lastPressure).toMatchObject({ok: false, reason:'database'});
    expect(JSON.stringify(store.connectionStatus())).not.toContain('private error');
    expect(store.connectionStatus().connectionRecycles).toBe(0);
    finish([{payload: {ok: true}}]);
    expect(await active).toMatchObject({payload: {ok: true}});
  } finally { finish([]); await store.close(); }
});

test('Bun bind ConnectionClosed retries reads once, never a business write', async () => {
  let reads = 0, writes = 0;
  const store = new OperationsStore('postgres://fixture', () => sqlClient(async sql => {
    if (sql.includes('INSERT INTO')) writes++;
    else if (++reads > 1) return [{payload:{ok:true}}];
    throw Error('Failed to bind query: ConnectionClosed');
  }));
  try {
    expect(await store.getSnapshot('report')).toMatchObject({payload:{ok:true}});
    await expect(store.completeSnapshot('report','test',{},new Date().toISOString())).rejects.toThrow('ConnectionClosed');
    expect({reads,writes}).toEqual({reads:2,writes:1});
  } finally { await store.close(); }
});

test("观测与业务连接独立，所有池合计上限保持八个", async () => {
  const capacity: Record<string,number> = {};
  const store = new OperationsStore("postgres://fixture", (_url, max, _prepare, role) => {
    capacity[role] = (capacity[role] ?? 0) + max;
    return sqlClient(async () => []);
  });
  try {
    expect(capacity).toEqual({main: 2, priority: 1});
    for (const role of ["observations", "rates", "mutations", "observations", "history"] as const) {
      store["pools"].get(role);
    }
    expect(capacity).toEqual({main: 2, priority: 1, observations: 1, rates: 2, mutations: 1, history: 1});
    expect(Object.values(capacity).reduce((total, count) => total + count, 0)).toBe(8);
    expect(store.connectionStatus()).toMatchObject({observationGeneration: 0, connectionRecycles: 0});
  } finally { await store.close(); }
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("main pool keeps both query slots after sparse health checks", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const store = new OperationsStore(url, undefined, false, 1000);
  try {
    const burst = async () => {
      const rows = await Promise.all(Array.from({length:6}, () =>
        store["sql"]`SELECT pg_backend_pid() AS pid, pg_sleep(0.02)`));
      return new Set(rows.map(r => r[0].pid)).size;
    };
    await burst();
    for (let i=0; i<4; i++) {
      await Bun.sleep(320);
      await store.health();
    }
    expect(await burst()).toBe(2);
    expect(store.connectionStatus().connectionRecycles).toBe(0);
  } finally { await store.close(); }
}, 10000);

test("slow ordinary reads sample server waits without requiring a health request or recycling the pool", async()=>{
  let samples = 0;
  let release!: (rows: unknown[])=>void;
  const blocked = new Promise<unknown[]>(resolve=>{release=resolve;});
  const store = new OperationsStore("postgres://fixture", (_url,_max,_prepare,role)=>sqlClient(async sql=>{
    if (role==="observations" && sql.includes("pg_stat_activity")) {
      samples++;
      release([]);
      return [{sessions:2,idle:0,idleTransaction:0,executing:0,waitingLock:2,waitingIo:0,
        writingClient:0,readingClient:0,otherActive:0,oldestActiveMs:90}];
    }
    return blocked;
  }),false,250);
  try {
    await store.latestPoolQualityAt("codex");
    await Bun.sleep(0);
    expect(samples).toBe(1);
    expect(store.connectionStatus()).toMatchObject({connectionRecycles:0,readTimeouts:0,
      lastPressure:{ok:true,counts:{waitingLock:2}}});
  } finally {release([]); await store.close();}
});

test("concurrent history reads share only the same page and discard settled reads",async()=>{
  let queries=0;
  const store = new OperationsStore("postgres://fixture",()=>sqlClient(async()=>{
    queries++;
    return [];
  }));
  try {
    await Promise.all([store.idleProbeHistoryPage(10,0),store.idleProbeHistoryPage(10,0),
      store.idleProbeHistoryPage(10,10),store.idleProbeHistoryPage(10,0,"other")]);
    expect(queries).toBe(3);
    await store.idleProbeHistoryPage(10,0);
    expect(queries).toBe(4);
  } finally {await store.close();}
});

test("quota readers coalesce identical full reads, never sticky errors or filtered results",async()=>{
  let queries=0;
  const store = new OperationsStore("postgres://fixture",()=>sqlClient(async()=>{
    if (++queries===1) throw Error("test failure");
    return [];
  }));
  try {
    const first = await Promise.allSettled([store.getUpstreamUsageCache([]),store.getUpstreamUsageCache([])]);
    expect(first.map(x=>x.status)).toEqual(["rejected","rejected"]);
    expect(queries).toBe(1);
    await Promise.all([store.getUpstreamUsageCache([]),store.getUpstreamUsageCache([]),
      store.getUpstreamUsageCache([7])]);
    expect(queries).toBe(3);
  } finally {await store.close();}
});
