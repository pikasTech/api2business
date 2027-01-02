import { joinRateSegments } from "./sales-rates";
import { expect,test } from "bun:test";
import { SQL } from "bun";
import { dailyCostSql } from "./observability-costs";
import { probeCostSql,probeRequestCostSql } from "./observability-probe-costs";
import { galleryKeyName,MONITOR_EMAIL } from "./probe-identity";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("daily and fixed cost reports partition debits by owner, not key/group names",async()=>{
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db = new SQL(url,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE users(id bigint PRIMARY KEY,email text);
      CREATE TEMP TABLE api_keys(id bigint PRIMARY KEY,name text);
      CREATE TEMP TABLE groups(id bigint PRIMARY KEY,name text);
      CREATE TEMP TABLE accounts(id bigint PRIMARY KEY,name text,platform text,type text,credentials jsonb,
        deleted_at timestamptz,status text,schedulable boolean,priority integer);
      CREATE TEMP TABLE usage_logs(id serial,account_id bigint,user_id bigint,api_key_id bigint,group_id bigint,
        created_at timestamptz,request_id text,actual_cost numeric,rate_multiplier numeric,model text,
        requested_model text,input_tokens int,output_tokens int,cache_read_tokens int,
        cache_creation_tokens int,total_cost numeric,output_cost numeric);
      INSERT INTO accounts VALUES (7,'main','openai','apikey','{}',null,'active',true,1);
      INSERT INTO users VALUES (1,'customer@example.org'),(2,'${MONITOR_EMAIL}'),
        (3,'API2BUSINESS-probe-old@sub2api.platform-infra.local');
      INSERT INTO api_keys VALUES (11,'${galleryKeyName}'),(12,'normal'),(99,'relay');
      INSERT INTO groups VALUES (20,'api2business-probe-7'),(21,'business');
      INSERT INTO usage_logs(account_id,user_id,api_key_id,group_id,created_at,request_id,actual_cost,rate_multiplier)
      SELECT 7,uid,k,g,'2026-02-02T00:00:00Z'::timestamptz + minutes*interval '1 minute',req,6,3
        FROM (VALUES (1,11,20,0,'customer'),(2,11,20,-30,'gallery'),(3,null,21,0,'legacy'),
          (2,12,21,1,'ordinary'),(2,99,20,2,'relay'),(2,11,20,30,'at-end')) t(uid,k,g,minutes,req)`);
    const args=["2026-02-01T23:30:00Z","2026-02-02T00:30:00Z",JSON.stringify([
      {account_id:7,at:"2026-02-02T00:00:00Z",rate_cny:1},
      {account_id:7,at:"2026-02-02T00:01:00Z",rate_cny:2},
    ]),"UTC","[99]"];
    // A longer display can expose a former wallet without making it valid
    // for the first usage after the new segment starts.
    const older=[{account_id:"7",at:"2026-02-01T22:00:00Z",wallet_rate_cny:9}];
    args[2]=JSON.stringify(joinRateSegments(older,JSON.parse(args[2]!),args[0]!));
    const daily=(await db.unsafe(probeCostSql,args))[0].facts.probeCosts;
    const direct=(await db.unsafe(dailyCostSql,args))[0].facts.costAccounts;
    const fixed=await db.unsafe(probeRequestCostSql,args);
    expect(direct).toMatchObject([{records:1,historical_cost_cny:2}]);
    expect(daily).toHaveLength(2);
    expect(daily).toContainEqual(expect.objectContaining({day:"2026-02-01",records:1,rate_fallback_records:1}));
    expect(daily).toContainEqual(expect.objectContaining({day:"2026-02-02",records:2,historical_cost_cny:6}));
    expect(fixed).toHaveLength(3);
    const byRequest=Object.fromEntries(fixed.map((r:Record<string,unknown>)=>[r.request_id,r]));
    expect(byRequest).toMatchObject({gallery:{is_iq:true,historical_cost_cny:null},
      legacy:{is_iq:false,historical_cost_cny:2},ordinary:{historical_cost_cny:4}});
  } finally { await db.close(); }
});
