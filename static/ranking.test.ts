import { historyChartMarkup } from "./history-chart.js";
import { bindCurves, selectedCurves, curveOptions } from "./ranking-curves.js";
import { usageWindow } from './usage-window.js'
import { markSummary } from './display-values.js'
import { validRanking, rankingToday } from './ranking-summary.js'
import { coveragePercent, escapeHtml } from "./format.js";
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

async function renderer(page = 1) {
  const source = await Bun.file(new URL("./ranking.js", import.meta.url)).text();
  const nodes = new Map<string, { textContent: string; innerHTML: string; disabled: boolean; parentElement: { clientWidth: number }; setAttribute: (name: string, value: string) => void }>();
  const node = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent: "", innerHTML: "", disabled: false, parentElement: { clientWidth: 360 }, setAttribute: () => {} });
    return nodes.get(selector)!;
  };
  const urls: string[] = []
  const context: any = {
    $: node, bindCurves, selectedCurves, curveOptions, usageWindow, URL, URLSearchParams, coveragePercent, markSummary,
    location: { search: `?page=${page}`, href: `https://api2business.test/ranking?page=${page}` },
    history: { replaceState: (_state:any, _title:string, url:URL) => { urls.push(url.href); context.location.href = url.href } },
    number: String, compact: String, usd: String, cny: String, time: String, escapeHtml,
    historyChartMarkup, bindHistoryChartTooltip: () => {},
    ResizeObserver: class { observe() {} },
  };
  const summary = await Bun.file(new URL("./ranking-summary.js", import.meta.url)).text()
  const helpers = summary.slice(summary.indexOf("export function marginMoney")).replaceAll("export ", "")
  const ranking = source.slice(source.indexOf("const rankingRefreshStorageKey"), source.indexOf("\nboot("));
  const paging = await Bun.file(new URL("./pager.js",import.meta.url)).text();
  const pager = paging.slice(paging.indexOf("export function renderPager"));
  runInNewContext(`${helpers}\n${ranking}\n${pager.replace('export function', 'function')}\nthis.view = { renderRanking, changeRankingPage, searchRanking, showRankingUser, redraw: () => renderRankingTrend(rankingSnapshot) };`, context);
  return { node, urls, ...context.view };
}

function snapshot(count: number, date = "2026-10-18") {
  return { ranking: {
    activeUsers: count, pageSize: 20, startDate: date, endDate: date,
    totals: { actualCost: 42, balanceUsd: 100, rechargeCny: 10, requests: 100, tokens: 500 },
    rows: Array.from({ length: count }, (_, index) => ({ rank: index + 1, displayName: `user-${index + 1}@test.com` })),
  } };
}

test("ranking shows active count and pages past 20 without changing totals or resetting ranks", async () => {
  const view = await renderer();
  view.renderRanking(snapshot(41));
  expect(view.node('#ranking-active-users').textContent).toBe('41');
  expect(view.node('#ranking-prev').disabled).toBeTrue();
  expect(view.node('#ranking-body').innerHTML).not.toContain('user-21@test.com');
  view.changeRankingPage(1);
  expect(view.node('#ranking-page').textContent).toBe('2 / 3 · 41 条');
  expect(view.node('#ranking-body').innerHTML).toContain('>21</td>');
  expect(view.node('#ranking-body').innerHTML).toContain('user-21@test.com');
  expect(view.node('#ranking-body').innerHTML).not.toContain('user-41@test.com');
  expect(view.node('#ranking-cost').innerHTML).toBe('42');
  view.changeRankingPage(1);
  expect(view.node('#ranking-body').innerHTML.match(/<tr>/g)).toHaveLength(1);
  expect(view.node('#ranking-next').disabled).toBeTrue();
  view.changeRankingPage(-1);
  expect(view.node('#ranking-page').textContent).toBe('2 / 3 · 41 条');
});

test("refresh preserves a valid page, clamps shrinking results and resets on date rollover", async () => {
  const view = await renderer(2);
  view.renderRanking(snapshot(21));
  view.renderRanking(snapshot(40));
  expect(view.node('#ranking-page').textContent).toBe('2 / 2 · 40 条');
  view.renderRanking(snapshot(0));
  expect(view.node('#ranking-page').textContent).toBe('1 / 1 · 0 条');
  expect(view.node('#ranking-body').innerHTML).toContain('当前窗口暂无用量');
  expect(view.node('#ranking-prev').disabled).toBeTrue();
  expect(view.node('#ranking-next').disabled).toBeTrue();
  view.renderRanking(snapshot(40));
  view.changeRankingPage(1);
  view.renderRanking(snapshot(40, '2026-10-19'));
  expect(view.node('#ranking-page').textContent).toBe('1 / 2 · 40 条');
});

