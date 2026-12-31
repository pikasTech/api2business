import {expect, test} from "bun:test";
import {readMargin} from "./usage-margin";

test("margin refresh returns only aggregate evidence and preserves partial results on failure", async () => {
  const ranking = {
    queryCompletedAt:"2026-03-08T10:00:00Z", rows:[{displayName:"PRIVATE"}],
    economics:{probeCostCny:1,iqTestCostCny:0.5,records:2, missingRecords:0, profitCny:3, walletRateCostCny:1, walletRateRecords:1},
    trend:{points:Array(7).fill({selfCostCny:2})}, costError:"",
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
  const points=Array.from({length:7},(_,i)=>({date:"2026-03-0"+(i+1),records:1,revenueCny:2,
    probeCostCny:0.25,iqTestCostCny:0.1,costCny:0.75 as number|null,profitCny:1 as number|null,priceAdjustmentCny:0.25}));
  const ranking={queryCompletedAt:"2026-03-07T10:00:00Z",economics:points[6],trend:{points}};
  const client={ranking:async()=>({ok:true,ranking})};
  expect(await readMargin(client,7,false)).toMatchObject({ok:true,profitCny:1,
    window:{startDate:"2026-03-01",endDate:"2026-03-07",margin:0.5,revenueCny:14,costCny:5.25,probeCostCny:1.75,priceAdjustmentCny:1.75}});
  points[0].costCny=points[0].profitCny=null;
  expect(await readMargin(client,7,false)).toMatchObject({ok:false,profitCny:1,window:{profitCny:null,margin:null}});
});
