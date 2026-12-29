import { expect, test } from "bun:test";
import { SQL } from "bun";
import { recentAccountAggregateQuery } from "./account-score-database";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("account scores limit merged eligible calls and count each failover outcome once", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db = new SQL(url, { max: 1, prepare: false });
  try {
    await db.begin(async tx => {
      await tx`CREATE TEMP TABLE accounts (id bigint PRIMARY KEY, name text, type text, platform text,
        deleted_at timestamptz, credentials jsonb, status text, schedulable boolean, error_message text,
        rate_limit_reset_at timestamptz, overload_until timestamptz, temp_unschedulable_until timestamptz,
        extra jsonb, priority int) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE groups (id bigint PRIMARY KEY, name text, platform text, deleted_at timestamptz) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE account_groups (account_id bigint, group_id bigint) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE usage_logs (id bigint, account_id bigint, group_id bigint, request_id text,
        created_at timestamptz, first_token_ms int, model text, upstream_request_id text, upstream_model text,
        requested_model text, stream boolean, input_tokens int DEFAULT 1, output_tokens int DEFAULT 2,
        actual_cost numeric DEFAULT 0.1) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE ops_error_logs (id bigint, account_id bigint, group_id bigint, request_id text,
        created_at timestamptz, status_code int, error_phase text, client_request_id text, error_type text,
        upstream_status_code int, error_message text, error_body text, upstream_error_message text,
        upstream_error_detail text, stream boolean, is_business_limited boolean, model text, requested_model text,
        upstream_model text, inbound_endpoint text DEFAULT '/v1/responses') ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE ops_system_logs (account_id bigint, request_id text, message text) ON COMMIT DROP`;
      await tx`INSERT INTO accounts (id,name,type,platform) VALUES
        (1,'one','apikey','openai'),(2,'two','apikey','openai'),(3,'empty','apikey','openai')`;
      await tx`INSERT INTO groups VALUES (9,'api2business-probe-openai-1','openai',NULL),(7,'regular','openai',NULL)`;
      await tx`INSERT INTO account_groups VALUES (1,7),(2,7),(3,7)`;
      await tx`INSERT INTO usage_logs (id,account_id,group_id,request_id,created_at,first_token_ms,model,upstream_request_id) VALUES
        (1,1,7,'old',now()-interval '10 minutes',700,'text',NULL),
        (2,1,7,'direct',now()-interval '5 minutes',200,'text',NULL),
        (3,NULL,9,'probe',now()-interval '4 minutes',400,'text',NULL),
        (4,1,7,'ignored',now()-interval '3 minutes',300,'text','setup'),
        (5,1,7,'failed-probe',now()-interval '2 minutes',500,'text',NULL),
        (6,1,7,'audio',now(),100,'test-audio',NULL),
        (7,2,7,'probe',now(),600,'text',NULL)`;
      await tx`INSERT INTO ops_error_logs (id,account_id,request_id,created_at,status_code,error_phase,client_request_id) VALUES
        (10,1,'direct',now()-interval '5 minutes',503,'upstream',NULL),
        (11,1,'failed',now()-interval '1 minute',503,'upstream',NULL),
        (12,1,'ignored-error',now(),500,'upstream','setup-error')`;
      await tx`INSERT INTO ops_system_logs VALUES
        (1,'direct','openai.upstream_failover_switching'),(1,'direct','openai.upstream_failover_switching'),
        (1,'failed','upstream_failover_switching'),(1,'failed','failover_aborted_client_disconnected'),
        (1,'failed','failover_aborted_client_disconnected'),(2,'direct','failover_aborted_client_disconnected'),
        (2,'probe',NULL)`;
      const completed_at = new Date().toISOString();
      const facts = [
        { account_id: 1, completed_at, request_id: "probe", quality_ok: true, ttft_ms: 17, setup_keys: ["setup", "client:setup-error"] },
        { account_id: 1, completed_at, request_id: "failed-probe", quality_ok: false, error_marker: "no-available-account" },
      ];
      const run = (limit: number) => tx.unsafe(recentAccountAggregateQuery,
        [limit, null, null, 100, 8, 100, "0.1", "0.1", JSON.stringify(facts), "openai", "7"]);
      const [one, two, empty] = await run(3);
      expect(one.selected_calls).toBe(3);
      expect(one.ttft_values.map(Number)).toEqual([17, 200]);
      expect([one.success_requests, one.failure_requests, one.failover_requests,
        one.failover_recovered, one.failover_failed, one.failover_aborted].map(Number)).toEqual([2, 1, 2, 1, 1, 1]);
      expect(two.ttft_values.map(Number)).toEqual([600]);
      expect(Number(two.failover_requests)).toBe(0);
      expect(empty.selected_calls).toBe(0);
      expect(Number(empty.failover_aborted)).toBe(0);
      const [limited] = await run(2);
      expect(limited.ttft_values.map(Number)).toEqual([17]);
      expect(Number(limited.failover_recovered)).toBe(0);
    });
  } finally {
    await db.close();
  }
});
