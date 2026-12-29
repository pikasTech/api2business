import type { WalletUsage } from "./wallet-reconciliation";

type DailyUsage = {
  accountId: number; start: string; at: string; requests: number;
  rate: number | null; basis: number | null; upstreamCost: number | null;
};
type Band = { rate: number; requests: number; expected: number };
const round = (value: number) => Number(value.toFixed(12));

// Reuse the exact charges already read for the balance report. Never prorate a
// bucket that crosses midnight or an individual account's usage cutoff.
export function compareRateHistory(usage: WalletUsage, today: DailyUsage[]) {
  const accounts = new Map(today.map(k => [k.accountId, {
    k, from: Date.parse(k.start), to: Date.parse(k.at),
    bands: new Map<number, Band>(), requests: 0, basis: 0, expected: 0,
  }]));
  for (const [idx, curve] of usage.curves.entries()) {
    if (curve.issues.size) continue;
    for (let i = 1; i < curve.points.length; i++) {
      const charges = usage.charges.get(idx + ":" + i);
      if (!charges) continue;
      for (const c of charges) {
        const a = accounts.get(c.accountId);
        if (!a || c.rate === null || c.expected === null || c.basis === null) continue;
        if (curve.points[i-1].ms < a.from || curve.points[i].ms > a.to) continue;
        const rate = round(c.rate);
        const band = a.bands.get(rate) ?? { rate, requests: 0, expected: 0 };
        band.requests += c.requests;
        band.expected += c.expected;
        a.bands.set(rate, band);
        a.requests += c.requests;
        a.basis += c.basis;
        a.expected += c.expected;
      }
    }
  }
  return [...accounts.values()].flatMap(({ k, bands, requests, basis, expected }) => {
    if (!bands.size || (bands.size === 1 && k.rate !== null && bands.has(round(k.rate)))) return [];
    // The rolling report and independent daily read may straddle a late write.
    const complete = requests === k.requests && k.basis !== null && Number((basis - k.basis).toFixed(10)) === 0;
    return [{
      accountId: k.accountId, coveredRequests: requests, requests: k.requests,
      bands: [...bands.values()].map(b => ({...b, expected: round(b.expected)})),
      expected: complete ? round(expected) : null,
      costDifference: complete && k.upstreamCost !== null ? round(k.upstreamCost - expected) : null,
    }];
  });
}
