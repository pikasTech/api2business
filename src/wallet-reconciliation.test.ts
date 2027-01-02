import { expect, test } from "bun:test";
import { SQL } from "bun";
import { readWalletUsage, summarizeWallets, walletTotals } from "./wallet-reconciliation";
import { compareRateHistory } from "./wallet-rate-history";
import { compareDailyUsage } from "./wallet-usage-comparison";
import type { Sub2ApiReadClient, Sub2ApiReadRequest } from "./sub2api-read-executor";
// @ts-expect-error Browser renderer shares the report contract.
import { reconciliationTable, reconciliationSummary } from "../static/wallet-reconciliation.js";

async function reconcileWallets(rows: Record<string, unknown>[], excluded: string[],
  ledger: Parameters<typeof summarizeWallets>[1], reads: Sub2ApiReadClient, details: boolean) {
  return summarizeWallets(await readWalletUsage(rows, excluded, reads), ledger, details);
}

const wallet = "https://a.example";
const tick = (i: number) => new Date(Date.UTC(2026, 11, 28, 16, i * 10, 0, 123)).toISOString();
function sample(i: number, balance: number, rate=0.1) {
  return { at: tick(i), wallet_key: i%2 ? wallet + "/v1/" : wallet, probe_ok: true,
    remaining_usd: balance, account_id: 1, cny_per_usd: 2,
    account_cost_inputs: [1,2].map(accountId => ({ accountId, source: "detected", costRateCnyPerApiUsd: rate * 2 * accountId })) };
}
const fake = (rows: object[]) => ({ query: async () => ({ rows }) }) as unknown as Sub2ApiReadClient;
const charge = (bucket: number, id: number, basis: number) => ({idx:0, bucket, account_id:id, basis, requests:1, invalid:false});

test("shared wallet de-rates historic prices, keeps debt and counts net rises once, including concurrent usage", async () => {
  const rows = [sample(0,5), sample(0,5), sample(1,2), {...sample(2,999),probe_ok:false},
    sample(3,12), sample(4,-1,0.2)];
  const reads = fake([charge(1,1,10),charge(1,2,5),charge(2,2,10),charge(3,1,5)]);
  const [w] = await reconcileWallets(rows,[],[{wallet,at:tick(2),amountCny:500}],reads,true);
  expect(w).toMatchObject({wallet,samples:4,opening:5,closing:-1,rechargeCount:1,rechargeUsd:10,debit:16,requests:4,
    rechargeExpected:2,expected:3,difference:13,review:{rawDifference:11,rechargeExcluded:2},maxGapMinutes:20,accountIds:[1,2]});
  expect(w.intervals[1].difference).toBeNull();
  expect(w.ledgerEntries).toHaveLength(1);
  expect(await reconcileWallets(rows,[wallet+"/v1"],[],reads,true)).toEqual([]);
});

test("no traffic still exposes debit, missing, conflicting or unpriced evidence never ranks", async () => {
  const rows = [sample(0,1),sample(1,-2)];
  const [idle] = await reconcileWallets(rows,[],[],fake([]),false);
  expect(idle).toMatchObject({idleDebit:3,difference:3,expected:0});
  for (const data of [[rows[0]], [rows[0],sample(0,2),rows[1]], [rows[0],sample(1,0,0)],
    [rows[0],{...rows[1],account_cost_inputs:[]}], [...rows,{...sample(2,5),wallet_key:"https://other.example"}]]) {
    const result = await reconcileWallets(data,[],[],fake(data.length === 1 ? [] : [charge(1,1,2)]),true);
    expect(result.every(w => w.difference === null)).toBe(true);
  }
  const [invalid] = await reconcileWallets(rows,[],[],fake([{...charge(1,1,1),invalid:true}]),false);
  expect(invalid.missingAccountIds).toEqual([1]);
  expect(invalid.difference).toBeNull();
});

