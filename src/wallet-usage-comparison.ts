import { createHash } from "node:crypto";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { providerActualCostUsd } from "./upstream-cost-sql";

type Row = Record<string, unknown>;
function nonNegative(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// This is independent corroboration, not part of the rolling balance calculation.
// Never use a projected shared balance timestamp as the per-key usage timestamp.
export async function compareDailyUsage(cache: Row[], reads: Pick<Sub2ApiReadClient, "query">, end: string) {
  const keys = new Map<number, {
    accountId: number; at: string; rate: number | null; upstreamRequests: number | null;
    upstreamTokens: number | null; upstreamCost: number | null;
  }>();
  const day = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
  const today = day(Date.parse(end));
  for (const row of cache) {
    const result = (row.last_success_result ?? row.result) as Row | null;
    if (!result?.ok || result.provider !== "sub2api") continue;
    const window = result.window as Row | undefined;
    if (window?.days !== 1 || window.complete !== true) continue;
    const ms = Date.parse(String(result.queriedAt));
    const accountId = Number(row.account_id);
    const usage = result.usage as Row | undefined;
    if (!usage || !Number.isSafeInteger(accountId) || !Number.isFinite(ms) || day(ms) !== today) continue;
    keys.set(accountId, {
      accountId, at: new Date(ms).toISOString(),
      rate: nonNegative((result.billingMultiplier as Row | undefined)?.value),
      upstreamRequests: nonNegative(usage.requestCount), upstreamTokens: nonNegative(usage.totalTokens),
      upstreamCost: nonNegative(usage.actualCostUsd),
    });
  }
  if (!keys.size) return [];
  const payload = JSON.stringify([...keys.values()].map(k => ({ id: k.accountId, cutoff: k.at })));
  const result = await reads.query<Row>({
    key: "wallet-today:" + createHash("sha256").update(payload).digest("hex"),
    kind: "wallet-today", priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT k.id, count(u.account_id)::int AS requests,
        sum(u.input_tokens::bigint + u.output_tokens + u.cache_read_tokens + u.cache_creation_tokens) AS tokens,
        sum(u.actual_cost / NULLIF(u.rate_multiplier, 0)) AS basis,
        bool_or(u.actual_cost IS NULL OR u.actual_cost < 0 OR u.rate_multiplier IS NULL OR u.rate_multiplier <= 0) AS invalid
      FROM jsonb_to_recordset($1::text::jsonb) AS k(id bigint, cutoff timestamptz)
      LEFT JOIN usage_logs u ON u.account_id=k.id AND u.created_at >= $2::timestamptz AND u.created_at < k.cutoff
      GROUP BY k.id`,
    parameters: [payload, today + "T00:00:00+08:00"],
  });
  return result.rows.map(row => {
    const key = keys.get(Number(row.id))!;
    const requests = Number(row.requests);
    return { ...key, requests, tokens: !requests ? 0 : row.tokens == null ? null : Number(row.tokens),
      expected: !requests ? 0 : row.invalid || row.basis == null ? null : providerActualCostUsd(Number(row.basis), key.rate) };
  }).filter(x => x.requests || x.upstreamRequests || x.upstreamCost)
    .sort((a,b) => (b.upstreamCost ?? 0) - (a.upstreamCost ?? 0));
}
