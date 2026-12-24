import {expect, test} from "bun:test";
import {readMargin} from "./usage-margin";

test("margin refresh returns only aggregate evidence and preserves partial results on failure", async () => {
  const ranking = {
    queryCompletedAt:"2026-03-08T10:00:00Z", rows:[{displayName:"PRIVATE"}],
    economics:{records:2, missingRecords:0, profitCny:3, walletRateCostCny:1, walletRateRecords:1},
    trend:{points:Array(7).fill({selfCostCny:2})}, costError:"",
  };
  const client = {ranking:async (days?:number) => { expect(days).toBe(7); return {ok:true,ranking}; }};
  const result = await readMargin(client,7,false);
  expect(result).toMatchObject({ok:true,profitCny:3,todaySelfCostCny:2,walletRateRecords:1,walletRateCostCny:1});
  expect(result).not.toHaveProperty("points");
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  ranking.costError = "历史读取失败";
  expect(await readMargin(client,7,true)).toMatchObject({ok:false,error:ranking.costError,profitCny:3,points:ranking.trend.points});
  await expect(readMargin(client,8,false)).rejects.toThrow("--days");
  await expect(readMargin({ranking:async()=>({ok:true})},7,false)).rejects.toThrow("缺少");
});