test("ranking shows the daily trend window and internal-account filter state", async () => {
  const view = await renderer();
  view.renderRanking({ ranking: {
    activeUsers: 1, pageSize: 20, startDate: "2026-12-01", endDate: "2026-12-01",
    totals: { actualCost: 5, balanceUsd: 2, rechargeCny: 0, requests: 3, tokens: 30 },
    rows: [{ rank: 1, displayName: "normal@example.test" }], excludeInternal: true,
    trend: { days: 7, timezone: "Asia/Shanghai", startDate: "2026-11-25", endDate: "2026-12-01", points: [
      { date: "2026-11-24", actualCost: 2, revenueCny: 0.5, profitCny: 0.1, probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:0, margin: 0.2, requests: 1, tokens: 10 },
      { date: "2026-11-25", actualCost: 5, revenueCny: 1.25, profitCny: -0.5, probeCostCny:2, iqTestCostCny:1, iqTestRecords:2, probeRecords:3, probeWalletRateRecords:1, probeMissingRecords:1, selfRecords:5, selfMissingRecords:1, selfCostCny:3.75, margin: -0.4, requests: 3, tokens: 30 },
    ] },
  } });
  expect(view.node('#ranking-trend-state').textContent).toContain('最近 7 天');
  expect(view.node('#ranking-trend-state').textContent).not.toContain('已排除内部测试账号');
  expect(view.node('#ranking-window-evidence').textContent).toContain('已排除内部测试账号');
  expect(view.node('#trend-profit').textContent).toBe('-0.5');
  expect(view.node('#trend-self').textContent).toBe('3.75');
  expect(view.node('#trend-probe').textContent).toBe('2');
  expect(view.node('#trend-detail').textContent).toContain('探活 3 笔，钱包估值 1 笔，估算 1 笔 · 其中 IQ Test（鹈鹕绘图与指纹）1，2 笔');
  expect(view.node('#ranking-window-totals').textContent).toContain('个人自用 3.75');
  expect(view.node('#ranking-window-totals').textContent).toContain('探活成本 2');
  expect(view.node('#trend-rate').textContent).toBe('-40%');
  const chart = view.node('#ranking-trend-chart');
  chart.getBoundingClientRect = () => ({left:0,width:360});
  chart.onpointerdown({clientX:46});
  expect(view.node('#trend-profit').textContent).toBe('0.1');
  expect(view.node('#trend-self').textContent).toBe('0');
  chart.onpointermove({clientX:348,buttons:0});
  view.redraw();
  expect(view.node('#trend-date').textContent).toBe('11-24');
  expect(view.node('#trend-detail-date').textContent).toBe('11-24');
  expect(view.node('#trend-detail').textContent).toContain('扣费 $2');
  chart.onkeydown({key:'ArrowRight',preventDefault() {}});
  expect(view.node('#trend-detail-date').textContent).toBe('11-25');
  expect(view.node('#trend-detail').textContent).toContain('扣费 $5');
  expect(view.node('#trend-profit').textContent).toBe('-0.5');
  expect(view.node('#ranking-trend-chart').innerHTML).toContain('<polyline class="chart-profit"');
});

