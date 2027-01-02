import { SQL } from "bun";
import { expect,test } from "bun:test";
import { channelHealth,channelHistorySql,summarizeChannel } from "./observability-channels";
import { observabilitySql } from "./observability-sql";
import { sourceCoverageSql } from "./observability-source-coverage";

const start="2026-12-25T04:08:45Z",end="2026-12-25T06:08:45Z";
const monitor={id:19,name:"UF",model:"main",protocol:"responses",cadence:600,jitter:0,since:start};

test("a recovery resets the current streak without hiding red or degraded samples",()=>{
  const samples=["failed","error","degraded","failed","operational"].map((status,i)=>({
    at:new Date(Date.parse(start)+600000*i).toISOString(),status,reason:"400",
  }));
  expect(summarizeChannel({...monitor,samples},end)).toMatchObject({
    checks:5,red:3,degraded:1,currentRed:0,longestRed:2,gap:true,reasons:{"400":3},
  });
  expect(summarizeChannel({...monitor,samples:[]},end)).toMatchObject({gap:true,lastAt:null});
});

test("an unavailable channel source reports a safe gap",async()=>{
  const result=await channelHealth({async query(){throw Error("private detail");}},{start,end});
  expect(result).toMatchObject({status:"unavailable",complete:false,channels:null});
  expect(JSON.stringify(result)).not.toContain("private detail");
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("native history and customer samples use separate identities, groups and boundaries",async()=>{
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if(!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db=new SQL(url,{max:1,prepare:false});
  try {
    await db.begin(async tx=>{
      await tx.unsafe(`CREATE TEMP TABLE channel_monitors(id int primary key,name text,primary_model text,
        api_mode text,interval_seconds int,jitter_seconds int,created_at timestamptz,enabled boolean,check_mode text);
        CREATE TEMP TABLE channel_monitor_histories(id int,monitor_id int,model text,checked_at timestamptz,status text,message text);
        INSERT INTO channel_monitors VALUES (19,'UF','main','responses',600,0,'${start}',true,'probe');
        INSERT INTO channel_monitor_histories SELECT n,19,'main','${start}'::timestamptz+n*interval '10 minutes',
          CASE WHEN n<2 THEN 'operational' ELSE 'failed' END,'upstream HTTP 400: private detail'
          FROM generate_series(0,12) n;
        INSERT INTO channel_monitor_histories VALUES (14,19,'other','${start}','error','timeout');`);
      const [row]=await tx.unsafe(channelHistorySql,[start,end]);
      expect(JSON.stringify(row)).not.toContain("private detail");
      expect(summarizeChannel(row,end)).toMatchObject({checks:12,red:10,currentRed:10,longestRed:10,gap:false,reasons:{"400":10}});

      await tx.unsafe(`CREATE TEMP TABLE users(id bigint,email text,role text);
        CREATE TEMP TABLE api_keys(id bigint,user_id bigint,name text,group_id bigint);
        CREATE TEMP TABLE groups(id bigint,name text);
        CREATE TEMP TABLE accounts(id bigint,name text,type text,platform text,credentials jsonb,deleted_at timestamptz);
        CREATE TEMP TABLE usage_logs(id int,account_id bigint,group_id bigint,api_key_id bigint,created_at timestamptz,
          request_id text,requested_model text,model text,upstream_model text,stream boolean,first_token_ms int,
          actual_cost numeric,rate_multiplier numeric,user_id bigint);
        CREATE TEMP TABLE ops_error_logs(id int,account_id bigint,group_id bigint,api_key_id bigint,created_at timestamptz,
          request_id text,requested_model text,model text,upstream_model text,error_phase text,error_type text,
          status_code int,upstream_status_code int,network_error_type text,inbound_endpoint text,is_business_limited boolean,
          error_message text,error_body text,upstream_error_message text,upstream_error_detail text);
        CREATE TEMP TABLE ops_system_logs(id int,account_id bigint,api_key_id bigint,created_at timestamptz,
          request_id text,client_request_id text,model text,extra jsonb,message text);
        INSERT INTO users VALUES (1,'internal','admin'),(2,'external','user');
        INSERT INTO api_keys VALUES (1,1,'monitor'),(2,2,'regular'),(3,2,'api2business-probe-test');
        INSERT INTO usage_logs SELECT n,10,CASE WHEN n=4 THEN 42 ELSE 727 END,LEAST(n,3),
          '${start}','ok'||n,NULL,'main',NULL,true,n*10,1,1,LEAST(n,2) FROM generate_series(1,4) n;
        UPDATE usage_logs SET api_key_id=2 WHERE id=4;
        INSERT INTO ops_error_logs(id,group_id,api_key_id,created_at,request_id,status_code)
          SELECT n,727,n,'${start}','err'||n,400 FROM generate_series(1,3) n;
        INSERT INTO ops_system_logs(id,api_key_id,created_at,request_id,message)
          VALUES(1,1,'${start}','missing','openai_usage.success_missing_usage');`);
      const [report]=await tx.unsafe(observabilitySql,[start,end,"[]","[727]","[]"]);
      // A test-like key is isolated from SLO samples, but its customer debit
      // still belongs in the non-probe cost ledger.
      expect(report.facts).toMatchObject({costAccounts:[{records:4}],succeeded:2,failed:1,excludedAdminRecords:2,excludedProbeRecords:2,
        taskScope:{succeeded:2,failed:1},ultraFast:{succeeded:1,failed:1,ttftP95Ms:20,costAccounts:[{records:2}]}});
      const [warnings]=await tx.unsafe(sourceCoverageSql,[start,end,"[]"]);
      expect(warnings.coverage).toMatchObject({excludedAdminRecords:1,unrepresentedRequests:0});
    });
  } finally {await db.close();}
});
