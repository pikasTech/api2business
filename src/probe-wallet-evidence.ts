type Row = Record<string, unknown>;

// Keep a round-level record even when the probe fails before an HTTP response.
// Persist neither admin error text nor monitor credentials.
export function probeWalletEvidence(result: Row) {
  const wallet = result.monitorBalance as Row | null;
  const checkFailed = typeof result.monitorBalanceError === "string";
  if (!wallet && !checkFailed) return null;
  const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    checkFailed,
    ...(wallet?.recoveredByReadback === true ? {recoveredByReadback:true} : {}),
    ...(Number.isSafeInteger(result.walletBlocked) ? {blocked:result.walletBlocked} : {}),
    beforeUsd: amount(wallet?.beforeUsd),
    balanceUsd: amount(wallet?.balanceUsd),
    targetBalanceUsd: amount(wallet?.targetBalanceUsd),
    replenished: wallet?.replenished === true,
    observedAt: typeof wallet?.observedAt === "string" && Number.isFinite(Date.parse(wallet.observedAt))
      ? new Date(wallet.observedAt).toISOString() : null,
  };
}
