import { expect, test } from "bun:test";
import type { AppConfig } from "./config";
import { OperationsService } from "./operations-service";
import { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("priority summary projects only fields needed by the service and preserves account transitions", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const config = { operations: { auditLimit: 5 } } as AppConfig;
  for (const prepare of [false, true]) {
    const store = new OperationsStore(url, undefined, prepare);
    const sql = store["sql"];
    const owner = crypto.randomUUID();
    try {
      await store.migrate();
      const plan = {
        changes: [
          { accountId: 7, profile: "codex", score: 55, fingerprint: { test: true } },
          { accountId: null, account_id: 8, profile: "claude", beforePriority: 20, desiredPriority: 19 },
          { accountId: 9 }, null, 2, [],
        ],
        automationSafety: { blockedReasons: ["blocked"], batchingReasons: ["slow"], writeBatchSize: 2 },
        profiles: { claude: { changedCount: 3 } }, recoveryAction: "check", scoreError: "slow",
        queryStartedAt: "start", queryCompletedAt: "end", scoreQueryDurationMs: 42, scoreSnapshotAt: "unknown",
        padding: "x".repeat(10000),
      };
      const probe = {probeOperationId:"op", changes:[{accountId:7,profile:"codex",beforePriority:121,desiredPriority:300,
        hotQuality:{held:true,passes:0,required:2,reason:"fingerprint"},padding:"private-reply"}]};
      for (const [i, result] of [plan, { changes: {}, queryDurationMs: 5, refreshedAt: "r" }, { collectedAt: "c" }, [], probe].entries()) {
        await sql`INSERT INTO api2business_priority_plans
          (id,created_at,expires_at,created_by,status,recent_call_limit,priorities,result,apply_result)
          VALUES (gen_random_uuid(), now() + interval '1 day' - ${i} * interval '1 hour', now() + interval '2 days',
            ${owner},'failed',10,'{"7":1,"8":2}',${JSON.stringify(result)}::text::jsonb,
            '{"batches":[{"profile":"codex","ok":true}]}')`;
      }
      const service = (source: OperationsStore) => new OperationsService(config, source, {} as Sub2ApiReadClient);
      const full = { priorityHistory: (limit: number) => store.priorityHistory(limit) } as unknown as OperationsStore;
      expect(await service(store).priorityHistory()).toEqual(await service(full).priorityHistory());
      const compact = await store.priorityHistory(5, true);
      expect(JSON.stringify(compact)).not.toContain("padding");
      const summary = await service(store).priorityHistory();
      expect(JSON.stringify(compact)).not.toContain("private-reply");
      expect(summary.records[4]).toMatchObject({probe_operation_id:"op",probe_transitions:[
        {accountId:7,before:121,desired:300,selected:true,held:true,passes:0,required:2,reason:"fingerprint"}]});
      expect(summary.records[0]).toMatchObject({
        profile_changed_counts: { codex: 1, claude: 1 }, profile_candidate_changed_counts: { codex: 2, claude: 3 },
        score_query_duration_ms: 42, recovery_action: "check",
      });
      const account = await service(store).priorityHistory(8);
      expect(account).toMatchObject({ transitions: [{ before_priority: 20, desired_priority: 19 }] });
      expect(await service(store).priorityHistory(7)).toEqual(await service(full).priorityHistory(7));
    } finally {
      try { await sql`DELETE FROM api2business_priority_plans WHERE created_by=${owner}`; }
      finally { await store.close(); }
    }
  }
}, 45000);