test("summary lists the five largest differences, escapes wallet identifiers and filters incomplete data", async () => {
  const [w] = await reconcileWallets(Array.from({length:8},(_,i) => sample(i,90-i*i)),[],[],fake([]),false);
  expect(w.intervals.map(r => r.difference)).toEqual([13,11,9,7,5]);
  const report = {wallets:[{...w,wallet:"https://a<bad>"}],today:[]};
  const html = reconciliationTable(report,"positive",0);
  expect(html).toContain("a&lt;bad&gt;");
  expect(html).not.toContain("<bad>");
  expect(html).toContain("今日账号对照");
  expect(reconciliationTable(report,"missing",null)).not.toContain("<table");
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL buckets include first, exclude last and aggregate one usage row once", async () => {
  const db = new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db`CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,actual_cost numeric,rate_multiplier numeric,
      input_tokens int DEFAULT 1,output_tokens int DEFAULT 2,cache_read_tokens int DEFAULT 3,cache_creation_tokens int DEFAULT 4)`;
    await db`INSERT INTO usage_logs(account_id,created_at,actual_cost,rate_multiplier) VALUES
      (1,${tick(0)},10,2),(2,${tick(1)},0.5,0.1),(1,${tick(2)},50,0),(99,${tick(1)},100,1)`;
    const reads = {query: async (q: Sub2ApiReadRequest) => ({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const [w] = await reconcileWallets([sample(0,10),sample(1,9),sample(2,7)],[],[],reads,true);
    expect(w).toMatchObject({expected:1.5,requests:2,difference:1.5});
    expect(w.intervals.map(i => i.expected)).toEqual([0.5,1]);
    const entry = { ok:true, provider:"sub2api", queriedAt:tick(2), window:{days:1,complete:true},
      usage:{requestCount:1,inputTokens:2,outputTokens:1,totalTokens:10,costUsd:7,actualCostUsd:9},billingMultiplier:{value:0.1} };
    const daily = await compareDailyUsage([{account_id:1,result:entry},{account_id:2,result:{...entry,window:{days:7}}}],reads,tick(3));
    expect(daily).toEqual([{accountId:1,at:tick(2),requests:1,upstreamRequests:1,tokens:10,upstreamTokens:10,
      start:"2026-12-29T00:00:00+08:00", reportedToday:false, inputTokens:1, outputTokens:2, cacheTokens:7,
      upstreamInputTokens:2, upstreamOutputTokens:1, basis:5, upstreamBasis:7, rate:0.1,expected:0.5,upstreamCost:9,
      requestDifference:0,inputDifference:1,outputDifference:-1,tokenDifference:0,basisDifference:2,basisImpact:0.2,rateResidual:8.3,costDifference:8.5}]);
  } finally { await db.close(); }
});

test("an unpriced interval is excluded on both sides, but every upward movement counts as a recharge", async () => {
  const [w] = await reconcileWallets([sample(0,1),sample(1,2),sample(2,1,0),sample(3,3),sample(4,0)],[],[],
    fake([charge(2,1,5),charge(4,1,10)]),false);
  expect(w).toMatchObject({rechargeCount:2,rechargeUsd:3,debit:4,difference:null,expected:null,
    partial:{pricedIntervals:3,totalIntervals:4,expected:1,debit:3,difference:2}});
  expect(w.recharges.map(e => e.amountUsd)).toEqual([1,2]);
  const html = reconciliationTable({wallets:[w],today:[]},"positive",0);
  expect(html).toContain("3/4 段");
  expect(html).toContain("充值记录");
});

test("do not round before detecting tiny rises or summing repeated movements", async () => {
  const rows = Array.from({length:101},(_,i) => sample(i,i % 2 ? 1.000000003 : 1));
  const [w] = await reconcileWallets(rows,[],[],fake([]),true);
  expect(w).toMatchObject({rechargeCount:50,rechargeUsd:0.00000015,debit:0.00000015,idleDebit:0.00000015,
    idleIntervals:50,requests:0,expected:0,difference:0.00000015});
  expect(w.recharges[0]).toEqual({from:tick(0),at:tick(1),amountUsd:3e-9,requests:0,expected:0});
  expect(w.intervals[1].change).toBe(-3e-9);
});

test("one missing price excludes a whole shared interval but not an unrelated idle drop or priced recharge", async () => {
  const rows = [sample(0,20), sample(1,17), sample(2,27), sample(3,23), sample(4,22)];
  const reads = fake([charge(2,1,7), charge(3,1,10), {...charge(3,2,2), invalid:true,requests:4}, charge(4,2,5)]);
  const [w] = await reconcileWallets(rows,[],[],reads,true);
  expect(w).toMatchObject({requests:7, debit:8, expected:null, difference:null, idleDebit:3,idleIntervals:1,
    idleDrops:[{from:tick(0),at:tick(1),amountUsd:3,sampleAccountIds:[1,2]}], rechargeExpected:0.7, rechargeUsd:10,
    partial:{pricedIntervals:3,totalIntervals:4,expected:1,debit:4,difference:3},
    unpriced:{intervals:1,requests:5,debit:4,reasons:["本地费用或售卖倍率缺失"]}});
  expect(w.recharges[0]).toMatchObject({expected:0.7,requests:1,amountUsd:10});
  expect(w.intervals[2]).toMatchObject({requests:5,expected:null,difference:null});
  const [unknown] = await reconcileWallets([sample(0,1),sample(1,2,0)],[],[],fake([charge(1,1,1)]),false);
  expect(unknown).toMatchObject({rechargeExpected:null,rechargeUsd:1,idleDebit:0,partial:null,
    unpriced:{requests:1,intervals:1,debit:0,reasons:["采样未取得探测倍率"]}});
  expect(unknown.recharges[0].expected).toBeNull();
});

test("broker keys include account membership and exact ticks and do not duplicate wallet timestamps", async () => {
  const queries: Sub2ApiReadRequest[] = [];
  const reads = {query: async (q: Sub2ApiReadRequest) => { queries.push(q); return {rows:[]}; }} as unknown as Sub2ApiReadClient;
  const rows = [sample(0,5),sample(1,4)];
  await reconcileWallets(rows,[],[],reads,false);
  await reconcileWallets(rows.map(r => ({...r,account_cost_inputs:r.account_cost_inputs.slice(0,1)})),[],[],reads,false);
  await reconcileWallets([rows[0],sample(2,4)],[],[],reads,false);
  expect(new Set(queries.map(q => q.key)).size).toBe(3);
  expect(queries[0].cacheMode).toBe("bypass-cache");
  expect(JSON.parse(String(queries[0].parameters[0]))).toEqual([{idx:0,ticks:[tick(0),tick(1)]}]);
  expect(JSON.parse(String(queries[0].parameters[1]))).toEqual([{idx:0,account_id:1},{idx:0,account_id:2}]);
});

test("do not attribute historic idle drops to later wallet members", async () => {
  const historical = Array.from({length:7},(_,i) => {
    const row = sample(i,90-i*i);
    return {...row,account_cost_inputs:row.account_cost_inputs.slice(0,1)};
  });
  const rows = [...historical,sample(7,40)];
  const [detail] = await reconcileWallets(rows,[],[],fake([]),true);
  expect(detail.accountIds).toEqual([1,2]);
  expect(detail.idleIntervals).toBe(7);
  expect(detail.idleDrops[5].sampleAccountIds).toEqual([1]);
  expect(detail.idleDrops[6].sampleAccountIds).toEqual([1,2]);
  const [summary] = await reconcileWallets(rows,[],[],fake([]),false);
  expect(summary.idleDrops.map(d => d.amountUsd)).toEqual([14,11,9,7,5]);
  expect(summary.idleDebit).toBe(detail.idleDebit);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("irregular and interleaved wallets use their own boundaries, including submillisecond usage", async () => {
  const db = new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db`CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,actual_cost numeric,rate_multiplier numeric)`;
    await db`INSERT INTO usage_logs VALUES
      (3,'2026-12-28 16:10:00.122999Z',1000,1),
      (3,'2026-12-28 16:10:00.123Z',2,1),
      (1,'2026-12-28 16:19:59.999999Z',1,1),
      (2,'2026-12-28 16:20:00.122999Z',2,2),
      (2,'2026-12-28 16:20:00.123Z',3,1),
      (3,'2026-12-28 16:20:00.123Z',4,1),
      (3,'2026-12-28 16:29:59.999999Z',6,2),
      (3,'2026-12-28 16:30:00.123Z',2,2),
      (1,'2026-12-28 16:50:00.123Z',10,0),
      (3,'2026-12-28 16:40:00.123Z',10,0)`;
    const other = (i:number, balance:number) => ({
      ...sample(i,balance),wallet_key:"https://other.example",account_id:3,
      account_cost_inputs:[{accountId:3,source:"detected",costRateCnyPerApiUsd:1}],
    });
    let calls = 0;
    const reads = {query: async (q: Sub2ApiReadRequest) => {
      calls++;
      return {rows:await db.unsafe(q.sql,q.parameters)};
    }} as unknown as Sub2ApiReadClient;
    const rows = [sample(0,8),other(1,9),sample(2,7),other(3,10),other(4,8),sample(5,5,0.2)];
    const results = await reconcileWallets(rows,[],[],reads,true);
    expect(calls).toBe(1);
    const a = results.find(w => w.wallet === wallet)!;
    const b = results.find(w => w.wallet !== wallet)!;
    expect(a).toMatchObject({requests:3,expected:1.5,debit:3,difference:1.5,maxGapMinutes:30});
    expect(a.intervals.map(i => [i.requests,i.expected])).toEqual([[2,0.3],[1,1.2]]);
    expect(b).toMatchObject({requests:4,expected:0.5,rechargeUsd:1,rechargeExpected:4.5,debit:2,difference:1.5,review:{rawDifference:-3}});
    expect(b.intervals.map(i => [i.requests,i.expected])).toEqual([[3,4.5],[1,0.5]]);
  } finally { await db.close(); }
});

test("wallet filters preserve original indices and separate full-window totals from partial coverage", async () => {
  const [whole] = await reconcileWallets([sample(0,10),sample(1,8)],[],[],fake([]),false);
  const [part] = await reconcileWallets([sample(0,10),sample(1,7),sample(2,5,0)],[],[],fake([charge(2,1,1)]),false);
  const report = {end:tick(2),walletTotals:walletTotals([whole,part]),wallets:[whole,{...part,wallet:"https://B.example",accountIds:[1678]}],
    timing:{totalMs:253,queueMs:17},today:null};
  expect(reconciliationSummary(report)).toContain("正差额 2.00 → 2.00 美元");
  expect(reconciliationSummary(report)).toContain("部分可比另计 3.00");
  expect(reconciliationSummary(report)).toContain("其中排队 17 毫秒");
  expect(reconciliationSummary({...report,warnings:["今日用量对照失败"]})).toContain("今日用量对照失败");
  const filtered = reconciliationTable(report,"unpriced",1,"  #1678  ");
  expect(filtered).toContain('data-wallet-index="1" aria-expanded="true"');
  expect(filtered).toContain("今日对照暂不可用");
  expect(filtered).toContain("无本地用量时下降");
  expect(filtered).not.toContain("a.example");
  expect(reconciliationTable(report,"idle",null,"b.EXAMPLE")).toContain("B.example");
  expect(reconciliationTable(report,"all",null,"#167")).not.toContain("<table");
  expect(reconciliationTable(report,"missing",null,"a.example")).not.toContain("<table");
});

test("daily evidence shows unknowns, signed differences and the actual time source", async () => {
  const [w] = await reconcileWallets([sample(0,2),sample(1,1)],[],[],fake([]),false);
  const html = reconciliationTable({wallets:[w],today:[{
    accountId:1,at:tick(1),rate:0.2,reportedToday:false,requests:8,upstreamRequests:9,requestDifference:1,
    tokenDifference:null,costDifference:-0.000002,cacheTokens:100,upstreamBasis:4,basis:2,basisDifference:2,
  }]},"all",0);
  expect(html).toContain("请求 +1 · Token — · 扣费 -0.000002");
  expect(html).toContain("旧缓存未标明统计来源");
  expect(html).toContain("含缓存读写 100 Token");
  expect(html).toContain("基础费用</th><td>2.00</td><td>4.00</td><td>+2.00</td>");
  expect(html).not.toMatch(/NaN|undefined/);
});

test("weekly detail exports preserve sub-cent charges and agree with the unrounded total", async () => {
  const size = 1008;
  const samples = Array.from({length:size+1},(_,i) => sample(i,1-i*0.00000000319));
  const usage = Array.from({length:size},(_,i) => charge(i+1,1,0.0000000319));
  const [w] = await reconcileWallets(samples,[],[],fake(usage),true);
  expect(w.intervals[0].expected).toBe(0.00000000319);
  expect(w.expected).toBe(0.00000321552);
  expect(w.difference).toBe(0);
  expect(w.intervals.reduce((sum,i) => sum + i.expected!,0)).toBeCloseTo(w.expected!,12);
});

test("the repeated-report filter shows a single joint comparison followed by the separate source reports", async () => {
  const [w] = await reconcileWallets([sample(0,2),sample(1,1)],[],[],fake([]),false);
  const keys = [1,2].map(accountId => ({accountId,at:tick(1),reportedToday:true,requests:1,upstreamRequests:2,
    requestDifference:1,costDifference:2,tokenDifference:50}));
  const group = {wallet,accountIds:[1,2],firstAt:tick(0),lastAt:tick(1),requests:2,upstreamRequests:2,requestDifference:0};
  const html = reconciliationTable({wallets:[w],today:keys,repeatedToday:[group]},"repeated",0);
  expect(html).toContain("同钱包相同统计 · #1、#2");
  expect(html).toContain("请求</th><td>2</td><td>2</td><td>0</td>");
  expect(html).toContain("请勿累加单账号差额");
  expect(html).toContain("#1（相同统计）");
  expect(html).toContain("#2（相同统计）");
  expect(html).not.toContain('class="reconcile-key" open');
  expect(reconciliationTable({wallets:[w],today:null,repeatedToday:null},"repeated",null)).not.toContain("<table");
});

test("historic rates reconcile a same-day cost gap from already-read charges, preserving current-rate evidence", async () => {
  const samples = [sample(0,20), sample(1,17.5,0.25), sample(2,13.1,0.22)];
  const usage = await readWalletUsage(samples,[],fake([charge(1,1,10),charge(2,1,20)]));
  const key = {accountId:1,start:tick(0),at:tick(2),requests:2,basis:30,rate:0.22,upstreamCost:6.9};
  const history = compareRateHistory(usage,[key]);
  expect(history).toEqual([{accountId:1,requests:2,coveredRequests:2,
    bands:[{rate:0.25,requests:1,expected:2.5},{rate:0.22,requests:1,expected:4.4}],expected:6.9,costDifference:0}]);
  const wallets = summarizeWallets(usage,[],false);
  expect(wallets[0].difference).toBe(0);
  const html = reconciliationTable({wallets,rateHistory:history,today:[{...key,costDifference:0.3}]},"history",0);
  expect(html).toContain("当前倍率扣费差 +0.30 · 历史倍率差 0.00");
  expect(html).toContain("倍率 0.25 · 1 次 · 应扣 2.50");
  expect(html).toContain("按分段倍率应扣 6.90 美元");
  expect(compareRateHistory(usage,[{...key,at:tick(1),rate:0.25}])).toEqual([]);
});

test("incomplete coverage, missing basis and equal counts with changed costs cannot produce an all-day estimate", async () => {
  const rows = [sample(0,10),sample(1,9,0.2),sample(2,8,0.25),sample(3,7,0.3)];
  const usage = await readWalletUsage(rows,[],fake([charge(1,1,1),charge(2,1,1),charge(3,1,1)]));
  const k = {accountId:1,start:tick(0),at:tick(3),requests:3,basis:3,rate:0.1,upstreamCost:0.75};
  for (const patch of [{basis:3.1},{basis:null},{requests:4},{start:tick(0.5)},{at:tick(2.5)}]) {
    const [report] = compareRateHistory(usage,[{...k,...patch}]);
    expect(report.expected).toBeNull();
    expect(report.costDifference).toBeNull();
  }
  const [cut] = compareRateHistory(usage,[{...k,start:tick(0.5),at:tick(2.5)}]);
  expect(cut.coveredRequests).toBe(1);
  expect(cut.bands[0].rate).toBe(0.25);
  const bad = await readWalletUsage(rows,[],fake([charge(1,1,1),{...charge(2,1,1),invalid:true},charge(3,1,1)]));
  expect(compareRateHistory(bad,[k])[0]).toMatchObject({coveredRequests:2,expected:null,costDifference:null});
  const crossed = await readWalletUsage([...rows,{...sample(4,4),wallet_key:"other.example"}],[],fake([charge(1,1,1)]));
  expect(compareRateHistory(crossed,[k])).toEqual([]);
});
