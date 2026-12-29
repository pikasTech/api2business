import { priceFields, priceDeltaSql, priceColumns, type WalletReview } from "./wallet-review";
import { createHash } from "node:crypto";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { providerActualCostUsd, reconciliationBasisSql } from "./upstream-cost-sql";

type Row = Record<string, unknown>;
function nonNegative(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function counter(value: unknown) {
  return Number.isSafeInteger(value) ? nonNegative(value) : null;
}
function difference(upstream: number | null, local: number | null) {
  return upstream === null || local === null ? null : Number((upstream - local).toFixed(10));
}

// Never use a projected shared balance timestamp as the per-key usage timestamp.
function dailyKey(row: Row, startMs: number, endMs: number) {
  const result = (row.last_success_result ?? row.result) as Row | null;
  if (!result?.ok || result.provider !== "sub2api") return null;
  const window = result.window as Row | undefined;
  if (window?.days !== 1 || window.complete !== true || window.reportedToday === false) return null;
  const ms = Date.parse(String(result.queriedAt));
  const accountId = Number(row.account_id);
  const usage = result.usage as Row | undefined;
  if (!usage || !Number.isSafeInteger(accountId) || accountId < 1 || !(ms >= startMs && ms <= endMs)) return null;
  const rate = nonNegative((result.billingMultiplier as Row | undefined)?.value);
  return {
    accountId, at: new Date(ms).toISOString(), rate: rate || null,
    reportedToday: window.reportedToday === true,
    upstreamRequests: counter(usage.requestCount),
    upstreamInputTokens: counter(usage.inputTokens), upstreamOutputTokens: counter(usage.outputTokens),
    upstreamTokens: window.reportedTotalTokens === false ? null : counter(usage.totalTokens),
    upstreamBasis: nonNegative(usage.costUsd), upstreamCost: nonNegative(usage.actualCostUsd),
  };
}

type LocalUsage = {
  requests: number; inputTokens: number | null; outputTokens: number | null;
  tokens: number | null; basis: number | null; expected: number | null;
};
function differences(key: NonNullable<ReturnType<typeof dailyKey>>, local: LocalUsage) {
  const { requests, inputTokens, outputTokens, tokens, basis, expected } = local;
  return {
    requestDifference: difference(key.upstreamRequests, requests),
    inputDifference: difference(key.upstreamInputTokens, inputTokens),
    outputDifference: difference(key.upstreamOutputTokens, outputTokens),
    tokenDifference: difference(key.upstreamTokens, tokens),
    basisDifference: difference(key.upstreamBasis, basis),
    costDifference: difference(key.upstreamCost, expected),
  };
}

// Independent corroboration only. The rolling balance estimate uses historical
// rates, whereas this view uses the rate observed at each key's own cutoff.
export async function compareDailyUsage(cache: Row[], reads: Pick<Sub2ApiReadClient, "query">, end: string, rules = new Map<number,WalletReview>()) {
  const endMs = Date.parse(end);
  const start = new Date(endMs + 8 * 3600000).toISOString().slice(0, 10) + "T00:00:00+08:00";
  const startMs = Date.parse(start);
  const keys = new Map<number, NonNullable<ReturnType<typeof dailyKey>>>();
  for (const row of cache) {
    const key = dailyKey(row, startMs, endMs);
    if (key) keys.set(key.accountId, key);
  }
  if (!keys.size) return [];
  const payload = JSON.stringify([...keys.values()].map(k => ({ id: k.accountId, cutoff: k.at, ...priceFields(rules.get(k.accountId)) })));
  const result = await reads.query<Row>({
    key: "wallet-today:" + createHash("sha256").update(payload).digest("hex"),
    kind: "wallet-today", priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT k.id, usage.*
      FROM jsonb_to_recordset($1::text::jsonb) AS k(id bigint, cutoff timestamptz${rules.size ? priceColumns : ""})
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS requests,
          CASE WHEN count(u.input_tokens) = count(*) THEN sum(u.input_tokens) END AS inputs,
          CASE WHEN count(u.output_tokens) = count(*) THEN sum(u.output_tokens) END AS outputs,
          CASE WHEN count(u.cache_read_tokens) = count(*) AND count(u.cache_creation_tokens) = count(*)
            THEN sum(u.cache_read_tokens) + sum(u.cache_creation_tokens) END AS cached,
          ${reconciliationBasisSql}${rules.size ? priceDeltaSql : ""}
        FROM usage_logs u
        WHERE u.account_id = k.id AND u.created_at >= $2::timestamptz AND u.created_at < k.cutoff
      ) usage`,
    parameters: [payload, start],
  });
  return result.rows.map(row => {
    const key = keys.get(Number(row.id))!;
    const requests = Number(row.requests);
    const total = (value: unknown) => !requests ? 0 : value == null ? null : counter(Number(value));
    const inputTokens = total(row.inputs), outputTokens = total(row.outputs), cacheTokens = total(row.cached);
    const tokens = inputTokens === null || outputTokens === null || cacheTokens === null ? null
      : counter(inputTokens + outputTokens + cacheTokens);
    const basis = !requests ? 0 : row.invalid || row.basis == null ? null : nonNegative(Number(row.basis));
    const expected = !requests ? 0 : basis === null ? null : providerActualCostUsd(basis, key.rate);
    const upstreamAtCurrentRate = key.upstreamBasis === null ? null : providerActualCostUsd(key.upstreamBasis, key.rate);
    return {
      ...(row.price_delta != null && key.rate && expected !== null
        ? {priceAdjustment:Number(row.price_delta)*key.rate} : {}),
      ...key, start, requests, inputTokens, outputTokens, cacheTokens, tokens, basis, expected,
      basisImpact: difference(upstreamAtCurrentRate, expected),
      rateResidual: difference(key.upstreamCost, upstreamAtCurrentRate),
      ...differences(key, {requests, inputTokens, outputTokens, tokens, basis, expected}),
    };
  }).filter(x => x.requests || x.upstreamRequests || x.upstreamCost || x.upstreamTokens
    || x.upstreamInputTokens || x.upstreamOutputTokens || x.upstreamBasis)
    .sort((a,b) => (b.upstreamCost ?? 0) - (a.upstreamCost ?? 0));
}

type Daily = Awaited<ReturnType<typeof compareDailyUsage>>[number];

// Identical counters can be a wallet-wide report returned for several keys.
// Keep all individual evidence, and compare the reported values once against
// the sum of those accounts. Matching numbers do not establish key ownership.
export function compareRepeatedUsage(wallets: {wallet: string; accountIds: number[]}[], today: Daily[]) {
  const owners = new Map<number, string | null>();
  for (const w of wallets) {
    for (const id of w.accountIds) owners.set(id, owners.has(id) ? null : w.wallet);
  }
  const groups = new Map<string, Daily[]>();
  for (const k of today) {
    const wallet = owners.get(k.accountId);
    if (!wallet || !k.reportedToday || !k.upstreamRequests || !k.upstreamTokens) continue;
    const signature = JSON.stringify([wallet, k.start, k.upstreamRequests, k.upstreamInputTokens,
      k.upstreamOutputTokens, k.upstreamTokens, k.upstreamBasis, k.upstreamCost]);
    const entries = groups.get(signature) ?? [];
    entries.push(k);
    groups.set(signature, entries);
  }
  return [...groups.values()].filter(entries => entries.length > 1).map(entries => {
    const [k] = entries;
    const times = entries.map(e => e.at).sort();
    const sum = (field: "inputTokens" | "outputTokens" | "tokens" | "basis" | "expected") =>
      entries.some(e => e[field] === null) ? null : entries.reduce((s,e) => s + e[field]!, 0);
    const requests = entries.reduce((s,e) => s + e.requests, 0);
    const inputTokens = sum("inputTokens"), outputTokens = sum("outputTokens"), tokens = sum("tokens");
    const basis = sum("basis"), expected = sum("expected");
    return {
      wallet: owners.get(k.accountId)!, accountIds: entries.map(e => e.accountId).sort((a,b) => a-b),
      start: k.start, firstAt: times[0], lastAt: times[times.length - 1],
      requests, inputTokens, outputTokens, tokens, basis, expected,
      upstreamRequests: k.upstreamRequests, upstreamInputTokens: k.upstreamInputTokens,
      upstreamOutputTokens: k.upstreamOutputTokens, upstreamTokens: k.upstreamTokens,
      upstreamBasis: k.upstreamBasis, upstreamCost: k.upstreamCost,
      ...differences(k, {requests, inputTokens, outputTokens, tokens, basis, expected}),
    };
  });
}
