import { cacheAdjustment, cacheMix, type CacheMix } from "./margin-cache-replay";
import type { AppConfig } from "./config";
import type { MarginPolicy } from "./upstream-margin-policy";
import type { UpstreamQuotaSample } from "./upstream-quota-monitor";
import { usageAmounts, usageMargin } from "./usage-margin";
import { internalUser, userExclusion } from "./usage-identity";
import { pricedUsage, usageAggregatesSql } from "./user-ranking-database";
import { salesRates, type RateEvent } from "./sales-rates";
import { normalizeUpstreamWallet } from "./upstream-valuation";

type Row = Record<string, unknown>;

// Count distinct requests independently in the two overlapping windows.
// Keep accounts with no traffic so an existing pause survives window expiry.
export const marginSql = `${pricedUsage(true,true,"margin")}, totals AS (
  SELECT l.account_id,l.user_id,w.recent,${usageAggregatesSql},
    COUNT(*) FILTER (WHERE l.unverified)::int AS unverified,
    SUM((l.cost_cny+COALESCE(l.review_delta,0))/NULLIF(l.rate_cny,0)) AS basis
  FROM priced l CROSS JOIN LATERAL (
    SELECT false AS recent UNION ALL SELECT true WHERE l.created_at >= $4::timestamptz
  ) w
  GROUP BY l.account_id,l.user_id,w.recent
), cache AS (
  SELECT account_id,user_id,group_id,model,SUM(cache_read_tokens*rate_multiplier) AS weighted_tokens,
    SUM(cache_read_cost*rate_multiplier) AS charged_units
  FROM priced WHERE cache_read_tokens>0 AND actual_cost>0 AND rate_multiplier>0
  GROUP BY account_id,user_id,group_id,model
), mixes AS (
  SELECT account_id,user_id,jsonb_agg(to_jsonb(cache)-'user_id'-'account_id') AS cache_mix
  FROM cache GROUP BY account_id,user_id
), sales AS MATERIALIZED (
  -- The planner can estimate one API key and rescan the entire 24h
  -- aggregation for every account. Compute the small sales result once.
  SELECT t.*,u.username,u.email,u.role,u.status,m.cache_mix
  FROM totals t JOIN users u ON u.id=t.user_id
  LEFT JOIN mixes m ON m.account_id=t.account_id AND m.user_id=t.user_id AND NOT t.recent
  WHERE u.deleted_at IS NULL AND LOWER(u.role)<>'admin'
    AND LOWER(u.email)<>'monitor-user@sub2api.platform-infra.local'
    AND LOWER(u.email) NOT LIKE 'api2business-probe-%@%'
)
SELECT s.*,a.id AS account_id,a.platform,a.schedulable,a.status AS account_status
FROM accounts a LEFT JOIN sales s ON s.account_id=a.id
WHERE a.deleted_at IS NULL AND LOWER(a.type)='apikey'
  AND NULLIF(a.credentials->>'base_url','') IS NOT NULL
ORDER BY a.id,s.user_id,s.recent`;

export function currentPrices(samples: UpstreamQuotaSample[], config: AppConfig) {
  const prices = new Map<number, {rate: number | null; source: string; wallet: string}>();
  for (const sample of samples) {
    for (const item of sample.accountCostInputs ?? []) {
      prices.set(item.accountId, {
        rate: item.source === "detected" ? item.costRateCnyPerApiUsd : null,
        source: item.source ?? "unknown", wallet: normalizeUpstreamWallet(sample.walletKey),
      });
    }
  }
  for (const [id,rate] of Object.entries(config.ranking.accountCostCnyPerApiUsd ?? {})) {
    prices.set(Number(id), {rate,source:"contract",wallet:""});
  }
  return prices;
}

type Prices = ReturnType<typeof currentPrices>;

export function marginRates(history: RateEvent[], config: AppConfig, start: string, prices: Prices) {
  return salesRates(history, config, start).map(row => {
    const current = prices.get(Number(row.account_id));
    if (current?.source === "contract" || (row.detected === true && current?.wallet && current.wallet === normalizeUpstreamWallet(row.wallet_key))) return row;
    // Keep estimated charges for warnings. An account-name fallback (including a
    // bootstrap rate) or a different wallet must never authorize a pause.
    return {...row,review:{...(row.review as Row),unverified:true}};
  });
}

export function marginWindow(policy: MarginPolicy, now: Date) {
  const ago = (hours: number) => new Date(now.getTime() - hours * 3600000).toISOString();
  return {start:ago(policy.windowHours), recentStart:ago(policy.recentHours), end:now.toISOString()};
}

