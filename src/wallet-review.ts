import type { HistoryEvidence } from "./wallet-history-evidence";
import { normalizeUpstreamWallet } from "./upstream-valuation";

export type ExtraUsage = {
  from: string; at: string; requests: number; debit: number;
  input: number; output: number; cache: number; amountUsd: number;
};
export type WalletReview = {
  wallet: string; accountId: number; since?: string; until?: string; models?: string[]; history?: HistoryEvidence[];
  price?: {unbilled:true} | {input: number; output: number; cacheRead: number}
    | {above: number; through?: number; inputMultiplier: number; outputMultiplier: number};
  extras: ExtraUsage[];
};

const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const count = (n: unknown) => finite(n) && Number.isSafeInteger(n);
function instant(s: string) {
  return typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
}

function validateTariff({price, since, until, models, history}: WalletReview) {
  if (price === undefined) {
    if (!history?.length || models !== undefined || since !== undefined || until !== undefined)
      throw Error("missing price or history");
    return;
  }
  if (!since || !instant(since) || (until !== undefined && (!instant(until) || until <= since))
    || !Array.isArray(models) || !models.length
    || models.some(m => typeof m !== "string" || !m.trim() || m !== m.trim())
    || !price || typeof price !== "object")
    throw Error("invalid wallet tariff");
  if ("unbilled" in price) {
    if (price.unbilled !== true || Object.keys(price).length !== 1 || !until)
      throw Error("unbilled corrections require a bounded window");
    return;
  }
  if (Object.keys(price).length !== ("above" in price && "through" in price ? 4 : 3))
    throw Error("invalid wallet tariff fields");
  const valid = "above" in price
    ? count(price.above) && price.above > 0
      && (price.through === undefined || (count(price.through) && price.through > price.above))
      && finite(price.inputMultiplier) && finite(price.outputMultiplier)
    : finite(price.input) && finite(price.output) && finite(price.cacheRead);
  if (!valid) throw Error("invalid wallet price");
}

export function parseWalletReviews(input: unknown): WalletReview[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw Error("walletReviews must be an array");
  const ids = new Set<number>();
  const events = new Map<string,{from:string;at:string}[]>();
  function register(wallet:string, e:{from:string;at:string}) {
    const list=events.get(wallet) ?? [];
    if (list.some(x=>x.from<e.at && e.from<x.at)) throw Error("overlapping wallet evidence");
    list.push(e);
    events.set(wallet,list);
  }
  return input.map((r: WalletReview) => {
    const url = typeof r?.wallet === "string" ? URL.parse(r.wallet) : null;
    const p = r?.price;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || /\s/.test(r.wallet) || !count(r.accountId) || !r.accountId || ids.has(r.accountId)
      || !Array.isArray(r.extras) || (r.history!==undefined && !Array.isArray(r.history))) throw Error("invalid or duplicate wallet review");
    validateTariff(r);
    ids.add(r.accountId);
    const wallet = normalizeUpstreamWallet(r.wallet);
    for (const e of r.extras) {
      if (!instant(e?.from) || !instant(e.at) || e.from >= e.at || (r.since!==undefined && e.from < r.since)
        || ![e.requests,e.input,e.output,e.cache].every(count) || !finite(e.debit) || !e.debit
        || !finite(e.amountUsd) || !e.amountUsd || e.amountUsd > e.debit)
        throw Error("invalid or duplicate extra usage interval");
      register(wallet,e);
    }
    for (const h of r.history ?? []) {
      if (!instant(h?.from) || !instant(h.at) || h.from>=h.at || !instant(h.accountCreatedAt)
        || !count(h.requests) || !finite(h.debit) || !h.debit || !finite(h.expected)
        || !Number.isSafeInteger(h.requestDifference) || !Number.isSafeInteger(h.tokenDifference)
        || ((h.inputDifference !== undefined || h.outputDifference !== undefined)
          && ![h.inputDifference,h.outputDifference].every(Number.isSafeInteger))
        || !Number.isFinite(h.amountUsd) || !h.amountUsd || !h.tokenDifference
        || Math.sign(h.amountUsd)!==Math.sign(h.tokenDifference)
        || (h.requestDifference === 0
          ? h.from<h.accountCreatedAt || !h.requests || h.inputDifference===undefined || h.outputDifference===undefined
          : Math.sign(h.requestDifference)!==Math.sign(h.tokenDifference))
        || h.amountUsd>h.debit || h.expected+h.amountUsd<0
        || (h.from<h.accountCreatedAt && (h.at>h.accountCreatedAt || h.amountUsd<0)))
        throw Error("invalid historical wallet evidence");
      register(wallet,h);
    }
    return {wallet,accountId:r.accountId,...(p ? {since:r.since,...(r.until ? {until:r.until} : {}),models:r.models,price:p} : {}),
      extras:r.extras,...(r.history ? {history:r.history} : {})};
  });
}

// Bind prices as data on each account, never interpolate model names or numbers into SQL.
export function priceFields(rule?: WalletReview) {
  if (!rule?.price) return {};
  const p = rule.price;
  return {models:rule.models, since:rule.since, expires:rule.until, ...("unbilled" in p ? {unbilled:true} : "above" in p
    ? {above:p.above, max_tokens:p.through, pin:p.inputMultiplier, pout:p.outputMultiplier}
    : {pin:p.input, pout:p.output, pread:p.cacheRead})};
}

export const priceColumns = ", models text[], since timestamptz, expires timestamptz, unbilled boolean, above bigint, max_tokens bigint, pin numeric, pout numeric, pread numeric";
// Reprice only the selected requests. Keep the original basis for coverage checks.
// A token tariff without a cache-write price cannot explain a cache-write request.
export const requestPriceDeltaSql = `CASE WHEN k.models IS NOT NULL AND u.created_at >= k.since
    AND (k.expires IS NULL OR u.created_at < k.expires) AND u.model = ANY(k.models)
    THEN CASE
      WHEN k.unbilled THEN CASE WHEN u.actual_cost=0 AND u.total_cost>0 THEN u.total_cost END
      WHEN k.above IS NULL AND u.cache_creation_tokens = 0 THEN
        (u.input_tokens*k.pin + u.output_tokens*k.pout + u.cache_read_tokens*k.pread)/1000000
          - u.actual_cost/NULLIF(u.rate_multiplier,0)
      WHEN u.input_tokens::bigint + u.cache_read_tokens + u.cache_creation_tokens > k.above
        AND (k.max_tokens IS NULL OR u.input_tokens::bigint + u.cache_read_tokens + u.cache_creation_tokens <= k.max_tokens)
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
    if (!rule?.price || !(Number(rate.rate_cny)>0) || normalizeUpstreamWallet(rate.wallet_key)!==rule.wallet) return rate;
    return {...rate,review:priceFields(rule)};
  });
}

// Both margin and probe reports value the same usage row u at its rate interval k.
// Keep adjustments separate so a caller can show the original and the delta.
export function requestCostsSql(review: boolean) {
  return `${review ? `CASE WHEN u.actual_cost>=0 AND u.rate_multiplier>0 THEN (${requestPriceDeltaSql})*k.rate_cny END` : "0::float8"} AS review_delta,
    CASE WHEN k.rate_cny=0 THEN 0
      WHEN u.actual_cost>=0 AND u.rate_multiplier>0
      AND COALESCE(k.rate_cny,u.rate_multiplier*k.wallet_rate_cny)>0
      THEN u.actual_cost / NULLIF(u.rate_multiplier,0)*COALESCE(k.rate_cny,u.rate_multiplier*k.wallet_rate_cny)
    END AS cost_cny`;
}
