import { matchedHistory } from "./wallet-history-evidence";
import { createHash } from "node:crypto";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { providerActualCostUsd, reconciliationBasisSql } from "./upstream-cost-sql";
import { normalizeUpstreamWallet } from "./upstream-valuation";

import { priceColumns, priceDeltaSql, priceFields, type WalletReview, type ExtraUsage } from "./wallet-review";

type Row = Record<string, unknown>;
type Point = { at: string; ms: number; balance: number; rates: Map<number, number | null> };
type Curve = { wallet: string; points: Point[]; accounts: Set<number>; issues: Set<string> };
type Ledger = { wallet: string; at: string; amountCny: number };
type Charge = { accountId: number; requests: number; basis: number | null; rate: number | null; expected: number | null; missing?: string; priceAdjustment?: number };
// Keep enough guard digits in detail exports for a week of intervals to be
// independently summed. Only round after adding raw charges to wallet totals.
const round = (x: number) => Number(x.toFixed(12));
// Preserve small real movements. Rounding each interval before accumulating
// can both erase a recharge and make the opening/closing identity drift.
const movement = (x: number) => round(x) || x;

function curvesFromSamples(rows: Row[], excluded: string[]) {
  const ignored = new Set(excluded.map(normalizeUpstreamWallet));
  const curves = new Map<string, Curve>();
  const names = new Map<unknown, string>();
  const owners = new Map<number, Curve>();
  // Ordered by observation time, then newest write first. Failed samples may
  // have a carried-forward numeric balance, but never start a new interval.
  for (const row of rows) {
    let wallet = names.get(row.wallet_key);
    if (wallet === undefined) {
      wallet = normalizeUpstreamWallet(row.wallet_key);
      names.set(row.wallet_key, wallet);
    }
    if (!wallet || ignored.has(wallet)) continue;
    let curve = curves.get(wallet);
    if (!curve) {
      curve = { wallet, points: [], accounts: new Set(), issues: new Set() };
      curves.set(wallet, curve);
    }
    const inputs = Array.isArray(row.account_cost_inputs) ? row.account_cost_inputs : [];
    const rates = new Map<number, number | null>();
    for (const input of inputs) {
      const id = Number(input?.accountId);
      if (!Number.isSafeInteger(id) || id < 1) {
        curve.issues.add("账号标识缺失");
        continue;
      }
      const owner = owners.get(id);
      if (owner && owner !== curve) {
        owner.issues.add("账号跨钱包变更");
        curve.issues.add("账号跨钱包变更");
      }
      owners.set(id, curve);
      curve.accounts.add(id);
      const rate = Number(input.costRateCnyPerApiUsd) / Number(row.cny_per_usd);
      rates.set(id, input.source === "detected" && Number.isFinite(rate) && rate > 0 ? rate : null);
    }
    if (row.probe_ok !== true || row.remaining_usd == null || !Number.isFinite(Number(row.remaining_usd))) continue;
    const date = row.at instanceof Date ? row.at : new Date(String(row.at));
    const ms = date.getTime();
    const previous = curve.points.at(-1);
    if (ms === previous?.ms) {
      if (previous.balance !== Number(row.remaining_usd)) curve.issues.add("同一时间余额冲突");
      continue;
    }
    if (!rates.size || !rates.has(Number(row.account_id))) curve.issues.add("采样账号不全");
    curve.points.push({ at: date.toISOString(), ms, balance: Number(row.remaining_usd), rates });
  }
  return [...curves.values()];
}

