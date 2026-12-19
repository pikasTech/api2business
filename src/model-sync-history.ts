import type { SQL } from "bun";

// Keep the round page, total, and account rows in a single statement snapshot.
// Native columns preserve bigint and timestamp decoding across the old and
// new read paths. Limit rounds before joining so a large round is never split.
export function readModelSyncPage(sql: SQL, limit: number, offset: number, scope: string) {
  return sql`
    WITH page AS MATERIALIZED (
      SELECT * FROM api2business_upstream_model_sync_rounds
      WHERE scope=${scope}
      ORDER BY started_at DESC, id DESC
      LIMIT ${limit} OFFSET ${offset}
    )
    SELECT r.id, r.operation_id, r.scope, r.platform, r.trigger_type, r.started_at, r.completed_at, r.status,
      r.batch_size, r.selected_count, r.attempted_count, r.succeeded_count, r.failed_count,
      r.changed_account_count, r.changed_model_count, r.cursor_before, r.cursor_after,
      r.duration_ms, r.error_summary,
      (SELECT COUNT(*)::int FROM api2business_upstream_model_sync_rounds WHERE scope=${scope}) AS total_count,
      a.account_id, a.account_name, a.status AS account_status, a.model_count_before, a.model_count_after,
      a.changed_model_count AS account_changed, a.error_summary AS account_error,
      a.started_at AS account_started, a.completed_at AS account_completed
    FROM page r LEFT JOIN api2business_upstream_model_sync_accounts a ON a.round_id=r.id
    ORDER BY r.started_at DESC, r.id DESC, a.id ASC
  `;
}

type Row = Record<string,unknown>;
export function modelSyncRounds(rows: Row[]) {
  const page = new Map<string,Row & {accounts: Row[]}>();
  for (const row of rows) {
    const {account_id,account_name,account_status,model_count_before,model_count_after,
      account_changed,account_error,account_started,account_completed,...round} = row;
    const id = String(round.id);
    let entry = page.get(id);
    if (!entry) {
      entry = {...round,accounts:[]};
      page.set(id,entry);
    }
    if (account_id != null) entry.accounts.push({
      account_id,account_name,status:account_status,model_count_before,model_count_after,
      changed_model_count:account_changed,error_summary:account_error,
      started_at:account_started,completed_at:account_completed,
    });
  }
  return [...page.values()];
}
