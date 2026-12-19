import { expect, test } from "bun:test";
import { OperationsStore } from "./operations-store";

// In Bun 1.3.13 the vulnerable handoff occurs when a pending transaction
// and pipelined ordinary statements share a busy pool. Check durable rows,
// not just resolved promises: a different transaction could roll them back.
test.skipIf(!process.env.TEST_OPERATIONS_POOL)("rate reads, rolled back business batches and telemetry use independent connections under load", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false, true]) {
    const store = new OperationsStore(url, undefined, prepare);
    const instance = crypto.randomUUID();
    const revision = instance.slice(0,8);
    const start = "2021-01-01T00:00:00Z";
    const end = "2021-01-01T01:00:00Z";
    const sample = {profile:"codex", sampledAt:start, apiAmountUsdTotal:1,
      expectedApiAmountUsd:null, remainingExpectedApiAmountUsd:null, accountCount:1,
      normalCount:1, rateLimitedCount:0, errorCount:0} as const;
    try {
      await store.migrate();
      const main = store["sql"];
      const clients = new Set([main,store["priorityOptimizationQueueSql"]]);
      for (let n=0; n<15; n++) {
        const operations: PromiseLike<unknown>[] = Array.from({length: 4 + n%4}, () =>
          main.unsafe("SELECT pg_sleep(0.001)").execute());
        for (let i=0; i<3; i++) operations.push(store.observedCostRates(start,end).then(rows => {
          expect(rows).toEqual([]);
        }));
        operations.push(store.addOAuthRuntimeSamples([
          sample, {...sample,profile:"grok",sampledAt:"invalid timestamp"},
        ]).then(
          () => { throw Error("the invalid business batch unexpectedly committed"); },
          error => { expect(error.message).toMatch(/timestamp/iu); },
        ));
        for (let i=0; i<8; i++) {
          operations.push(store.observeHttp(start,instance,"/api/ranking",200,i));
          operations.push(store.observeWeb({id:crypto.randomUUID(),source:"probe",page:"ranking",revision,
            viewport:"mobile",outcome:"ready",cache:"memory",final:false,metrics:{firstViewMs:i+1}}));
        }
        await Promise.all(operations);
      }
      clients.add(store["pools"].get("rates"));
      clients.add(store["pools"].get("mutations"));
      clients.add(store["pools"].get("observations"));
      expect(clients.size).toBe(5);
      const [amounts] = await main`SELECT
        (SELECT COUNT(*)::int FROM api2business_http_observations WHERE instance_id=${instance}) AS http,
        (SELECT COUNT(*)::int FROM api2business_web_observations WHERE revision=${revision}) AS web,
        (SELECT COUNT(*)::int FROM api2business_oauth_runtime_samples WHERE sampled_at=${start}) AS business,
        current_setting('transaction_read_only') AS readonly`;
      expect(amounts).toEqual({http:120,web:120,business:0,readonly:"off"});
      const [roles] = await main`SELECT COUNT(DISTINCT application_name)::int AS active FROM pg_stat_activity
        WHERE datname=current_database() AND application_name IN
        ('api2business-operations-main','api2business-operations-mutations','api2business-operations-rates',
         'api2business-operations-observations')`;
      expect(roles.active).toBe(4);
      expect(store.connectionStatus().connectionRecycles).toBe(0);
    } finally { await store.close(); }
  }
}, 45000);

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("monitoring continues while all business connections are held and then replaced", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const store=new OperationsStore(url);
  const instance=crypto.randomUUID();
  const start=new Date().toISOString();
  const main=store["sql"];
  const held: Awaited<ReturnType<typeof main.reserve>>[] = [];
  try {
    await store.migrate();
    for(let i=0;i<2;i++) held.push(await main.reserve());
    held.push(await store["pools"].get("history").reserve());
    await store.observeInstance(instance,start,0,7,[]);
    const telemetry=store["pools"].get("observations");
    await store.observeHttp(start,instance,"/api/ranking",200,14);
    for(const connection of held.splice(0)) connection.release();
    await store["pools"].recycle("main",0,1);
    expect(store["sql"]).not.toBe(main);
    expect(store["pools"].get("observations")).toBe(telemetry);
    await store.observeInstance(instance,start,1,7,[start]);
    const [row]=await store["sql"]`SELECT failed_writes,failed_write_times,
       (SELECT count(*)::int FROM api2business_http_observations WHERE instance_id=${instance}) AS http
       FROM api2business_observer_instances WHERE instance_id=${instance}`;
    expect(row).toEqual({http:1,failed_writes:1,failed_write_times:[start]});
    expect(store.connectionStatus()).toMatchObject({generation:1,observationGeneration:0,rateGeneration:0});
  } finally {
    for(const connection of held) connection.release();
    await store.close();
  }
}, 30000);

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("cache commits stay independent of dashboard reads and failed writes retain prior results", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false,true]) {
    const store: OperationsStore=new OperationsStore(url,undefined,prepare);
    const main=store["sql"];
    const held: Array<{release(): void}> = [];
    const key=crypto.randomUUID();
    try {
      await store.migrate();
      for (let i=0;i<2;i++) held.push(await main.reserve());
      const body=JSON.stringify({name:"月度流水",rows:"界".repeat(90000)});
      const reply=await store.setApiCache(key,200,{"content-type":"application/json"},body);
      expect(reply.body).toBe(body);
      await expect(store.setApiCache(key,200,{},"invalid\x00row")).rejects.toThrow();
      for (const connection of held.splice(0)) connection.release();
      const stored=await store.getApiCache(key);
      expect(stored?.body).toBe(body);
      expect(stored?.cached_at).toEqual(reply.cached_at);
      const next=await store.setApiCache(key,200,{},"replacement");
      expect((await store.getApiCache(key))?.body).toEqual(next.body);
      expect(store.connectionStatus().connectionRecycles).toBe(0);
    } finally {
      for (const connection of held) connection.release();
      await store.close();
    }
  }
}, 45000);
