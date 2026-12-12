import {expect,test} from "bun:test";
import {beijingWindow,followup} from "./patrol-followup";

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
