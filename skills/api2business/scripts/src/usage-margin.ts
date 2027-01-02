import {usageWindow} from "../../../../static/usage-window.js";
import type { AdminHttpClient } from "../../../../src/admin-http-client";
import type { reportMargin } from "../../../../src/usage-margin";
import type { UsageTrend } from "../../../../src/user-usage-trend";

type MarginSnapshot = {
  ok: boolean;
  error?: string;
  ranking?: {
    economics: ReturnType<typeof reportMargin>;
    trend: UsageTrend;
    queryCompletedAt: string;
    startDate: string;
    endDate: string;
    costError: string | null;
  };
};

export async function readMargin(client: Pick<AdminHttpClient,"ranking">, days: number, includeRecords: boolean) {
  if (days !== 7 && days !== 30) throw Error("observability margin --days 仅支持 7 或 30");
  const response = await client.ranking(days,includeRecords) as MarginSnapshot;
  if (!response.ok) throw Error(response.error || "用量毛利查询失败");
  const rank = response.ranking;
  if (!rank?.economics || rank.trend?.points?.length !== days || !rank.queryCompletedAt) {
    throw Error("用量毛利响应缺少汇总、完整趋势或查询时间");
  }
  const e = rank.economics;
  const window = usageWindow(rank.trend.points);
  const error = rank.costError || (((e.records || e.probeRecords) && e.profitCny === null) || ((window.records || window.probeRecords) && window.profitCny === null) ? "缺少计价依据，无法计算毛利" : null);
  return {
    ok: !error, error, queryCompletedAt:rank.queryCompletedAt, timezone:rank.trend.timezone,
    startDate:rank.startDate, endDate:rank.endDate, trendDays:days,
    window, priceAdjustmentCny:e.priceAdjustmentCny, salesAdjustmentCny:e.salesAdjustmentCny, effectiveUnitCny:e.effectiveUnitCny,
    revenueCny:e.revenueCny, costCny:e.costCny, profitCny:e.profitCny, margin:e.margin,
    records:e.records, missingRecords:e.missingRecords, estimatedCostCny:e.estimatedCostCny,
    walletRateRecords:e.walletRateRecords ?? null, walletRateCostCny:e.walletRateCostCny ?? null,
    probeCostCny:e.probeCostCny, probeRecords:e.probeRecords, probeMissingRecords:e.probeMissingRecords,
    iqTestCostCny:e.iqTestCostCny, iqTestRecords:e.iqTestRecords, iqTestMissingRecords:e.iqTestMissingRecords,
    todaySelfCostCny:rank.trend.points.at(-1)?.selfCostCny,
    todaySelfMissingRecords:rank.trend.points.at(-1)?.selfMissingRecords,
    ...(includeRecords ? {points:rank.trend.points,routes:rank.trend.routes} : {}),
  };
}
