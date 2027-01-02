import type { UsageTrend } from "../src/user-usage-trend";
type Point = UsageTrend["points"][number];
type Field = "records" | "missingRecords" | "priceAdjustmentCny" | "salesAdjustmentCny" | "revenueCny" | "costCny" | "profitCny"
  | "resetRecords" | "resetUnits" | "resetCny" | "resetFallbackRecords"
  | "detectedRecords" | "detectedRevenueCny" | "detectedCostCny" | "detectedProfitCny"
  | "contractRecords" | "contractCostCny" | "fallbackRecords" | "fallbackCostCny"
  | "walletRateRecords" | "walletRateCostCny" | "sameDayRecords" | "sameDayCostCny"
  | "pooledRecords" | "estimatedCostCny" | "selfCostCny" | "selfRecords" | "selfMissingRecords"
  | "probeCostCny" | "probeRecords" | "probeMissingRecords" | "probeWalletRateRecords"
  | "probeKnownCostCny" | "probeEstimatedCostCny" | "probePriceAdjustmentCny"
  | "iqTestCostCny" | "iqTestRecords" | "iqTestMissingRecords" | "margin";
export function usageWindow(points: Point[]): {startDate:string; endDate:string} & Record<Field, number|null>;