test("ranking distinguishes losses from unknown margins and refreshes all amounts", async () => {
  const view = await renderer();
  const data = snapshot(2);
  const economics = {records:2,missingRecords:0,balanceUnitCny:0.25,complete:true,revenueCny:1,costCny:1.25,profitCny:-0.25,margin:-0.25};
  Object.assign(data.ranking,{economics});
  Object.assign(data.ranking.rows[0]!,{economics});
  view.renderRanking(data);
  expect(view.node("#profit-rate").textContent).toBe("-25%");
  expect(view.node("#ranking-body").innerHTML).toContain("profit-negative");
  Object.assign(economics,{complete:false,missingRecords:1,costCny:null,profitCny:null,margin:null});
  view.renderRanking(data);
  expect(view.node("#profit-note").textContent).toContain("缺少 1 笔");
  expect(view.node("#profit-warning").textContent).toBe("供应商成本不完整");
  expect(view.node("#ranking-body").innerHTML).toContain("缺 1 笔");
  expect(view.node("#profit-rate").textContent).toBe("—");
  Object.assign(economics,{records:100,costCny:0.5,profitCny:0.5,margin:0.5});
  view.renderRanking(data);
  expect(view.node("#profit-rate").textContent).toBe("50%");
  expect(view.node("#profit-title").textContent).toBe("用量毛利");
  expect(view.node("#profit-revenue").textContent).toBe("1");
  expect(view.node("#ranking-body").innerHTML).toContain("笔 · 估算");
  expect(view.node("#ranking-body").innerHTML).toContain("50%");
  economics.records = 99;
  view.renderRanking(data);
  expect(view.node("#profit-title").textContent).toContain("不足 99%");
});

test("ranking refreshes an obsolete window once, accepts missing profit, and surfaces malformed refresh", async () => {
  const source = await Bun.file(new URL("./ranking.js", import.meta.url)).text();
  const fn = source.slice(source.indexOf("async function rankingResponse"), source.indexOf("async function refreshRankingPage"));
  const calls: boolean[] = [];
  const snapshot = (days:number) => ({ranking:{activeUsers:0,rows:[],trend:{days,points:Array.from({length:days},()=>({profitCny:null,probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:null}))}}});
  const obsolete = snapshot(30);
  Reflect.deleteProperty(obsolete.ranking.trend.points[0], 'iqTestCostCny');
  expect(validRanking(obsolete,30)).toBeFalse();
  const beforeResets = snapshot(30);
  Reflect.deleteProperty(beforeResets.ranking.trend.points[0], 'resetCny');
  expect(validRanking(beforeResets,30)).toBeFalse();
  const read = runInNewContext(fn + "\nrankingResponse", {validRanking, rankingToday, rankingWindows: new Map(), requestJson: async (_:string, opts:{refresh:boolean}) => {
    calls.push(opts.refresh);
    return snapshot(opts.refresh ? 30 : 7);
  }});
  await read("/api/ranking", 30, false);
  expect(calls).toEqual([false,true]);
  await expect(read("/api/ranking",7,true)).rejects.toThrow("7 天毛利曲线");
  expect(calls).toEqual([false,true,true]);
});

test("non-JSON HTTP errors keep status, authentication redirects first", async () => {
  const source = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const fn = source.slice(source.indexOf("export async function requestJson"),source.indexOf("async function shell")).replace("export ","");
  let status = 502;
  let redirect = "";
  const read = runInNewContext(fn+"\nrequestJson",{page:"ranking",location:{assign:(path:string)=>{redirect=path}},
    fetch:async()=>new Response("<html>",{status}),AbortController,setTimeout,clearTimeout});
  await expect(read("/api/ranking")).rejects.toThrow("HTTP 502");
  status = 401;
  await expect(read("/api/ranking")).rejects.toThrow("登录状态已失效");
  expect(redirect).toBe("/login");
});

test("December 12 stays selected through refresh, resize and switching to 30 days", async () => {
  const view = await renderer();
  const load = (days: number) => {
    const data = snapshot(1, "2026-12-18");
    const points = Array.from({length:days}, (_, i) => ({
      date:new Date(Date.UTC(2026,11,19-days+i)).toISOString().slice(0,10),
      profitCny:i, probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:0, revenueCny:i,
    }));
    Object.assign(data.ranking,{trend:{days,points,timezone:"Asia/Shanghai"}});
    view.renderRanking(data);
  };
  const chart = view.node("#ranking-trend-chart");
  chart.insertAdjacentHTML = () => {};
  chart.getBoundingClientRect = () => ({left:0,width:360});
  load(7);
  chart.onpointerdown({clientX:46});
  chart.onpointermove({clientX:348,buttons:0});
  load(7);
  chart.parentElement.clientWidth = 900;
  view.redraw();
  load(30);
  expect(view.node("#trend-date").textContent).toBe("12-12");
  expect(view.node("#trend-profit").textContent).toBe("23");
});

