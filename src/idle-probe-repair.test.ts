import { expect, test } from "bun:test";
import { OperationsStore } from "./operations-store";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("repeated migrations repair only unready successes, including late legacy rows", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const store = new OperationsStore(url);
  const scope = crypto.randomUUID();
  const sql = store["sql"];
  try {
    await store.migrate();
    const add = (label: string, changes: Partial<Parameters<OperationsStore["addIdleProbeRound"]>[0]> = {}) =>
      store.addIdleProbeRound({
        operationId: scope + label, scope, triggerType: "automatic", status: "succeeded",
        startedAt: "2026-03-01T10:00:00Z", completedAt: "2026-03-01T10:00:01Z",
        plannedCount: 2, readyCount: 0, attemptedCount: 0, succeededCount: 0,
        failedCount: 0, unreadyCount: 2, durationMs: 1000, errorSummary: null, ...changes,
      });
    await add("a");
    await add("b", { readyCount: 1, unreadyCount: 1 });
    await add("c", { attemptedCount: 1 });
    await store.migrate();
    await add("d", { errorSummary: "original detail" });
    await add("e", { plannedCount: 0 });
    await add("f", { unreadyCount: 0 });
    await add("g", { status: "skipped" });
    await store.migrate();
    const rows = await sql`SELECT status, error_summary FROM api2business_idle_probe_rounds
      WHERE scope=${scope} ORDER BY operation_id` as { status: string; error_summary: string | null }[];
    expect(rows.map(row => [row.status, row.error_summary])).toEqual([
      ["failed", "探活计划存在未就绪账号"], ["succeeded", null],
      ["succeeded", null], ["failed", "original detail"],
      ["succeeded", null], ["succeeded", null], ["skipped", null],
    ]);
    const [index] = await sql`SELECT indpred IS NOT NULL AND indisvalid AS partial
      FROM pg_index WHERE indexrelid=to_regclass('api2business_idle_probe_rounds_unready_success_idx')`;
    expect(index?.partial).toBe(true);
  } finally { await store.close(); }
}, 30000);
