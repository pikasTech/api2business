import { expect, test } from "bun:test";
import { SQL } from "bun";
import { reconcileWallets } from "./wallet-reconciliation";
import { compareDailyUsage } from "./wallet-usage-comparison";
import type { Sub2ApiReadClient, Sub2ApiReadRequest } from "./sub2api-read-executor";
// @ts-expect-error Browser renderer shares the report contract.
import { reconciliationTable } from "../static/wallet-reconciliation.js";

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
    rechargeExpected:2,expected:5,difference:11,maxGapMinutes:20,accountIds:[1,2]});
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
      usage:{requestCount:1,totalTokens:10,actualCostUsd:9},billingMultiplier:{value:0.1} };
    const daily = await compareDailyUsage([{account_id:1,result:entry},{account_id:2,result:{...entry,window:{days:7}}}],reads,tick(3));
    expect(daily).toEqual([{accountId:1,at:tick(2),requests:1,upstreamRequests:1,tokens:10,upstreamTokens:10,
      rate:0.1,expected:0.5,upstreamCost:9}]);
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
