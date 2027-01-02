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

// Each read resolves its own opening prices. Stop an older interval at the
// boundary unless the newer read itself carries a price there. Apply contracts
// across the combined result, outside this function.
export function joinRateSegments(older: RateEvent[], newer: RateEvent[], boundary: string): RateEvent[] {
  const edge = Date.parse(boundary);
  const uncovered = new Set(older.map(row => String(row.account_id)));
  for (const row of newer) {
    if (new Date(row.at).getTime() === edge) uncovered.delete(String(row.account_id));
  }
  const ends = [...uncovered].map(account_id => ({account_id,at:boundary,rate_cny:null,wallet_rate_cny:null}));
  return [...older,...ends,...newer];
}
