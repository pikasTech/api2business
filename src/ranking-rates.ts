import { DateTime } from "luxon";
import type { AppConfig } from "./config";
import { salesRates, type RateEvent } from "./sales-rates";
import { normalizeUpstreamWallet } from "./upstream-valuation";

// Only the usage report may estimate the gap before the first observation.
// Never put an estimate into rate_cny or the upstream scheduling feed.
export function rankingRates(history: RateEvent[], config: AppConfig, start: string): RateEvent[] {
  const rates = salesRates(history, config, start);
  const accounts = new Map<string, RateEvent[]>();
  const contracts = config.ranking.accountCostCnyPerApiUsd ?? {};
  const result: RateEvent[] = [];
  for (const row of rates) {
    const id = String(row.account_id);
    if (Object.hasOwn(contracts, id)) {
      result.push({...row, cost_source:"contract"});
      continue;
    }
    const detected = row.detected === true && !!normalizeUpstreamWallet(row.wallet_key);
    result.push(detected ? {...row, cost_source:"detected"} : row);
    if (!accounts.has(id)) accounts.set(id, []);
    accounts.get(id)!.push(row);
  }
  const time = (r:RateEvent) => new Date(r.at).getTime();
  const since = Date.parse(start);
  for (const events of accounts.values()) {
    const first = events.reduce((a,b) => time(a) <= time(b) ? a : b);
    const wallet = normalizeUpstreamWallet(first.wallet_key);
    if (time(first) <= since || !wallet || first.detected !== true || !(Number(first.rate_cny)>0)) continue;
    const day = DateTime.fromMillis(time(first), {zone:config.ranking.timezone}).startOf("day");
    if (day.toMillis() < since || day.toMillis() === time(first)) continue;
    const end = day.plus({days:1}).toMillis();
    if (events.some(e => time(e)<end && (e.detected !== true || e.rate_cny !== first.rate_cny
      || normalizeUpstreamWallet(e.wallet_key)!==wallet))) continue;
    result.push({account_id:first.account_id, at:day.toUTC().toISO()!, day_rate:first.rate_cny,
      rate_cny:null, wallet_rate_cny:null, review:first.review});
  }
  return result;
}
