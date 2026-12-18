WITH signals AS (
  SELECT l.request_id,l.id,l.account_id,l.model,l.created_at,
    CASE WHEN l.message ILIKE '%idle timeout waiting for SSE%' THEN 'sse_idle_timeout'
         WHEN l.message ILIKE '%stream disconnected before completion%' THEN 'disconnected'
         WHEN l.message ILIKE '%stream closed before response.completed%' THEN 'missing_terminal'
         WHEN l.extra->>'client_disconnected'='true' THEN 'client_disconnected'
         WHEN l.extra->>'terminal_event' IN ('response.failed','response.incomplete')
           THEN l.extra->>'terminal_event'
         ELSE 'stream_read_error' END AS reason,
    CASE WHEN k.id IS NULL OR k.group_id IS NULL THEN 'unknown' ELSE 'non_probe' END AS source
  FROM ops_system_logs l
  LEFT JOIN api_keys k ON k.id=l.api_key_id
  LEFT JOIN users u ON u.id=k.user_id
  LEFT JOIN groups g ON g.id=k.group_id
  WHERE l.created_at >= $1 AND l.created_at < $2
    AND (l.message ~* 'idle timeout waiting for SSE|stream disconnected before completion|stream closed before response.completed|stream_read_error'
         OR l.extra->>'client_disconnected'='true'
         OR l.extra->>'terminal_event' IN ('response.failed','response.incomplete'))
    AND u.email IS DISTINCT FROM 'monitor-user@sub2api.platform-infra.local'
    AND COALESCE(k.name,'') NOT ILIKE 'api2business-probe-%'
    AND COALESCE(g.name,'') NOT ILIKE 'api2business-probe-%'
)
SELECT source,reason,account_id,
  CASE WHEN model ~ '^[A-Za-z0-9_.:/-]{1,80}$' THEN model END AS model_id,
  count(DISTINCT NULLIF(request_id,'')) AS requests,
  count(*) FILTER (WHERE NULLIF(request_id,'') IS NULL) AS unlinked,
  max(created_at) AS latest,count(*) OVER () AS total_groups
FROM signals GROUP BY 1,2,3,4 ORDER BY requests DESC,latest DESC LIMIT 30
