import { expect, test } from "bun:test";
import { SQL } from "bun";
import { readWalletUsage, summarizeWallets, walletTotals } from "./wallet-reconciliation";
import { parseWalletReviews } from "./wallet-review";
import { compareDailyUsage } from "./wallet-usage-comparison";
import { compareRateHistory } from "./wallet-rate-history";
import { reviewDaily } from "./wallet-daily-review";
import type { Sub2ApiReadClient, Sub2ApiReadRequest } from "./sub2api-read-executor";
// @ts-expect-error Browser module
import { reconciliationTable } from "../static/wallet-reconciliation.js";

const wallet = "https://review.example";
const tick = (i:number) => new Date(Date.UTC(2026,1,1,2,i)).toISOString();
const event = {from:tick(1),at:tick(2),requests:0,debit:0.5,input:1,output:2,cache:3,amountUsd:0.5};
const rule = {wallet,accountId:7,since:tick(0),models:["foo"],price:{input:2,output:8,cacheRead:0.6},extras:[event]};
function sample(remaining_usd:number,i:number) {
  return {wallet_key:wallet,account_id:7,remaining_usd,at:tick(i),probe_ok:true,cny_per_usd:1,
    account_cost_inputs:[7,8].map(accountId=>({accountId,source:"detected",costRateCnyPerApiUsd:1}))};
}
const fake = (rows:object[])=>({query:async()=>({rows})}) as unknown as Sub2ApiReadClient;
const charge = {idx:0,account_id:7,bucket:1,requests:1,basis:1,price_delta:2};
const entry = {account_id:7,result:{ok:true,provider:"sub2api",queriedAt:tick(3),
  window:{days:1,complete:true,reportedToday:true},billingMultiplier:{value:1},
  usage:{requestCount:2,inputTokens:11,outputTokens:7,totalTokens:21,costUsd:3.5,actualCostUsd:3.5}}};

test("raw, repriced, extra and concurrent credit components stay distinct in both views",async()=>{
  const data = await readWalletUsage([5,2,1.5,10].map(sample),[],fake([charge,{...charge,bucket:3}]),[rule]);
  for (const detail of [true,false]) {
    const [w] = summarizeWallets(data,[],detail);
    expect(w).toMatchObject({difference:0,expected:3.5,requests:2,rechargeExpected:3,idleDebit:0.5,
      review:{rawDifference:1.5,rawExpected:2,rechargeExcluded:1,priceAdjustment:2,extraUsage:0.5}});
    expect(w.intervals).toHaveLength(detail?3:0);
    expect(walletTotals([w])).toMatchObject({positive:0,rawPositive:1.5,rechargeUsd:8.5,estimatedGross:11.5});
    expect(reconciliationTable({wallets:[w],today:[]},"adjusted",0)).toContain("原差额 +1.50 → 剩余 0.00");
    expect(reconciliationTable({wallets:[w],today:[]},"positive",null)).not.toContain("<table");
  }
});

test("do not replay a reviewed event outside its evidence or count an incomplete interval",async()=>{
  for (const changed of [{requests:1},{debit:0.51},{at:tick(3)},{from:tick(0)}]) {
    const data = await readWalletUsage([5,2,1.5].map(sample),[],fake([charge]),[{...rule,extras:[{...event,...changed}]}]);
    expect(summarizeWallets(data,[],true)[0].difference).toBe(0.5);
  }
  const input = [5,2,1.5].map(sample);
  const data = await readWalletUsage(input,[],fake([charge,{...charge,account_id:8,invalid:true}]),[rule]);
  const [w]=summarizeWallets(data,[],false);
  expect(w).toMatchObject({difference:null,partial:{difference:0},review:{priceAdjustment:0,extraUsage:0.5}});
  expect(walletTotals([w])).toMatchObject({rawPositive:null,positive:null,partialPositive:0});
  expect((await readWalletUsage(input,[],fake([]),[{...rule,wallet:"https://other.example"}])).rules.size).toBe(0);
});

