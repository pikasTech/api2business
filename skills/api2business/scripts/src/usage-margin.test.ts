import {expect, test} from "bun:test";
import {readMargin} from "./usage-margin";

const noResets={resetRecords:0,resetUnits:0,resetCny:0,resetFallbackRecords:0};

test("margin refresh returns only aggregate evidence and preserves partial results on failure", async () => {
  const amounts = {...noResets,records:2,revenueCny:5,costCny:1,probeCostCny:1,profitCny:3,salesAdjustmentCny:0};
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
  const points=Array.from({length:7},(_,i)=>({...noResets,date:"2026-03-0"+(i+1),records:1,revenueCny:2,salesAdjustmentCny:-0.5,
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
  const points=Array.from({length:7},(_,i)=>({...noResets,date:"2026-03-0"+(i+1),records:1,actualCost:10,balanceUnitCny:0.25,
    salesAdjustmentCny:-0.5,revenueCny:2,costCny:0.75,probeCostCny:0.25,profitCny:1,margin:0.5}));
  const routes=points.map(day=>({...day,profitCny:1.25}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points,resets:[],routes}};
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
  const points=Array.from({length:7},(_,i)=>({...noResets,date:"2026-03-0"+(i+1),records:0,actualCost:0 as number|null,
    balanceUnitCny:0.25,salesAdjustmentCny:0,revenueCny:0,costCny:0,probeCostCny:1,profitCny:-1,margin:null as number|null}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points,resets:[],routes:[]}};
  const read=()=>readMargin({ranking:async()=>({ok:true,ranking})},7,false,true);
  expect(await read()).toMatchObject({ok:true,window:{profitCny:-7,margin:null},reconciliation:{routeCount:0}});
  points[0]!.actualCost=null;
  expect((await read()).error).toContain("折算收入");
  points[0]!.actualCost=0;
  points[2]!.date="2026-04-04";
  expect((await read()).error).toContain("业务日期");
});

test("reset receipts reconcile separately from routes even with no sales and a negative net day",async()=>{
  const points=Array.from({length:7},(_,i)=>({...noResets,date:"2026-03-0"+(i+1),records:0,actualCost:0,
    balanceUnitCny:0.25,salesAdjustmentCny:0,revenueCny:0,costCny:0,probeCostCny:1,profitCny:-1,margin:null as number|null}));
  const routes=[{...points[1]!,records:1,actualCost:20,salesAdjustmentCny:-1,revenueCny:4,costCny:1,profitCny:3}];
  Object.assign(points[1]!,routes[0],{resetRecords:1,resetUnits:10,resetCny:2,salesAdjustmentCny:-3,revenueCny:2,profitCny:0,margin:0});
  Object.assign(points[6]!,{resetRecords:1,resetUnits:4,resetCny:1,resetFallbackRecords:1,salesAdjustmentCny:-1,revenueCny:-1,profitCny:-2});
  const resets=[
    {creditId:"1",date:points[1]!.date,units:10,unitCny:0.2,fallback:false},
    {creditId:"2",date:points[6]!.date,units:4,unitCny:0.25,fallback:true},
  ];
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points,routes,resets}};
  const read=()=>readMargin({ranking:async()=>({ok:true,ranking})},7,true);
  expect(await read()).toMatchObject({ok:true,resetCny:1,resets,window:{resetCny:3,resetRecords:2,resetUnits:14,
    resetFallbackRecords:1,revenueCny:1,profitCny:-7,margin:-7},reconciliation:{resetCount:2}});
  points[1]!.margin=0.1;
  expect((await read()).error).toContain("2026-03-02 毛利率");
  points[1]!.margin=0;
  points[6]!.margin=2;
  expect((await read()).error).toContain("毛利率应为空");
  points[6]!.margin=null;
  resets[0]!.units++;
  expect((await read()).error).toContain("2026-03-02 resetUnits");
  resets[0]!.units--;
  resets[1]!.creditId="1";
  expect((await read()).error).toContain("重复");
  resets.pop();
  expect((await read()).error).toContain("2026-03-07 resetRecords");
  Reflect.deleteProperty(points[2]!,"resetCny");
  expect((await read()).error).toContain("2026-03-03 缺少有效指标 resetCny");
});
