import { expect, test } from "bun:test";
import { SQL } from "bun";
import { OperationsStore } from "./operations-store";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("closed rate days replace full scans without changing missing rates, edge days or late corrections", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false,true]) {
    const db = new SQL(url,{prepare,max:1});
    try {
      // Keep session-local fixtures on one connection. The real store owns
      // its read transaction, including commit/rollback of local settings.
      const tx = db;
      await db.unsafe("SET jit = on");
      await tx.unsafe(`
        CREATE TEMP TABLE api2business_upstream_usage_cache(account_id bigint,result jsonb);
        CREATE TEMP TABLE api2business_upstream_quota_samples (
          sampled_at timestamptz, wallet_key text, cny_per_usd numeric, account_cost_inputs jsonb
        );
        CREATE TEMP TABLE api2business_snapshots(
          snapshot_key text PRIMARY KEY, schema_version text, payload jsonb, captured_at timestamptz, updated_at timestamptz
        );
        INSERT INTO api2business_upstream_usage_cache VALUES (4,'{"walletKey":"x"}'), (8,'{"walletKey":"x"}');
        INSERT INTO api2business_upstream_quota_samples VALUES
          ('2026-03-03T02:00:00Z','retired',1,'[]'),
          ('2026-03-03T02:00:00Z','x',1,'[{"accountId":3,"costRateCnyPerApiUsd":0.1}]'),
          ('2026-03-06T15:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.5}]'),
          ('2026-03-10T18:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.6}]'),
          ('2026-03-11T00:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.6}]'),
          ('2026-03-11T05:33:00.000001Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.7}]'),
          ('2026-03-11T05:33:00.000002Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.8}]'),
          ('2026-03-11T07:00:00Z','y',0,'[{"accountId":4}]'),
          ('2026-03-11T09:00:00Z','z',2,'[{"accountId":2}]'),
          ('2026-03-12T02:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.5}]'),
          ('2026-03-12T12:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":6}]')
      `);
      const store = new OperationsStore("postgres://fixture",()=>tx,prepare,45000);
      const load = async () => {
        const rows = await store.observedCostRates("2026-03-10T12:00:00Z","2026-03-12T12:00:00Z");
        return Array.from(rows, (item:any) => [Number(item.account_id),item.rate_cny,item.wallet_rate_cny]);
      };
      const first = await load();
      const setting = async () => (await db.unsafe("SHOW jit"))[0].jit;
      expect(await setting()).toBe("on");
      expect(first).toEqual([[2,0.5,1],[2,0.6,1],[2,0.7,1],[2,0.8,1],[2,0.8,2],[2,0.5,1],[3,0.1,1],[8,null,1]]);
      expect(await load()).toEqual(first);
      const readDay = async () => (await tx`SELECT payload FROM api2business_snapshots WHERE snapshot_key='rate-day:2026-03-11'`)[0].payload;
      const day = await readDay();
      expect(day.events.length).toBe(5);
      // Same count, same wallet, corrected price must invalidate.
      await tx`UPDATE api2business_upstream_quota_samples SET cny_per_usd=3 WHERE wallet_key='z'`;
      expect((await load())[4]).toEqual([2,0.8,3]);
      expect((await readDay()).stamp).not.toEqual(day.stamp);
      await tx`DELETE FROM api2business_upstream_quota_samples WHERE wallet_key='y'`;
      expect(await load()).toContainEqual([4,null,1]);
      await tx`INSERT INTO api2business_upstream_quota_samples VALUES
        ('2026-03-11T13:00:00Z','x',1,'[{"accountId":2,"costRateCnyPerApiUsd":0.9}]')`;
      expect(await load()).toContainEqual([2,0.9,1]);
      // A falling account price and a falling wallet price arrive in
      // separate samples. A blank sample must carry both through unchanged.
      await tx.unsafe(`INSERT INTO api2business_upstream_quota_samples VALUES
        ('2026-03-11T12:00:00Z','a',0,'[{"accountId":9}]'),
        ('2026-03-11T12:00:01Z','a',3,'[{"accountId":9,"costRateCnyPerApiUsd":1.5}]'),
        ('2026-03-11T12:00:02Z','a',0,'[{"accountId":9,"costRateCnyPerApiUsd":0.2}]'),
        ('2026-03-11T12:00:03Z','a',1,'[{"accountId":9}]'),
        ('2026-03-11T12:00:04Z','a',0,'[{"accountId":9}]'),
        ('2026-03-11T12:00:05Z','a',0,'[{"accountId":9,"costRateCnyPerApiUsd":0.3}]')`);
      for (let pass=0; pass<2; pass++) {
        expect((await load()).filter(row=>row[0]===9)).toEqual([[9,1.5,3],[9,0.2,3],[9,0.2,1],[9,0.3,1]]);
      }
      // Other suites migrate public tables in this disposable database.
      // The missing-temp-table test must not fall through to a real table.
      await tx.unsafe("SET search_path = pg_temp");
      await tx.unsafe("ALTER TABLE api2business_upstream_usage_cache RENAME TO missing_cache");
      await expect(load()).rejects.toThrow("api2business_upstream_usage_cache");
      expect(await setting()).toBe("on");
    } finally { await db.close(); }
  }
}, 90000);
