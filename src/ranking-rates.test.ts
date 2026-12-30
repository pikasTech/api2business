import {expect, test} from "bun:test";
import {loadConfig} from "./config";
import {rankingRates} from "./ranking-rates";
import {usageAmounts, usageMargin} from "./usage-margin";
import {collectUserUsageTrend} from "./user-usage-trend";
import {usageWindow} from "../static/usage-window.js";

test("use a unique measured account price within the local day only, never crossing a wallet or contract", () => {
  const config=loadConfig("config/api2business.example.yaml");
  config.ranking.timezone="Asia/Shanghai";
  config.ranking.accountCostCnyPerApiUsd={"5":0};
  const at="2026-03-09T17:00:00Z";
  const first={at,wallet_key:"https://wallet",rate_cny:0.1,detected:true};
  const next={...first,at:"2026-03-10T00:01:00Z"};
  const events=rankingRates([
    ...[1,2,3,5,6].map(account_id=>({...first,account_id})),
    {...next,account_id:1,rate_cny:0.2,at:"2026-03-10T16:00:00Z"},
    {...next,account_id:2,wallet_key:"https://other"},
    {...next,account_id:3,rate_cny:0.2},
    {...first,account_id:4,detected:false},
    {...next,account_id:6},
    {...first,account_id:7,at:"2026-03-09T16:00:00Z"},
    {...first,account_id:8,wallet_key:null},
  ],config,"2026-03-08T16:00:00Z");
  const estimates=events.filter(e=>e.day_rate);
  expect(estimates.map(e=>e.account_id)).toEqual([1,6]);
  expect(estimates[0]).toMatchObject({at:"2026-03-09T16:00:00.000Z",rate_cny:null,day_rate:0.1});
  expect(events.filter(e=>String(e.account_id)==="5")).toEqual([
    {account_id:"5",at:"2026-03-08T16:00:00Z",rate_cny:0,cost_source:"contract",wallet_rate_cny:null},
  ]);
});

test("separate same-day estimates from the remaining debit and retain actual source coverage", () => {
  const mixed=usageAmounts({usage_records:6,actual_cost:30,matched_billed:20,matched_records:4,
    known_cost:4,detected_records:1,detected_cost:1,detected_billed:5,contract_records:1,contract_cost:0,
    wallet_rate_records:1,wallet_rate_cost:2,day_cost:0.1,day_records:1,day_billed:8});
  const result=usageMargin([mixed],0.25);
  expect(result).toMatchObject({costCny:4.5,profitCny:3,estimatedCostCny:0.5,sameDayCostCny:0.1,
    missingRecords:2,complete:false,detectedProfitCny:0.25,fallbackRecords:1,fallbackCostCny:1,contractRecords:1});
  expect(usageMargin([usageAmounts({usage_records:1,actual_cost:8,day_records:1,day_cost:0.1,day_billed:8})],0.25))
    .toMatchObject({costCny:0.1,knownCostCny:null,profitCny:1.9,missingRecords:1,pooledRecords:0});
});

test("route estimates reconcile to user-day totals, preserving nulls and weighted window margins",async()=>{
  const base={date:"2026-12-01",user_id:1,role:"user",status:"active",model:"m",usage_records:1,actual_cost:4};
  const rows=[
    {...base,is_detail:true,account_id:1,matched_records:1,known_cost:0.2,matched_billed:4},
    {...base,is_detail:true,account_id:2},
    {...base,is_detail:true,account_id:2,user_id:2},
    {...base,user_id:2},
    {...base,usage_records:2,actual_cost:8,matched_records:1,known_cost:0.2,matched_billed:4},
    {...base,date:"2026-11-30",matched_records:1,known_cost:1,matched_billed:4},
    {...base,date:"2026-11-29"},
  ];
  const trend=await collectUserUsageTrend({query:async()=>({rows})} as never,new Date("2026-12-01T10:00:00Z"),
    "UTC",3,()=>false,[],0.25,()=>false,[],undefined,true);
  expect(trend.routes![1]).toMatchObject({pooledRecords:1,costCny:0.4,profitCny:1.6});
  expect(trend.points[2].costCny).toBeCloseTo(0.6);
  expect(usageWindow(trend.points)).toMatchObject({costCny:null,profitCny:null,margin:null,revenueCny:5});
  expect(usageWindow(trend.points.slice(1)).margin).toBeCloseTo(0.6);
});
