import {expect, test} from "bun:test";
import {SQL} from "bun";
import {loadConfig} from "./config";
import {IdleAccountProbeService, idleProbeCandidatesSql} from "./idle-account-probe";
import {hotQualityStates} from "./probe-outcomes";
import {OperationsService} from "./operations-service";

const settings = loadConfig("config/api2business.example.yaml");
const codex = settings.operations.upstreamSchedulingV2!.scopes.codex!;
Object.assign(codex, {idleProbeMode:"codex-candy", fingerprintBatchSize:4, fingerprintThresholdPercent:95,
  idleProbeCandidateLimit:4, hotAccountWindowSeconds:900, hotAccountMinimumRequests:3, hotAccountProbeSlots:2,
  hotAccountRecoverySlots:1, hotAccountRecoveryPasses:2});
Object.assign(codex.features,{idleProbe:true,priorityAutomation:true});
settings.operations.writePolicy.enabled = true;
Object.assign(settings.sub2api.idleProbe,{requestJitterMinMs:0,requestJitterMaxMs:0});

function fact(i:number, confidence = 0.95, selection = "rotation") {
  return {account_id:7, selection, request_id:"r"+i, operation_id:"op"+i,
    mode:"codex-candy",trigger_type:"automatic",quality_ok:true,model:"m",
    fingerprint:{model:"m", bank:"v1", confidence, completed:3, reason:"scored",
      requests:[1,2,3].map(n=>({clientRequestId:i+"-"+n}))}};
}
const state = (...rows:Record<string,unknown>[]) => hotQualityStates(rows,0.95,2).get(7);
test("only observed hot quality failures start demotion, repeated or partial evidence cannot recover",()=>{
  const low = fact(1,0.94,"hot");
  const wrong = {...fact(1,1,"hot"),quality_ok:false,error_marker:"wrong_answer",cause:"reply",fingerprint:null};
  expect(state(wrong)).toMatchObject({reason:"candy",held:true});
  for (const cause of ["unknown","billing","routing","platform-billing","upstream-http"])
    expect(state({...wrong,cause})).toBeUndefined();
  expect(state({...wrong,error_marker:"unexpected_text"})).toMatchObject({held:true});
  for (const row of [{...low,trigger_type:"manual"}, {...low,selection:"rotation"}, {...low,fingerprint:null},
    {...low,fingerprint:{...low.fingerprint,completed:2}}, {...low,request_id:null}])
    expect(state(row)).toBeUndefined();
  const good = fact(2,1,"recovery");
  expect(state(good,low)).toMatchObject({held:true,reason:"fingerprint",passes:1});
  for (const row of [good,{...good,request_id:"duplicate"}, {...fact(3),fingerprint:null},
    {...fact(3),trigger_type:"manual"}, {...fact(3),reachability_only:true},
    {...fact(3),fingerprint:{...fact(3).fingerprint,bank:"v2"}}])
    expect(state(row,good,low)).toMatchObject({held:true,passes:1});
  expect(state(fact(3),good,low)).toMatchObject({held:false,passes:2,operationId:"op3"});
  expect(state(fact(4),fact(3,0.5),good,low)).toMatchObject({held:true,passes:1});
});

