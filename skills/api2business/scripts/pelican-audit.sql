WITH monitor AS (
  SELECT id FROM users WHERE email = $1
), gallery AS (
  SELECT u.account_id, u.created_at, u.duration_ms, u.reasoning_effort,
    u.upstream_model, u.input_tokens, u.output_tokens, u.cache_read_tokens
  FROM usage_logs u
  JOIN api_keys k ON k.id = u.api_key_id AND k.user_id = u.user_id
  JOIN monitor m ON m.id = k.user_id
  WHERE k.name = $2 AND u.group_id = $3 AND u.requested_model = $4 AND u.stream
    AND u.created_at >= $5::timestamptz AND u.created_at < $6::timestamptz
  ORDER BY u.created_at, u.id LIMIT 5
), traffic AS (
  SELECT account_id, count(*)::int AS hits
  FROM usage_logs
  WHERE group_id = $3 AND requested_model = $4
    AND created_at >= $7::timestamptz AND created_at < $8::timestamptz
    AND user_id NOT IN (SELECT id FROM monitor)
  GROUP BY account_id
)
SELECT g.*, coalesce(t.hits,0) AS hits, (SELECT sum(hits)::int FROM traffic) AS total
FROM gallery g LEFT JOIN traffic t USING (account_id)
ORDER BY g.created_at
