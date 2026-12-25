import type { SQL } from "bun";

// Dashboard summaries count changes by profile and account. A single-account
// transition still needs the entire change, including the scoring evidence.
export function readPriorityHistory(sql: SQL, limit: number, summary: boolean) {
  return sql`
    SELECT id, created_at, execution_started_at, completed_at, created_by,
      trigger_type, status, recent_call_limit, priorities, apply_result,
      CASE WHEN ${summary}::boolean AND jsonb_typeof(result) = 'object' THEN (
        SELECT row_to_json(s) FROM (
          SELECT profiles, "probeOperationId", "automationSafety", "scoreError", "scoreSnapshotAt",
            "scoreQueryDurationMs", "queryStartedAt", "queryCompletedAt",
            "recoveryAction", "queryDurationMs", "refreshedAt", "collectedAt",
            (SELECT json_agg(CASE WHEN "probeOperationId" IS NOT NULL THEN json_build_object(
              'profile', c->'profile', 'accountId', c->'accountId',
              'beforePriority', c->'beforePriority', 'desiredPriority', c->'desiredPriority',
              'hotQuality', c->'hotQuality'
            ) ELSE json_build_object(
              'profile', c->'profile',
              'accountId', COALESCE(NULLIF(c->'accountId', 'null'), c->'account_id')
            ) END)
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(changes) = 'array' THEN changes ELSE '[]' END
            ) c WHERE jsonb_typeof(c) = 'object') AS changes
          FROM jsonb_to_record(result) r(
            profiles jsonb, "probeOperationId" text, "automationSafety" jsonb, "scoreError" jsonb,
            "scoreSnapshotAt" jsonb, "scoreQueryDurationMs" jsonb,
            "queryStartedAt" jsonb, "queryCompletedAt" jsonb, "recoveryAction" jsonb,
            "queryDurationMs" jsonb, "refreshedAt" jsonb, "collectedAt" jsonb, changes jsonb
          )
        ) s
      ) ELSE result::json END AS result,
      CASE WHEN completed_at IS NULL THEN NULL
        ELSE EXTRACT(EPOCH FROM (
          completed_at - COALESCE(execution_started_at, created_at)
        )) * 1000
      END AS duration_ms
    FROM api2business_priority_plans
    ORDER BY created_at DESC LIMIT ${limit}
  `;
}
