type Row = Record<string, unknown>;

export function usageAmounts(row: Row) {
  return {
    billed: Number(row.actual_cost ?? 0),
    missingBilled: Number(row.missing_billed ?? 0),
    matchedBilled: Number(row.matched_billed ?? 0),
    knownCost: Number(row.known_cost ?? 0),
    records: Number(row.usage_records ?? row.requests ?? 0),
    matched: Number(row.matched_records ?? 0),
  };
}

export function usageMargin(amounts: ReturnType<typeof usageAmounts>[], unit?: number) {
  const total = amounts.reduce((a, x) => {
    a.billed += x.billed;
    a.missingBilled += x.missingBilled;
    a.matchedBilled += x.matchedBilled;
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
  return {
    balanceUnitCny: unit ?? null, revenueCny, knownCostCny, matchedRevenueCny, matchedProfitCny, matchedMargin,
    records: total.records, missingRecords: total.records - total.matched, complete,
    costCny: complete ? knownCostCny : null,
    profitCny: complete ? matchedProfitCny : null,
    margin: complete ? matchedMargin : null,
  };
}
