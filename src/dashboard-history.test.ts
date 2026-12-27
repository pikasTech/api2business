import { expect, test } from "bun:test";
import { pressureQuery } from "./operations-pressure";
import { OperationsStore } from "./operations-store";
import { poolQualityHistory } from "./pool-quality-monitor";

const isolated = test.skipIf(!process.env.TEST_OPERATIONS_POOL);
function storeForTest(prepare: boolean) {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  return new OperationsStore(url, undefined, prepare);
}

isolated("a dashboard curve transmits just the latest participant list and preserves all historical scores", async () => {
  for (const prepare of [false, true]) {
    const store = storeForTest(prepare);
    const sql = store["sql"];
    const profile = prepare ? "testprepared" : "testdirect";
    try {
      await store.migrate();
      expect(await store.latestPoolQualityAt(profile)).toBeNull();
      expect(await store.getPoolQualitySamplesByLimit(199,profile)).toHaveLength(0);
      // The second platform shares timestamps, and has a later final sample.
      await sql`INSERT INTO api2business_pool_quality_samples
        (sampled_at,platform,score,grade,observed_attempts,success_requests,failure_requests,
         failure_rate,failover_requests,failover_recovered,ttft_p95_ms,participation)
        SELECT '2021-08-03'::timestamptz + n * interval '1 minute', p,
          CASE WHEN n%11=0 THEN NULL ELSE n%100 END, 'A', n, n-1, 1, 1.0/n, 0, 0, n+2,
          jsonb_build_array(jsonb_build_object('attempts',n,'test',p,'padding',repeat('x',1000)))
        FROM generate_series(1,270) n CROSS JOIN (VALUES (${profile}::text),(${profile + "other"}::text)) target(p)
        WHERE n<270 OR p<>${profile}`;
      const original = await sql<Record<string,unknown>[]>`SELECT * FROM api2business_pool_quality_samples
        WHERE platform=${profile} ORDER BY sampled_at DESC LIMIT 199`;
      const reference = Array.from(original).reverse();
      const slim = await store.getPoolQualitySamplesByLimit(199,profile);
      expect(slim).toHaveLength(199);
      expect(poolQualityHistory(slim)).toEqual(poolQualityHistory(reference));
      expect(slim.at(-1)).toEqual(reference.at(-1));
      expect(slim.filter((r:Record<string,unknown>)=>r.participation!=null)).toHaveLength(1);
      expect(await store.latestPoolQualityAt(profile)).toEqual(reference.at(-1)?.sampled_at);
      expect(Array.from(await store.getPoolQualitySamplesByLimit(1,profile))).toEqual([reference.at(-1)]);
    } finally { await store.close(); }
  }
}, 45000);

isolated("wallet and priority reads blocked in the history pool cannot delay ledger, audit or health reads", async () => {
  const store = storeForTest(false);
  const history = store["pools"].get("history");
  try {
    await store.migrate();
    const held = await history.reserve();
    const pending = Promise.all([store.priorityHistory(2),store.getUpstreamQuotaSamples(9)]);
    try {
      const tasks = await Promise.all([store.health(),store.cashSummary("2021-08"),store.audits(10,0)]);
      expect(tasks[1]).toHaveProperty("total_count");
      expect(Array.isArray(tasks[2])).toBeTrue();
      expect(store.connectionStatus().reads).toMatchObject({
        main: {active:0,finished:3,failures:0}, history:{active:2,finished:0,peak:2},
      });
    } finally { held.release(); }
    await pending;
    expect(store.connectionStatus().reads.history).toMatchObject({active:0,finished:2,failures:0});
    expect(store.connectionStatus().connectionRecycles).toBe(0);
  } finally { await store.close(); }
}, 45000);