test("only matched daily counters use the extra and complete historical prices replace current ones once",async()=>{
  const data=await readWalletUsage([5,2,1.5].map(sample),[],fake([charge]),[rule]);
  const ws=summarizeWallets(data,[],false);
  const local={id:7,requests:1,basis:1,inputs:10,outputs:5,cached:0,price_delta:2};
  const keys=await compareDailyUsage([entry],fake([local]),tick(4),data.rules);
  expect(reviewDaily(ws,keys,[]).today[0]).toMatchObject({rawCostDifference:2.5,costDifference:0,expected:3.5});
  const [k]=keys;
  for (const change of [{at:tick(1)},{requestDifference:0},{tokenDifference:7},{reportedToday:false},{start:tick(2)}]) {
    expect(reviewDaily(ws,[{...k,...change}],[]).today[0].costDifference).toBe(0.5);
  }
  const changed=[{...k,rate:2,expected:2,priceAdjustment:4}];
  const history=compareRateHistory(data,changed);
  expect(reviewDaily(ws,changed,history).today[0]).toMatchObject({historical:true,expected:3.5,costDifference:0});
  const grouped=reviewDaily(ws,[k,{...k,accountId:8,expected:0.5,priceAdjustment:0,requestDifference:0}],[]);
  expect(grouped.repeatedToday).toHaveLength(1);
  expect(grouped.repeatedToday[0]).toMatchObject({expected:3.5,costDifference:0});
  expect(grouped.today[0].extraUsage).toBe(0);
  expect(grouped.today.every(x=>x.costDifference===null)).toBe(true);
  expect(grouped.dailyTotals.comparisons).toBe(1);
});

