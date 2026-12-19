import { expect, test } from "bun:test";
import { OperationsStore } from "./operations-store";
import { webSample, type WebSample } from "./web-performance";
import { FirstViewCache, isFirstViewKey } from "./first-view-cache";
import { createHandler } from "./http";
import { recordPhase, withRequestTiming } from "./request-timing";

const sample: WebSample = {
  id: crypto.randomUUID(), page: "ranking", viewport: "mobile", source: "browser", revision: "abcdefgh",
  cache: "memory", outcome: "ready", final: false, metrics: {firstViewMs: 120, apiStartMs: 15, fcpMs: 40},
};

test("RUM admits only known dimensions and numeric metrics, without URLs, arbitrary labels or payloads", () => {
  const clean = webSample({...sample, url:"/secret", name:"private",
    metrics:{...sample.metrics, input:"secret", userId:1, inpMs:-1, cls:Infinity, lcpMs:"100", serverMs:NaN}});
  expect(clean).toEqual(sample);
  const extended={...sample.metrics,beforeModuleBlockingMs:140,afterModuleBlockingMs:51,longestTaskMs:135,bodyInterruptions:1};
  expect(webSample({...sample,metrics:{...extended,body:"not collected",taskName:"private"}})?.metrics).toEqual(extended);
  for (const changes of [{page:"/ranking?user=1"},{viewport:"640x480"},{source:"other"},{revision:"some@user"},
    {id:"test"},{metrics:{fcpMs:21}}, {outcome:"maybe"},{final:"true"}]) {
    expect(webSample({...sample,...changes})).toBeNull();
  }
  expect(webSample({...sample, outcome:"error"})?.metrics.firstViewMs).toBeUndefined();
  expect(webSample({...sample, outcome:"left", metrics:{}})?.metrics).toEqual({});
});

test("in-flight reads coalesce and cannot overwrite a more recent committed row or cache errors", async () => {
  let release!: () => void;
  let reads = 0;
  const row = {body:"old", status:200, cached_at:"old", headers:{}};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hot = new FirstViewCache(async () => { reads++; await gate; return row; });
  const first = hot.read("key",true), next = hot.read("key",true);
  expect(reads).toBe(1);
  hot.committed("key", {...row,body:"fresh"});
  release();
  expect((await first)?.body).toBe("fresh");
  expect((await next)?.body).toBe("fresh");
  expect((await hot.read("key",true))?.body).toBe("fresh");
  expect((await hot.read("key",false))?.body).toBe("old");
  expect(reads).toBe(2);
  let attempts = 0;
  const retry = new FirstViewCache(async () => {
    if (++attempts === 1) throw Error("offline");
    return attempts === 2 ? null : row;
  });
  await expect(retry.read("a",true)).rejects.toThrow("offline");
  expect(await retry.read("a",true)).toBeNull();
  expect(await retry.read("a",true)).toEqual(row);
  expect(attempts).toBe(3);
  const check = (path: string) => isFirstViewKey(new URL(path,"https://demo.test"));
  expect(check("/api/ranking?days=30&excludeInternal=false")).toBeTrue();
  expect(check("/api/ranking?days=30&excludeInternal=false&v=1")).toBeFalse();
  expect(check("/api/operations/ledger?page=1")).toBeFalse();
  expect(check("/api/lottery")).toBeFalse();
});

test("server phases are separate for concurrent requests, only the longest overlapping read is counted", async () => {
  const run = (time:number) => withRequestTiming(async () => {
    recordPhase("ops_max",time);
    await Bun.sleep(1);
    recordPhase("ops_max",1);
    return Response.json({ok:true});
  },performance.now());
  const [a,b]=await Promise.all([run(4),run(6)]);
  expect(a.headers.get("server-timing")).toContain("ops_max;dur=4.0");
  expect(b.headers.get("server-timing")).toContain("ops_max;dur=6.0");
});

