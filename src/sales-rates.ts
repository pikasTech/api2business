import type { AppConfig } from "./config";
import { reviewedRates } from "./wallet-review";

export type RateEvent = Record<string, unknown> & {account_id: string | number; at: string | Date};

// Contract estimates replace the entire interval, including gaps. They
// have no wallet association and do not inherit wallet tariff adjustments.
export function salesRates(history: RateEvent[], config: AppConfig, start: string): RateEvent[] {
  const prices = config.ranking.accountCostCnyPerApiUsd ?? {};
  const rates = history.filter(row => !Object.hasOwn(prices, String(row.account_id)));
  for (const [account_id, rate_cny] of Object.entries(prices)) {
    rates.push({account_id, at: start, rate_cny, wallet_rate_cny: null});
  }
  const rules = config.operations?.upstreamManagement?.quotaMonitor?.walletReviews ?? [];
  return rules.length ? reviewedRates(rates, rules) : rates;
}
