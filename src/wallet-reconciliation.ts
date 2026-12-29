import { createHash } from "node:crypto";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { providerActualCostUsd } from "./upstream-cost-sql";
import { normalizeUpstreamWallet } from "./upstream-valuation";

type Row = Record<string, unknown>;
type Point = { at: string; balance: number; rates: Map<number, number | null> };
type Curve = { wallet: string; points: Point[]; accounts: Set<number>; issues: Set<string> };
type Ledger = { wallet: string; at: string; amountCny: number };
type Charge = { accountId: number; requests: number; rate: number | null; expected: number | null };
const round = (x: number) => Number(x.toFixed(8));

function curvesFromSamples(rows: Row[], excluded: string[]) {
  const ignored = new Set(excluded.map(normalizeUpstreamWallet));
  const curves = new Map<string, Curve>();
  const owners = new Map<number, Curve>();
  // Ordered by observation time, then newest write first. Failed samples may
  // have a carried-forward numeric balance, but never start a new interval.
  for (const row of rows) {
    const wallet = normalizeUpstreamWallet(row.wallet_key);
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
    const at = new Date(row.at as string | Date).toISOString();
    const previous = curve.points.at(-1);
    if (at === previous?.at) {
      if (previous.balance !== Number(row.remaining_usd)) curve.issues.add("同一时间余额冲突");
      continue;
    }
    if (!rates.size || !rates.has(Number(row.account_id))) curve.issues.add("采样账号不全");
    curve.points.push({ at, balance: Number(row.remaining_usd), rates });
  }
  return [...curves.values()];
}

// One bounded broker read. Each wallet sends its sorted timestamps once.
// width_bucket assigns [first, next) without rounding usage into wall-clock buckets.
async function readCharges(curves: Curve[], reads: Pick<Sub2ApiReadClient, "query">) {
  const windows = curves.flatMap(({ points, accounts }, idx) => points.length < 2 || !accounts.size
    ? [] : [{ idx, ids: [...accounts], ticks: points.map(p => p.at) }]);
  const charges = new Map<string, Charge[]>();
  if (!windows.length) return charges;
  const payload = JSON.stringify(windows);
  const from = windows.map(w => w.ticks[0]).sort()[0];
  const until = windows.map(w => w.ticks[w.ticks.length - 1]).sort().at(-1);
  const result = await reads.query<Row>({
    key: "wallet-reconciliation:" + createHash("sha256").update(payload).digest("hex"),
    kind: "wallet-reconciliation", priority: "manual", cacheMode: "bypass-cache",
    sql: `WITH windows AS MATERIALIZED (
      SELECT idx, unnest(ids) AS account_id, ticks
      FROM jsonb_to_recordset($1::text::jsonb) AS w(idx integer, ids bigint[], ticks timestamptz[])
    )
    SELECT w.idx, u.account_id, width_bucket(u.created_at, w.ticks) AS bucket,
      COUNT(*)::int AS requests,
      BOOL_OR(u.actual_cost IS NULL OR u.actual_cost < 0 OR u.rate_multiplier IS NULL OR u.rate_multiplier <= 0) AS invalid,
      SUM(u.actual_cost / NULLIF(u.rate_multiplier, 0)) AS basis
    FROM usage_logs u JOIN windows w ON u.account_id = w.account_id
    WHERE u.created_at >= $2::timestamptz AND u.created_at < $3::timestamptz
      AND u.created_at >= w.ticks[1] AND u.created_at < w.ticks[cardinality(w.ticks)]
    GROUP BY 1,2,3`,
    parameters: [payload, from, until],
  });
  for (const row of result.rows) {
    const idx = Number(row.idx), bucket = Number(row.bucket), accountId = Number(row.account_id);
    const rate = curves[idx].points[bucket].rates.get(accountId) ?? null;
    const expected = row.invalid || row.basis == null ? null : providerActualCostUsd(Number(row.basis), rate);
    const key = idx + ":" + bucket;
    const list = charges.get(key) ?? [];
    list.push({ accountId, requests: Number(row.requests), rate, expected });
    charges.set(key, list);
  }
  return charges;
}

