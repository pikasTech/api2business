type Row = Record<string, unknown>;

export function usageAmounts(row: Row) {
  return {
    resetRecords: Number(row.reset_records ?? 0),
    resetUnits: Number(row.reset_units ?? 0),
    resetCny: Number(row.reset_cny ?? 0),
    missingResetPrice: Number(row.reset_records)>0 && row.reset_cny==null ? 1 : 0,
    resetFallbackRecords: Number(row.reset_fallback_records ?? 0),
    salesDelta: Number(row.sales_delta ?? 0),
    matchedDelta: Number(row.matched_delta ?? 0),
    detectedDelta: Number(row.detected_delta ?? 0),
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
  const resetCny = total.missingResetPrice || (total.resetRecords && !unit) ? null : total.resetCny;
  const salesAdjustmentCny = unit && !total.missingBilled && resetCny !== null ? total.salesDelta - resetCny : null;
  const revenueCny = unit && salesAdjustmentCny !== null ? total.billed * unit + salesAdjustmentCny : null;
  const knownCostCny = total.matched || !total.records ? total.knownCost : null;
  const matchedRevenueCny = unit && knownCostCny !== null ? total.matchedBilled * unit + total.matchedDelta : null;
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
  const detectedRevenueCny = unit ? total.detectedBilled * unit + total.detectedDelta : null;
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
    resetRecords:total.resetRecords, resetUnits:total.resetUnits, resetCny, resetFallbackRecords:total.resetFallbackRecords,
    salesAdjustmentCny,
    effectiveUnitCny: revenueCny !== null && total.billed > 0 ? revenueCny / total.billed : null,
    balanceUnitCny: unit ?? null, revenueCny, knownCostCny, matchedRevenueCny, matchedProfitCny, matchedMargin,
    records: total.records, missingRecords: total.records - total.matched, complete,
    matchedRate, estimatedCostCny, pooledRecords, costCny, profitCny, margin,
  };
}

// Shared monitoring is deducted once at report level. IQ Test is already
// part of that debit; individual users and sales routes keep direct margins.
export function reportMargin(sales: ReturnType<typeof usageMargin>, probeRows: Row[]) {
  const probes = probeRows.map(usageAmounts);
  // Grouping the IQ subset must not change a monitor user's missing-price denominator.
  const totals = new Map<string, Amounts>();
  const users = probes.map((amounts, i) => {
    const id = String(probeRows[i]!.user_id ?? probeRows[i]!.id);
    const total = totals.get(id) ?? usageAmounts({});
    for (const key of columns) total[key] += amounts[key];
    totals.set(id, total);
    return total;
  });
  const isIq = (_: Amounts, i: number) => probeRows[i]!.is_iq;
  const probe = usageMargin([...totals.values()]);
  const iq = usageMargin(probes.filter(isIq), undefined, probe.matchedRate, users.filter(isIq));
  const profitCny = sales.profitCny === null || probe.costCny === null ? null : sales.profitCny - probe.costCny;
  return {
    ...sales, complete:sales.complete && probe.complete, profitCny, margin: profitCny !== null && sales.revenueCny && sales.revenueCny > 0
      ? profitCny / sales.revenueCny : null,
    probeCostCny:probe.costCny, probeRecords:probe.records, probeMissingRecords:probe.missingRecords,
    probeKnownCostCny:probe.knownCostCny, probeEstimatedCostCny:probe.estimatedCostCny,
    probeWalletRateRecords:probe.walletRateRecords, probePriceAdjustmentCny:probe.priceAdjustmentCny,
    iqTestCostCny:iq.costCny, iqTestRecords:iq.records, iqTestMissingRecords:iq.missingRecords,
  };
}