test("first view remains authenticated and the refresh only publishes what the database acknowledges", async () => {
  let reads=0, writes=0, reports=0;
  const row={status:200, cached_at:"now",headers:{},body:'{"ok":true,"ranking":{"v":1}}'};
  const operations={
    getApiCache:async()=>{reads++;return row;},
    setApiCache:async()=>{writes++;return {...row,body:'{"ok":true,"ranking":{"v":2}}'};},
  };
  const observability={observe:()=>{},observeWeb:async()=>{reports++;},webPerformance:async(_a:unknown,_b:unknown,source:unknown)=>({ok:true, rows:source?[source]:[]})};
  const handler = createHandler({dispatch:async()=>({v:3})} as never, {observability:{},webAuth:{cookieName:"session"}} as never,
    {password:"test",apiKey:"example",sessionSecret:"test"}, "legacy",false,operations as never,{} as never,
    {} as never,{} as never,{} as never,{} as never,{} as never,undefined,undefined,observability as never);
  const url="https://demo.test/api/ranking?days=7&excludeInternal=true";
  const request = (fresh=false) => handler(new Request(url, {headers:{authorization:"Bearer example",
    ...(fresh?{"x-api2business-refresh":"1"}:{})}}));
  const first = await request();
  expect(first.headers.get("x-api2business-cache-layer")).toBe("persistent");
  expect(first.headers.get("server-timing")).toContain("cache_read;dur=");
  expect((await request()).headers.get("x-api2business-cache-layer")).toBe("memory");
  expect((await handler(new Request(url))).status).toBe(401);
  const refreshed = await request(true);
  expect(refreshed.headers.get("server-timing")).toContain("cache_write;dur=");
  expect(await refreshed.json()).toMatchObject({ranking:{v:2}});
  expect(await (await request()).json()).toMatchObject({ranking:{v:2}});
  expect([reads,writes]).toEqual([1,1]);
  const perf = "https://demo.test/api/observability/web-performance";
  expect((await handler(new Request(perf+"?profile=cpu"))).status).toBe(401);
  expect((await handler(new Request(perf+"?profile=other", {headers:{authorization:"Bearer example"}}))).status).toBe(400);
  const get = (query:string) => handler(new Request(perf+"?"+query,{headers:{authorization:"Bearer example"}}));
  for (const invalid of ["source=other","source=","source=browser&source=probe","profile=cpu&source=browser"]) {
    expect((await get(invalid)).status).toBe(400);
  }
  for (const source of ["browser","probe"]) {
    expect(await (await get("source="+source)).json()).toEqual({ok:true,rows:[source]});
  }
  const post = (body:object, token="example") => handler(new Request(perf,{method:"POST",
    headers:{authorization:"Bearer "+token},body:JSON.stringify(body)}));
  expect((await handler(new Request(perf))).status).toBe(401);
  expect((await post(sample,"invalid")).status).toBe(401);
  expect((await post({})).status).toBe(400);
  expect((await post(sample)).status).toBe(200);
  expect(reports).toBe(1);
  expect(await (await handler(new Request(perf,{headers:{authorization:"Bearer example"}}))).json()).toEqual({ok:true,rows:[]});
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL preserves late vital updates, distinct sources, and correct counts across refreshes", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url || !url.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepared of [false, true]) {
    const store = new OperationsStore(url, undefined, prepared);
    const key = crypto.randomUUID();
    try {
      await store.migrate();
      await store.migrate();
      const cache = await store.setApiCache(key,200,{"content-type":"application/json"},"stored");
      expect(cache.body).toBe("stored");
      expect(cache.headers).toEqual({"content-type":"application/json"});
      expect((await store.getApiCache(key))?.cached_at).toEqual(cache.cached_at);
      const start = new Date(Date.now()-1000).toISOString();
      const visit = { ...sample, id: crypto.randomUUID(), revision: crypto.randomUUID().slice(0,8) };
      await store.observeWeb(visit);
      const action = {...visit, metrics:{...visit.metrics,monthViewMs:251,autoViewMs:1320,beaconRetries:1}};
      await store.observeWeb(action);
      await store.observeWeb({...action,metrics:{...action.metrics,monthViewMs:999,rejections:1,jsErrors:1}});
      const final = {...visit, final:true, metrics:{...visit.metrics,inpMs:16,cls:0.018}};
      await store.observeWeb(final);
      await store.observeWeb(visit);
      await store.observeWeb({...final,id:crypto.randomUUID(),source:"probe",metrics:{firstViewMs:9000}});
      await store.observeWeb({...visit,id:crypto.randomUUID(),metrics:{firstViewMs:420}});
      await store.observeWeb({...visit,id:crypto.randomUUID(),outcome:"left",metrics:{leftMs:311,fcpMs:100}});
      await store.observeWeb({...visit,id:crypto.randomUUID(),outcome:"error",metrics:{errorMs:3000,networkErrors:2,readTimeouts:1,fcpMs:70,assetRetryMs:200}});
      await store.observeWeb({...visit,id:crypto.randomUUID(),viewport:"desktop",outcome:"left",metrics:{}});
      const end = new Date(Date.now()+2000).toISOString();
      const rows = (await store.webPerformance(start, end) as any[]).filter(row => row.revision === visit.revision);
      for (const source of ["browser","probe"] as const) {
        const part = (await store.webPerformance(start,end,source) as any[]).filter(row => row.revision === visit.revision);
        expect(part).toEqual(rows.filter(row => row.source === source));
      }
      expect(rows).toHaveLength(3);
      const visits = rows.find(row=>row.source==="browser" && row.viewport==="mobile");
      expect(visits).toMatchObject({visits:4,ready:2,abandoned:1,errors:1,httpErrors:0,networkErrors:1,readTimeouts:1,responseErrors:0});
      expect(visits.timings.firstViewMs).toEqual({count:2,p50:270,p95:405});
      expect(visits.timings.monthViewMs).toEqual({count:1,p50:251,p95:251});
      expect(visits.timings.autoViewMs.p50).toBe(1320);
      expect(visits).toMatchObject({beaconRetries:1,rejections:1,scriptErrors:1});
      expect(visits.assetRetries).toBe(1);
      expect(visits.timings.fcpMs).toEqual({count:1,p50:40,p95:40});
      expect(visits.failureTimings.fcpMs).toEqual({count:1,p50:70,p95:70});
      expect(visits.exitTimings.fcpMs).toEqual({count:1,p50:100,p95:100});
      expect(visits.exitTimings.leftMs.p50).toBe(311);
      expect(visits.failureTimings.errorMs.p50).toBe(3000);
      expect(visits.timings.inpMs).toEqual({count:1,p50:16,p95:16});
      expect(visits.timings.cls).toEqual({count:1,p50:0.018,p95:0.018});
      expect(rows.find(row=>row.viewport==="desktop").timings).toEqual({});
      const report = { ...visit, id: crypto.randomUUID(), page: "observability" };
      const extra = {...report, metrics:{...report.metrics,probeCostsMs:4300,probeQueryMaxMs:1210}};
      await store.observeWeb(report);
      await store.observeWeb({...extra,viewport:"compact"});
      await store.observeWeb({...extra,cache:"live",metrics:{...extra.metrics,probeCostsMs:8000}});
      await store.observeWeb(extra);
      await store.observeWeb({...extra,metrics:{...extra.metrics,probeCostsMs:8500,firstViewMs:1}});
      await store.observeWeb({...extra,metrics:{...extra.metrics,lcpMs:271,firstViewMs:2}});
      const readReport = async () => (await store.webPerformance(start, new Date(Date.now()+2000).toISOString()) as any[])
        .find(row => row.page===report.page && row.revision===visit.revision);
      await store.observeWeb({...report,metrics:{...report.metrics,cls:0.005}});
      await store.observeWeb({...report,metrics:{...report.metrics,cls:0.205,largeShiftMs:1800,largeShiftCards:1}});
      await store.observeWeb({...report,metrics:{...report.metrics,cls:0.004,styleReadyMs:1700}});
      const event = await readReport();
      expect(event.timings.cls).toEqual({count:1,p50:0.205,p95:0.205});
      expect(event.timings.largeShiftCards.count).toBe(1);
      expect(event.timings.styleReadyMs.p50).toBe(1700);
      expect(event.visits).toBe(1);
      expect(event.timings.firstViewMs.p50).toBe(120);
      expect(event.timings.probeCostsMs.p50).toBe(4300);
      expect(event.timings.probeQueryMaxMs.p50).toBe(1210);
      expect(event.timings.lcpMs.p50).toBe(271);
      await store.observeWeb({...report, final:true, metrics:{...report.metrics,inpMs:26,lcpMs:287}});
      await store.observeWeb({...extra,metrics:{...extra.metrics,summaryPaintMs:72}});
      const outOfOrder={...report,id:crypto.randomUUID()};
      await store.observeWeb({...outOfOrder,final:true});
      await store.observeWeb({...extra,id:outOfOrder.id});
      const completed = await readReport();
      expect(completed.visits).toBe(2);
      expect(completed.timings.probeCostsMs.count).toBe(1);
      expect(completed.timings.inpMs.p50).toBe(26);
      expect(completed.timings.lcpMs.p50).toBe(287);
      expect(completed.timings.summaryPaintMs).toBeUndefined();
      await store.observeInstance("web-test",start,0,1,[]);
    } finally { await store.close(); }
  }
}, 30000);

test("same-host timing and recent loop peak stay distinct from request duration", async () => {
  const now=Date.now();
  const response=await withRequestTiming(async()=>new Response(),performance.now(),String(now-3200),127);
  expect(response.headers.get("server-timing")).toContain("loop_max;dur=127.0");
  expect(Number(/to_handler;dur=([\d.]+)/.exec(response.headers.get("server-timing")!)?.[1])).toBeGreaterThanOrEqual(3200);
  const none=await withRequestTiming(async()=>new Response(),performance.now(),"spoof");
  expect(none.headers.get("server-timing")).not.toContain("to_handler");
});

test("switch durations follow the web metric allowlist and discard selection values", () => {
  const metrics={firstViewMs:318,oauthRuntimeViewMs:300,poolSwitchViewMs:402,poolSwitchQueueMs:6,
    poolSwitchQueryMs:200,poolRuntimeErrorMs:880,scopeSwitchErrorMs:12};
  expect(webSample({...sample,page:"oauth-cost",metrics:{...metrics,scope:"private",profile:"not-sent"}})?.metrics)
    .toEqual(metrics);
});