test("coverage never rounds missing cost evidence up to a complete sample", () => {
  expect(coveragePercent(100)).toBe("100%");
  expect(coveragePercent(99.9823, 13)).toBe("99.98%");
  expect(coveragePercent(99.9998, 1)).toBe("不足 100%");
  expect(coveragePercent(100, 1)).toBe("不足 100%");
  expect(coveragePercent(null)).toBe("未知");
});

test('a same-day month supplies the shorter window without mixing filters, changing the source or suppressing manual refresh', async () => {
  const source = await Bun.file(new URL('ranking.js', import.meta.url)).text()
  const fn = source.slice(source.indexOf('async function rankingResponse'), source.indexOf('async function refreshRankingPage'))
  const url = '/api/ranking?days=7&excludeInternal=true'
  const now = new Date()
  const endDate = now.toISOString().slice(0, 10)
  const points = Array.from({length: 30}, (_, i) => ({
    date: new Date(+now - (29-i)*86400000).toISOString().slice(0,10), profitCny: i-2, probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny: i,
  }))
  const month = {ranking:{activeUsers:1, rows:[], queryCompletedAt:now.toISOString(), costError:'',
    trend:{timezone:'UTC', days:30, startDate:points[0].date, endDate, points}}}
  const cache = new Map<string,any>([[url.replace('days=7', 'days=30'), month]])
  const calls:string[] = []
  const read = runInNewContext(fn+'\nrankingResponse', {validRanking, rankingToday, rankingWindows:cache, requestJson:async (path:string, options:any)=>{
    calls.push(path+(options.refresh ? ':manual' : ':cache'))
    return {ranking:{...month.ranking, trend:{...month.ranking.trend, endDate, days:7, points:points.slice(-7)}}}
  }})
  const result = await read(url,7,false)
  expect(result.ranking.trend).toEqual({...month.ranking.trend, days:7, startDate:points[23].date, points:points.slice(-7)})
  expect(month.ranking.trend.points).toHaveLength(30)
  expect(calls).toEqual([])
  await read(url.replace('true','false'),7,false)
  await read(url,7,true)
  expect(calls).toEqual([url.replace('true','false')+':cache', url+':manual'])
  month.ranking.trend.endDate = '2000-01-01'
  await read(url,7,false)
  month.ranking.trend.endDate = endDate
  month.ranking.costError = 'missing'
  await read(url,7,false)
  expect(calls.slice(2)).toEqual([url+':cache',url+':cache'])
})

test('a cold month can show verified daily totals from the other window without using its chart or overriding a later selection',async()=>{
  const source = await Bun.file(new URL('ranking.js',import.meta.url)).text()
  const code = source.slice(source.indexOf('async function rankingResponse'),source.indexOf('async function refreshRankingPage'))
  const endDate = new Date().toISOString().slice(0,10)
  const points = (count:number)=>Array.from({length:count},()=>({profitCny:100,probeCostCny:0, resetRecords:0,resetCny:0,resetUnits:0,resetFallbackRecords:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:2}))
  const rank = (days:number)=>({activeUsers:1,excludeInternal:true,rows:[],totals:{requests:3},endDate,
    trend:{timezone:'UTC',days,endDate,points:points(days)}})
  const url='/api/ranking?days=30&excludeInternal=true'
  for (const kind of ['valid','differentFilter','incomplete','yesterday','stale','error','finished','noTotals']) {
    const rank7:any=rank(7)
    if(kind==='differentFilter') rank7.excludeInternal=false
    if(kind==='incomplete') rank7.trend.points.pop()
    if(kind==='yesterday') rank7.endDate=rank7.trend.endDate='2022-01-01'
    if(kind==='error') rank7.costError='unsupported'
    if(kind==='noTotals') delete rank7.totals
    const requests:string[]=[]
    const rendered:any[]=[]
    const node={textContent:''}
    let accept!:(result:any)=>void
    const preview=new Promise(resolve=>{accept=resolve})
    const env:any = {validRanking,rankingToday,rankingWindows:new Map(),rankingSnapshot:null,rankingLoading:true,rankingRequest:1,
      $:()=>node, renderRankingSummary:(_:unknown,data:any)=>rendered.push(data),
      requestJson:async(path:string,options:any)=>{
        requests.push(path+':'+String(options.refresh))
        if (path===url && !options.refresh) return {ranking:{trend:{days:30,points:[]}}}
        if (options.refresh) return {ranking:rank(30)}
        return preview
      }}
    const {read,show}=runInNewContext(code+'\n;({read:rankingResponse,show:previewRankingDay})',env)
    const result=await read(url,30,false,false,()=>{void show(30,true,1)})
    expect(result.ranking.trend.days).toBe(30)
    const joining=show(30,true,1)
    if(kind==='stale') env.rankingRequest++
    if(kind==='finished') env.rankingLoading=false
    accept({ranking:rank7})
    await joining
    expect(requests).toEqual([url+':false',url.replace('days=30','days=7')+':false',url+':true'])
    expect(rendered.length>0).toBe(kind==='valid')
    expect(node.textContent.includes('30 天')).toBe(kind==='valid')
    expect(env.rankingSnapshot).toBeNull()
  }
})

