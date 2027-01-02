import {expect,test} from "bun:test";
import {dailyWalletCosts} from "./daily-wallet-costs";
import {providerDays} from "./wallet-provider-days";
import {buildDailyProfitReport} from "./daily-profit";
const tick=(minutes:number)=>new Date(Date.UTC(2026,11,23,16,minutes,0,500)).toISOString();
const wallet="https://a.example";
function point(i:number,remaining_usd:number,cny_per_usd=1,key=wallet) {
  return {at:new Date(tick(i)),wallet_key:key,remaining_usd,cny_per_usd};
}
test("daily net rises include the midnight transition, exclude tomorrow and keep consumption of opening credit",()=>{
  const rows=[point(-1,30),point(0,40,2,wallet+"/v1"),point(1,40,3),point(2,-1,2),point(3,4),point(1440,1000)];
  const costs=dailyWalletCosts(rows,[],tick(0),tick(1440),[]);
  expect(costs).toMatchObject({riseCount:2,recordedCny:0,inferredCny:25,consumedCny:82,capitalChangeCny:-57});
  expect(costs.wallets[0].credits[0].at).toBe(tick(0));
  const result=buildDailyProfitReport({accountImportCosts:{totalCostCny:0},
    liability:{opening:{redeemableBalanceUsd:0},closing:{redeemableBalanceUsd:0},redeemableChangeUsd:0},
    alipay:{revenueCny:30},wechat:{revenueCny:10}},{
    procurement:costs,manualIncomeCny:0,manualExpenseCny:0,yamlIncomeCny:0,yamlCostCny:0,procurementRefundCny:0,
    upstreamRechargeCny:costs.rechargeCny,upstreamCapitalCny:costs.capitalChangeCny,deferredCostRateCnyPerApiUsd:0.1});
  expect(result).toMatchObject({cashGrossProfitCny:15,operatingGrossProfitCny:-42,adjustedProfitCny:-42});
  expect(dailyWalletCosts(rows,[wallet],tick(0),tick(1440),[]).wallets).toEqual([]);
});
test("registered and observed purchases share one wallet, other days and unknown balances remain separate",()=>{
  const rows=[point(1,10),point(2,20),point(3,25)];
  const result=dailyWalletCosts(rows,[],tick(0),tick(1440),[{wallet,amountCny:11},{wallet:"other",amountCny:4}]);
  expect(result).toMatchObject({riseCount:2,observedCny:15,recordedCny:15,inferredCny:5,inferredCount:1,
    rechargeCny:20,consumedCny:4,coverage:{missingWallets:["other"],missingOpening:[wallet,"other"]}});
});
test("provider-day projection keeps zeroes separate from unknowns and omits unrelated data",()=>{
  const payload={date:"2026-12-27",requests:0,total_tokens:10,actual_cost:1.75,other:"never"};
  for(const daily_usage of [[payload],{items:[payload]}]) {
    expect(providerDays({daily_usage})).toEqual([{date:payload.date,requests:0,tokens:10,actual:1.75,
      input:null,output:null,basis:null,cacheRead:null,cacheWrite:null}]);
  }
  expect(providerDays({usage:{total:payload}})).toEqual([]);
  expect(providerDays({daily_usage:[null,{date:"2026-02-31"}]})).toEqual([]);
});

import {SQL} from "bun";
import {OperationsStore} from "./operations-store";
test.skipIf(!process.env.TEST_OPERATIONS_POOL)("daily anchors and delayed observations use source time across midnight",async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE api2business_upstream_quota_samples(
        wallet_key text,sampled_at timestamptz,source_queried_at timestamptz,probe_ok boolean,remaining_usd numeric,cny_per_usd numeric);
      INSERT INTO api2business_upstream_quota_samples VALUES
        ('https://a.example','2026-12-23T16:01Z','2026-12-23T15:59Z',true,4,1),
        ('https://a.example','2026-12-23T16:02Z','2026-12-23T15:58Z',true,1,1),
        ('https://a.example','2026-12-23T16:03Z',null,true,6,2),
        ('https://a.example','2026-12-23T16:04Z',null,false,20,1),
        ('https://a.example','2026-12-24T16:03Z','2026-12-24T15:59Z',true,2,1),
        ('https://a.example','2026-12-24T16:05Z','2026-12-24T16:02Z',true,3,1)`);
    const store=new OperationsStore("postgres://fixture",()=>db);
    const rows=await store.dailyWalletSamples(tick(0),tick(1440));
    expect(rows).toHaveLength(3);
    expect(dailyWalletCosts(rows,[],tick(0),tick(1440),[])).toMatchObject({
      riseCount:1,inferredCny:4,consumedCny:4,capitalChangeCny:0,coverage:{missingOpening:[]}});
    expect(await store.walletFlowSamples(tick(0),tick(1440))).toHaveLength(2);
  } finally {await db.close();}
});
