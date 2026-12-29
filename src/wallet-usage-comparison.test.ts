import { expect, test } from "bun:test";
import { SQL } from "bun";
import { compareDailyUsage, compareRepeatedUsage } from "./wallet-usage-comparison";
import type { Sub2ApiReadClient, Sub2ApiReadRequest } from "./sub2api-read-executor";

const end = "2026-12-29T16:07:00.000Z";
const at = "2026-12-29T16:04:00.000Z";
const result = {
  ok:true, provider:"sub2api", queriedAt:at,
  window:{days:1,complete:true,reportedToday:true,reportedTotalTokens:true},
  usage:{requestCount:2,inputTokens:110,outputTokens:20,totalTokens:190,costUsd:11,actualCostUsd:5.5},
  billingMultiplier:{value:0.5},
};
const row = {account_id:7,result};

test("a Beijing day excludes yesterday, future data, non-today results and incomplete caches", async () => {
  const unused = {query: async () => { throw new Error("unexpected query"); }};
  const inputs = [
    {queriedAt:"2026-12-29T15:59:59.999Z"}, {queriedAt:"2026-12-29T16:07:00.001Z"},
    {queriedAt:"invalid"}, {provider:"new-api"}, {ok:false}, {window:{days:7,complete:true}},
    {window:{days:1,complete:false}}, {window:{...result.window,reportedToday:false}},
  ];
  expect(await compareDailyUsage(inputs.map(patch => ({...row,result:{...result,...patch}})),unused,end)).toEqual([]);
});

test("unknown counters, missing prices and derived totals do not yield a zero discrepancy", async () => {
  const reads = {query: async () => ({rows:[{id:7,requests:1,inputs:20,outputs:8,cached:null,basis:7,invalid:true}]})} as unknown as Sub2ApiReadClient;
  const cached = {...result, window:{...result.window,reportedTotalTokens:false},
    usage:{requestCount:null,totalTokens:28,inputTokens:0,outputTokens:28,actualCostUsd:9}};
  const [daily] = await compareDailyUsage([{...row,last_success_result:cached}],reads,end);
  expect(daily).toMatchObject({requests:1, requestDifference:null, inputDifference:-20, outputDifference:20,
    tokens:null,upstreamTokens:null,tokenDifference:null,basis:null,basisDifference:null,expected:null,basisImpact:null,rateResidual:null,costDifference:null});
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("each account uses its own cutoff and a missing SQL component never makes a partial sum", async () => {
  const db = new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db`CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,actual_cost numeric,rate_multiplier numeric,
      input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int)`;
    await db`INSERT INTO usage_logs VALUES
      (7,'2026-12-29 15:59:59.999999Z',1000,1,1,1,1,1),
      (7,'2026-12-29 16:00:00Z',10,2,100,10,20,30),
      (7,'2026-12-29 16:03:59.999999Z',15,3,10,10,10,0),
      (7,'2026-12-29 16:04:00Z',1000,1,1,1,1,1),
      (8,'2026-12-29 16:05:00Z',1,1,1,1,1,1),
      (8,'2026-12-29 16:06:00Z',5,0,NULL,1,1,1)`;
    const reads = {query: async (q: Sub2ApiReadRequest) => ({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const daily = await compareDailyUsage([row,
      {account_id:8,result:{...result,queriedAt:end,walletBalance:{observedAt:at}}},
      {account_id:9,result:{...result,queriedAt:"2026-12-29T16:00:00Z",billingMultiplier:null}},
    ],reads,end);
    expect(daily.find(x => x.accountId === 7)).toMatchObject({
      start:"2026-12-30T00:00:00+08:00",requests:2,tokens:190,cacheTokens:60,inputTokens:110,outputTokens:20,
      tokenDifference:0,inputDifference:0,outputDifference:0,requestDifference:0,
      basis:10,expected:5,basisDifference:1,basisImpact:0.5,rateResidual:0,costDifference:0.5,
    });
    expect(daily.find(x => x.accountId === 8)).toMatchObject({
      at:end,requests:2,tokens:null,inputTokens:null,outputTokens:2,inputDifference:null,expected:null,costDifference:null,
    });
    expect(daily.find(x => x.accountId === 9)).toMatchObject({
      requests:0,expected:0,tokens:0,requestDifference:2,tokenDifference:190,costDifference:5.5,
    });
  } finally { await db.close(); }
});

test("current-rate basis and the provider residual explain the cost gap without inferring a price", async () => {
  const reads = {query: async () => ({rows:[{id:7,requests:2,inputs:110,outputs:20,cached:60,basis:10,invalid:false}]})} as unknown as Sub2ApiReadClient;
  const changed = {...result,usage:{...result.usage,costUsd:7,actualCostUsd:5.25}};
  const [k] = await compareDailyUsage([{...row,result:changed}],reads,end);
  expect(k).toMatchObject({tokenDifference:0, costDifference:0.25, basisImpact:-1.5, rateResidual:1.75});
  const [noRate] = await compareDailyUsage([{...row,result:{...changed,billingMultiplier:null}}],reads,end);
  expect(noRate).toMatchObject({basisDifference:-3,costDifference:null,basisImpact:null,rateResidual:null});
});

async function repeatedFixture() {
  const reads = {query: async () => ({rows:[
    {id:7,requests:1,inputs:100,outputs:8,cached:40,basis:7,invalid:false},
    {id:8,requests:1,inputs:10,outputs:12,cached:20,basis:4,invalid:false},
  ]})} as unknown as Sub2ApiReadClient;
  return compareDailyUsage([row,{account_id:8,result:{...result,queriedAt:end}}],reads,end);
}

test("repeated upstream reports compare once with the sum of local accounts and retain each cutoff", async () => {
  const today = await repeatedFixture();
  const wallets = [{wallet:"one",accountIds:[8,7]}];
  const [joint] = compareRepeatedUsage(wallets,today);
  expect(joint).toMatchObject({wallet:"one",accountIds:[7,8],firstAt:at,lastAt:end,requests:2,tokens:190,
    inputTokens:110,outputTokens:20,expected:5.5,requestDifference:0,inputDifference:0,outputDifference:0,
    tokenDifference:0,costDifference:0,basisDifference:0});
  expect(today.map(k => k.requestDifference)).toEqual([1,1]);
  const [partial] = compareRepeatedUsage(wallets,[today[0],{...today[1],requests:2,expected:null}]);
  expect(partial).toMatchObject({requestDifference:-1,expected:null,costDifference:null});
});

test("matching totals alone, different wallets, ambiguous ownership, legacy or empty reports are not grouped", async () => {
  const today = await repeatedFixture();
  const wallets = [{wallet:"one",accountIds:[7,8]}];
  expect(compareRepeatedUsage([{wallet:"one",accountIds:[7]},{wallet:"two",accountIds:[8]}],today)).toEqual([]);
  expect(compareRepeatedUsage([...wallets,{wallet:"two",accountIds:[7]}],today)).toEqual([]);
  for (const patch of [{reportedToday:false},{upstreamCost:null},{upstreamBasis:10},{upstreamInputTokens:109},
    {upstreamOutputTokens:19},{upstreamTokens:180},{upstreamRequests:3},{start:"2026-12-29T00:00:00+08:00"}]) {
    expect(compareRepeatedUsage(wallets,[today[0],{...today[1],...patch}])).toEqual([]);
  }
  expect(compareRepeatedUsage(wallets,today.map(k => ({...k,upstreamTokens:0,upstreamRequests:0})))).toEqual([]);
});
