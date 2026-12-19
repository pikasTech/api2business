import type { Sub2ApiReadClient, Sub2ApiReadRequest, Sub2ApiReadResult } from "./sub2api-read-executor";

type Row = Record<string, unknown>;

// This fast path is only for automatic sampling of the current Grok pool.
// Use the account/time index for the first bound, including retired dates
// before the usual retention horizon. No fixed lookback or cache between runs.
const boundsSql = `
SELECT string_agg(a.id::text, ',' ORDER BY a.id) AS ids,
       (MIN(u.created_at) AT TIME ZONE 'UTC')::date::text AS oldest,
       (NOW() AT TIME ZONE 'UTC')::date::text AS today
FROM accounts a LEFT JOIN LATERAL (
  SELECT created_at FROM usage_logs WHERE account_id=a.id ORDER BY created_at LIMIT 1
) u ON true
WHERE a.deleted_at IS NULL AND LOWER(a.platform)='grok'`;

// Preserve the database's native precision all the way through JSON.
// In particular, JS dates only preserve milliseconds and numbers can round.
const partSql = `
SELECT account_id::text, COUNT(*)::text AS n,
       COALESCE(SUM(input_tokens + output_tokens),0)::text AS tokens,
       COALESCE(SUM(actual_cost),0)::text AS amount,
       MIN(created_at)::text AS first_at, MAX(created_at)::text AS last_at,
       bit_xor(hash_record_extended(ROW(created_at),0))::text AS stamp
FROM usage_logs
WHERE account_id=ANY(string_to_array($1::text, ',')::bigint[])
  AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
GROUP BY account_id`;

// Recheck historical membership against the account/time index in the
// final statement. A cleanup, backfill or new account invalidates that
// account's partial sums. Read all its rows instead, in this same statement.
export const stagedUsage = `
WITH parts AS (
  SELECT account_id, SUM(n)::bigint AS n, SUM(tokens)::bigint AS tokens,
    SUM(amount) AS amount, MIN(first_at) AS first_at, MAX(last_at) AS last_at, bit_xor(stamp) AS stamp
  FROM jsonb_to_recordset($8::text::jsonb) AS p(account_id bigint,n bigint,tokens bigint,
    amount numeric,first_at timestamptz,last_at timestamptz,stamp bigint)
  GROUP BY account_id
), verified AS MATERIALIZED (
  SELECT p.* FROM usage_targets t JOIN parts p USING (account_id)
  CROSS JOIN LATERAL (
    SELECT COUNT(*) AS n, bit_xor(hash_record_extended(ROW(created_at),0)) AS stamp
    FROM usage_logs WHERE account_id=t.account_id AND created_at < $9::timestamptz
  ) v WHERE v.n=p.n AND v.stamp=p.stamp
), combined AS (
  SELECT * FROM verified
  UNION ALL
  SELECT account_id, COUNT(*), SUM(input_tokens+output_tokens)::bigint, SUM(actual_cost),
    MIN(created_at), MAX(created_at), NULL::bigint
  FROM usage_logs WHERE account_id=ANY(ARRAY(SELECT account_id FROM verified))
    AND created_at >= $9::timestamptz GROUP BY account_id
  UNION ALL
  SELECT account_id, COUNT(*), SUM(input_tokens+output_tokens)::bigint, SUM(actual_cost),
    MIN(created_at), MAX(created_at), NULL::bigint
  FROM usage_logs WHERE account_id=ANY(ARRAY(SELECT account_id FROM usage_targets
    EXCEPT SELECT account_id FROM verified)) GROUP BY account_id
)
SELECT account_id, SUM(n)::bigint AS request_count, COALESCE(SUM(tokens),0)::bigint AS token_count,
  COALESCE(SUM(amount),0)::numeric AS api_amount_usd, MIN(first_at) AS first_used_at, MAX(last_at) AS last_used_at
FROM combined GROUP BY account_id`;

export async function sampleGrokHistory(
  reads: Sub2ApiReadClient, request: Sub2ApiReadRequest, finalSql: string,
) {
  const started = performance.now();
  let databaseQueries = 0, queueDurationMs = 0, queryDurationMs = 0, longestQueryMs = 0;
  let phase = "bounds";
  async function run(r: Sub2ApiReadRequest): Promise<Sub2ApiReadResult<Row>> {
    databaseQueries++;
    const result = await reads.query<Row>(r);
    queueDurationMs += result.queueDurationMs;
    queryDurationMs += result.queryDurationMs;
    longestQueryMs = Math.max(longestQueryMs, result.queryDurationMs);
    return result;
  }
  let ok = false;
  try {
    const [bounds] = (await run({...request, key: "oauth.grok.bounds", kind: "oauth.grok.bounds",
      sql: boundsSql, parameters: []})).rows;
    const week = 7 * 86400_000;
    const oldest = Date.parse(String(bounds?.oldest));
    const today = Date.parse(String(bounds?.today));
    const pieces: Row[] = [];
    let final = request;
    if (bounds?.ids && Number.isFinite(oldest) && Number.isFinite(today) && today - oldest > week) {
      phase = "history";
      // Await each piece separately. The single connection becomes available
      // between weeks, even if a dashboard request arrived mid-query.
      for (let t = oldest; t < today; t += week) {
        const parameters = [bounds.ids, new Date(t).toISOString(), new Date(Math.min(today,t+week)).toISOString()];
        const result = await run({...request, key: JSON.stringify(["oauth.grok.week", ...parameters]),
          kind: "oauth.grok.week", sql: partSql, parameters});
        for (const row of result.rows) pieces.push(row);
      }
      final = {...request, key: crypto.randomUUID(), kind: "oauth.grok.reduce", sql: finalSql,
        parameters: [...request.parameters, JSON.stringify(pieces), new Date(today).toISOString()]};
    }
    phase = "final";
    const result = await run(final);
    ok = true;
    return {...result, databaseQueries, queueDurationMs, queryDurationMs};
  } finally {
    console.info(JSON.stringify({component:"oauth-history-sample", ok, phase, databaseQueries,
      queueMs: Math.round(queueDurationMs), queryMs: Math.round(queryDurationMs),
      longestQueryMs, elapsedMs: Math.round(performance.now()-started), valuesPrinted:false}));
  }
}
