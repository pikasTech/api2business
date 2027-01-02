// Recompute from the selected points, also after a 30→7 slice or a live update.
// Missing financial values must not silently become zero in the total.
export function usageWindow(points) {
  const sums = {}
  for (const field of [
    'records', 'missingRecords', 'priceAdjustmentCny', 'salesAdjustmentCny', 'revenueCny', 'costCny', 'profitCny',
    'resetRecords', 'resetUnits', 'resetCny', 'resetFallbackRecords',
    'detectedRecords', 'detectedRevenueCny', 'detectedCostCny', 'detectedProfitCny',
    'contractRecords', 'contractCostCny', 'fallbackRecords', 'fallbackCostCny',
    'walletRateRecords', 'walletRateCostCny', 'sameDayRecords', 'sameDayCostCny',
    'pooledRecords', 'estimatedCostCny', 'selfCostCny', 'selfRecords', 'selfMissingRecords',
    'probeCostCny', 'probeRecords', 'probeMissingRecords', 'probeWalletRateRecords',
    'probeKnownCostCny', 'probeEstimatedCostCny', 'probePriceAdjustmentCny',
    'iqTestCostCny', 'iqTestRecords', 'iqTestMissingRecords',
  ]) {
    sums[field] = points.every(p => Number.isFinite(p[field]))
      ? points.reduce((sum, p) => sum + p[field], 0) : null
  }
  return {
    startDate: points[0]?.date, endDate: points.at(-1)?.date, ...sums,
    margin: sums.revenueCny > 0 && sums.profitCny !== null ? sums.profitCny / sums.revenueCny : null,
  }
}
