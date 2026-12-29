import {expect, test} from "bun:test";
import {loadConfig} from "./config";
import {UpstreamMarginMonitor,marginStatus} from "./upstream-margin-monitor";
import {marginAccounts,marginRates,marginWindow,currentPrices} from "./upstream-margin";
import {parseMarginPolicy} from "./upstream-margin-policy";
import type {UpstreamQuotaSample} from "./upstream-quota-monitor";
import {createWorkerOperationExecutor} from "./worker-operation";

const policy = parseMarginPolicy({mode:"enforce",minRequests:20,minLossCny:1,windowHours:24,recentHours:2});
const config = () => {
  const cfg = loadConfig("config/api2business.example.yaml");
  cfg.ranking.balanceUnitCny = 0.25;
  cfg.ranking.accountCostCnyPerApiUsd = {};
  cfg.ranking.internalIdentities = ["self"];
  cfg.operations.upstreamManagement.quotaMonitor.upstreamMargin = {...policy};
  return cfg;
};
function samples(rate=1, source="detected") {
  return [{walletKey:"https://wallet",accountCostInputs:[1,2,3].map(accountId=>({
    accountId,costRateCnyPerApiUsd:rate,source,apiAmountUsdTotal:0,
  }))}] as UpstreamQuotaSample[];
}

const base = {account_id:1,account_status:"active",schedulable:true,platform:"openai",
  user_id:5,username:"customer",email:"customer@example.test",role:"user",status:"active",
  requests:20,usage_records:20,matched_records:20,known_cost:6,actual_cost:20,basis:6};
const recent = {...base,recent:true,requests:1,usage_records:1,matched_records:1,known_cost:1.01,actual_cost:4,basis:1.01};
type Row = Record<string,unknown>;

test("inclusive rolling limits, both loss signals, exclusions and independent mixed-pool accounts",()=>{
  const cfg = config();
  const prices = currentPrices(samples(),cfg);
  const evaluate = (all:Row={},latest:Row={}) =>
    marginAccounts([{...base,...all},{...recent,...latest}],cfg,policy,prices)[0];
  expect(marginWindow(policy,new Date("2026-03-29T01:03:00Z"))).toEqual({
    start:"2026-03-28T01:03:00.000Z",recentStart:"2026-03-28T23:03:00.000Z",end:"2026-03-29T01:03:00.000Z"});
  expect(evaluate().candidate).toBeTrue();
  expect(evaluate({requests:19})).toMatchObject({candidate:false,alerts:["loss","recent-loss"]});
  expect(evaluate({known_cost:5.99999}).candidate).toBeFalse();
  expect(evaluate({}, {known_cost:1}).candidate).toBeFalse();
  expect(evaluate({known_cost:4})).toMatchObject({candidate:false,alerts:["recent-loss"]});
  expect(marginAccounts([base],cfg,policy,prices)[0].candidate).toBeFalse();
  for(const gap of [{unverified:1},{wallet_rate_records:1},{matched_records:19},{missing_billed:1}]) {
    const row=evaluate(gap);
    expect(row.alerts).toContain("uncertain-cost");
    expect(row.candidate).toBeFalse();
  }
  expect(evaluate({schedulable:false}).candidate).toBeFalse();
  expect(evaluate({account_status:"error"}).candidate).toBeFalse();
  const all=marginAccounts([base,recent,{...base,email:"SELF@example.test"},
    {...base,account_id:2,known_cost:2}],cfg,policy,prices);
  expect(all.map(a=>[a.accountId,a.total.profitCny,a.candidate])).toEqual([[1,-1,true],[2,3,false]]);
  expect(JSON.stringify(all)).not.toContain("customer");
});

test("unknown, account-name and unrelated wallet rates warn without authorizing pauses",()=>{
  const cfg=config();
  const at="2026-12-29T00:00:00Z";
  const event={account_id:1,at,wallet_key:"https://wallet",rate_cny:1,detected:true};
  const known=currentPrices(samples(),cfg);
  expect(marginRates([event],cfg,at,known)[0].review).toBeUndefined();
  for(const e of [{...event,detected:false},{...event,wallet_key:"https://another"}]) {
    expect(marginRates([e],cfg,at,known)[0].review).toEqual({unverified:true});
  }
  for(const input of [[],samples(1,"manual")]) {
    expect(marginAccounts([base,recent],cfg,policy,currentPrices(input,cfg))[0].candidate).toBeFalse();
  }
  cfg.ranking.accountCostCnyPerApiUsd = {"1":0};
  expect(marginRates([event],cfg,at,currentPrices(samples(),cfg))).toEqual([{account_id:"1",at,rate_cny:0,wallet_rate_cny:null}]);
});

