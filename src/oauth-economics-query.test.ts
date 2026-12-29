import { expect, test } from "bun:test";
import { SQL } from "bun";
import { oauthEconomicsQuery, oauthEconomicsSql } from "./oauth-economics-query";
import { readOAuthRuntime } from "./oauth-runtime-monitor";

test("the small live count enters the read queue before awaiting the independent history read", async () => {
  const starts: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const result = readOAuthRuntime("grok", {
    getOAuthRuntimeSamples: async (profile: string, hours: number) => {
      starts.push(profile + ":" + hours);
      await wait;
      return [];
    },
  } as never, {
    query: async ({key,cacheMode}: {key:string,cacheMode:string}) => {
      starts.push(key + ":" + cacheMode);
      await wait;
      return { rows: [{ schedulable_count: 7 }] };
    },
  } as never, 300);
  expect(starts).toEqual(["oauth-api-key-schedulable-count:bypass-cache","grok:9"]);
  release();
  expect(await result).toMatchObject({ok:true,profile:"grok",apiKeySchedulableCount:7,history:[]});
});

const membership = "WHERE usage.account_id = ANY(ARRAY(SELECT account_id FROM usage_targets))";

test("both account pools use the distinct target set and transaction-local planner settings", () => {
  expect(oauthEconomicsQuery.sql).toContain(membership);
  expect(oauthEconomicsQuery.setupStatements).toEqual(["SET LOCAL jit = off","SET LOCAL random_page_cost = 2"]);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("both OAuth plans preserve every value for active, excluded, archived and empty accounts", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const joined = oauthEconomicsSql.replace(membership, "JOIN usage_targets target ON target.account_id = usage.account_id");
  expect(joined).not.toBe(oauthEconomicsSql);
  for (const prepare of [false,true]) {
    const db = new SQL(url, {max:1,prepare});
    try {
      const prior = await db`SHOW random_page_cost`;
      await db.begin(async tx => {
        await tx`CREATE TEMP TABLE accounts (id bigint PRIMARY KEY, credentials jsonb, status text, schedulable boolean,
          rate_limit_reset_at timestamptz, overload_until timestamptz, temp_unschedulable_until timestamptz,
          deleted_at timestamptz, platform text, type text) ON COMMIT DROP`;
        await tx`CREATE TEMP TABLE usage_logs (account_id bigint, input_tokens int, output_tokens int,
          actual_cost numeric, created_at timestamptz) ON COMMIT DROP`;
        await tx`INSERT INTO accounts SELECT i,'{}'::jsonb,'active',i<>2, CASE WHEN i=5 THEN now()+interval '1 day' END,
          NULL,NULL,CASE WHEN i=4 THEN now() END, CASE WHEN i=3 THEN 'openai' ELSE 'grok' END,'oauth'
          FROM generate_series(1,6) i`;
        await tx`INSERT INTO usage_logs SELECT 1+i%5, i, 2, i::numeric/10007, now() - i*interval '1 minute'
          FROM generate_series(1,7000) i`;
        await tx`INSERT INTO usage_logs VALUES (7,0,20,0.011,now()),(NULL,2,4,0.33,now())`;
        await tx`CREATE INDEX ON usage_logs(account_id)`;
        const retired = Array.from({length: 1500}, (_, i) => i + 7);
        const sets = [
          ["","","","grok","","free","0.02"],
          ["1,4,7","2,3,7","2","grok","","free","0.02"],
          ["3,4,7","1,4,9","5","openai","oauth","","-1"],
          ["","","1,2,3,4,5,6","grok","","free","0.02"],
          [retired.join(","),retired.map(() => "0.1245789").join(","),"3","openai","oauth","","-1"],
        ];
        const run = async (text:string) => {
          const samples: Record<string,unknown>[][] = [];
          for (const params of sets) samples.push(Array.from(await tx.unsafe(text,params)));
          return samples;
        };
        const before = await run(joined);
        for (const setting of oauthEconomicsQuery.setupStatements) await tx.unsafe(setting);
        const after = await run(oauthEconomicsQuery.sql);
        expect(after).toEqual(before);
        expect(Number(after[0]?.find(r => r.scope === "pool")?.request_count)).toBe(4200);
        expect(Number(after[1]?.find(r => r.scope === "archived")?.request_count)).toBe(1401);
        expect(after[3]).toHaveLength(1);
        const archived = after[4]?.find(r => r.scope === "archived");
        expect(Number(archived?.request_count)).toBe(1);
        expect(Number(archived?.api_amount_usd)).toBe(0.011);
      });
      expect(await db`SHOW random_page_cost`).toEqual(prior);
    } finally { await db.close(); }
  }
}, 30000);
