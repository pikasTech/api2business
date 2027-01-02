import {baseline,checkMargin,missingMetric} from "./margin-check";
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

export async function readMargin(client: Pick<AdminHttpClient,"ranking">, days: number, includeRecords: boolean, check=false) {
  if (days !== 7 && days !== 30) throw Error("observability margin --days 仅支持 7 或 30");
  const response = await client.ranking(days,includeRecords || check) as MarginSnapshot;
  if (!response.ok) throw Error(response.error || "用量毛利查询失败");
  const rank = response.ranking;
  if (!rank?.economics || !Array.isArray(rank.trend?.points) || rank.trend.points.length !== days || !rank.queryCompletedAt) {
    throw Error("用量毛利响应缺少汇总、完整趋势或查询时间");
  }
  const e = rank.economics;
  const window = usageWindow(rank.trend.points);
  const reconciliation=check || includeRecords ? checkMargin(rank.trend) : undefined;
  const gap = rank.trend.points.find(point=>missingMetric(point));
  const missing = missingMetric(e);
  const error = rank.costError || (missing ? "榜单缺少有效指标 "+missing
    : gap ? gap.date+" 缺少有效指标 "+missingMetric(gap)
    : reconciliation?.errors[0] ?? null);
  return {
    ok: !error, error, queryCompletedAt:rank.queryCompletedAt, timezone:rank.trend.timezone,
    startDate:rank.startDate, endDate:rank.endDate, trendDays:days,
    window:{...window,baseline:baseline(window)}, baseline:baseline(e), reconciliation,
    resetRecords:e.resetRecords,resetUnits:e.resetUnits,resetCny:e.resetCny,resetFallbackRecords:e.resetFallbackRecords,
    priceAdjustmentCny:e.priceAdjustmentCny, salesAdjustmentCny:e.salesAdjustmentCny, effectiveUnitCny:e.effectiveUnitCny,
    revenueCny:e.revenueCny, costCny:e.costCny, profitCny:e.profitCny, margin:e.margin,
    records:e.records, missingRecords:e.missingRecords, estimatedCostCny:e.estimatedCostCny,
    walletRateRecords:e.walletRateRecords ?? null, walletRateCostCny:e.walletRateCostCny ?? null,
    probeCostCny:e.probeCostCny, probeRecords:e.probeRecords, probeMissingRecords:e.probeMissingRecords,
    probeKnownCostCny:e.probeKnownCostCny, probeEstimatedCostCny:e.probeEstimatedCostCny,
    probePriceAdjustmentCny:e.probePriceAdjustmentCny, probeWalletRateRecords:e.probeWalletRateRecords,
    iqTestCostCny:e.iqTestCostCny, iqTestRecords:e.iqTestRecords, iqTestMissingRecords:e.iqTestMissingRecords,
    todaySelfCostCny:rank.trend.points.at(-1)?.selfCostCny,
    todaySelfMissingRecords:rank.trend.points.at(-1)?.selfMissingRecords,
    ...(includeRecords ? {points:rank.trend.points,routes:rank.trend.routes,resets:rank.trend.resets} : {}),
  };
}