function fixture() {
  const cfg=config();
  const state={rows:[base,recent] as Row[],fail:false,error:null as string|null,
    saved:null as any, price:0.04, writes:[] as number[]};
  const store={
    async audit(){},
    async observedCostRates(){return [];},
    async getSnapshot(){return {payload:state.saved,last_error:state.error};},
    async completeSnapshot(_key:string,_version:string,payload:unknown){state.saved=structuredClone(payload);state.error=null;},
    async failSnapshotRefresh(_key:string,_version:string,message:string){state.error=message;},
  };
  const reads={async query({kind}:{kind:string}) {
    if(state.fail) throw Error("not for reports");
    return {rows:kind==="upstream-margin.cache"?[{id:77,platform:"openai",model_pricing:[
      {platform:"openai",models:["model"],cache_read_price:state.price,billing_mode:"token"},
    ]}]:state.rows};
  }};
  const monitor=()=>new UpstreamMarginMonitor(cfg,store as never,reads as never);
  const target={async pause(ids:number[]) {
    expect(await monitor().heldAccounts()).toContain(ids[0]);
    state.writes.push(...ids);
    if(ids[0]===2) throw Error("unconfirmed");
    return {verifiedCount:1,coverageWarnings:[{groupId:9}]};
  }};
  return {cfg,state,monitor,target,status:()=>marginStatus(cfg,store as never,true)};
}

test("observe has no writes, pause ownership survives failure and restart, replay never auto-recovers",async()=>{
  const {cfg,state,monitor,target,status}=fixture();
  const first=monitor();
  cfg.operations.upstreamManagement.quotaMonitor.upstreamMargin!.mode="observe";
  await first.sample(samples(),target);
  expect(state.writes).toEqual([]);
  expect(await status()).toMatchObject({summary:{candidates:[1]}});
  cfg.operations.upstreamManagement.quotaMonitor.upstreamMargin!.mode="enforce";
  await Promise.all([first.sample(samples(),target),first.sample(samples(),target)]);
  expect(state.writes).toEqual([1]);
  expect(state.saved.recovery[0]).toMatchObject({state:"paused",coverageWarnings:[{groupId:9}],projectedProfitCny:-1});
  state.fail=true;
  await first.sample(samples(),target);
  expect((await status()).status).toBe("failed");
  expect(await monitor().heldAccounts()).toContain(1);
  state.fail=false;
  state.rows=[{...base,user_id:null,schedulable:false}];
  await monitor().sample([],target);
  expect(state.saved.recovery[0].assessment).toBe("unknown");
  await monitor().sample(samples(0.5),target);
  expect(state.saved.recovery[0]).toMatchObject({state:"paused",assessment:"profitable",projectedProfitCny:2});
  expect(state.saved.records).toHaveLength(0);
  expect(state.writes).toEqual([1]);
  state.rows=[{...base,user_id:null,schedulable:true}];
  await monitor().sample(samples(),target);
  expect((await first.heldAccounts()).size).toBe(0);
});

test("cache overrides reprice only the frozen matching model and keep original loss separate",async()=>{
  const {state,monitor,target}=fixture();
  state.rows=[{...base,schedulable:false,cache_mix:[
    {group_id:77,model:"model",weighted_tokens:100,charged_units:1},
    {group_id:77,model:"other",weighted_tokens:200,charged_units:1},
  ]}];
  await monitor().sample(samples(),target);
  expect(state.saved.recovery[0]).toMatchObject({state:"observed-paused",cacheAdjustmentCny:0.75,
    projectedProfitCny:-0.25,total:{profitCny:-1}});
  state.price=0.07;
  state.rows=[{...base,user_id:null,schedulable:false}];
  await monitor().sample(samples(),target);
  expect(state.saved.recovery[0].projectedProfitCny).toBe(0.5);
  expect((await monitor().heldAccounts()).size).toBe(0);
  expect(state.writes).toEqual([]);
});

test("a failed pause does not hide other decisions; readback reconciles a previous timeout",async()=>{
  const {state,monitor,target}=fixture();
  state.rows=[2,1].flatMap(account_id=>[{...base,account_id},{...recent,account_id}]);
  await monitor().sample(samples(),target);
  expect(state.writes).toEqual([2,1]);
  expect(state.saved.recovery.map((r:Row)=>r.state)).toEqual(["pause-failed","paused"]);
  state.rows=state.rows.map(row=>({...row,schedulable:false}));
  await monitor().sample(samples(),target);
  expect(state.saved.recovery.map((r:Row)=>r.state)).toEqual(["paused","paused"]);
  expect(state.writes).toEqual([2,1]);
});

test("manual quota refresh cannot initiate a pause",async()=>{
  let count=0;
  const execute=createWorkerOperationExecutor({
    upstreams:{usage:async()=>({results:[]})},
    operations:{setUpstreamUsageCache:async()=>[],samplePoolQuality:async()=>({}),sampleOAuthRuntime:async()=>({})},
    margin:{sample:async()=>{count++;}},
  } as never);
  await execute({operationId:"manual",command:{kind:"upstream.quota.sample"}});
  await execute({operationId:"manual",command:{kind:"upstream.usage.sample"}});
  expect(count).toBe(0);
  await execute({operationId:"run:upstream-quota:2:upstream.usage.sample",command:{kind:"upstream.usage.sample"}});
  expect(count).toBe(1);
});

test("stale snapshots and partial failures remain visible to patrol",async()=>{
  const {state,monitor,target,status}=fixture();
  expect(await status()).toMatchObject({status:"waiting"});
  state.rows=[{...base,account_id:2},{...recent,account_id:2}];
  await monitor().sample(samples(),target);
  expect(await status()).toMatchObject({status:"partial",ok:false,summary:{failed:[2]}});
  state.saved.window.end="2020-01-01T00:00:00.000Z";
  expect(await status()).toMatchObject({status:"stale",ok:false});
});
