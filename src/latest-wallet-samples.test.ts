import { expect, test } from "bun:test";
import { OperationsStore } from "./operations-store";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("latest successful CNY sample per wallet matches the full history, including missing USD", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false, true]) {
    const store = new OperationsStore(url, undefined, prepare);
    const sql = store["sql"];
    const prefix = "wallet-fixture-" + crypto.randomUUID();
    try {
      await store.migrate();
      for (const cnyOnly of [true, false]) {
        await sql`INSERT INTO api2business_upstream_quota_samples
          (sampled_at,wallet_key,account_id,schedulable,status,provider,probe_ok,
           remaining_usd,cny_per_usd,remaining_cny,source_queried_at,account_cost_inputs)
          SELECT '2026-01-01'::timestamptz+n*interval '1 minute', ${prefix}||wallet,
            n,true,'active','supplier',ok,usd,2,cny,now()-n*interval '1 day',
            jsonb_build_array(jsonb_build_object('accountId',n+100))
          FROM (VALUES
            ('a',1,true,NULL,20),('a',2,true,1,2),('a',3,false,6,12),('a',4,true,8,NULL),
            ('b',1,true,2,4),('b',2,true,NULL,0),('b',3,false,NULL,2),
            ('c',1,false,10,20),('d',1,true,7,NULL),('e',1,true,NULL,12),
            ('f',1,true,3,6),('f',2,true,4,8)
          ) AS observations(wallet,n,ok,usd,cny) WHERE (usd IS NULL)=${cnyOnly}`;
        const reference = await sql`SELECT DISTINCT ON (wallet_key)
          sampled_at,wallet_key,account_id,remaining_usd,cny_per_usd,remaining_cny,
          source_queried_at,account_cost_inputs,probe_ok
          FROM api2business_upstream_quota_samples
          WHERE probe_ok AND remaining_cny IS NOT NULL AND starts_with(wallet_key,${prefix})
          ORDER BY wallet_key,sampled_at DESC`;
        const actual = await store.getLatestSuccessfulUpstreamQuotaSamples();
        expect(Array.from(actual).filter(row => String(row.wallet_key).startsWith(prefix))).toEqual(Array.from(reference));
      }
    } finally {
      await sql`DELETE FROM api2business_upstream_quota_samples WHERE starts_with(wallet_key,${prefix})`;
      await store.close();
    }
  }
});
