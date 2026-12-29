import { normalizeUpstreamWallet } from "./upstream-valuation";

export type ExtraUsage = {
  from: string; at: string; requests: number; debit: number;
  input: number; output: number; cache: number; amountUsd: number;
};
export type WalletReview = {
  wallet: string; accountId: number; since: string; models: string[];
  price: {input: number; output: number; cacheRead: number}
    | {above: number; inputMultiplier: number; outputMultiplier: number};
  extras: ExtraUsage[];
};

const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const count = (n: unknown) => finite(n) && Number.isSafeInteger(n);
function instant(s: string) {
  return typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
}

export function parseWalletReviews(input: unknown): WalletReview[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw Error("walletReviews must be an array");
  const ids = new Set<number>(), events = new Set<string>();
  return input.map((r: WalletReview) => {
    const url = typeof r?.wallet === "string" ? URL.parse(r.wallet) : null;
    const p = r?.price;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || /\s/.test(r.wallet) || !count(r.accountId) || !r.accountId || ids.has(r.accountId)
      || !instant(r.since) || !Array.isArray(r.models) || !r.models.length
      || r.models.some(m => typeof m !== "string" || !m.trim() || m !== m.trim())
      || !p || typeof p !== "object" || Object.keys(p).length !== 3
      || ("above" in p ? !count(p.above) || !p.above || !finite(p.inputMultiplier) || !finite(p.outputMultiplier)
        : !finite(p.input) || !finite(p.output) || !finite(p.cacheRead))
      || !Array.isArray(r.extras)) throw Error("invalid or duplicate wallet review");
    ids.add(r.accountId);
    const wallet = normalizeUpstreamWallet(r.wallet);
    for (const e of r.extras) {
      const key = wallet + "|" + e?.at;
      if (!instant(e?.from) || !instant(e.at) || e.from >= e.at || e.from < r.since
        || ![e.requests,e.input,e.output,e.cache].every(count) || !finite(e.debit) || !e.debit
        || !finite(e.amountUsd) || !e.amountUsd || e.amountUsd > e.debit || events.has(key))
        throw Error("invalid or duplicate extra usage interval");
      events.add(key);
    }
    return {wallet,accountId:r.accountId,since:r.since,models:r.models,price:p,extras:r.extras};
  });
}

// Bind prices as data on each account, never interpolate model names or numbers into SQL.
export function priceFields(rule?: WalletReview) {
  if (!rule) return {};
  const p = rule.price;
  return {models:rule.models, since:rule.since, ...("above" in p
    ? {above:p.above, pin:p.inputMultiplier, pout:p.outputMultiplier}
    : {pin:p.input, pout:p.output, pread:p.cacheRead})};
}

export const priceColumns = ", models text[], since timestamptz, above bigint, pin numeric, pout numeric, pread numeric";
// Reprice only the selected requests. Keep the original basis for coverage checks.
// A token tariff without a cache-write price cannot explain a cache-write request.
export const requestPriceDeltaSql = `CASE WHEN k.models IS NOT NULL AND u.created_at >= k.since AND u.model = ANY(k.models)
    THEN CASE
      WHEN k.above IS NULL AND u.cache_creation_tokens = 0 THEN
        (u.input_tokens*k.pin + u.output_tokens*k.pout + u.cache_read_tokens*k.pread)/1000000
          - u.actual_cost/NULLIF(u.rate_multiplier,0)
      WHEN u.input_tokens::bigint + u.cache_read_tokens + u.cache_creation_tokens > k.above
        THEN (u.total_cost - u.output_cost)*(k.pin-1) + u.output_cost*(k.pout-1)
    END
  END`;
export const priceDeltaSql = `, SUM(${requestPriceDeltaSql}) AS price_delta`;

// A tariff follows only the account and wallet observed at the time.
// Contract overrides and wallet-only estimates have no measured account rate.
export function reviewedRates<T extends Record<string,unknown>>(rates:T[],rules:WalletReview[]) {
  const index = new Map(rules.map(r=>[r.accountId,r]));
  return rates.map(rate=>{
    const rule = index.get(Number(rate.account_id));
    if (!rule || !(Number(rate.rate_cny)>0) || normalizeUpstreamWallet(rate.wallet_key)!==rule.wallet) return rate;
    return {...rate,review:priceFields(rule)};
  });
}