// One bounded broker read. Each wallet sends its sorted timestamps once.
// width_bucket assigns [first, next) without rounding usage into wall-clock buckets.
async function readCharges(curves: Curve[], reads: Pick<Sub2ApiReadClient, "query">, rules: Map<number,WalletReview>) {
  const windows = [], accounts = [];
  for (const [idx, curve] of curves.entries()) {
    if (curve.points.length < 2 || !curve.accounts.size) continue;
    windows.push({ idx, ticks: curve.points.map(p => p.at) });
    for (const account_id of curve.accounts) accounts.push({ idx, account_id, ...priceFields(rules.get(account_id)) });
  }
  const charges = new Map<string, Charge[]>();
  if (!windows.length) return charges;
  // Keep the small membership list separate. A lateral aggregate bounds
  // each (account_id, created_at) scan without duplicating long tick arrays.
  const parameters = [JSON.stringify(windows), JSON.stringify(accounts)];
  const result = await reads.query<Row>({
    key: "wallet-reconciliation:" + createHash("sha256").update(parameters[0]).update(parameters[1]).digest("hex"),
    kind: "wallet-reconciliation", priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT w.idx, k.account_id, charges.*
      FROM jsonb_to_recordset($1::text::jsonb) AS w(idx integer, ticks timestamptz[])
      JOIN jsonb_to_recordset($2::text::jsonb) AS k(idx integer, account_id bigint${rules.size ? priceColumns : ""}) USING (idx)
      CROSS JOIN LATERAL (
        SELECT width_bucket(u.created_at, w.ticks) AS bucket,
          COUNT(*)::int AS requests, ${reconciliationBasisSql}${rules.size ? priceDeltaSql : ""}
        FROM usage_logs u
        WHERE u.account_id = k.account_id
          AND u.created_at >= w.ticks[1] AND u.created_at < w.ticks[cardinality(w.ticks)]
        GROUP BY 1
      ) charges`,
    parameters,
  });
  for (const row of result.rows) {
    const idx = Number(row.idx), bucket = Number(row.bucket), accountId = Number(row.account_id);
    const rate = curves[idx].points[bucket].rates.get(accountId) ?? null;
    const basis = row.invalid || row.basis == null ? null : Number(row.basis);
    const original = basis === null ? null : providerActualCostUsd(basis, rate);
    const adjustment = original !== null && row.price_delta != null ? Number(row.price_delta) * rate! : 0;
    const expected = original === null ? null : original + adjustment;
    const key = idx + ":" + bucket;
    const list = charges.get(key) ?? [];
    const missing = expected !== null ? undefined
      : row.invalid || row.basis == null ? "本地费用或售卖倍率缺失" : "采样未取得探测倍率";
    list.push({ accountId, requests: Number(row.requests), basis, rate, expected, missing, ...(adjustment ? {priceAdjustment:adjustment} : {}) });
    charges.set(key, list);
  }
  return charges;
}

export async function readWalletUsage(rows: Row[], excluded: string[], reads: Pick<Sub2ApiReadClient, "query">, reviews: WalletReview[] = []) {
  const curves = curvesFromSamples(rows, excluded);
  const rules = new Map<number,WalletReview>();
  for (const curve of curves) {
    if (curve.issues.size) continue;
    for (const rule of reviews) {
      if (rule.wallet === curve.wallet && curve.accounts.has(rule.accountId)) rules.set(rule.accountId,rule);
    }
  }
  return { curves, rules, charges: await readCharges(curves, reads, rules) };
}

export type WalletUsage = Awaited<ReturnType<typeof readWalletUsage>>;

export function summarizeWallets({curves, charges, rules}: WalletUsage, ledger: Ledger[], details: boolean) {
  return curves.map(({ wallet, points, accounts, issues: sampleIssues }, idx) => {
    const issues = new Set(sampleIssues);
    const first = points[0], last = points.at(-1);
    if (points.length < 2) issues.add("有效余额不足两次");
    const ledgerEntries = ledger.filter(e => e.wallet === wallet && first && last
      && Date.parse(e.at) >= first.ms && Date.parse(e.at) < last.ms);
    let debit = 0, rechargeUsd = 0, expected = 0, requests = 0, idleDebit = 0, maxGapMs = 0, rechargeExpected = 0;
    const comparable = issues.size === 0;
    let pricedIntervals = 0, pricedDebit = 0, excludedRequests = 0;
    let rechargeComplete = true;
    const idleDrops = [];
    const missingReasons = new Set<string>();
    const recharges = [];
    const candidates = new Map<string, ExtraUsage & {accountId:number}>();
    for (const id of accounts) {
      for (const e of rules.get(id)?.extras ?? []) candidates.set(e.at,{...e,accountId:id});
    }
    const extras: (ExtraUsage & {accountId:number})[] = [];
    const adjustments = new Map<number,number>();
    let originalExpected = 0, originalRecharge = 0, extraUsage = 0;
    const intervals = [];
    const missing = new Set<number>();
    for (let i = 1; i < points.length; i++) {
      const a = points[i-1], b = points[i];
      maxGapMs = Math.max(maxGapMs, b.ms - a.ms);
      const change = b.balance - a.balance;
      const usage = charges.get(idx + ":" + i) ?? [];
      let cost = 0, count = 0, delta = 0, complete = true;
      for (const charge of usage) {
        count += charge.requests;
        delta += charge.priceAdjustment ?? 0;
        if (charge.expected === null) {
          missing.add(charge.accountId);
          if (charge.missing) missingReasons.add(charge.missing);
          complete = false;
        } else cost += charge.expected;
      }
      requests += count;
      const rawCost = cost - delta;
      const event = candidates.get(b.at);
      const matched = complete && change < 0 && event && event.from === a.at
        && b.rates.has(event.accountId) && event.requests === count && movement(-change) === event.debit
        ? event : null;
      if (matched) {
        extras.push(matched);
        extraUsage += matched.amountUsd;
        cost += matched.amountUsd;
      }
      if (complete) {
        originalExpected += rawCost;
        // A net rise hides the debit. Compare like for like by keeping both
        // sides of that interval outside the residual; retain its cost below.
        if (change > 0) originalRecharge += rawCost;
        else {
          expected += cost;
          for (const c of usage) {
            if (c.priceAdjustment) adjustments.set(c.accountId,(adjustments.get(c.accountId) ?? 0) + c.priceAdjustment);
          }
        }
        pricedIntervals++;
        pricedDebit += Math.max(-change, 0);
      } else excludedRequests += count;
      if (change > 0) {
        rechargeUsd += change;
        recharges.push({ from: a.at, at: b.at, amountUsd: movement(change), requests: count,
          expected: comparable && complete ? round(cost) : null,
          ...(delta && comparable && complete ? {rawExpected:round(rawCost)} : {}) });
        if (complete) rechargeExpected += cost;
        else rechargeComplete = false;
      } else {
        debit -= change;
        if (!count && change < 0) {
          idleDebit -= change;
          idleDrops.push({ from: a.at, at: b.at, amountUsd: movement(-change),
            sampleAccountIds: [...b.rates.keys()].sort((a,b) => a-b) });
        }
      }
      const difference = complete && change <= 0 ? round(-change - cost) : null;
      if (details ? change || count : comparable && difference !== null && difference > 0) intervals.push({
        from: a.at, at: b.at, opening: a.balance, closing: b.balance, change: movement(change),
        requests: count, expected: complete ? round(cost) : null,
        difference, usage,
        ...(complete && (delta || matched) ? {
          rawExpected:round(rawCost), rawDifference:change > 0 ? null : round(-change - rawCost),
          priceAdjustment:round(delta), extraUsage:matched?.amountUsd ?? 0,
        } : {}),
      });
    }
    const history = comparable ? matchedHistory(points, [...accounts].flatMap(accountId =>
      (rules.get(accountId)?.history ?? []).map(h=>({...h,accountId}))), i=>charges.get(idx+":"+i)) : [];
    const historyAdjustment = history.reduce((n,h)=>n+h.amountUsd,0);
    expected += historyAdjustment;
    const unpriced = missing.size ? {
      intervals: points.length - 1 - pricedIntervals, requests: excludedRequests,
      debit: movement(debit - pricedDebit), reasons: [...missingReasons],
    } : null;
    const partial = comparable && missing.size && pricedIntervals ? {
      pricedIntervals, totalIntervals: points.length - 1, expected: round(expected),
      debit: movement(pricedDebit), difference: round(pricedDebit - expected),
    } : null;
    if (missing.size) issues.add("用量或探测倍率缺失");
    const valid = !issues.size;
    const prices = [...adjustments].map(([accountId,value]) => {
      const price = rules.get(accountId)!.price!;
      const kind = "above" in price ? "longInput" : "unbilled" in price ? "unbilled" : "token";
      return {accountId,kind,amountUsd:round(value)};
    });
    const review = comparable && pricedIntervals ? {
      rawExpected:round(originalExpected),rawDifference:round(pricedDebit-originalExpected),
      rechargeExcluded:round(originalRecharge),prices,extraUsage:round(extraUsage),extras,history,historyAdjustment:round(historyAdjustment),
      priceAdjustment:round([...adjustments.values()].reduce((a,b)=>a+b,0)),
    } : null;
    return {
      wallet, review, accountIds: [...accounts].sort((a,b) => a-b), issues: [...issues], missingAccountIds: [...missing],
      firstAt: first?.at ?? null, lastAt: last?.at ?? null, samples: points.length,
      opening: first?.balance ?? null, closing: last?.balance ?? null,
      maxGapMinutes: Math.ceil(maxGapMs / 60000), requests, recharges,
      rechargeCount: recharges.length, rechargeUsd: movement(rechargeUsd),
      ledgerEntries, partial, unpriced,
      idleIntervals: comparable ? idleDrops.length : null,
      idleDrops: !comparable ? [] : details ? idleDrops : idleDrops.sort((a,b) => b.amountUsd - a.amountUsd).slice(0,5),
      expected: valid ? round(expected) : null, rechargeExpected: comparable && rechargeComplete ? round(rechargeExpected) : null,
      debit: points.length >= 2 ? movement(debit) : null, idleDebit: comparable ? movement(idleDebit) : null,
      difference: valid ? round(debit - expected) : null,
      intervals: details ? intervals : intervals
        .sort((a,b) => Number(b.difference) - Number(a.difference)).slice(0, 5),
    };
  }).sort((a,b) => (b.difference ?? b.partial?.difference ?? -Infinity)
    - (a.difference ?? a.partial?.difference ?? -Infinity) || a.wallet.localeCompare(b.wallet));
}

export function walletTotals(wallets:ReturnType<typeof summarizeWallets>) {
  const full = wallets.filter(w=>w.difference !== null);
  const partial = wallets.filter(w=>w.partial !== null);
  const credits = wallets.flatMap(w=>w.recharges);
  const positive = (values:number[]) => values.length ? round(values.reduce((n,v)=>n+Math.max(0,v),0)) : null;
  return {
    comparable:full.length,
    rawPositive:positive(full.map(w=>w.review!.rawDifference)),
    positive:positive(full.map(w=>w.difference!)),
    partialPositive:positive(partial.map(w=>w.partial!.difference)),
    rechargeCount:credits.length,
    rechargeUsd:round(credits.reduce((n,c)=>n+c.amountUsd,0)),
    estimatedGross:credits.every(c=>c.expected !== null)
      ? round(credits.reduce((n,c)=>n+c.amountUsd+c.expected!,0)) : null,
  };
}