export async function reconcileWallets(rows: Row[], excluded: string[], ledger: Ledger[],
  reads: Pick<Sub2ApiReadClient, "query">, details: boolean) {
  const curves = curvesFromSamples(rows, excluded);
  const charges = await readCharges(curves, reads);
  return curves.map(({ wallet, points, accounts, issues }, idx) => {
    const first = points[0], last = points.at(-1);
    if (points.length < 2) issues.add("有效余额不足两次");
    const ledgerEntries = ledger.filter(e => e.wallet === wallet && first && last
      && Date.parse(e.at) >= Date.parse(first.at) && Date.parse(e.at) < Date.parse(last.at));
    let debit = 0, expected = 0, requests = 0, idleDebit = 0, maxGapMs = 0, rechargeExpected = 0;
    let pricedIntervals = 0, pricedDebit = 0;
    const recharges = [];
    const intervals = [];
    const missing = new Set<number>();
    for (let i = 1; i < points.length; i++) {
      const a = points[i-1], b = points[i];
      maxGapMs = Math.max(maxGapMs, Date.parse(b.at) - Date.parse(a.at));
      const change = round(b.balance - a.balance);
      const usage = charges.get(idx + ":" + i) ?? [];
      let cost = 0, count = 0, complete = true;
      for (const charge of usage) {
        count += charge.requests;
        if (charge.expected === null) {
          missing.add(charge.accountId);
          complete = false;
        } else cost += charge.expected;
      }
      requests += count;
      if (complete) {
        expected += cost;
        pricedIntervals++;
        pricedDebit += Math.max(-change, 0);
      }
      if (change > 0) {
        recharges.push({ from: a.at, at: b.at, amountUsd: change });
        rechargeExpected += cost;
      } else {
        debit -= change;
        if (!count) idleDebit -= change;
      }
      if ((details && (change || count)) || (!details && change < 0)) intervals.push({
        from: a.at, at: b.at, opening: a.balance, closing: b.balance, change,
        requests: count, expected: complete ? round(cost) : null,
        difference: complete && change <= 0 ? round(-change - cost) : null, usage,
      });
    }
    const partial = !issues.size && missing.size && pricedIntervals ? {
      pricedIntervals, totalIntervals: points.length - 1, expected: round(expected),
      debit: round(pricedDebit), difference: round(pricedDebit - expected),
    } : null;
    if (missing.size) issues.add("用量或探测倍率缺失");
    const valid = !issues.size;
    return {
      wallet, accountIds: [...accounts].sort((a,b) => a-b), issues: [...issues], missingAccountIds: [...missing],
      firstAt: first?.at ?? null, lastAt: last?.at ?? null, samples: points.length,
      opening: first?.balance ?? null, closing: last?.balance ?? null,
      maxGapMinutes: Math.ceil(maxGapMs / 60000), requests, recharges,
      rechargeCount: recharges.length, rechargeUsd: round(recharges.reduce((sum, e) => sum + e.amountUsd, 0)),
      ledgerEntries, partial,
      expected: valid ? round(expected) : null, rechargeExpected: valid ? round(rechargeExpected) : null,
      debit: points.length >= 2 ? round(debit) : null, idleDebit: valid ? round(idleDebit) : null,
      difference: valid ? round(debit - expected) : null,
      intervals: details ? intervals : intervals.filter(i => i.difference !== null && i.difference > 0)
        .sort((a,b) => Number(b.difference) - Number(a.difference)).slice(0, 5),
    };
  }).sort((a,b) => (b.difference ?? b.partial?.difference ?? -Infinity)
    - (a.difference ?? a.partial?.difference ?? -Infinity) || a.wallet.localeCompare(b.wallet));
}
