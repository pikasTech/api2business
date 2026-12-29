import {expect, test} from "bun:test";
import {SQL} from "bun";
import {loadConfig} from "./config";
import {marginAccounts,marginRates,marginSql,marginWindow} from "./upstream-margin";
import {userRankingParameters} from "./user-ranking-database";
import {OperationsStore} from "./operations-store";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("broker SQL applies reviewed cache and long tariffs, preserves source and distinct rolling counts",async()=>{
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db=new SQL(url,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE api2business_upstream_usage_cache(account_id bigint,result jsonb);
      CREATE TEMP TABLE api2business_upstream_quota_samples (
        sampled_at timestamptz, wallet_key text, cny_per_usd numeric, account_cost_inputs jsonb
      );
      CREATE TEMP TABLE api2business_snapshots(
        snapshot_key text PRIMARY KEY, schema_version text, payload jsonb, captured_at timestamptz, updated_at timestamptz
      );
      INSERT INTO api2business_upstream_quota_samples VALUES
        ('2026-03-10T00:00:00Z','https://a',1,'[{"accountId":1,"costRateCnyPerApiUsd":1,"source":"manual"},
          {"accountId":2,"costRateCnyPerApiUsd":1,"source":"detected"}]'),
        ('2026-03-10T22:00:00Z','https://a',1,'[{"accountId":1,"costRateCnyPerApiUsd":1,"source":"detected"}]');
      CREATE TEMP TABLE api_keys(id bigint, name text);
      CREATE TEMP TABLE groups(id bigint,name text);
      CREATE TEMP TABLE accounts(id bigint,platform text,schedulable boolean,status text,type text,deleted_at timestamptz,credentials jsonb);
      CREATE TEMP TABLE users(id bigint,role text,status text,email text,username text,deleted_at timestamptz);
      CREATE TEMP TABLE usage_logs(
        created_at timestamptz,user_id bigint,request_id text,id bigint,input_tokens int,output_tokens int,
        actual_cost numeric,rate_multiplier numeric,account_id bigint,api_key_id bigint,group_id bigint,
        cache_creation_tokens bigint, cache_read_tokens bigint,cache_read_cost numeric,output_cost numeric,total_cost numeric,model text
      );
      INSERT INTO accounts SELECT i,'openai',i<>3,'active',CASE WHEN i=4 THEN 'oauth' ELSE 'apikey' END,
        null,'{"base_url":"https://a"}' FROM generate_series(1,4) i;
      INSERT INTO users VALUES (1,'user','active','buyer@example.test','buyer',null),
        (2,'admin','active','admin@example.test','admin',null);
      INSERT INTO api_keys VALUES (1,'customer'),(2,'api2business-probe-1');
      INSERT INTO groups VALUES (1,'sales'),(2,'api2business-probe-2');
      INSERT INTO usage_logs
      SELECT at::timestamptz,uid,request_id,row_number() over(),0,0,4,4,account,key_id,gid,0,1000000,1,0.2,1,'m'
      FROM (VALUES
        ('2026-03-10T00:00:00Z',1,'duplicate',1,1,1),
        ('2026-03-10T22:00:00Z',1,'duplicate',1,1,1),
        ('2026-03-10T22:00:00Z',1,'long',2,1,1),
        ('2026-03-10T22:00:00Z',1,'probe-key',2,2,1),
        ('2026-03-10T22:00:00Z',1,'probe-group',2,1,2),
        ('2026-03-10T22:00:00Z',2,'admin',2,1,1),
        ('2026-03-10T22:00:00Z',1,'relay',2,3,1),
        ('2026-03-11T00:00:00Z',1,'outside',2,1,1)
      ) v(at,uid,request_id,account,key_id,gid)`);
    const store=new OperationsStore("postgres://fixture",()=>db,false,30000);
    const cfg=loadConfig("config/api2business.example.yaml");
    cfg.ranking.balanceUnitCny=0.25;
    cfg.ranking.accountCostCnyPerApiUsd={};
    const monitor=cfg.operations.upstreamManagement.quotaMonitor;
    const policy=monitor.upstreamMargin!;
    const window=marginWindow(policy,new Date("2026-03-11T00:00:00Z"));
    const rule={wallet:"https://a",models:["m"],since:window.start,extras:[]};
    monitor.walletReviews=[
      {...rule,accountId:1,price:{input:1,output:2,cacheRead:3}},
      {...rule,accountId:2,price:{above:200000,inputMultiplier:2,outputMultiplier:1.5}},
    ];
    const prices=new Map([1,2].map(id=>[id,{wallet:rule.wallet,rate:1,source:"detected"}]));
    for (let pass=0;pass<2;pass++) {
      const history=await store.observedCostRates(window.start,window.end);
      const rates=marginRates(history,cfg,window.start,prices);
      const rows=await db.unsafe(marginSql,userRankingParameters(window.start,window.end,window.recentStart,rates,[3]));
      const accounts=marginAccounts(rows,cfg,policy,prices);
      expect(accounts).toHaveLength(3);
      expect(accounts[0].total).toMatchObject({requests:1,records:2,unverifiedRecords:1,profitCny:-4,basis:6});
      expect(accounts[0].recent).toMatchObject({requests:1,unverifiedRecords:0,profitCny:-2});
      expect(accounts[0].cacheMix).toEqual([{model:"m",groupId:1,weightedTokens:8000000,chargedUnits:8}]);
      expect(accounts[1].total).toMatchObject({requests:1,profitCny:-0.9,reliable:true});
      expect(accounts[2].total.records).toBe(0);
    }
  } finally {await db.close();}
});
