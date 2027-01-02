import {expect, test} from "bun:test";
import {readMargin} from "./usage-margin";

test("margin refresh returns only aggregate evidence and preserves partial results on failure", async () => {
  const amounts = {records:2,revenueCny:5,costCny:1,probeCostCny:1,profitCny:3,salesAdjustmentCny:0};
  const ranking = {
    queryCompletedAt:"2026-03-08T10:00:00Z", rows:[{displayName:"PRIVATE"}],
    economics:{...amounts,iqTestCostCny:0.5,missingRecords:0, walletRateCostCny:1, walletRateRecords:1},
    trend:{points:Array(7).fill({...amounts,selfCostCny:2})}, costError:"",
  };
  const client = {ranking:async (days?:number) => { expect(days).toBe(7); return {ok:true,ranking}; }};
  const result = await readMargin(client,7,false);
  expect(result).toMatchObject({ok:true,profitCny:3,probeCostCny:1,iqTestCostCny:0.5,todaySelfCostCny:2,walletRateRecords:1,walletRateCostCny:1});
  expect(result).not.toHaveProperty("points");
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  ranking.costError = "历史读取失败";
  expect(await readMargin(client,7,true)).toMatchObject({ok:false,error:ranking.costError,profitCny:3,points:ranking.trend.points});
  await expect(readMargin(client,8,false)).rejects.toThrow("--days");
  await expect(readMargin({ranking:async()=>({ok:true})},7,false)).rejects.toThrow("缺少");
});

test("window keeps sales figures separate from today and reports days without a cost basis",async()=>{
  const points=Array.from({length:7},(_,i)=>({date:"2026-03-0"+(i+1),records:1,revenueCny:2,salesAdjustmentCny:-0.5,
    probeKnownCostCny:0.125,probeEstimatedCostCny:0.125,probePriceAdjustmentCny:0,
    probeCostCny:0.25,iqTestCostCny:0.1,costCny:0.75 as number|null,profitCny:1 as number|null,priceAdjustmentCny:0.25}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points}};
  const client={ranking:async()=>({ok:true,ranking})};
  expect(await readMargin(client,7,false)).toMatchObject({ok:true,profitCny:1,
    window:{probeKnownCostCny:0.875,probeEstimatedCostCny:0.875,probePriceAdjustmentCny:0,
      startDate:"2026-03-01",endDate:"2026-03-07",margin:0.5,revenueCny:14,costCny:5.25,probeCostCny:1.75,priceAdjustmentCny:1.75}});
  points[0].costCny=points[0].profitCny=null;
  expect(await readMargin(client,7,false)).toMatchObject({ok:false,profitCny:1,window:{profitCny:null,margin:null}});
});

test("check reconciles one live response, charges probes once and omits the detailed payload",async()=>{
  const points=Array.from({length:7},(_,i)=>({date:"2026-03-0"+(i+1),records:1,actualCost:10,balanceUnitCny:0.25,
    salesAdjustmentCny:-0.5,revenueCny:2,costCny:0.75,probeCostCny:0.25,profitCny:1}));
  const routes=points.map(day=>({...day,profitCny:1.25}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points,routes}};
  let calls=0;
  const client={ranking:async(days?:number,details?:boolean)=>{
    expect([days,details]).toEqual([7,true]);calls++;return {ok:true,ranking};
  }};
  const result=await readMargin(client,7,false,true);
  expect(calls).toBe(1);
  expect(result).toMatchObject({ok:true,window:{baseline:{revenueCny:17.5,profitCny:10.5,margin:0.6}},
    reconciliation:{ok:true,routeCount:7,days:7,errors:[]}});
  expect(result).not.toHaveProperty("routes");
  routes[1]!.revenueCny=1;
  routes[2]!.revenueCny=3;
  const mismatch=await readMargin(client,7,true);
  expect(mismatch.ok).toBeFalse();
  expect(mismatch.error).toContain("2026-03-02 revenueCny");
  expect(mismatch.reconciliation?.errors).toHaveLength(2);
  expect(mismatch.routes).toHaveLength(7);
  Reflect.deleteProperty(ranking.trend,"routes");
  expect((await readMargin(client,7,false,true)).error).toContain("缺少销售明细");
  Reflect.deleteProperty(points[3]!,"costCny");
  expect((await readMargin(client,7,false,true)).error).toContain("2026-03-04 缺少有效指标 costCny");
});

test("no sales is a valid day, but missing debits or date gaps cannot reconcile",async()=>{
  const points=Array.from({length:7},(_,i)=>({date:"2026-03-0"+(i+1),records:0,actualCost:0 as number|null,
    balanceUnitCny:0.25,salesAdjustmentCny:0,revenueCny:0,costCny:0,probeCostCny:1,profitCny:-1}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points,routes:[]}};
  const read=()=>readMargin({ranking:async()=>({ok:true,ranking})},7,false,true);
  expect(await read()).toMatchObject({ok:true,window:{profitCny:-7,margin:null},reconciliation:{routeCount:0}});
  points[0]!.actualCost=null;
  expect((await read()).error).toContain("折算收入");
  points[0]!.actualCost=0;
  points[2]!.date="2026-04-04";
  expect((await read()).error).toContain("业务日期");
});