test('local user search spans all pages, keeps absolute ranks and never puts input into a URL', async () => {
  const view = await renderer(2)
  view.renderRanking(snapshot(241))
  view.searchRanking('   UsEr-21  ')
  expect(view.node('#ranking-body').innerHTML).toContain('data-ranking-user="219"')
  expect(view.node('#ranking-body').innerHTML).not.toContain('user-20@test.com')
  expect(view.node('#ranking-page').textContent).toBe('1 / 1 · 11 条')
  expect(view.node('#ranking-cost').innerHTML).toBe('42')
  view.searchRanking('user-1')
  view.changeRankingPage(1)
  expect(view.node('#ranking-page').textContent).toBe('2 / 6 · 111 条')
  view.renderRanking(snapshot(241))
  expect(view.node('#ranking-page').textContent).toBe('2 / 6 · 111 条')
  view.searchRanking('unmatched+private@example.invalid')
  expect(view.node('#ranking-list-state').textContent).toContain('匹配 0 / 241')
  expect(view.node('#ranking-body').innerHTML).toContain('未找到匹配用户')
  expect(view.node('#ranking-next').disabled).toBeTrue()
  view.searchRanking('')
  expect(view.node('#ranking-page').textContent).toBe('2 / 13 · 241 条')
  expect(view.urls).toEqual([])
  view.searchRanking('user')
  view.changeRankingPage(3)
  view.renderRanking(snapshot(1))
  view.searchRanking('')
  expect(view.node('#ranking-page').textContent).toBe('1 / 1 · 1 条')
  expect(view.urls).toEqual(['https://api2business.test/ranking'])
})

test('detail stays on the clicked snapshot through refresh, escapes names and distinguishes estimated, missing and self use', async () => {
  const view = await renderer()
  const data = snapshot(1)
  const name = '<img onerror="x">@test.invalid'
  const economics = { revenueCny: null, profitCny: null, margin: null, missingRecords: 2, costCny: 4.5 as number | null, pooledRecords: 0 }
  Object.assign(data.ranking.rows[0], { displayName: name, economics, requests: 612, selfUse: true })
  let opened = 0
  view.node('#ranking-detail').showModal = () => opened++
  view.renderRanking(data)
  expect(view.node('#ranking-body').innerHTML).not.toContain('<img')
  view.showRankingUser(42)
  expect(opened).toBe(0)
  view.showRankingUser(1)
  expect(view.node('#ranking-detail-user').textContent).toBe(name)
  expect(view.node('#ranking-detail-note').textContent).toContain('不计销售收入')
  expect(view.node('#ranking-detail-note').textContent).toContain('本用户')
  expect(view.node('#ranking-detail-values').innerHTML).toContain('4.5')
  expect(view.node('#ranking-detail-values').innerHTML).toContain('612')
  view.renderRanking(snapshot(4))
  expect(view.node('#ranking-detail-user').textContent).toBe(name)
  Object.assign(data.ranking.rows[0], { selfUse: false })
  economics.pooledRecords = 2
  view.renderRanking(data)
  view.showRankingUser(1)
  expect(view.node('#ranking-detail-note').textContent).toContain('整体')
  economics.costCny = null
  view.showRankingUser(1)
  expect(view.node('#ranking-detail-note').textContent).toContain('无法估算')
})

