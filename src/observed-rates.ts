import type { SQL } from "bun";

// Cache only unfilled observations. Each UTC storage block retains the first
// sample (including missing prices) and later positive changes. Carry-forward,
// wallet fallback and clipping are still computed for the exact query window.
// This SELECT is one MVCC snapshot and may safely be retried after reconnecting.
export function readRateChanges(sql: SQL, start: string, end: string) {
  return sql`
    WITH RECURSIVE anchors AS (
      -- The wallet/time index can jump to the next wallet after each anchor.
      (SELECT wallet_key, sampled_at FROM api2business_upstream_quota_samples
       WHERE sampled_at<${start} AND sampled_at>=${start}::timestamptz - interval '30 days'
       ORDER BY wallet_key, sampled_at DESC LIMIT 1)
      UNION ALL
      SELECT candidate.wallet_key,candidate.sampled_at FROM anchors previous
      CROSS JOIN LATERAL (
        SELECT wallet_key,sampled_at FROM api2business_upstream_quota_samples
        WHERE wallet_key > previous.wallet_key
          AND sampled_at<${start} AND sampled_at>=${start}::timestamptz - interval '30 days'
        ORDER BY wallet_key, sampled_at DESC LIMIT 1
      ) candidate
    ), selected_rounds AS MATERIALIZED (
      SELECT DISTINCT sampled_at FROM anchors
      WHERE sampled_at<${start}::timestamptz - interval '4 days'
    ), span AS (
      SELECT ${start}::timestamptz - interval '4 days' AS lo, ${end}::timestamptz AS hi
    ), periods AS MATERIALIZED (
      SELECT GREATEST(day,lo) AS from_at,LEAST(day+interval '24 hours',hi) AS to_at,
        CASE WHEN day>=lo AND day+interval '24 hours'<=hi
             THEN 'rate-day:' || to_char(day AT TIME ZONE 'UTC','YYYY-MM-DD') END AS day_key
      FROM span CROSS JOIN LATERAL generate_series(0,
        ((hi-interval '1 microsecond') AT TIME ZONE 'UTC')::date - (lo AT TIME ZONE 'UTC')::date) AS seq(n)
      CROSS JOIN LATERAL (SELECT date_trunc('day',lo,'UTC')+seq.n*interval '24 hours' AS day) d
    ), sources AS MATERIALIZED (
      -- Validate existing closed-day summaries against every price input.
      -- An added, corrected or deleted sample only invalidates its own day.
      SELECT p.day_key, v.stamp
      FROM periods p CROSS JOIN LATERAL (
        SELECT COUNT(*)::text || '/' ||
          bit_xor(hash_record_extended(ROW(s.sampled_at,s.wallet_key,s.cny_per_usd,s.account_cost_inputs),0))::text AS stamp
        FROM api2business_upstream_quota_samples s
        WHERE s.sampled_at>=p.from_at AND s.sampled_at<p.to_at
        HAVING COUNT(*)>0
      ) v WHERE p.day_key IS NOT NULL
    ), reused AS MATERIALIZED (
      -- The keys alone are sufficient for finding gaps. Carrying large
      -- JSON event arrays through this join would spill them to disk.
      SELECT d.day_key FROM sources d
      JOIN api2business_snapshots c ON c.snapshot_key=d.day_key AND c.schema_version='rate-day-v3'
      WHERE c.payload->>'stamp'=d.stamp AND jsonb_typeof(c.payload->'events')='array'
    ), gaps AS MATERIALIZED (
      SELECT p.* FROM periods p LEFT JOIN reused r USING(day_key) WHERE r.day_key IS NULL
    ), blocks AS (
      SELECT day_key,from_at,to_at FROM gaps
      UNION ALL
      -- Timestamp precision is a microsecond. Preserve every wallet in an
      -- older anchor round, not just the wallet that selected it.
      SELECT NULL,sampled_at,sampled_at+interval '1 microsecond' FROM selected_rounds
    ), differences AS MATERIALIZED (
      -- A day at a time bounds sort/aggregation memory even with a long
      -- history. Two partial edge days must have independent first samples.
      SELECT p.day_key,v.* FROM blocks p CROSS JOIN LATERAL (
        WITH per_sample AS (
          SELECT (i->>'accountId')::bigint AS account_id, s.sampled_at AS at,
            CASE WHEN MIN(s.wallet_key)=MAX(s.wallet_key) THEN MIN(s.wallet_key) END AS wallet_key,
            MAX(CASE WHEN (i->>'costRateCnyPerApiUsd')::numeric>0
              THEN (i->>'costRateCnyPerApiUsd')::double precision END) AS rate_cny,
            MAX(CASE WHEN s.cny_per_usd>0 THEN s.cny_per_usd::double precision END) AS wallet_rate_cny,
            BOOL_AND(COALESCE(i->>'source'='detected',false)) AND COUNT(*)=1 AS detected
          FROM api2business_upstream_quota_samples s
          CROSS JOIN LATERAL jsonb_array_elements(s.account_cost_inputs) i
          WHERE s.sampled_at>=p.from_at AND s.sampled_at<p.to_at
          GROUP BY 1,2
        ), compared AS (
          SELECT *, LAG(rate_cny) OVER w AS prior_rate, LAG(wallet_rate_cny) OVER w AS prior_wallet,
            LAG(detected) OVER w AS prior_detected, LAG(wallet_key) OVER w AS prior_wallet_key, LAG(at) OVER w AS prior_at
          FROM per_sample WINDOW w AS (PARTITION BY account_id ORDER BY at)
        )
        -- An unpriced account still suppresses absent-account fallback.
        SELECT account_id,at,rate_cny,wallet_rate_cny,wallet_key,detected FROM compared
        WHERE prior_at IS NULL OR prior_wallet_key IS DISTINCT FROM wallet_key
           OR (rate_cny IS NOT NULL AND rate_cny IS DISTINCT FROM prior_rate)
           OR (rate_cny IS NOT NULL AND prior_detected IS DISTINCT FROM detected)
           OR (wallet_rate_cny IS NOT NULL AND wallet_rate_cny IS DISTINCT FROM prior_wallet)
      ) v
    ), day_updates AS (
      SELECT d.day_key,jsonb_build_object('stamp',d.stamp,'events',COALESCE(
        jsonb_agg(to_jsonb(f)-'day_key') FILTER (WHERE f.day_key IS NOT NULL),'[]'::jsonb)) AS value
      FROM sources d JOIN gaps g USING(day_key) LEFT JOIN differences f USING(day_key)
      GROUP BY d.day_key,d.stamp
    ), compact AS MATERIALIZED (
      SELECT account_id,at,rate_cny,wallet_rate_cny,wallet_key,detected FROM differences
      UNION ALL
      SELECT x.* FROM reused r JOIN api2business_snapshots c ON c.snapshot_key=r.day_key
      CROSS JOIN LATERAL jsonb_to_recordset(c.payload->'events')
        AS x(account_id bigint,at timestamptz,rate_cny double precision,wallet_rate_cny double precision,wallet_key text,detected boolean)
    ), raw_accounts AS MATERIALIZED (
      SELECT DISTINCT account_id FROM compact
    ), candidates AS (
      SELECT account_id,at,rate_cny,wallet_rate_cny,wallet_key,detected FROM compact
      UNION ALL
      SELECT c.account_id,w.at,NULL::double precision,w.cny_per_usd::double precision,NULL::text,false
      FROM api2business_upstream_usage_cache c
      JOIN LATERAL (
        SELECT s.sampled_at AS at,s.cny_per_usd FROM api2business_upstream_quota_samples s
        WHERE s.wallet_key=COALESCE(c.result->>'walletKey','') AND s.cny_per_usd>0
          -- A new wallet can first appear in a later batch. Its fallback
          -- must not shadow the newer batch's measured account price.
          AND s.sampled_at<${end}::timestamptz
        ORDER BY s.sampled_at LIMIT 1
      ) w ON true
      LEFT JOIN raw_accounts r USING (account_id)
      WHERE r.account_id IS NULL
    ), numbered AS (
      -- A sample is already unique per account and instant. Number it once,
      -- so that both last-positive values share the same ordered stream.
      SELECT *, row_number() OVER w AS seq, LAG(wallet_key) OVER w IS DISTINCT FROM wallet_key AS moved
      FROM candidates WINDOW w AS (PARTITION BY account_id ORDER BY at)
    ), carried AS (
      -- Arrays compare left to right. The sequence selects the latest
      -- non-null observation even when the price fell. A preceding
      -- series with no price stays null.
      SELECT account_id,at,wallet_key,
        -- Keep the source of the price actually carried, not the latest wallet ping.
        (MAX(ARRAY[seq,detected::int]) FILTER(WHERE rate_cny IS NOT NULL) OVER w)[2]=1
          AND MAX(seq) FILTER(WHERE rate_cny IS NOT NULL) OVER w >= MAX(seq) FILTER(WHERE moved) OVER w AS detected,
        (MAX(ARRAY[seq::double precision,rate_cny]) FILTER(WHERE rate_cny IS NOT NULL) OVER w)[2] AS rate_cny,
        (MAX(ARRAY[seq::double precision,wallet_rate_cny]) FILTER(WHERE wallet_rate_cny IS NOT NULL) OVER w)[2] AS wallet_rate_cny
      FROM numbered WINDOW w AS (PARTITION BY account_id ORDER BY at ROWS UNBOUNDED PRECEDING)
    ), changes AS (
      SELECT *,LAG(detected) OVER w AS previous_detected,
        LAG(wallet_key) OVER w AS previous_wallet_key,LAG(rate_cny) OVER w AS previous_rate,LAG(wallet_rate_cny) OVER w AS previous_wallet_rate
      FROM carried WINDOW w AS (PARTITION BY account_id ORDER BY at)
    ), events AS MATERIALIZED (
      SELECT account_id,at,rate_cny,wallet_rate_cny,wallet_key,detected FROM changes
      WHERE (previous_wallet_key IS DISTINCT FROM wallet_key AND rate_cny IS NOT NULL)
         OR previous_detected IS DISTINCT FROM detected
         OR previous_rate IS DISTINCT FROM rate_cny OR previous_wallet_rate IS DISTINCT FROM wallet_rate_cny
    ), carried_before_window AS (
      -- Emit the last known rate at the window edge so consumers can carry
      -- it across the boundary without needing the full prior history.
      SELECT DISTINCT ON (account_id) account_id,${start}::timestamptz AS at,rate_cny,wallet_rate_cny,wallet_key,detected
      FROM events AS e WHERE e.at<${start}
      -- The projected at is the same window boundary for every candidate.
      ORDER BY e.account_id,e.at DESC
    ), result AS (
      SELECT * FROM carried_before_window
      UNION ALL SELECT * FROM events WHERE at>=${start}
    )
    SELECT *,NULL::text AS updates FROM result
    UNION ALL
    SELECT NULL,NULL,NULL,NULL,NULL,NULL,jsonb_object_agg(day_key,value)::text FROM day_updates HAVING COUNT(*)>0
    ORDER BY account_id NULLS LAST,at
  `;
}

// A cache write happens only after a successful read and outside its retry.
// The payload is transported as text to preserve timestamps and bigint IDs.
export function saveRateDays(sql: SQL, updates: string) {
  return sql`
    INSERT INTO api2business_snapshots(snapshot_key,schema_version,payload,captured_at,updated_at)
    SELECT key,'rate-day-v3',value,now(),now() FROM jsonb_each(${updates}::text::jsonb) ORDER BY key
    ON CONFLICT(snapshot_key) DO UPDATE SET schema_version=EXCLUDED.schema_version,
      payload=EXCLUDED.payload,captured_at=EXCLUDED.captured_at,updated_at=EXCLUDED.updated_at
  `;
}
