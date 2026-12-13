import {expect,test} from "bun:test";
import {beijingWindow,followup,summarizeFollowup} from "./patrol-followup";

const window={start:"2026-12-12T09:54:12Z",end:"2026-12-12T11:54:12Z"};
test("北京时间与报告结束日零点按同一窗口换算",()=>{
  expect(beijingWindow(window)).toEqual({
    start:"2026-12-12T17:54:12.000+08:00",end:"2026-12-12T19:54:12.000+08:00",midnight:"2026-12-11T16:00:00.000Z"
  });
  expect(()=>beijingWindow({...window,end:window.start})).toThrow();
});
test("覆盖缺口保留业务状态，单域读取失败不影响其他域",async()=>{
  const client={
    observationGet:async()=>({ok:true,id:"report",window}),
    idleProbeCoverage:async(_:number,scope:string)=>{
      if(scope==="failed") throw new Error("timeout");
      return {scope,ok:false,missingCount:2,actionableMissingCount:0};
    }
  } as unknown as Parameters<typeof followup>[0];
  const config={} as Parameters<typeof followup>[1];
  const result=await followup(client,config,"report",["failed","codex"],r=>r);
  expect(result.errors["coverage.failed"]).toBe("timeout");
  expect(result.errors["coverage.codex"]).toBeUndefined();
  expect(result.results["coverage.codex"]).toMatchObject({ok:false,missingCount:2,actionableMissingCount:0});
  await expect(followup(client,config,"other",["codex"],r=>r)).rejects.toThrow("报告 ID");
});

import {reserves} from "./patrol-reserves";
const costs={window:{start:"2026-12-05T13:00:00Z",end:"2026-12-12T13:00:00Z"},timeZone:"Asia/Shanghai"};
const wallet={walletKey:"https://supplier.example",accountIds:[1,2],freshness:"fresh",remainingCny:18,
  recent24Hours:{knownCostCny:20,knownRecords:5,complete:false,missingRecords:1}};
test("部分消耗仍可估算，去重共享钱包并回填候选身份",()=>{
  const reviews=[{accountId:2,platform:"gemini",baseUrl:wallet.walletKey}];
  const result=reserves({...costs,wallets:[wallet]},[],reviews);
  expect(result.advice).toHaveLength(1);
  expect(reviews[0]).toMatchObject({walletKey:wallet.walletKey,partial:true,budgetCny:25,gapCny:7});
  expect(reserves({...costs,wallets:[wallet]},["supplier.example"],[]).advice).toHaveLength(0);
});
test("未知、过期或冲突的余额只估备付，不假设余额为零",()=>{
  for(const change of [{remainingCny:null},{freshness:"stale"},{conflictingBalances:true}]) {
    const result=reserves({...costs,wallets:[{...wallet,...change}]},[],[]);
    expect(result.advice[0]).toMatchObject({gapCny:null,provisionalReserveCny:25});
  }
});
test("历史完整日峰值独立可用，足额钱包不重复建议",()=>{
  const row={...wallet,recent24Hours:null,daily:[{day:"2026-12-10",knownCostCny:40,complete:true}]};
  const result=reserves({...costs,wallets:[row,{...wallet,walletKey:"https://other.example",remainingCny:100}]},[],[]);
  expect(result.advice).toHaveLength(1);
  expect(result.advice[0]).toMatchObject({forecastCny:40,budgetCny:50,gapCny:32,recent24HoursCny:null});
});

test("近期零消耗仍返回历史峰值作为备付参考，异常钱包只影响自身",()=>{
  const prior={...wallet,remainingCny:null,recent24Hours:{complete:true,knownCostCny:0},
    daily:[null,{day:"2026-12-10",knownCostCny:32,complete:true}]};
  const result=reserves({...costs,wallets:[null,prior]},[],[]);
  expect(result.issues).toHaveLength(2);
  expect(result.advice[0]).toMatchObject({basis:"completeDayPeak",provisionalReserveCny:40,
    recent24HoursCny:0,gapCny:null,partial:true,walletSchedulable:null});
});

test("补查保留结构化上游故障，不能用缺少 candidates 的异常覆盖",async()=>{
  const client={
    observationGet:async()=>({ok:true,id:"report",window}),
    upstreamRechargeCandidates:async()=>({ok:false,error:{code:"BROKER_TIMEOUT",message:"查询超时"}}),
    observationCosts:async()=>({...costs,wallets:[null,wallet]}),
    idleProbeCoverage:async()=>({scope:"test",ok:true,missingCount:0})
  } as unknown as Parameters<typeof followup>[0];
  const config={operations:{upstreamManagement:{rechargeCandidates:{retiredSuppliers:[]}}}} as unknown as Parameters<typeof followup>[1];
  const result=await followup(client,config,"report",["test"],r=>r);
  expect(result.ok).toBe(false);
  expect(result.errors.recharge).toBe("BROKER_TIMEOUT: 查询超时");
  expect(result.errors.reserves).toContain("walletKey");
  expect(result.results.reserves.advice[0]).toMatchObject({gapCny:7,basis:"recent24Hours"});
  expect(result.results["coverage.test"].ok).toBe(true);
});

test("摘要限制重复集合，同时保留真实总数、省略数和来源错误",()=>{
  const value={
    ok:false,id:"report",observedAt:"2026-12-13T20:00:00Z",errors:{recharge:"timeout"},
    results:{
      today:{users:1},
      scores:{accountCount:2},
      templates:{targetCount:3},
      recharge:{candidateCount:20,recommendedCount:12,omittedCandidateCount:0,
        review:Array.from({length:12},(_,index)=>({accountId:index+1,platform:"openai",debugPayload:"x".repeat(100)}))},
      reserves:{capturedAt:"2026-12-13T20:00:00Z",walletCount:30,omittedWallets:0,
        issues:Array.from({length:11},(_,index)=>`issue-${index}`),
        advice:Array.from({length:14},(_,index)=>({walletKey:`wallet-${index}`,debugPayload:"x".repeat(100)}))},
      quota:{cachedAt:Array.from({length:12},(_,index)=>`cache-${index}`),
        providerCoverage:Array.from({length:13},(_,index)=>({provider:`provider-${index}`,debugPayload:"x".repeat(100)}))},
      "coverage.codex":{ok:false,targetCount:51,coveredCount:49,missingCount:2},
    },
  };
  const summary=summarizeFollowup(value);
  const results=summary.results as Record<string,any>;
  expect(summary.errors).toEqual({recharge:"timeout"});
  expect(results.recharge).toMatchObject({reviewTotal:12,reviewOmitted:9});
  expect(results.recharge.review).toHaveLength(3);
  expect(results.recharge.review[0]).not.toHaveProperty("debugPayload");
  expect(results.reserves).toMatchObject({issuesTotal:11,issuesOmitted:8,adviceTotal:14,adviceOmitted:11});
  expect(results.reserves.advice).toHaveLength(3);
  expect(results.quota).toMatchObject({cachedAtTotal:12,cachedAtOmitted:9,providerCoverageTotal:13,providerCoverageOmitted:10});
  expect(results.quota.providerCoverage).toHaveLength(3);
  expect(results.quota.providerCoverage[0]).not.toHaveProperty("debugPayload");
  expect(results["coverage.codex"]).toMatchObject({missingCount:2});
});
