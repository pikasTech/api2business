import { expect, test } from "bun:test";
import { SQL } from "bun";
import { grokSampleSql, oauthEconomicsQuery } from "./oauth-economics-query";
import { sampleGrokHistory } from "./oauth-history";
import type { Sub2ApiReadRequest, Sub2ApiReadClient } from "./sub2api-read-executor";

const request: Sub2ApiReadRequest = {
  key:"grok", kind:"accounts.oauth-economics", cacheMode:"bypass-cache", priority:"automatic",
  ...oauthEconomicsQuery("grok"), parameters:["","","","grok","","free","0.02"],
};

function fixture(read: (r: Sub2ApiReadRequest) => Promise<unknown[]>) {
  return {query: async (r: Sub2ApiReadRequest) => ({
    rows: await read(r), queryDurationMs:2, queueDurationMs:1, cached:false, deduplicated:false,
  })} as unknown as Sub2ApiReadClient;
}

test("weekly reads are serial, uncached and interrupted by a partial failure", async () => {
  const calls: string[] = [];
  let active=0, peak=0;
  const reads=fixture(async r => {
    expect(r.cacheMode).toBe("bypass-cache");
    expect(r.priority).toBe("automatic");
    peak=Math.max(peak,++active);
    await Bun.sleep(1);
    active--;
    calls.push(r.kind);
    if (r.kind==="oauth.grok.bounds") return [{ids:"1,2",oldest:"2026-10-25",today:"2026-12-01"}];
    if (calls.length===3) throw Error("history unavailable");
    return [];
  });
  await expect(sampleGrokHistory(reads,request,grokSampleSql)).rejects.toThrow("history unavailable");
  expect(peak).toBe(1);
  expect(calls).toEqual(["oauth.grok.bounds","oauth.grok.week","oauth.grok.week"]);
});

test("no history or a short history uses the regular query", async () => {
  for (const oldest of [null, "2026-12-01"]) {
    const reads=fixture(async r => {
      if (r.kind==="oauth.grok.bounds") return [{ids:"1", oldest,today:"2026-12-04"}];
      expect(r).toBe(request);
      return [{ok:true}];
    });
    const got=await sampleGrokHistory(reads,request,grokSampleSql);
    expect(got).toMatchObject({databaseQueries:2,queryDurationMs:4,queueDurationMs:2,rows:[{ok:true}]});
  }
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("staged Grok sampling preserves numeric values and current membership through changes", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false,true]) {
    const db = new SQL(url, {max:1,prepare});
    try {
      await db.begin(async tx => {
        await tx`CREATE TEMP TABLE accounts (id bigint PRIMARY KEY, credentials jsonb, status text, schedulable boolean,
          rate_limit_reset_at timestamptz, overload_until timestamptz, temp_unschedulable_until timestamptz,
          deleted_at timestamptz, platform text, type text) ON COMMIT DROP`;
        await tx`CREATE TEMP TABLE usage_logs (account_id bigint, input_tokens int, output_tokens int,
          actual_cost numeric, created_at timestamptz NOT NULL) ON COMMIT DROP`;
        await tx`SET LOCAL TIME ZONE 'America/New_York'`;
        await tx`INSERT INTO accounts SELECT i,'{}'::jsonb,'active',i<>2, CASE WHEN i=5 THEN now()+interval '1 day' END,
          NULL,NULL,CASE WHEN i=4 THEN now() END, CASE WHEN i=3 THEN 'openai' ELSE 'grok' END,'oauth'
          FROM generate_series(1,7) i`;
        await tx`INSERT INTO usage_logs SELECT 1+i%5, i, 2, i::numeric/10007,
          date_trunc('day',now(),'UTC') - i*interval '1 hour' FROM generate_series(0,2187) i`;
        await tx`INSERT INTO usage_logs VALUES (1,1,1,0.000000000123,now()-interval '16 days 1 microsecond'),
          (6,3,7,0.001,now()),(NULL,2,4,0.33,now())`;
        await tx`CREATE INDEX ON usage_logs(account_id,created_at)`;
        for (const setting of request.setupStatements ?? []) await tx.unsafe(setting);
        for (const changed of [false,true]) {
          let count=0;
          const reads=fixture(async r=>{
            if (r.kind==="oauth.grok.week") count++;
            if (changed && r.kind==="oauth.grok.reduce") {
              await tx`UPDATE accounts SET deleted_at=CASE WHEN id=2 THEN now() END WHERE id IN (2,4)`;
              await tx`DELETE FROM usage_logs WHERE account_id=1 AND created_at<now()-interval '30 days'`;
              await tx`INSERT INTO usage_logs VALUES (1,1,1,0.2,now()-interval '3 days'),
                (7,3,5,0.09,now()-interval '20 days'),(6,1,1,0.01,now())`;
              await tx`UPDATE usage_logs SET created_at=created_at-interval '1 microsecond',
                actual_cost=0.07 WHERE account_id=5 AND created_at<now()-interval '40 days'`;
            }
            return Array.from(await tx.unsafe(r.sql,r.parameters));
          });
          const staged=await sampleGrokHistory(reads,request,grokSampleSql);
          expect(count).toBe(14);
          expect(staged.databaseQueries).toBe(16);
          expect(staged.rows).toEqual(Array.from(await tx.unsafe(request.sql,request.parameters)));
        }
      });
    } finally { await db.close(); }
  }
}, 45000);
