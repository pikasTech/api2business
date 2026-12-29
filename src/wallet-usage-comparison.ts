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

// Independent corroboration only. The rolling balance estimate uses historical
// rates, whereas this view uses the rate observed at each key's own cutoff.
export async function compareDailyUsage(cache: Row[], reads: Pick<Sub2ApiReadClient, "query">, end: string) {
  const endMs = Date.parse(end);
  const start = new Date(endMs + 8 * 3600000).toISOString().slice(0, 10) + "T00:00:00+08:00";
  const startMs = Date.parse(start);
  const keys = new Map<number, NonNullable<ReturnType<typeof dailyKey>>>();
  for (const row of cache) {
    const key = dailyKey(row, startMs, endMs);
    if (key) keys.set(key.accountId, key);
  }
  if (!keys.size) return [];
  const payload = JSON.stringify([...keys.values()].map(k => ({ id: k.accountId, cutoff: k.at })));
  const result = await reads.query<Row>({
    key: "wallet-today:" + createHash("sha256").update(payload).digest("hex"),
    kind: "wallet-today", priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT k.id, usage.*
      FROM jsonb_to_recordset($1::text::jsonb) AS k(id bigint, cutoff timestamptz)
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS requests,
          CASE WHEN count(u.input_tokens) = count(*) THEN sum(u.input_tokens) END AS inputs,
          CASE WHEN count(u.output_tokens) = count(*) THEN sum(u.output_tokens) END AS outputs,
          CASE WHEN count(u.cache_read_tokens) = count(*) AND count(u.cache_creation_tokens) = count(*)
            THEN sum(u.cache_read_tokens) + sum(u.cache_creation_tokens) END AS cached,
          ${reconciliationBasisSql}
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
      ...key, start, requests, inputTokens, outputTokens, cacheTokens, tokens, basis, expected,
      basisImpact: difference(upstreamAtCurrentRate, expected),
      rateResidual: difference(key.upstreamCost, upstreamAtCurrentRate),
      requestDifference: difference(key.upstreamRequests, requests),
      inputDifference: difference(key.upstreamInputTokens, inputTokens),
      outputDifference: difference(key.upstreamOutputTokens, outputTokens),
      tokenDifference: difference(key.upstreamTokens, tokens),
      basisDifference: difference(key.upstreamBasis, basis),
      costDifference: difference(key.upstreamCost, expected),
    };
  }).filter(x => x.requests || x.upstreamRequests || x.upstreamCost || x.upstreamTokens
    || x.upstreamInputTokens || x.upstreamOutputTokens || x.upstreamBasis)
    .sort((a,b) => (b.upstreamCost ?? 0) - (a.upstreamCost ?? 0));
}