test('ranking labels wallet estimates, same-day estimates and included tariff differences', async () => {
  const view = await renderer()
  const data = snapshot(1)
  const economics = { records:5, missingRecords:1, sameDayRecords:1, sameDayCostCny:2, walletRateRecords:2,
    walletRateCostCny:4, detectedRecords:2, detectedCostCny:3, priceAdjustmentCny:1,
    revenueCny:8, costCny:9, profitCny:-1, margin:-0.125, resetCny:2, resetUnits:8, resetRecords:2, resetFallbackRecords:1 }
  Object.assign(data.ranking,{economics, trend:{days:7,startDate:'2026-10-12',endDate:'2026-10-18',
    points:Array(7).fill({...economics,date:'2026-10-18',probeCostCny:0, iqTestCostCny:0, iqTestRecords:0, probeRecords:0, selfCostCny:1})}})
  Object.assign(data.ranking.rows[0],{economics})
  view.node("#ranking-trend-chart").insertAdjacentHTML = () => {}
  view.renderRanking(data)
  expect(view.node('#ranking-window-totals').textContent).toContain('毛利 -7')
  expect(view.node('#ranking-window-evidence').textContent).toContain('同日估算 7 笔 14')
  expect(view.node('#ranking-window-evidence').textContent).toContain('重置卡 14 笔，返还 $56，收入已冲减 14')
  expect(view.node('#trend-detail').textContent).toContain('重置卡 2 笔，返还 $8，收入已冲减 2')
  expect(view.node('#profit-note').textContent).toContain('1 笔按基准价估算')
  view.node('#ranking-detail').showModal = () => {}
  view.showRankingUser(1)
  expect(view.node('#ranking-detail-note').textContent).toContain('收入已冲减 2')
  expect(view.node('#trend-cost').textContent).toBe('9')
  expect(view.node('#profit-note').textContent).toContain('钱包估值 2 笔 4')
  expect(view.node('#profit-note').textContent).toContain('已含核查调差 1')
  expect(view.node('#ranking-body').innerHTML).toContain('同日估算')
})

test('curve selection preserves date, filters and page on refresh and handles no revenue', async () => {
  const view = await renderer(2)
  const data = { ranking: { ...snapshot(25).ranking, excludeInternal: false, trend: { days: 30, points: [
    { date: '2027-01-01', revenueCny: 0, probeCostCny: 2, margin: null },
    { date: '2027-01-02', revenueCny: 10, probeCostCny: 1, margin: -0.5 },
  ] } } }
  view.renderRanking(data)
  const chart = view.node('#ranking-trend-chart')
  expect(view.node('#trend-share').textContent).toBe('10%')
  chart.onkeydown({ key: 'ArrowLeft', preventDefault() {} })
  view.node('#curves-probe').onclick()
  view.renderRanking(data)
  const params = new URL(view.urls.at(-1)).searchParams
  expect(Object.fromEntries(params)).toEqual({ page: '2', days: '30', excludeInternal: 'false', curves: 'probe' })
  expect(selectedCurves(params).map(c => c.id)).toEqual(['probe'])
  expect(chart.innerHTML).toContain('class="chart-probe"')
  expect(chart.innerHTML).not.toContain('chart-total')
  expect(view.node('#trend-date').textContent).toBe('01-01')
  expect(view.node('#trend-share').textContent).toBe('—')
  view.node('#curve-probe').onclick()
  expect(chart.innerHTML).toContain('点选上方指标')
  expect(selectedCurves(new URL(view.urls.at(-1)).search)).toHaveLength(0)
  view.node('#curves-all').onclick()
  expect(chart.innerHTML).toContain('chart-axis-right')
  expect(selectedCurves(new URL(view.urls.at(-1)).search)).toHaveLength(6)
  expect(selectedCurves('?curves=unknown')).toEqual(selectedCurves(''))
})

test('negative margins use a separate percent scale without clipping or currency labels', () => {
  const points = [0.9, -0.5].map((margin, i) => ({ sampledAt: i, margin, probeCostCny: 3 + i }))
  const draw = (ids: string) => historyChartMarkup(points, {
    ...curveOptions(selectedCurves('?curves=' + ids), points, true), externalLegend: true,
  })
  const mixed = draw('rate,probe')
  expect(mixed).toContain('毛利率：-50%')
  expect(mixed).toContain('chart-axis-right')
  expect(mixed).not.toMatch(/chart-clipped-point|NaN|Infinity|foreignObject/)
  expect(draw('rate')).not.toMatch(/chart-axis-right|元/)
})
