import { expect, test } from "bun:test";
import { SQL } from "bun";
import { pricedUsageSql, usageAggregatesSql } from "./user-ranking-database";
import { usageAmounts, usageMargin } from "./usage-margin";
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
        return Array.from(rows, (item:{account_id:unknown; rate_cny:unknown; wallet_rate_cny:unknown}) => [Number(item.account_id),item.rate_cny,item.wallet_rate_cny]);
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
      // A new wallet first appeared in the newer segment. The old
      // segment must never append a wallet-only event at that same time.
      await tx.unsafe(`INSERT INTO api2business_upstream_usage_cache VALUES (10,'{"walletKey":"new"}');
        INSERT INTO api2business_upstream_quota_samples VALUES
          ('2026-03-11T00:00:00Z','new',1,'[{"accountId":10,"costRateCnyPerApiUsd":0.14}]')`);
      const older = await store.observedCostRates("2026-03-04T00:00:00Z","2026-03-11T00:00:00Z");
      expect(older.some((row:{account_id:unknown}) => Number(row.account_id) === 10)).toBeFalse();
      expect((await load()).filter(row=>row[0]===10)).toEqual([[10,0.14,1]]);
      // Run the real ranking SQL against both a single batch and a
      // stitched series. Account 8 legitimately has only a wallet price.
      await tx.unsafe(`CREATE TEMP TABLE api_keys(id bigint, name text);
        CREATE TEMP TABLE groups(id bigint, name text);
        CREATE TEMP TABLE usage_logs(
          created_at timestamptz,user_id bigint,request_id text,id bigint,input_tokens int,output_tokens int,
          actual_cost numeric,rate_multiplier numeric,account_id bigint,api_key_id bigint,group_id bigint
        );
        INSERT INTO usage_logs VALUES
          ('2026-03-11T00:00:00Z',1,'a',1,0,0,15,1.5,10,null,null),
          ('2026-03-11T00:00:01Z',1,'b',2,0,0,1,1,8,null,null)`);
      const recent = await store.observedCostRates("2026-03-11T00:00:00Z","2026-03-12T12:00:00Z");
      for (const series of [recent,[...older,...recent]]) {
        const [row] = await tx.unsafe(`${pricedUsageSql} SELECT ${usageAggregatesSql} FROM priced l WHERE $4::text IS NOT NULL`,
          ["2026-03-11T00:00:00Z","2026-03-12T12:00:00Z",JSON.stringify(series),"Asia/Shanghai","[]"]);
        const margin = usageMargin([usageAmounts(row)],0.25);
        expect(margin).toMatchObject({records:2, missingRecords:0, walletRateRecords:1, walletRateCostCny:1});
        expect(margin.costCny).toBeCloseTo(2.4);
        expect(margin.margin).toBeCloseTo(0.4);
      }
      // Carry the latest pre-window price, not the first one in the lookback.
      // Account and wallet prices may change independently on a closed day.
      await tx.unsafe(`INSERT INTO api2business_upstream_quota_samples VALUES
        ('2026-03-11T01:00:00Z','early',1,'[{"accountId":11,"costRateCnyPerApiUsd":0.17}]'),
        ('2026-03-11T10:00:00Z','later',2,'[{"accountId":11,"costRateCnyPerApiUsd":0.11}]'),
        ('2026-03-11T11:00:00Z','later',3,'[{"accountId":11}]'),
        ('2026-03-12T05:30:00Z','later',3,'[{"accountId":11,"costRateCnyPerApiUsd":0.15}]')`);
      const since = "2026-03-12T05:00:00.000Z";
      for (let pass=0; pass<2; pass++) {
        const window = await store.observedCostRates(since,"2026-03-12T07:00:00Z");
        const events = Array.from(window as Record<string,unknown>[]).filter(e=>Number(e.account_id)===11);
        expect(events.map(e=>[new Date(String(e.at)).toISOString(),e.rate_cny,e.wallet_rate_cny,e.wallet_key]))
          .toEqual([[since,0.11,3,"later"],["2026-03-12T05:30:00.000Z",0.15,3,"later"]]);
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
