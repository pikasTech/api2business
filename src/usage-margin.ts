type Row = Record<string, unknown>;

export function usageAmounts(row: Row) {
  return {
    billed: Number(row.actual_cost ?? 0),
    missingBilled: Number(row.missing_billed ?? 0),
    matchedBilled: Number(row.matched_billed ?? 0),
    walletRateRecords: Number(row.wallet_rate_records ?? 0),
    walletRateCost: Number(row.wallet_rate_cost ?? 0),
    dayRecords: Number(row.day_records ?? 0),
    dayBilled: Number(row.day_billed ?? 0),
    dayCost: Number(row.day_cost ?? 0),
    detectedRecords: Number(row.detected_records ?? 0),
    detectedBilled: Number(row.detected_billed ?? 0),
    detectedCost: Number(row.detected_cost ?? 0),
    contractRecords: Number(row.contract_records ?? 0),
    contractCost: Number(row.contract_cost ?? 0),
    adjustment: Number(row.review_delta ?? 0),
    knownCost: Number(row.known_cost ?? 0),
    records: Number(row.usage_records ?? row.requests ?? 0),
    matched: Number(row.matched_records ?? 0),
  };
}

type Amounts = ReturnType<typeof usageAmounts>;
const columns = Object.keys(usageAmounts({})) as (keyof Amounts)[];

// When a user is split into route rows, keep the same daily user denominator.
export function usageMargin(amounts: Amounts[], unit?: number, poolRate?: number | null, users?: Amounts[]) {
  const total = usageAmounts({});
  for (const x of amounts) for (const key of columns) total[key] += x[key];
  const complete = total.records === total.matched && total.missingBilled === 0;
  const revenueCny = unit && !total.missingBilled ? total.billed * unit : null;
  const knownCostCny = total.matched || !total.records ? total.knownCost : null;
  const matchedRevenueCny = unit && knownCostCny !== null ? total.matchedBilled * unit : null;
  const matchedProfitCny = matchedRevenueCny === null ? null : matchedRevenueCny - total.knownCost;
  const matchedMargin = matchedProfitCny !== null && matchedRevenueCny && matchedRevenueCny > 0
    ? matchedProfitCny / matchedRevenueCny : null;
  const matchedRate = total.matchedBilled > 0 && !total.missingBilled
    ? total.knownCost / total.matchedBilled : null;
  let estimatedCostCny: number | null = total.dayCost;
  let pooledRecords = 0;
  for (const [i,x] of amounts.entries()) {
    if (x.missingBilled) {
      estimatedCostCny = null;
      break;
    }
    const remaining = x.records - x.matched - x.dayRecords;
    if (!remaining) continue;
    const user = users?.[i] ?? x;
    const personal = user.matchedBilled > 0;
    const rate = personal ? user.knownCost / user.matchedBilled : poolRate === undefined ? matchedRate : poolRate;
    if (rate === null) {
      estimatedCostCny = null;
      break;
    }
    if (!personal) pooledRecords += remaining;
    estimatedCostCny += Math.max(0, x.billed - x.matchedBilled - x.dayBilled) * rate;
  }
  const costCny = estimatedCostCny === null ? null : total.knownCost + estimatedCostCny;
  const profitCny = revenueCny === null || costCny === null ? null : revenueCny - costCny;
  const margin = profitCny !== null && revenueCny && revenueCny > 0 ? profitCny / revenueCny : null;
  const detectedRevenueCny = unit ? total.detectedBilled * unit : null;
  const fallbackRecords = total.matched - total.detectedRecords - total.contractRecords - total.walletRateRecords;
  return {
    detectedRecords: total.detectedRecords, detectedCostCny: total.detectedCost, detectedRevenueCny,
    detectedProfitCny: detectedRevenueCny === null ? null : detectedRevenueCny - total.detectedCost,
    contractRecords: total.contractRecords, contractCostCny: total.contractCost,
    fallbackRecords, fallbackCostCny: fallbackRecords ?
      total.knownCost - total.detectedCost - total.contractCost - total.walletRateCost : 0,
    sameDayRecords: total.dayRecords, sameDayCostCny: total.dayCost,
    priceAdjustmentCny: total.adjustment,
    walletRateRecords: total.walletRateRecords, walletRateCostCny: total.walletRateCost,
    balanceUnitCny: unit ?? null, revenueCny, knownCostCny, matchedRevenueCny, matchedProfitCny, matchedMargin,
    records: total.records, missingRecords: total.records - total.matched, complete,
    matchedRate, estimatedCostCny, pooledRecords, costCny, profitCny, margin,
  };
}
