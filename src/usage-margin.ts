type Row = Record<string, unknown>;

export function usageAmounts(row: Row) {
  return {
    billed: Number(row.actual_cost ?? 0),
    missingBilled: Number(row.missing_billed ?? 0),
    matchedBilled: Number(row.matched_billed ?? 0),
    walletRateRecords: Number(row.wallet_rate_records ?? 0),
    walletRateCost: Number(row.wallet_rate_cost ?? 0),
    adjustment: Number(row.review_delta ?? 0),
    knownCost: Number(row.known_cost ?? 0),
    records: Number(row.usage_records ?? row.requests ?? 0),
    matched: Number(row.matched_records ?? 0),
  };
}

export function usageMargin(amounts: ReturnType<typeof usageAmounts>[], unit?: number, poolRate?: number | null) {
  const total = amounts.reduce((a, x) => {
    a.billed += x.billed;
    a.missingBilled += x.missingBilled;
    a.matchedBilled += x.matchedBilled;
    a.walletRateRecords += x.walletRateRecords;
    a.walletRateCost += x.walletRateCost;
    a.adjustment += x.adjustment;
    a.knownCost += x.knownCost;
    a.records += x.records;
    a.matched += x.matched;
    return a;
  }, usageAmounts({}));
  const complete = total.records === total.matched && total.missingBilled === 0;
  const revenueCny = unit && !total.missingBilled ? total.billed * unit : null;
  const knownCostCny = total.matched || !total.records ? total.knownCost : null;
  const matchedRevenueCny = unit && knownCostCny !== null ? total.matchedBilled * unit : null;
  const matchedProfitCny = matchedRevenueCny === null ? null : matchedRevenueCny - total.knownCost;
  const matchedMargin = matchedProfitCny !== null && matchedRevenueCny && matchedRevenueCny > 0
    ? matchedProfitCny / matchedRevenueCny : null;
  const matchedRate = total.matchedBilled > 0 && !total.missingBilled
    ? total.knownCost / total.matchedBilled : null;
  let estimatedCostCny: number | null = 0;
  let pooledRecords = 0;
  for (const x of amounts) {
    if (x.missingBilled) {
      estimatedCostCny = null;
      break;
    }
    if (x.records === x.matched) continue;
    const personal = x.matchedBilled > 0;
    const rate = personal ? x.knownCost / x.matchedBilled : poolRate ?? matchedRate;
    if (rate === null) {
      estimatedCostCny = null;
      break;
    }
    if (!personal) pooledRecords += x.records - x.matched;
    estimatedCostCny += Math.max(0, x.billed - x.matchedBilled) * rate;
  }
  const costCny = estimatedCostCny === null ? null : total.knownCost + estimatedCostCny;
  const profitCny = revenueCny === null || costCny === null ? null : revenueCny - costCny;
  const margin = profitCny !== null && revenueCny && revenueCny > 0 ? profitCny / revenueCny : null;
  return {
    priceAdjustmentCny: total.adjustment,
    walletRateRecords: total.walletRateRecords, walletRateCostCny: total.walletRateCost,
    balanceUnitCny: unit ?? null, revenueCny, knownCostCny, matchedRevenueCny, matchedProfitCny, matchedMargin,
    records: total.records, missingRecords: total.records - total.matched, complete,
    matchedRate, estimatedCostCny, pooledRecords, costCny, profitCny, margin,
  };
}
