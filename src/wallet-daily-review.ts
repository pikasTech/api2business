import type { summarizeWallets } from "./wallet-reconciliation";
import type { compareRateHistory } from "./wallet-rate-history";
import { compareRepeatedUsage, type compareDailyUsage } from "./wallet-usage-comparison";

const round = (n:number) => Number(n.toFixed(12));

export function reviewDaily(wallets: ReturnType<typeof summarizeWallets>,
  keys: Awaited<ReturnType<typeof compareDailyUsage>>, history: ReturnType<typeof compareRateHistory>) {
  const rates = new Map(history.map(h=>[h.accountId,h.expected]));
  const extras = wallets.flatMap(w => w.review?.extras ?? []);
  // A shared report can already include the second account’s requests.
  const joint = new Set(compareRepeatedUsage(wallets,keys).flatMap(g=>g.accountIds));
  const reviewed = keys.map(k => {
    // Complete historical bands already include the price delta at each band's rate.
    const historical = rates.get(k.accountId);
    const base = historical ?? (k.expected === null ? null : k.expected + (k.priceAdjustment ?? 0));
    const events = extras.filter(e => e.accountId === k.accountId && Date.parse(e.from) >= Date.parse(k.start) && e.at <= k.at);
    const sum = (field:"input"|"output"|"cache"|"amountUsd") => events.reduce((n,e)=>n+e[field],0);
    const extraUsage = !joint.has(k.accountId) && k.reportedToday && events.length && k.requestDifference === events.length
      && k.inputDifference === sum("input") && k.outputDifference === sum("output")
      && k.tokenDifference === sum("input")+sum("output")+sum("cache") ? sum("amountUsd") : 0;
    const expected = base === null ? null : round(base + extraUsage);
    const costDifference = expected === null || k.upstreamCost === null ? null : round(k.upstreamCost - expected);
    return {...k,rawExpected:k.expected,rawCostDifference:k.costDifference,
      historical:historical != null,extraUsage,expected,costDifference};
  });
  const repeatedToday = compareRepeatedUsage(wallets,reviewed);
  const today = reviewed.map(k => joint.has(k.accountId) ? {...k,joint:true,costDifference:null} : k);
  const counted = [...today.filter(k=>!joint.has(k.accountId)),...repeatedToday];
  const known = counted.flatMap(k => k.costDifference === null ? [] : [k.costDifference]);
  const dailyTotals = {comparisons:counted.length, unknown:counted.length-known.length,
    positive:known.length ? round(known.reduce((n,v)=>n+Math.max(v,0),0)) : null,
    net:known.length ? round(known.reduce((n,v)=>n+v,0)) : null};
  return {today,repeatedToday,dailyTotals};
}
