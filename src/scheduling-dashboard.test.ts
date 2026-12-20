import {test, expect} from "bun:test";
import { schedulingDashboard } from "./scheduling-dashboard";
import { schedulingDocument } from "./scheduling-document";

const template=(await Bun.file(new URL("../static/upstream-scheduling-v2.html",import.meta.url)).text())
  .replace('</head>', '<script data-page="upstream-scheduling-v2"></script></head>');
const now="2026-12-19T07:09:00Z";
const directory={defaultScope:"codex",scopes:[{name:"codex",enabled:true},{name:"grok",enabled:false}]};
const injection='</script><script>window.paid=true</script>&$&';
function sample() {
  const snapshot = {
    ok:true,scope:"codex",features:{planWrite:true},cache:{state:"stale",capturedAt:now},data:{
      status:"ready",refreshedAt:now, poolQuality:{score:93.126,grade:"A",recentCallLimit:21,sampledAt:now,
        rawSuccessRequests:444,rawFailureRequests:1,ttftP95Ms:430,firstTokenSamples:400},
      quota:{totalRemainingCny:4,history:[{sampledAt:now}],groupHistory:[{label:"private"}]},
      accounts:[{accountName:injection,accountId:7,candyAttempts:{wrong:2},usage:{apiAmountUsd:33},
        candyPromotion:{passed:2,required:3},
        scoreComponents:{debug:"private"},costProbe:{source:"probe"}}],
      usage:[{accountId:7,baseUrl:"https://upstream.test",billingMultiplier:{hint:"private"}}],
      probeHistory:{cacheSummary:{automatic:{knownCount:5,requestCount:5,hitCount:2,hitRate:0.4}},
        records:[{operationId:"one",cache:{accounts:[{accountId:7,cacheState:"miss"}]},requestEvidence:{trace:"private"}}]},
      modelSyncHistory:{records:[{accounts:[{account_name:"A",before:"private",status:"succeeded"}]}]},
      priorityHistory:[{started_at:now,profile_changed_counts:{codex:1},internal:"private"}],
    },
  };
  return snapshot;
}
test("Web projection preserves display, sort and per-account probe inputs without mutating the CLI snapshot",()=>{
  const snapshot=sample(), original=JSON.stringify(snapshot);
  const out=schedulingDashboard(snapshot as never,directory as never);
  expect(JSON.stringify(snapshot)).toBe(original);
  expect(JSON.stringify(out)).not.toContain("private");
  expect(out.data.quota).toEqual({totalRemainingCny:4,history:[{sampledAt:now}]});
  expect(snapshot.data.quota.groupHistory).toHaveLength(1);
  expect(out.data.accounts[0]).toMatchObject({accountId:7,accountName:injection,candyAttempts:{wrong:2},usage:{apiAmountUsd:33},costProbe:{source:"probe"}});
  expect(out.data.accounts[0]).toMatchObject({candyPromotion:{passed:2,required:3}});
  expect(out.data.probeHistory.records[0]).toMatchObject({operationId:"one",cache:{accounts:[{accountId:7,cacheState:"miss"}]}});
  expect(out.data.priorityHistory[0]).toMatchObject({profile_changed_counts:{codex:1}});
  expect(out.data.modelSyncHistory.records[0]).toMatchObject({accounts:[{account_name:"A",status:"succeeded"}]});
});

test("home document uses a matching enabled authenticated scope and renders stale data explicitly",async()=>{
  let reads=0;
  const snapshot=sample();
  const read=schedulingDocument(template,"https://demo.test","sid",async (_path,init)=>{
    reads++;
    if (new Headers(init.headers).get("cookie")!=="sid=test") return new Response(null,{status:401});
    return Response.json(schedulingDashboard(snapshot as never,directory as never));
  });
  const get=(scope="",cookies="sid=test")=>read(new URLSearchParams(scope?"scope="+scope:""),cookies);
  expect(await get("","")).toBeNull();
  expect(reads).toBe(0);
  const home=await get();
  expect(home?.html).toContain('elementtiming="quality-score">93.1</strong>');
  expect(home?.html).toContain("显示上次快照 · 等待更新");
  expect(home?.html).toContain('id="v2-quality-outcomes">444 / 1</dd>');
  expect(home?.html).toContain('id="v2-probe-auto-rate">40%</strong>');
  expect(home?.html).toContain('data-v2-scope="codex"');
  const initial = home?.html?.match(/<script[^>]*id="page-initial"[^>]*>([^<]*)<\/script>/u)?.[1];
  expect(JSON.parse(initial ?? "null")?.payload.data.accounts[0]).toMatchObject({candyPromotion:{passed:2,required:3}});
  expect(home?.html).toContain('data-v2-scope="grok" disabled');
  expect(home?.html).not.toContain(injection);
  expect(home?.html).not.toContain("sid=test");
  expect(home?.html).not.toContain('id="v2-data-state" class="state-badge" data-state="ready"');
  expect((await get("codex","sid=expired"))?.html).toBeUndefined();
  expect((await get("other"))?.html).toBeUndefined();
  snapshot.scope="grok";
  expect((await get("grok"))?.html).toBeUndefined();
  snapshot.scope="codex";
  snapshot.data.status="unavailable";
  expect((await get("codex"))?.html).toBeUndefined();
});

test("refreshing and stale scores require a complete, dated and populated snapshot with a real score",async()=>{
  const snapshot = sample();
  const cache = { ...snapshot.cache, state:"hit", complete:true };
  const clean = snapshot.data;
  const value = { ...snapshot,cache,data:{...clean,status:"refreshing"} };
  const read = schedulingDocument(template,"https://demo.test","sid",async ()=>
    Response.json(schedulingDashboard(value as never, directory as never)));
  const html = async () => (await read(new URLSearchParams(), "sid=demo"))?.html;
  expect(await html()).toContain("评分更新中");
  expect(await html()).toContain("显示上次完整快照");
  expect(await html()).not.toContain("缓存有效");
  value.data.status="stale";
  expect(await html()).toContain("评分已过期");
  value.data.status="unavailable";
  expect(await html()).toBeUndefined();
  value.data.status="refreshing";
  cache.complete=false;
  expect(await html()).toBeUndefined();
  cache.complete=true;
  for (const change of [{accounts:[]},{refreshedAt:"invalid"},{poolQuality:{...clean.poolQuality,score:null}}]) {
    Object.assign(value.data,clean,{status:"refreshing"},change);
    expect(await html()).toBeUndefined();
  }
});
