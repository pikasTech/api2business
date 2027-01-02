import { expect, test } from "bun:test";
import { SQL } from "bun";
import { loadConfig } from "../../../../src/config";
import type { Sub2ApiReadRequest } from "../../../../src/sub2api-read-executor";
import { userRankingQuery } from "../../../../src/user-ranking-database";
import { followup } from "./patrol-followup";

const config = loadConfig("config/api2business.example.yaml");
Object.assign(config.lottery.eligibility, {
  statuses: [" Active "], excludedRoles: ["Staff"], identityFields: ["emailLocalPart"],
  excludedIdentities: ["Excluded"],
});
config.ranking.internalIdentities = [" INTERNAL "];
config.ranking.relayApiKeyIds = [91];
const midnight = "2026-12-19T16:00:00.000Z";
const cutoff = "2026-12-19T17:00:00.000Z";

async function today(read: (request: Sub2ApiReadRequest) => Promise<Record<string, unknown>[]>, end = cutoff) {
  const client = {
    observationGet: async () => ({ ok: true, id: "sample", window: { start: "2026-12-19T15:00:00Z", end } }),
    sub2ApiRead: async (request: Sub2ApiReadRequest) => ({ rows: await read(request) }),
  } as unknown as Parameters<typeof followup>[0];
  return followup(client, config, "sample", ["codex"], row => row, { only: "today" });
}

test("today binds the same window, rate array and relay IDs as ranking before eligibility filters", async () => {
  const reads: Sub2ApiReadRequest[] = [];
  const result = await today(async request => { reads.push(request); return [{ users: 1 }]; });
  expect(result.ok).toBe(true);
  expect(reads).toHaveLength(1);
  const request = reads[0]!;
  expect(request).toMatchObject({ priority: "manual", cacheMode: "bypass-cache", kind: "users.daily-ranking" });
  expect(request.parameters.slice(0, 5)).toEqual([midnight, "2026-12-20T01:00:00.000+08:00", "[]", midnight, "[91]"]);
  expect(request.sql).toContain(userRankingQuery);
  expect(Math.max(...Array.from(request.sql.matchAll(/\$(\d+)/g), m => Number(m[1])))).toBe(request.parameters.length);
  expect(request.sql).not.toContain("Excluded");
});

test("today keeps query failures distinct from empty usage", async () => {
  const result = await today(async () => { throw new Error("read queue unavailable"); });
  expect(result.ok).toBe(false);
  expect(result.errors.today).toBe("read queue unavailable");
  expect(result.results.today).toBeUndefined();
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL: today matches eligible daily rows, counts distinct requests and excludes relays and probes", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db = new SQL(url, { max: 1, prepare: false });
  try {
    await db.begin(async tx => {
      await tx`CREATE TEMP TABLE users(id bigint, username text, email text, role text, status text,
        balance numeric, deleted_at timestamptz) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE api_keys(id bigint, name text) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE groups(id bigint, name text) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE redeem_codes(used_by bigint,status text,type text,used_at timestamptz,
        code text,value numeric,id serial,notes text) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE payment_orders(user_id bigint, status text, pay_amount numeric, paid_at timestamptz,
        provider_key text,payment_type text,recharge_code text,
        completed_at timestamptz, created_at timestamptz) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE usage_logs(id bigint, user_id bigint, request_id text, account_id bigint,
        input_tokens bigint, output_tokens bigint, actual_cost numeric, rate_multiplier numeric,
        api_key_id bigint, group_id bigint, created_at timestamptz) ON COMMIT DROP`;
      await tx`INSERT INTO users SELECT i, CASE WHEN i=2 THEN ' Internal ' WHEN i=1 THEN 'Excluded' ELSE 'User' END,
        CASE i WHEN 3 THEN 'excluded@example.test' WHEN 4 THEN 'monitor-user@sub2api.platform-infra.local'
        WHEN 5 THEN 'api2business-probe-1@sub2api.platform-infra.local' ELSE 'reader@example.test' END,
        CASE i WHEN 6 THEN 'admin' WHEN 7 THEN 'staff' ELSE 'user' END,
        CASE WHEN i=8 THEN 'banned' ELSE 'Active' END, 0, CASE WHEN i=9 THEN now() END FROM generate_series(1,10) i`;
      await tx`INSERT INTO api_keys VALUES (92,'api2business-probe-key')`;
      await tx`INSERT INTO groups VALUES (93,'api2business-probe-group')`;
      await tx`INSERT INTO usage_logs SELECT i,i,'req',1,2,3,1.25,1,NULL,NULL,${midnight}::timestamptz
        FROM generate_series(1,10) i`;
      await tx`INSERT INTO usage_logs VALUES
        (11,1,'req',1,3,4,0.5,1,NULL,NULL,${midnight}::timestamptz),
        (12,1,NULL,1,1,1,0.75,1,NULL,NULL,${midnight}::timestamptz),
        (13,1,'relay',1,1,1,99,1,91,NULL,${midnight}::timestamptz),
        (14,1,'probe',1,1,1,99,1,92,NULL,${midnight}::timestamptz),
        (15,1,'group',1,1,1,99,1,NULL,93,${midnight}::timestamptz),
        (16,1,'late',1,1,1,99,1,NULL,NULL,${cutoff}::timestamptz),
        (17,1,'early',1,1,1,99,1,NULL,NULL,${midnight}::timestamptz - interval '1 microsecond')`;
      const read = async (q: Sub2ApiReadRequest) => Array.from(await tx.unsafe(q.sql, q.parameters)) as Record<string, unknown>[];
      const result = await today(read);
      expect(result.errors).toEqual({});
      const rows = await tx.unsafe(userRankingQuery, [midnight, cutoff, "[]", midnight, "[91]", "{}"]);
      const eligible = rows.filter((row: Record<string, unknown>) => [1,10].includes(Number(row.user_id)));
      expect(eligible).toHaveLength(2);
      const measured = result.results.today;
      expect(Object.keys(measured).sort()).toEqual(["actual_cost", "requests", "tokens", "users"]);
      expect(Number(measured.users)).toBe(eligible.length);
      for (const [field,total] of Object.entries({ requests: 3, tokens: 19, actual_cost: 3.75 })) {
        expect(Number(measured[field])).toBe(total);
        expect(eligible.reduce((sum: number, row: Record<string, unknown>) => sum + Number(row[field]), 0)).toBe(total);
      }
      const empty = await today(read, midnight);
      expect(empty.errors).toEqual({});
      expect(Object.values(empty.results.today).map(Number)).toEqual([0, 0, 0, 0]);
      expect(Object.values(empty.results.today)).not.toContain(null);
    });
  } finally { await db.close(); }
});