test("hot and zero-traffic recovery seats keep full automatic fingerprints and ordinary rotation",async()=>{
  const calls:number[] = [];
  const rows = [0,0,3,21,19,0].map((hot_account_request_count,i)=>({account_id:i+1,account_name:"test",
    account_status:"active",schedulable:true,platform:"openai",group_ids:[2],hot_account_request_count}));
  const service = new IdleAccountProbeService(settings,{query:async()=>({rows})} as never,null,{
    bindingLookup: () => ()=>({groupId:2}), automaticToolProbe:async (...args:unknown[])=>{
      calls.push((args[5] as {parallelism:number}).parallelism);
      return {ordinaryLogRecorded:true,qualityOk:true};
    },
  } as never,async()=>[{accountId:6,hotQuality:{held:true}}]);
  const out = await service.run([],1,"codex",true);
  expect(out.results).toMatchObject([{accountId:6,selection:"recovery"},{accountId:4,selection:"hot"},
    {accountId:5,selection:"hot"},{accountId:1,selection:"rotation"}]);
  expect(calls).toEqual([1,1,1,1]);
  const noTraffic = new IdleAccountProbeService(settings,{query:async()=>({rows:rows.map(r=>({...r,hot_account_request_count:0}))})} as never,null);
  expect((await noTraffic.plan([],"automatic","codex")).candidates).toMatchObject([1,2,3,4].map(accountId=>({accountId,selection:"rotation"})));
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("business heat includes other groups, excludes monitor, isolated probes, duplicates and expired calls",async()=>{
  const url = process.env.API2BUSINESS_DATABASE_URL!;
  if (!url.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const sql = new SQL(url,{max:1});
  try {
    await sql.unsafe(`
      CREATE TEMP TABLE accounts(id int primary key,name text,platform text,type text,credentials jsonb,priority int,status text,
        schedulable boolean,concurrency int,rate_limit_reset_at timestamptz,overload_until timestamptz,temp_unschedulable_until timestamptz,deleted_at timestamptz);
      CREATE TEMP TABLE users(id int,email text);
      CREATE TEMP TABLE groups(id int,name text,platform text,deleted_at timestamptz);
      CREATE TEMP TABLE account_groups(account_id int,group_id int);
      CREATE TEMP TABLE api_keys(id int,user_id int,name text);
      CREATE TEMP TABLE usage_logs(id serial,api_key_id int,account_id int,group_id int,user_id int,request_id text,created_at timestamptz,cache_read_tokens int);
      CREATE TEMP TABLE ops_error_logs(account_id int,group_id int,created_at timestamptz,error_message text,error_phase text,error_type text,error_body text,upstream_error_message text,upstream_error_detail text);
      INSERT INTO accounts SELECT id,'test','openai','apikey','{}',100,'active',true,3 FROM generate_series(1,2) id;
      INSERT INTO account_groups VALUES (1,2),(2,2),(2,132),(2,42);
      INSERT INTO groups VALUES (42,'api2business-probe-2','openai',null);
      INSERT INTO users VALUES (9,'monitor-user@sub2api.platform-infra.local');
      INSERT INTO api_keys VALUES (11,7,'api2business-probe-test'),(12,9,'normal');
      INSERT INTO usage_logs(account_id,group_id,api_key_id,request_id,created_at) VALUES
        (2,2,11,'key',now()),(2,2,12,'owner',now()),(2,2,13,'relay',now());
      INSERT INTO usage_logs(account_id,group_id,user_id,request_id,created_at) VALUES
        (2,132,7,'a',now()),(2,132,7,'a',now()),(2,2,7,'b',now()),(2,42,7,'c',now()),(2,2,9,'d',now()),(2,2,7,'e',now()-interval '1 hour');
    `).simple();
    const query = (window:number,idle=0)=>sql.unsafe(idleProbeCandidatesSql,["openai","2",60,1,null,false,false,"[]",true,"{}",window,"13",idle]);
    expect(await query(0)).toHaveLength(1);
    expect((await query(900))[0].business_idle).toBeNull();
    await sql.unsafe(`
      INSERT INTO usage_logs(account_id,group_id,user_id,request_id,created_at) VALUES
        (1,2,9,'monitor',now()),(1,42,7,'isolated',now()),(1,2,7,'old',now()-interval '25 hours');
      INSERT INTO usage_logs(account_id,group_id,api_key_id,request_id,created_at) VALUES
        (1,2,11,'key',now()),(1,2,12,'owner',now()),(1,2,13,'relay',now());
    `).simple();
    const [idle,active] = await query(900,86400);
    expect(idle).toMatchObject({account_id:1,business_idle:true,hot_account_request_count:0});
    expect(active).toMatchObject({account_id:2,business_idle:false,hot_account_request_count:2});
    await sql.unsafe("INSERT INTO usage_logs(account_id,group_id,user_id,request_id,created_at) VALUES (1,132,7,'business',now()-interval '23 hours')");
    expect((await query(900,86400))[0]).toMatchObject({business_idle:false,hot_account_request_count:0});
    expect((await query(900)).map((r:{account_id:number;hot_account_request_count:number}) => [r.account_id,r.hot_account_request_count])).toEqual([[1,0],[2,2]]);
  } finally {await sql.close();}
});

test("save before queued fast write, restrict to current round, verify native demotion and restoration",async()=>{
  const saved:Record<string,unknown>[] = [];
  const writes:Record<string,number>[] = [];
  let plan:Record<string,unknown> = {};
  let priority = 110;
  const service = new OperationsService(settings,{
    addIdleProbeRound:async (row:Record<string,unknown>)=>saved.push(row),
    withPriorityOptimizationQueue:async (fn:Function)=>fn({}),
    createPlan:async (row:Record<string,unknown>)=>{plan=row;return {id:"plan"};},
    getPlan:async()=>({...plan,status:"pending",expires_at:new Date(Date.now()+60000)}),
    finishPlan:async()=>({}),audit:async()=>{},
  } as never,{} as never,{
    readAccountPriorities:async()=>[{accountId:7,priority,accountType:"apikey"}],
    updatePriorities:async (data:Record<string,number>)=>{writes.push(data);priority=data["7"]!;},
  } as never);
  const probe = (service as unknown as {idleProbe:IdleAccountProbeService}).idleProbe;
  probe.run = async()=>({ok:true,attempted:1,succeeded:1,results:[{selection:"hot",hotAccountRequestCount:20,
    response:{accountId:7,requestKind:"single-tool",mode:"codex-candy",qualityOk:true}}]});
  service.v2PriorityState = async()=>{
    const op = saved.at(-1)!.operationId;
    const change = {accountId:7,profile:"codex",priorityMode:"hot-quality-demotion",change:"update",
      desiredPriority:op==="drop"?300:132,hotQuality:{operationId:op}};
    return {queryDurationMs:1,changes:[change,{...change,accountId:8,hotQuality:{operationId:"older"}},
      {...change,accountId:9,priorityMode:"fixed"},{...change,accountId:10,hotQuality:null}]};
  };
  for (const operationId of ["drop","restore"]) {
    const result = await service.runIdleProbe([],1,{scope:"codex",triggerType:"automatic",operationId});
    expect(result).toMatchObject({priority:{verifiedCount:1}});
    expect(saved.at(-1)).toMatchObject({requestEvidence:[{selection:"hot",hotAccountRequestCount:20}]});
  }
  await service.runIdleProbe([],1,{scope:"codex",triggerType:"manual",operationId:"manual"});
  expect(writes).toEqual([{"7":300},{"7":132}]);
});

test("a failed score read keeps eligible probes running and reports a bounded cause", async () => {
  const service = new IdleAccountProbeService(settings,{query:async()=>({rows:[{account_id:7,account_name:"test",
    account_status:"active",schedulable:true,platform:"openai",group_ids:[2],hot_account_request_count:12}]})} as never,null,
    {bindingLookup: () => ()=>({groupId:2}),automaticToolProbe:async()=>({ordinaryLogRecorded:true,qualityOk:true})} as never,
    async()=>{throw Error("read timeout sk-hidden postgresql://me:hidden@db/test Bearer hidden")});
  const result = await service.run([],1,"codex",true);
  expect(result).toMatchObject({attempted:1,succeeded:1,scoreWarning:expect.stringContaining("read timeout")});
  expect(JSON.stringify(result)).not.toContain("hidden");
});

test("unsuccessful priority results cannot report success or cause a second paid attempt", async () => {
  let attempts = 0;
  const service = new OperationsService(settings,{addIdleProbeRound:async()=>{}} as never,{} as never);
  service["idleProbe"].run = async()=>({ok:true,attempted:++attempts,results:[{selection:"hot",
    response:{accountId:7,requestKind:"single-tool",mode:"codex-candy",qualityOk:true}}]});
  for (const failure of [{ok:false,writeMode:"score-query-failed"},{ok:true,writeMode:"cycle-skipped"}]) {
    service.runV2AutomaticPriorityPlan = async()=>failure as never;
    const result = await service.runIdleProbe([],1,{scope:"codex",triggerType:"automatic",operationId:"test"});
    expect(result).toMatchObject({ok:false,priority:failure});
  }
  expect(attempts).toBe(2);
});