isolated("pressure sample sees a blocked main statement through the independent history connection", async () => {
  for (const prepare of [false, true]) {
    const store = storeForTest(prepare);
    const pools = store["pools"];
    const held = await pools.get("priority").reserve();
    try {
      await held`SELECT pg_advisory_lock(272903)`;
      const reading = store["readQuery"](() => store["sql"]`SELECT pg_advisory_xact_lock(272903)`);
      try {
        for (let i=0; i<50; i++) {
          const [current] = await pressureQuery(pools.get("history"));
          if (current.waitingLock) break;
          await Bun.sleep(10);
        }
        await store["pressure"].capture(pools, async () => await pressureQuery(pools.get("history")));
        expect(store.connectionStatus().lastPressure).toMatchObject({
          ok:true, sameGeneration:true, main:{active:1}, counts:{waitingLock:1,writingClient:0},
        });
      } finally {
        await held`SELECT pg_advisory_unlock(272903)`;
        await reading;
      }
      const [after] = await pressureQuery(pools.get("history"));
      expect(after.waitingLock).toBe(0);
      expect(after.idle).toBeGreaterThan(0);
      expect(store.connectionStatus().connectionRecycles).toBe(0);
    } finally { held.release(); await store.close(); }
  }
}, 45000);

isolated("priority history keeps the latest plans and recovery only fails interrupted executions", async () => {
  const store = storeForTest(false);
  const sql = store["sql"];
  try {
    await store.migrate();
    await store.migrate();
    const indexes = await sql`SELECT indexname FROM pg_indexes
      WHERE tablename='api2business_priority_plans'
        AND indexname IN ('api2business_priority_plans_created_idx','api2business_priority_plans_interrupted_idx')`;
    expect(indexes).toHaveLength(2);
    await sql`INSERT INTO api2business_priority_plans
      (id,created_at,expires_at,created_by,status,recent_call_limit,priorities,result,execution_started_at)
      SELECT gen_random_uuid(), now() + n * interval '1 minute', now() + interval '1 day',
        'test-priority-index', CASE WHEN n=1 THEN 'applied' ELSE 'pending' END,
        n, '{}'::jsonb, '{}'::jsonb, CASE WHEN n<>2 THEN now() END
      FROM generate_series(1,3) n`;
    await store.withPriorityOptimizationQueue(async () => {
      const rows = await store.priorityHistory(2) as Array<Record<string, unknown>>;
      expect(Array.from(rows, r => [r.recent_call_limit, r.status])).toEqual([[3,"failed"],[2,"pending"]]);
    });
    const [applied] = await sql`SELECT status FROM api2business_priority_plans
      WHERE created_by='test-priority-index' AND recent_call_limit=1`;
    expect(applied.status).toBe("applied");
  } finally { await store.close(); }
});

isolated("probe history counts only its scope and keeps stable pages across repeated migrations", async () => {
  const store = storeForTest(true);
  const sql = store["sql"];
  const scope = crypto.randomUUID();
  try {
    await store.migrate();
    await sql`INSERT INTO api2business_idle_probe_rounds
      (id, operation_id, scope, trigger_type, started_at, completed_at, status, planned_count,
       ready_count, attempted_count, succeeded_count, failed_count, unready_count, duration_ms)
      SELECT gen_random_uuid(), gen_random_uuid()::text,
        CASE WHEN n=4 THEN ${scope + "-other"}::text ELSE ${scope}::text END,
        'automatic', now(), now(), 'succeeded', 1, 1, 1, 1, 0, 0, 1
      FROM generate_series(1,4) n`;
    await store.migrate();
    const indexes = await sql`SELECT indexname FROM pg_indexes
      WHERE tablename='api2business_idle_probe_rounds' AND indexname IN
        ('api2business_idle_probe_rounds_scope_idx','api2business_idle_probe_rounds_scope_started_at_idx')`;
    expect(indexes).toHaveLength(2);
    const expected = await sql<{operation_id: string}[]>`SELECT operation_id FROM api2business_idle_probe_rounds
      WHERE scope=${scope} ORDER BY started_at DESC, id DESC`;
    const pages = [...await store.idleProbeHistoryPage(2, 0, scope), ...await store.idleProbeHistoryPage(2, 2, scope)];
    expect(pages.map(row => [row.operation_id, row.total_count])).toEqual(
      Array.from(expected, row => [row.operation_id, 3]));
    expect(await store.idleProbeHistoryPage(2, 4, scope)).toHaveLength(0);
  } finally { await store.close(); }
});
