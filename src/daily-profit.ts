type Row = Record<string, unknown>;

function requiredAmount(value:unknown, field:string):number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw Error("日报缺少有效金额 "+field);
  return value;
}

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function decimal(value: number): number {
  return Math.round(value * 100_000_000) / 100_000_000;
}

export interface DailyProfitLedgerInput {
  manualIncomeCny: number;
  manualExpenseCny: number;
  yamlIncomeCny: number;
  yamlCostCny: number;
  procurementRefundCny: number;
  procurement?: ReturnType<typeof import("./daily-wallet-costs").dailyWalletCosts>;
  upstreamRechargeCny: number;
  upstreamCapitalCny?: number;
  upstreamBalanceCnyPerApiUsd?: number;
  upstreamCapitalCoverage?: {
    rechargeWalletCount: number;
    capitalizedWalletCount: number;
    missingWallets: string[];
  };
  deferredCostRateCnyPerApiUsd: number;
  samplingError?: string;
  warnings?: string[];
}

export function buildDailyProfitReport(facts: Row, ledger: DailyProfitLedgerInput): Row {
  for (const key of ["manualIncomeCny","manualExpenseCny","yamlIncomeCny","yamlCostCny",
    "procurementRefundCny","upstreamRechargeCny","deferredCostRateCnyPerApiUsd"] as const) {
    requiredAmount(ledger[key],key);
  }
  const alipay = facts.alipay as Row | undefined;
  const wechat = facts.wechat as Row | undefined;
  const imports = facts.accountImportCosts as Row | undefined;
  const liability = facts.liability as Row | undefined;
  const alipayRevenueCny = money(requiredAmount(alipay?.revenueCny,"alipay.revenueCny"));
  const accountImportCny = money(requiredAmount(imports?.totalCostCny,"accountImportCosts.totalCostCny"));
  const wechatCny = typeof wechat?.revenueCny==="number" && Number.isFinite(wechat.revenueCny) ? money(wechat.revenueCny) : null;
  const totalRevenueCny = wechatCny===null ? null : money(alipayRevenueCny + wechatCny + ledger.manualIncomeCny + ledger.yamlIncomeCny);
  const errors = [ledger.samplingError, wechatCny===null ? "微信实收金额未知，请核对手工入账和余额折算价" : null].filter(Boolean);
  const grossDirectCostCny = money(accountImportCny + ledger.upstreamRechargeCny
    + ledger.manualExpenseCny + ledger.yamlCostCny);
  const cashDirectCostCny = money(grossDirectCostCny - ledger.procurementRefundCny);
  const upstreamCapitalCny = requiredAmount(ledger.upstreamCapitalCny ?? 0,"upstreamCapitalCny");
  const upstreamBalanceCnyPerApiUsd = requiredAmount(ledger.upstreamBalanceCnyPerApiUsd ?? 1,"upstreamBalanceCnyPerApiUsd");
  const consumedUpstreamCny = money(Math.max(0, ledger.upstreamRechargeCny - upstreamCapitalCny));
  const totalDirectCostCny = money(accountImportCny + consumedUpstreamCny
    + ledger.manualExpenseCny + ledger.yamlCostCny - ledger.procurementRefundCny);
  const cashGrossProfitCny = totalRevenueCny===null || ledger.samplingError ? null : money(totalRevenueCny - cashDirectCostCny);
  const operatingGrossProfitCny = totalRevenueCny===null || ledger.samplingError ? null : money(totalRevenueCny - totalDirectCostCny);
  const redeemableChangeUsd = decimal(requiredAmount(liability?.redeemableChangeUsd,"liability.redeemableChangeUsd"));
  const deferredCostChangeCny = decimal(redeemableChangeUsd * ledger.deferredCostRateCnyPerApiUsd);
  const adjustedProfitCny = operatingGrossProfitCny===null ? null : money(operatingGrossProfitCny - deferredCostChangeCny);
  return {
    ok: !errors.length,
    ...(errors.length ? {error:errors.join("，")} : {}),
    mode: "daily-profit",
    selector: facts.selector,
    window: facts.window,
    dayComplete: facts.dayComplete,
    asOf: facts.asOf,
    revenue: {
      alipayCny: alipayRevenueCny,
      wechatCny,
      manualCny: money(ledger.manualIncomeCny),
      yamlCny: money(ledger.yamlIncomeCny),
      totalCny: totalRevenueCny,
    },
    wechat,
    directCosts: {
      accountImportCny,
      upstreamRechargeCny: money(ledger.upstreamRechargeCny),
      upstreamCapitalCny: money(upstreamCapitalCny),
      upstreamConsumedCny: consumedUpstreamCny,
      manualExpenseCny: money(ledger.manualExpenseCny),
      yamlCostCny: money(ledger.yamlCostCny),
      procurementRefundCny: money(ledger.procurementRefundCny),
      grossCny: grossDirectCostCny,
      totalCny: totalDirectCostCny,
    },
    procurement: ledger.procurement,
    cashGrossProfitCny,
    operatingGrossProfitCny,
    capitalAdjusted: {
      upstreamBalanceCnyPerApiUsd,
      upstreamCapitalCny: money(upstreamCapitalCny),
      coverage: ledger.upstreamCapitalCoverage ?? {
        rechargeWalletCount: 0,
        capitalizedWalletCount: 0,
        missingWallets: [],
      },
      treatment: ledger.procurement ? "wallet_capital_change" : "remaining_upstream_balance_is_capital",
    },
    deferredCost: {
      openingRedeemableBalanceUsd: requiredAmount((liability?.opening as Row | undefined)?.redeemableBalanceUsd,"liability.opening.redeemableBalanceUsd"),
      closingRedeemableBalanceUsd: requiredAmount((liability?.closing as Row | undefined)?.redeemableBalanceUsd,"liability.closing.redeemableBalanceUsd"),
      redeemableChangeUsd,
      costRateCnyPerApiUsd: ledger.deferredCostRateCnyPerApiUsd,
      changeCny: deferredCostChangeCny,
      treatment: deferredCostChangeCny < 0 ? "release" : deferredCostChangeCny > 0 ? "accrual" : "unchanged",
    },
    adjustedProfitCny,
    replay: facts.replay,
    databaseQueries: facts.databaseQueries,
    queueDurationMs: facts.queueDurationMs,
    queryDurationMs: facts.queryDurationMs,
    warnings: [...(ledger.warnings ?? []),
      ...(wechat?.estimatedAdjustments ? [`微信充值含 ${wechat.estimatedAdjustments} 笔估算`] : []),
      ...errors],
    valuesPrinted: false,
  };
}