test("invalid price or repeated account and interval evidence is rejected",()=>{
  for(const x of [[rule,rule],[{...rule,price:{above:0}}],[{...rule,extras:[event,event]}],
    [{...rule,models:[]}],[{...rule,since:"yesterday"}],[{...rule,extras:[{...event,amountUsd:1}]}]])
    expect(()=>parseWalletReviews(x)).toThrow();
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("Postgres reprices only exact scoped usage, including mixed models and threshold edges",async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db`CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,model text,actual_cost numeric,
      rate_multiplier numeric,input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int,
      total_cost numeric, output_cost numeric)`;
    await db`INSERT INTO usage_logs VALUES
      (7,${tick(0)},'foo',1,1,1000000,0,0,0,1,0),
      (7,${tick(1)},'foo',1,1,1000000,500000,1000000,0,1,0),
      (7,${tick(1)},'foo',1,1,1000000,0,0,1,1,0),
      (7,${tick(1)},'other',1,1,1000000,0,0,0,1,0),
      (8,${tick(1)},'bar',2,1,20,1,80,0,2,1),
      (8,${tick(1)},'bar',2,1,20,1,80,1,2,1)`;
    const reads={query:async(q:Sub2ApiReadRequest)=>({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const rules=parseWalletReviews([{...rule,since:tick(1),extras:[]},
      {...rule,accountId:8,models:["bar"],price:{above:100,inputMultiplier:2,outputMultiplier:1.5},extras:[]}]);
    const data=await readWalletUsage([20,19,4.9].map(sample),[],reads,rules);
    const [w]=summarizeWallets(data,[],true);
    expect(w).toMatchObject({expected:15.1,difference:0,review:{priceAdjustment:7.1}});
    const keys=await compareDailyUsage([entry,{...entry,account_id:8}],reads,tick(4),data.rules);
    expect(keys.find(k=>k.accountId===7)?.priceAdjustment).toBe(5.6);
    expect(keys.find(k=>k.accountId===8)?.priceAdjustment).toBe(1.5);
  } finally {await db.close();}
});

import { rankingRates } from "./ranking-rates";
import { loadConfig } from "./config";
import { reviewedRates } from "./wallet-review";
import { collectUserRanking } from "./user-ranking-database";
import { collectUserUsageTrend } from "./user-usage-trend";
test.skipIf(!process.env.TEST_OPERATIONS_POOL)("sales, trend and channel details reprice identical rows, never applying an extra to sales",async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db.unsafe(`
    CREATE TEMP TABLE api_keys(id bigint, name text);
    CREATE TEMP TABLE groups(id bigint, name text);
    CREATE TEMP TABLE users(id bigint PRIMARY KEY,username text,email text,role text,status text,balance numeric,deleted_at timestamptz);
    CREATE TEMP TABLE redeem_codes(used_by bigint,status text,type text,used_at timestamptz,code text,value numeric,id serial,notes text);
    CREATE TEMP TABLE payment_orders(user_id bigint,status text,provider_key text,payment_type text,recharge_code text,pay_amount numeric,paid_at timestamptz,completed_at timestamptz,created_at timestamptz);
    CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,model text,actual_cost numeric,
      rate_multiplier numeric,input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int,
      total_cost numeric, output_cost numeric,user_id bigint, request_id text,id bigint,api_key_id bigint,group_id bigint);
    INSERT INTO users VALUES (1,'user','user@example.org','user','active',1,null);
    INSERT INTO redeem_codes VALUES (1,'used','admin_balance','2026-02-01T02:01:00Z','abc',20);
    INSERT INTO usage_logs VALUES (7,'2026-02-01T02:01:00Z','foo',4,4,1000000,0,0,0,1,0,1,'r',1,null,null);`);
    const reads={query:async(q:Sub2ApiReadRequest)=>({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const start="2026-02-01T00:00:00Z",end="2026-02-02T00:00:00Z";
    for (const key of [wallet,"https://other.example"]) {
      const rates=reviewedRates([{account_id:7,at:start,rate_cny:1,wallet_rate_cny:1,wallet_key:key}],[rule]);
      const cost=key===wallet?2:1;
      const result=await collectUserRanking(reads,start,end,start,"manual",rates,[],"UTC",true);
      expect(result.rows).toHaveLength(2);
      expect(Number(result.rows[0].wechat_units)).toBe(20);
      expect(Number(result.rows[0].known_cost)).toBe(cost);
      for(const rows of [result,undefined]) {
        const trend=await collectUserUsageTrend(reads,new Date(start),"UTC",1,()=>false,rates,0.25,()=>false,[],rows,true);
        expect(trend.points[0]).toMatchObject({records:1,profitCny:1-cost,priceAdjustmentCny:cost-1});
        expect(trend.routes).toHaveLength(1);
        expect(trend.routes![0]).toMatchObject({date:"2026-02-01",accountId:7,model:"foo",rate:4,records:1,missingRecords:0,
          revenueCny:1,knownCostCny:cost,profitCny:1-cost,priceAdjustmentCny:cost-1,fallbackRecords:1,fallbackCostCny:cost});
      }
    }
    const config=loadConfig("config/api2business.example.yaml");
    config.ranking.timezone="UTC";
    config.ranking.accountCostCnyPerApiUsd={"8":0};
    config.operations.upstreamManagement.quotaMonitor.walletReviews=[rule];
    const first={account_id:7,at:tick(2),wallet_key:wallet,rate_cny:0.5,detected:true};
    const series=rankingRates([first,{...first,at:tick(3),detected:false}],config,start);
    await db.unsafe(`INSERT INTO usage_logs
      SELECT account,at::timestamptz,'foo',4,4,1000000,0,0,0,1,0,1,'r',1,null,null
      FROM (VALUES (7,'2026-02-01T02:02:00Z'),(7,'2026-02-01T02:03:00Z'),(8,'2026-02-01T02:04:00Z')) x(account,at)`);
    // Source changes at the same price must start a new interval. The mixed day has no backfill.
    const mixed=await collectUserRanking(reads,start,end,start,"manual",series,[],"UTC");
    expect(Number(mixed.rows[0].detected_records)).toBe(1);
    expect(Number(mixed.rows[0].contract_records)).toBe(1);
    expect(Number(mixed.rows[0].day_records)).toBe(0);
    const stable=rankingRates([first],config,start);
    const shared=await collectUserRanking(reads,start,end,start,"manual",stable,[],"UTC",true);
    for(const rows of [shared,undefined]) {
      const t=await collectUserUsageTrend(reads,new Date(start),"UTC",1,()=>false,stable,0.25,()=>false,[],rows,true);
      expect(t.points[0]).toMatchObject({records:4,missingRecords:1,sameDayRecords:1,sameDayCostCny:1,
        knownCostCny:2,priceAdjustmentCny:1,detectedRecords:2,contractRecords:1,costCny:3,profitCny:1});
      expect(t.routes!.find(r=>r.accountId===7)).toMatchObject({estimatedCostCny:1,profitCny:0});
    }
    await db`DELETE FROM usage_logs WHERE created_at>=${tick(2)}`;
    const zero={...rule,price:{unbilled:true},extras:[]};
    expect(()=>parseWalletReviews([zero])).toThrow();
    const bounded=parseWalletReviews([{...zero,until:tick(2)}]);
    await db`UPDATE usage_logs SET actual_cost=0`;
    const rates=reviewedRates([{account_id:7,at:start,rate_cny:1,wallet_rate_cny:1,wallet_key:wallet}],bounded);
    const trend=await collectUserUsageTrend(reads,new Date(start),"UTC",1,()=>false,rates,0.25,()=>false,[],undefined,true);
    expect(trend.routes![0]).toMatchObject({revenueCny:0,profitCny:-1,knownCostCny:1,priceAdjustmentCny:1});
    const data=await readWalletUsage([5,5,4].map(sample),[],reads,bounded);
    expect(summarizeWallets(data,[],true)[0]).toMatchObject({difference:0,review:{rawDifference:1,priceAdjustment:1}});
  } finally {await db.close();}
});

const prior = {from:tick(0),at:tick(2),accountCreatedAt:tick(3),requests:1,debit:3,expected:1,
  requestDifference:3,tokenDifference:500,amountUsd:2};
const priorRule = {wallet,accountId:8,history:[prior],extras:[]};
const plain = {...charge,price_delta:0};

test("provider-day evidence adjusts the wallet once, keeping the original intervals and idle clues",async()=>{
  const rules=parseWalletReviews([priorRule]);
  const data=await readWalletUsage([5,4,2].map(sample),[],fake([plain]),rules);
  for (const detail of [true,false]) {
    const [w]=summarizeWallets(data,[],detail);
    expect(w).toMatchObject({expected:3,difference:0,idleDebit:2,
      review:{rawDifference:2,historyAdjustment:2,history:[{...prior,accountId:8,beforeImport:true}]}});
    expect(w.intervals.at(-1)?.difference).toBe(2);
    expect(reconciliationTable({wallets:[w],today:[]},"adjusted",0)).toContain("接入前上游用量，授权待核");
    expect(walletTotals([w])).toMatchObject({rawPositive:2,positive:0});
  }
});

test("reverse evidence needs the customer's account and cannot offset an unrelated charge",async()=>{
  const reverse={...prior,accountCreatedAt:tick(-1),debit:0.75,requestDifference:-1,tokenDifference:-8,amountUsd:-0.25};
  for(const accountId of [7,8]){
    const rules=parseWalletReviews([{...priorRule,accountId,history:[reverse]}]);
    const data=await readWalletUsage([5,4.5,4.25].map(sample),[],fake([plain]),rules);
    const [w]=summarizeWallets(data,[],true);
    expect(w.difference).toBe(accountId===7?0:-0.25);
    if (accountId===7) expect(reconciliationTable({wallets:[w],today:[]},"adjusted",0)).toContain("客户扣费待核");
  }
});

test("incomplete or changed observations cannot trigger historical adjustments",async()=>{
  for (const [rows,usage] of [
    [[5,4].map(sample),[plain]],[[5,4,2].map(sample).slice(1),[plain]],
    [[5,6,2].map(sample),[plain]],[[5,4,2.1].map(sample),[plain]],
    [[5,4,2].map(sample),[{...plain,invalid:true}]],[[5,4,2].map(sample),[{...plain,requests:2}]],
    [[5,4,2].map(sample),[{...plain,basis:2}]],[[5,4,2].map(sample),[{...plain,account_id:8}]],
  ] as const) {
    const data=await readWalletUsage([...rows],[],fake([...usage]),parseWalletReviews([priorRule]));
    expect(summarizeWallets(data,[],false)[0].review?.history).toEqual([]);
  }
});

test("reject overlapping wallet evidence, incompatible signs and partial tariffs",()=>{
  for (const list of [[priorRule,rule],[priorRule,{...priorRule,accountId:7}],
    [{...priorRule,history:[prior,prior]}],[{...priorRule,models:["foo"]}],
    ...[{amountUsd:-1},{tokenDifference:0},{accountCreatedAt:tick(1)},{amountUsd:4}]
      .map(change=>[{...priorRule,history:[{...prior,...change}]}])])
    expect(()=>parseWalletReviews(list)).toThrow();
});

test("signed history needs complete daily input and output evidence, and never applies to a joint report",async()=>{
  const data=await readWalletUsage([5,4,2].map(sample),[],fake([plain]),parseWalletReviews([priorRule]));
  const [w]=summarizeWallets(data,[],false);
  const [k]=await compareDailyUsage([{...entry,account_id:8}],fake([{id:8,requests:0,basis:0}]),tick(4),data.rules);
  const key={...k,requestDifference:3,tokenDifference:500,inputDifference:20,outputDifference:10};
  const daily=()=>reviewDaily([w],[key],[]).today[0];
  expect(daily().extraUsage).toBe(0);
  Object.assign(w.review!.history[0],{inputDifference:20,outputDifference:10});
  expect(daily().extraUsage).toBe(2);
  key.outputDifference=11;
  expect(daily().extraUsage).toBe(0);
  key.outputDifference=10;
  expect(reviewDaily([w],[key,{...key,accountId:7}],[]).today.every(k=>k.extraUsage===0)).toBe(true);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("verified discount excludes unobserved lengths and times",async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  const price={above:100,through:110,inputMultiplier:0.5,outputMultiplier:2/3};
  const discount={...rule,price,since:tick(1),until:tick(2),extras:[]};
  for (const change of [{until:tick(1)},{price:{...price,through:100}}])
    expect(()=>parseWalletReviews([{...discount,...change}])).toThrow();
  try {
    await db`CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,model text,actual_cost numeric,
      rate_multiplier numeric,input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int,
      total_cost numeric, output_cost numeric)`;
    await db`INSERT INTO usage_logs VALUES
      (7,${tick(0)},'foo',5,1,100,1,10,0,5,3),
      (7,${tick(1)},'foo',5,1,100,1,10,0,5,3),
      (7,${tick(1)},'foo',5,1,100,1,11,0,5,3),
      (7,${tick(2)},'foo',5,1,100,1,10,0,5,3)`;
    const reads={query:async(q:Sub2ApiReadRequest)=>({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const data=await readWalletUsage([25,20,12,7].map(sample),[],reads,parseWalletReviews([discount]));
    expect(summarizeWallets(data,[],true)[0]).toMatchObject({expected:18,difference:0,review:{priceAdjustment:-2}});
  } finally {await db.close();}
});

test("same request count with a verified token difference keeps counts unchanged and needs the right account",async()=>{
  for (const sign of [1,-1]) {
    const evidence={...prior,accountCreatedAt:tick(-1),requestDifference:0,
      inputDifference:sign,outputDifference:sign*2,tokenDifference:sign*3,debit:1+sign*0.25,amountUsd:sign*0.25};
    const rule={...priorRule,accountId:7,history:[evidence]};
    for (const change of [{inputDifference:undefined,outputDifference:undefined},{requests:0},
      {accountCreatedAt:tick(3)},{tokenDifference:0},{amountUsd:-evidence.amountUsd}]) {
      expect(()=>parseWalletReviews([{...rule,history:[{...evidence,...change}]}])).toThrow();
    }
    const rules=parseWalletReviews([rule]);
    for (const id of [7,8]) {
      const data=await readWalletUsage([5,4.5,5-evidence.debit].map(sample),[],fake([{...plain,account_id:id}]),rules);
      const [w]=summarizeWallets(data,[],true);
      expect(w.requests).toBe(1);
      expect(w.difference).toBe(id===7?0:evidence.amountUsd);
      if(id!==7) continue;
      expect(reconciliationTable({wallets:[w],today:[]},"adjusted",0)).toContain(
        sign>0?"请求数相同，上游多记 3 Token":"请求数相同，上游少记 3 Token");
      const [k]=await compareDailyUsage([entry],fake([{id:7,requests:2,basis:1}]),tick(4),data.rules);
      const key={...k,requestDifference:0,tokenDifference:sign*3,inputDifference:sign,outputDifference:sign*2};
      expect(reviewDaily([w],[key],[]).today[0].extraUsage).toBe(evidence.amountUsd);
      expect(reviewDaily([w],[{...key,requestDifference:1}],[]).today[0].extraUsage).toBe(0);
    }
  }
});
