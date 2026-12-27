import type { SQL } from "bun";

// The existing success index is ordered by wallet and descending time, but
// requires a USD balance. Keep CNY-only samples eligible on a separate path.
// Only the winning keys need their account_cost_inputs read.
export function latestWalletSamples(sql: SQL) {
  return sql<Record<string, unknown>[]>`
    WITH RECURSIVE priced AS (
      (SELECT wallet_key, sampled_at FROM api2business_upstream_quota_samples
       WHERE probe_ok=true AND remaining_cny IS NOT NULL AND remaining_usd IS NOT NULL
       ORDER BY wallet_key, sampled_at DESC LIMIT 1)
      UNION ALL
      SELECT next_sample.* FROM priced previous
      CROSS JOIN LATERAL (
        SELECT wallet_key, sampled_at FROM api2business_upstream_quota_samples
        WHERE wallet_key > previous.wallet_key
          AND probe_ok=true AND remaining_cny IS NOT NULL AND remaining_usd IS NOT NULL
        ORDER BY wallet_key, sampled_at DESC LIMIT 1
      ) next_sample
    ), latest AS (
      SELECT DISTINCT ON (wallet_key) wallet_key, sampled_at
      FROM (
        SELECT wallet_key, sampled_at FROM priced
        UNION ALL
        SELECT wallet_key, sampled_at FROM api2business_upstream_quota_samples
        WHERE probe_ok=true AND remaining_cny IS NOT NULL AND remaining_usd IS NULL
      ) candidates
      ORDER BY wallet_key, sampled_at DESC
    )
    SELECT sampled_at, wallet_key, account_id, remaining_usd, cny_per_usd,
      remaining_cny, source_queried_at, account_cost_inputs, probe_ok
    FROM latest JOIN api2business_upstream_quota_samples USING (wallet_key, sampled_at)
    ORDER BY wallet_key
  `;
}
