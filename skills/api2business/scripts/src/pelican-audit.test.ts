import {test,expect} from "bun:test";
import {Database} from "bun:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import type {AppConfig} from "../../../../src/config";
import {auditSlots,attribute,adjacent,auditPelican} from "./pelican-audit";
import {operationHelp} from "./operation-help";
import {parseArgs} from "./cli";

const slot = 1798218000000;
const end = slot+60000;
const usage = (account_id:number, offset:number, duration_ms=10000, reasoning_effort="low") => ({
  account_id,created_at:new Date(end+offset).toISOString(),duration_ms,reasoning_effort,
  upstream_model:"actual",input_tokens:100,output_tokens:10,cache_read_tokens:null,hits:7,total:23,
});
const draw = usage(27,0,60000,"high");
const hops = [1,2,3].map(i=>usage(1668,i*10000));

test("audit accepts exact zoned times across midnight and rejects unused options",()=>{
  expect(auditSlots("2026-12-25T17:00+08:00,2026-12-26T00:00+08:00,2026-12-26T01:00+08:00,"+slot))
    .toEqual([1798189200000,1798214400000,slot]);
  for (const bad of ["0","1,","2026-02-30T00:00Z","2026-12-26T00:00","1e9"]) expect(()=>auditSlots(bad)).toThrow();
  expect(operationHelp(["pelican","audit","-h"])?.usage).toContain("--over-api");
  for (const args of [["--id","2","--id","3"],["--confirm"],["--start","1"]])
    expect(()=>parseArgs(["--config","a","pelican","audit",...args])).toThrow("pelican audit");
});

test("drawing and fingerprint routes stay independent, even for multiple challenge accounts",()=>{
  const result = attribute([draw,...hops],end,60000,"high",3);
  expect(result).toMatchObject({drawing:{state:"matched",request:{accountId:27,cacheReadTokens:null}},
    fingerprint:{state:"matched",accountId:1668},counts:{hits:7,total:23}});
  expect(attribute([draw,hops[0],hops[1],usage(27,30000)],end,60000,"high",3).fingerprint)
    .toMatchObject({state:"mixed",accountId:null});
  expect(attribute([draw,...hops,hops[2]],end,60000,"high",3))
    .toMatchObject({drawing:{state:"matched"},fingerprint:{state:"ambiguous"}});
  expect(attribute([draw,...hops],end,60000,"high",2).fingerprint.state).toBe("incomplete");
  expect(attribute([draw,hops[0],hops[1],usage(27,50000)],end,60000,"high",3).fingerprint.state).toBe("ambiguous");
});

test("duration, completion and effort must agree, duplicate rows never infer a drawing account",()=>{
  for (const rows of [[draw,draw],[...hops],[usage(27,0,8000,"high")],[usage(27,4000,60000,"high")],
    [usage(27,0,60000)]]) {
    expect(attribute(rows,end,60000,"high",3)).toMatchObject({drawing:{request:null},counts:null});
  }
});

test("history uses event time and accounts for missing earlier rounds without leaking unrelated fields",()=>{
  const record = {created_at:new Date(end).toISOString(),score_snapshot_age_seconds:12345,
    account_change:{profile:"codex",before_priority:100,desired_priority:100,private:"private"}};
  const result = adjacent([record,{...record,account_change:{profile:"other"}}],slot);
  expect(result).toMatchObject({before:null,after:{before:100,desired:100}});
  expect(JSON.stringify(result)).not.toMatch(/private|12345/);
});

test("only metadata and final attempt are needed, failed reads keep other slots and never echo errors",async()=>{
  const dir = mkdtempSync("/tmp/pelican-audit-");
  const config = {rootDirectory:dir,sub2api:{idleProbe:{isolation:{secretFile:"unused"}}},
    pelican:{groupId:42,timeoutMs:120000}} as AppConfig;
  try {
    using db = new Database(dir+"/pelican.sqlite");
    db.run("CREATE TABLE samples(slot INTEGER,group_id INTEGER,data TEXT)");
    for (const key of [slot,slot-3600000]) {
      db.run("INSERT INTO samples VALUES (?,42,?)",[key,JSON.stringify({slot:key,startedAt:key-5000,model:"requested",
        effort:"high",status:"ready",svg:"private",fingerprint:{completed:3,confidence:0.87},
        attempts:[{startedAt:key-5000,status:"timeout",durationMs:1000},{startedAt:key,status:"ready",durationMs:60000}]})]);
    }
    let calls = 0;
    const client = {
      sub2ApiRead:async()=>{
        if (calls++) throw Error("returned HTTP 503 private");
        return {rows:[draw,...hops]};
      },
      priorityHistory:async()=>{throw Error("returned HTTP 403 private");},
    } as unknown as Parameters<typeof auditPelican>[0];
    const result = await auditPelican(client,config,[slot,slot-3600000,1].join(","));
    expect(result.ok).toBeFalse();
    expect(result.results[0]).toMatchObject({state:"matched",priority:{issue:{source:"priority",reason:"returned HTTP 403"}}});
    expect(result.results[1]).toMatchObject({state:"unavailable",issue:{source:"usage",reason:"returned HTTP 503"}});
    expect(result.results[2]).toMatchObject({state:"sample_missing"});
    expect(JSON.stringify(result)).not.toContain("private");
    expect(calls).toBe(2);
  } finally { rmSync(dir,{recursive:true}); }
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("gateway query isolates the gallery key and half-open non-monitor window",async()=>{
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db = new Bun.SQL(url,{max:1,prepare:false});
  try {
    await db.begin(async tx=>{
      await tx`CREATE TEMP TABLE users(id int,email text)`;
      await tx`CREATE TEMP TABLE api_keys(id int,user_id int,name text)`;
      await tx`CREATE TEMP TABLE usage_logs(id int, user_id int, api_key_id int, group_id int,
        requested_model text, account_id int, created_at timestamptz, stream boolean DEFAULT true,
        duration_ms int, reasoning_effort text, upstream_model text,input_tokens int,output_tokens int,cache_read_tokens int)`;
      await tx`INSERT INTO users VALUES (1,'monitor'),(2,'other')`;
      await tx`INSERT INTO api_keys VALUES (10,1,'gallery'),(11,1,'other'),(12,2,'gallery')`;
      await tx`INSERT INTO usage_logs(id,user_id,api_key_id,group_id,requested_model,account_id,created_at) VALUES
        (1,1,10,42,'m',27,'2026-12-26 00:01Z'),(2,1,11,42,'m',28,'2026-12-26 00:01Z'),
        (3,2,12,42,'m',27,'2026-12-25 23:45Z'),(4,2,12,42,'m',27,'2026-12-26 00:15Z'),
        (5,2,12,42,'m',28,'2026-12-26 00:01Z'),(6,2,12,43,'m',27,'2026-12-26 00:01Z'),
        (7,2,12,42,'x',27,'2026-12-26 00:01Z')`;
      const sql = await Bun.file(new URL("../pelican-audit.sql",import.meta.url)).text();
      const rows = await tx.unsafe(sql,["monitor","gallery",42,"m","2026-12-26 00:00Z","2026-12-26 00:03Z",
        "2026-12-25 23:45Z","2026-12-26 00:15Z"]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({account_id:27,hits:1,total:2});
    });
  } finally {await db.close();}
});
