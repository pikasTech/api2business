import { expect, test } from "bun:test";
import { rankingDocument } from "./ranking-document";

const template = (await Bun.file(new URL("../static/ranking.html", import.meta.url)).text())
  .replace("</head>", '<script data-page="ranking"></script></head>');
const url = "https://api.example";
const zone = "Asia/Shanghai";
const today = new Intl.DateTimeFormat("sv-SE", {timeZone: zone}).format(new Date());
const hit = {"x-api2business-cache":"hit", "x-api2business-cache-layer":"memory", "server-timing":"app;dur=2.1"};
const injection = "</script><script>window.paid=true</script>&$&";
function payload(date = today, days = 7) {
  return {ok:true, ranking:{
    activeUsers:19, totals:{actualCost:230.7,balanceUsd:10,rechargeCny:16,requests:12,tokens:300},
    economics:{records:30,missingRecords:1,revenueCny:28,profitCny:22,margin:22/28,costCny:3,probeCostCny:3,probeRecords:5,iqTestRecords:4,iqTestCostCny:2},
    startDate:date, endDate:date, excludeInternal:true, costError:injection,
    rows:[{displayName:injection}], queryCompletedAt:new Date().toISOString(),
    trend:{timezone:zone,days,startDate:"2026-11-20",endDate:date,points:Array.from({length:days},()=>({probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:0,profitCny:1}))},
  }};
}

test("summary is scoped to an authorized session and an exact, current cache hit",async()=>{
  let reads = 0;
  const html = rankingDocument(template,url,"sid", async (path,init) => {
    reads++;
    expect(path).toBe(url + "/api/ranking?days=30&excludeInternal=true");
    expect(init).toMatchObject({method:"GET",cache:"no-store",redirect:"manual"});
    const headers = new Headers(init.headers);
    const names:string[] = [];
    headers.forEach((_, key) => names.push(key));
    expect(names.sort()).toEqual(["cookie","x-api2business-proxy-at"]);
    if (headers.get("cookie") !== "sid=valid") return Response.json({ok:false},{status:401});
    return Response.json(payload(today,30),{headers:hit});
  });
  const query = new URLSearchParams("days=30&page=2");
  expect(await html(query, "other=valid")).toBeNull();
  expect(await html(new URLSearchParams("days=3"), "sid=valid")).toBeNull();
  expect(await html(new URLSearchParams("excludeInternal=bad"), "sid=valid")).toBeNull();
  expect(reads).toBe(0);
  const a = await html(query,"other=ignored; sid=valid");
  expect(a?.timing).toContain("html_render;dur=");
  expect(a?.html).toContain('id="ranking-active-users" elementtiming="usage-total">19</strong>');
  expect(a?.html).toContain('id="profit-value" class="profit-positive">¥22.00</strong>');
  expect(a?.html).toContain('id="profit-probe">¥3.00</strong>');
  expect(a?.html).toContain('IQ Test（鹈鹕绘图与指纹）¥2.00，4 笔');
  if (!a?.html) throw new Error("Missing rendered ranking page");
  const notes = [...a.html.matchAll(/<details class="usage-notes">\s*<summary>(.*?)<\/summary>([\s\S]*?)<\/details>/gu)];
  expect(notes.map(match => match[1])).toEqual(["毛利计算说明", "区间对账明细", '<span id="trend-detail-date"></span> 用量明细']);
  expect(notes[0]?.[2]).toContain("IQ Test");
  expect(notes[1]?.[2]).toContain("重置卡 0 笔");
  expect(notes[2]?.[2]).toContain('id="trend-detail"');
  const visible = a.html.replace(/<details[\s\S]*?<\/details>/gu, "");
  expect(visible).toContain('id="profit-warning" role="status">&lt;/script&gt;');
  expect(visible).toContain('id="profit-rate"');
  expect(visible).toContain('id="ranking-window-totals"');
  expect(a?.html).toContain('data-filled="1"');
  expect(a?.html).toContain('最近 30 天 · 2026-11-20 至 ' + today);
  expect(a?.html).toContain('id="ranking-window-totals">30 天合计');
  expect(a?.html).toContain('正在准备曲线');
  expect(a?.html).not.toContain("sid=valid");
  expect(a?.html).not.toContain(injection);
  const seed = a?.html?.match(/id="page-initial">([^<]+)<\/script>/u)?.[1];
  expect(seed).toBeDefined();
  expect(JSON.parse(seed!)).toMatchObject({layer:"memory",payload:{ranking:{rows:[{displayName:injection}]}}});
  expect((await html(query,"sid=expired"))?.html).toBeUndefined();
  expect(reads).toBe(2);
});

test("cold, cross-day, partial, wrong-filter and timed-out documents keep the normal read path", async()=>{
  const partial = payload();
  partial.ranking.trend.points.pop();
  const other = payload();
  other.ranking.excludeInternal=false;
  for (const response of [
    Response.json(payload(),{headers:{"x-api2business-cache":"miss"}}),
    Response.json(payload("2000-01-01"),{headers:hit}),
    Response.json(partial,{headers:hit}), Response.json(other,{headers:hit}),
  ]) {
    const html = rankingDocument(template,url,"sid",async()=>response);
    expect((await html(new URLSearchParams(),"sid=valid"))?.html).toBeUndefined();
  }
  const offline = rankingDocument(template,url,"sid",(_,init)=>new Promise((_,reject)=>{
    init.signal?.addEventListener("abort",()=>reject(init.signal?.reason), {once:true});
  }));
  const late = await offline(new URLSearchParams(),"sid=valid");
  expect(late?.timing).toStartWith("html_timeout;");
  expect(late?.html).toBeUndefined();
});