// Preserve sub-cent losses and avoid floating-point noise at the inclusive boundary.
const money = (n: number) => Number(n.toFixed(10));
function totals(rows: Row[], unit?: number) {
  const sum = (field: string) => rows.reduce((n,r) => n + Number(r[field] ?? 0),0);
  const m = usageMargin(rows.map(usageAmounts),unit);
  const complete = m.complete && m.revenueCny !== null && m.knownCostCny !== null;
  const profitCny = complete ? money(m.revenueCny! - m.knownCostCny!) : null;
  return {requests:sum("requests"), records:m.records, revenueCny:m.revenueCny,
    knownCostCny:m.knownCostCny, profitCny, priceAdjustmentCny:m.priceAdjustmentCny,
    missingRecords:m.missingRecords, walletRateRecords:m.walletRateRecords, unverifiedRecords:sum("unverified"),
    reliable:complete && !m.walletRateRecords && !sum("unverified") && Number.isFinite(profitCny),
    basis:sum("basis")};
}

export function marginAccounts(rows: Row[], config: AppConfig, policy: MarginPolicy, prices: Prices) {
  const internal = internalUser(config), excluded = userExclusion(config);
  const groups = new Map<number,{active:boolean;schedulable:boolean;platform:string;all:Row[];recent:Row[]}>();
  for (const row of rows) {
    const id = Number(row.account_id);
    const group = groups.get(id) ?? {active:row.account_status==="active",schedulable:row.schedulable===true,
      platform:String(row.platform),all:[] as Row[],recent:[] as Row[]};
    groups.set(id,group);
    if (!row.user_id) continue;
    const user = {username:String(row.username ?? ""), email:String(row.email ?? ""),
      role:String(row.role ?? ""),status:String(row.status ?? "")};
    if (internal(user) || excluded(user)) continue;
    (row.recent ? group.recent : group.all).push(row);
  }
  return Array.from(groups, ([accountId,{active,schedulable,platform,all,recent}]) => {
    const total = totals(all,config.ranking.balanceUnitCny);
    const latest = totals(recent,config.ranking.balanceUnitCny);
    const current = prices.get(accountId);
    const rate = current?.rate ?? null;
    const alerts: string[] = [];
    if ((total.profitCny ?? 0) < 0) alerts.push("loss");
    if ((latest.profitCny ?? 0) < 0) alerts.push("recent-loss");
    const reliable = total.reliable && latest.reliable && rate !== null && Number.isFinite(rate)
      && (rate > 0 || current?.source === "contract");
    if (total.records && !reliable) alerts.push("uncertain-cost");
    const meetsThreshold = reliable && total.requests >= policy.minRequests &&
      total.profitCny! <= -policy.minLossCny && latest.profitCny! < 0;
    return {accountId, platform, active, schedulable, total, recent:latest, cacheMix:cacheMix(all),
      currentRateCnyPerApiUsd:rate, rateSource:current?.source ?? "unknown", reliable, alerts,
      meetsThreshold, candidate:active && schedulable && meetsThreshold};
  });
}

export type MarginAccount = ReturnType<typeof marginAccounts>[number];
export type FrozenLoss = {
  accountId:number; window:ReturnType<typeof marginWindow>; total:MarginAccount["total"];
  recent:MarginAccount["recent"]; state:"observed-paused"|"pending"|"paused"|"pause-failed";
  coverageWarnings?: unknown; cacheMix:CacheMix[]; unit?:number;
};

export function replayLoss(loss: FrozenLoss, account: MarginAccount, prices:Map<string,number> | null) {
  const {basis,revenueCny} = loss.total;
  const rate = account.currentRateCnyPerApiUsd;
  const projectedCostCny = rate === null || !(basis>0) ? null : basis * rate;
  const cacheAdjustmentCny = cacheAdjustment(loss.cacheMix, prices, loss.unit);
  const projectedRevenueCny = revenueCny === null || cacheAdjustmentCny === null ? null : revenueCny + cacheAdjustmentCny;
  const projectedProfitCny = projectedCostCny === null || projectedRevenueCny === null ? null : money(projectedRevenueCny - projectedCostCny);
  return {...loss,currentRateCnyPerApiUsd:rate, projectedCostCny, projectedProfitCny,
    projectedRevenueCny,cacheAdjustmentCny,
    breakEvenRateCnyPerApiUsd:basis>0 && projectedRevenueCny !== null ? projectedRevenueCny/basis : null,
    assessment:projectedProfitCny === null ? "unknown" : projectedProfitCny>0 ? "profitable" :
      projectedProfitCny===0 ? "break-even" : "loss"};
}
