import { expect, test } from "bun:test";
import { SQL } from "bun";
import { OperationsStore } from "./operations-store";
import { OperationalObservability } from "./operational-observability";
import { observationErrorKind, observationSchema, persistSample } from "./observation-write";
import type { AppConfig } from "./config";

test("only broken connections warrant one retry of keyed observations", async () => {
  for (const [failure, kind, expected] of [
    [new Error("connection reset"), "connection", 2],
    [new Error("Failed to bind query: ConnectionClosed"), "connection", 2],
    [Object.assign(new Error("delayed"), {name: "operations_read_timeout"}), "timeout", 1],
    [new Error("constraint violation"), "database", 1],
  ] as const) {
    let calls = 0;
    expect(observationErrorKind(failure)).toBe(kind);
    await expect(persistSample("web", async () => { calls++; throw failure; })).rejects.toBe(failure);
    expect(calls).toBe(expected);
  }
});

test("final flush persists failed samples even when an older heartbeat is still in flight", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const snapshots: {count: number; times: string[]}[] = [];
  const store = {
    observeInstance: async (_id:string, _start:string, count:number, _days:number, times:string[]) => {
      snapshots.push({count, times});
      if (snapshots.length===1) { started.resolve(); await resume.promise; }
    },
    observeHttp: async () => { throw new Error("constraint violation"); },
  };
  const observer = new OperationalObservability(
    {observability: {retentionDays: 2}} as AppConfig, store as unknown as OperationsStore, {} as never);
  const old = observer["touch"]();
  await started.promise;
  observer.observe(new Request("https://test.invalid/api/ranking?ignored=1"), new Response(), 13);
  const done = observer.close();
  await Bun.sleep(0);
  resume.resolve();
  await Promise.all([old, done]);
  expect(snapshots.map(x=>x.count)).toEqual([0,1]);
  expect(snapshots[0].times).toEqual([]);
  expect(snapshots[1].times).toHaveLength(1);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL drops an observation ACK after commit and counts only distinct requests", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  // Existing deployments already contain HTTP events. Equal timestamps are
  // legal. Applying the upgrade twice must keep those legacy facts intact.
  const legacy = new SQL(url, {max:1});
  try {
    await legacy.unsafe(`
      CREATE TEMP TABLE api2business_http_observations (
        completed_at timestamptz NOT NULL, instance_id text NOT NULL,
        path text NOT NULL, status integer NOT NULL, duration_ms double precision NOT NULL
      );
      INSERT INTO api2business_http_observations
        SELECT now(), 'legacy', '/api/ranking', 200, 1 FROM generate_series(1,2);
    `);
    await legacy.unsafe(observationSchema);
    await legacy.unsafe(observationSchema);
    const [old] = await legacy`SELECT count(*)::int AS events, count(event_id)::int AS assigned
      FROM api2business_http_observations`;
    expect(old).toEqual({events:2,assigned:0});
  } finally { await legacy.close(); }
  for (const prepare of [false,true]) {
    const attempts: Record<string,string[]> = {web: [], http: [], heartbeat: [], probe: []};
    const store = new OperationsStore(url, (uri,max) => {
      const conn = new SQL(uri,{max, prepare});
      // Let PostgreSQL commit the real statement, then simulate losing the
      // acknowledgement on the first attempt for each table.
      return new Proxy(conn, {
        get(target, name) {
          const value = Reflect.get(target,name,target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        async apply(target, _self, args) {
          const rows = await Reflect.apply(target, target, args);
          const command = args[0].join("");
          const kind = command.includes("INSERT INTO api2business_observer_instances") ? "heartbeat"
            : command.includes("INSERT INTO api2business_idle_probe_rounds") ? "probe"
            : /INSERT INTO api2business_(web|http)_observations/u.exec(command)?.[1];
          if (kind) {
            attempts[kind].push(args[1]);
            if (attempts[kind].length===1) throw Error("connection reset");
          }
          return rows;
        },
      });
    }, prepare);
    const instance=crypto.randomUUID();
    try {
      await store.migrate();
      const completedAt=new Date().toISOString();
      const evidence = [{accountId:7,requestId:instance,completedAt,qualityOk:true,mode:"codex-candy"}];
      await store.addIdleProbeRound({operationId:instance,scope:"codex",triggerType:"automatic",
        startedAt:completedAt,completedAt,status:"succeeded",plannedCount:1,readyCount:1,attemptedCount:1,
        succeededCount:1,failedCount:0,unreadyCount:0,durationMs:0,errorSummary:null,requestEvidence:evidence});
      expect(attempts.probe).toHaveLength(2);
      expect(attempts.probe[0]).toBe(attempts.probe[1]);
      const probes = await store["sql"]`SELECT attempted_count, request_evidence FROM api2business_idle_probe_rounds
        WHERE operation_id=${instance}`;
      expect(Array.from(probes)).toEqual([{attempted_count:1,request_evidence:evidence}]);
      expect(store.connectionStatus()).toMatchObject({connectionRecycles:1,generation:1,observationGeneration:0});
      await store.observeHttp(completedAt,instance,"/api/ranking",503,6);
      await store.observeHttp(completedAt,instance,"/api/ranking",503,6);
      const event = {id:crypto.randomUUID(),page:"ranking",source:"browser",viewport:"mobile",
        revision:instance.slice(0,8),cache:"memory",outcome:"ready",final:false,metrics:{firstViewMs:132}} as const;
      await store.observeWeb(event);
      await store.observeWeb({...event,final:true,metrics:{firstViewMs:132,inpMs:16}});
      expect(attempts.http).toHaveLength(3);
      expect(attempts.http[0]).toBe(attempts.http[1]);
      expect(attempts.http[1]).not.toBe(attempts.http[2]);
      expect(attempts.web).toEqual([event.id,event.id,event.id]);
      const rows = await store["sql"]`SELECT count(*)::int AS n FROM api2business_http_observations WHERE instance_id=${instance}`;
      expect(rows[0].n).toBe(2);
      const [visit] = await store["sql"]`SELECT count(*)::int AS n, max((metrics->>'inpMs')::int) AS delay
            FROM api2business_web_observations WHERE sample_id=${event.id}::uuid AND final`;
      expect(visit).toEqual({n:1,delay:16});
      await store.observeInstance(instance,completedAt,1,7,[completedAt]);
      expect(attempts.heartbeat).toHaveLength(2);
      expect(attempts.heartbeat[0]).toBe(attempts.heartbeat[1]);
      const beats = await store["sql"]`SELECT last_seen_at,failed_writes,failed_write_times
          FROM api2business_observer_instances WHERE instance_id=${instance}`;
      expect(beats).toHaveLength(1);
      expect(new Date(beats[0].last_seen_at).toISOString()).toBe(attempts.heartbeat[0] as string);
      expect(beats[0].failed_writes).toBe(1);
      expect(beats[0].failed_write_times).toEqual([completedAt]);
      expect(store.connectionStatus()).toMatchObject({connectionRecycles:4,generation:1,observationGeneration:3});
    } finally { await store.close(); }
  }
}, 30000);
