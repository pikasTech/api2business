import {expect,test} from "bun:test";
import {parseArgs} from "./cli";
import {operationHelp} from "./operation-help";
import {followup} from "./patrol-followup";
import {collectPatrol} from "./patrol";

const window={start:"2026-12-15T21:42:29Z",end:"2026-12-15T23:42:29Z"};
const report={ok:true,id:"frozen",window,
  sub2api:{failed:9,taskScope:{failed:2,excludedLunaRequests:7}},
  consumptionStalls:{summary:{consumptionStalled:1,alerts:1},records:[
    {classification:"watch",accountId:8},{classification:"consumption-stalled",accountId:7,reasonCodes:["drop"]},
  ]}};
const config={lottery:{eligibility:{statuses:[],excludedRoles:[],identityFields:[],excludedIdentities:[]}},
  ranking:{internalIdentities:[]},operations:{upstreamManagement:{rechargeCandidates:{retiredSuppliers:[]}}}
} as unknown as Parameters<typeof followup>[1];

function fixture(calls:string[]) {
  return {
    observationGet:async(id:string)=>{calls.push(id);return report;},
    upstreamSchedulingV2Snapshot:async(scope:string)=>{
      calls.push("snapshot."+scope);
      return {ok:true,scope,data:{complete:true,accounts:[{accountId:7,currentlyAvailable:false},{accountId:8,currentlyAvailable:true}],
        priorityHistory:[{trigger_type:"manual",created_at:"c"},...["b","b","a"].map(created_at=>({trigger_type:"automatic",created_at}))]}};
    },
    observationProbeCosts:async(days:number,end:string)=>{calls.push(days+"/"+end);return {ok:true,asOf:end};},
    upstreamJob:async(id:string)=>{calls.push(id);return {ok:true,terminal:true,workflowId:"usage",state:"completed",
      result:{operation:"usage",targetCount:4,succeeded:3,failed:1,quotaProviderCoverage:[{provider:"example"}]}};},
    idleProbeCoverage:async(_:number,scope:string)=>{calls.push("coverage."+scope);return {scope,ok:true,missingCount:0};},
    sub2ApiRead:async()=>{calls.push("today");return {rows:[{users:1}]};},
    rankScores:async()=>{calls.push("scores");return {ok:true,accounts:[]};},
    upstreamTemplateCheck:async()=>{calls.push("templates");return {ok:true};},
    upstreamRechargeCandidates:async()=>{calls.push("recharge");return {ok:true,candidates:[]};},
    observationCosts:async()=>{calls.push("reserves");return {ok:true,window,wallets:[],timeZone:"UTC"};},
    upstreamUsageCacheRead:async()=>{calls.push("quota");return {ok:true,results:[]};},
  } as unknown as Parameters<typeof followup>[0];
}

test("只恢复原窗口一次，区分两轮自动调度、冻结停滞和当前账号状态",async()=>{
  const calls:string[]=[];
  const result=await followup(fixture(calls),config,"frozen",["a","a"],r=>r,{resume:true,workflowId:"usage"});
  expect(result.errors).toEqual({});
  expect(calls).toEqual(["frozen","snapshot.a","7/"+window.end,"today","scores","templates","recharge","reserves","usage","quota","coverage.a"]);
  expect(result.report).toMatchObject({id:"frozen",sub2api:{failed:2},allSub2api:{failed:9}});
  expect(result.snapshots?.a).toMatchObject({priority:{created_at:"b"},previousAutomaticAt:"a",
    stalledNow:[{accountId:7,currentlyAvailable:false}]});
  expect(result.results.workflow).toMatchObject({terminal:true,targetCount:4,succeeded:3,failed:1,quotaRefreshGroups:null});
});

test("只有指定来源被补查，非法选择不发请求",async()=>{
  const calls:string[]=[];
  const read=(only:string,resume=false)=>followup(fixture(calls),config,"frozen",["a","b"],r=>r,{only,resume});
  await expect(read("coverage.c")).rejects.toThrow("--only");
  await expect(read("today",true)).rejects.toThrow("--only");
  expect(calls).toEqual([]);
  expect((await read("report")).report?.id).toBe("frozen");
  expect(calls).toEqual(["frozen"]);
  const result=await read("coverage.b");
  expect(Object.keys(result.results)).toEqual(["coverage.b"]);
  expect(calls).toEqual(["frozen","frozen","coverage.b"]);
});

test("工作流 ID 不匹配时其余补查继续，常规补查不重复采集快照",async()=>{
  const calls:string[]=[];
  const result=await followup(fixture(calls),config,"frozen",["a"],r=>r,{workflowId:"other"});
  expect(result.errors.workflow).toContain("ID");
  expect(result.results.workflow).toBeUndefined();
  expect(result.results.today.users).toBe(1);
  expect(calls.some(c=>c.startsWith("snapshot"))).toBe(false);
});

test("保留结构化报错和过期探活桶，防止错误归入冻结窗口",async()=>{
  const result=await collectPatrol({
    observationReport:async()=>report,
    upstreamSchedulingV2Snapshot:async()=>({ok:false,error:{code:"TIMED_OUT",message:"已超时"}}),
    observationProbeCosts:async()=>({ok:true,asOf:window.start}),
  },["a"],window.start,window.end);
  expect(result.errors).toEqual({"snapshot.a":"TIMED_OUT: 已超时",probeCosts:"探活成本截止时刻不符"});
  expect(result.probeCosts?.asOf).toBe(window.start);
});

test("操作帮助与 CLI 参数一致，写操作不得吞掉恢复参数",()=>{
  for(const action of ["patrol","followup"])
    expect(operationHelp(["observability",action,"--help"])).toMatchObject({ok:true,command:"observability "+action});
  const args=["--config","config/api2business.yaml","observability"];
  expect(parseArgs([...args,"followup","--resume","--workflow-id","w"])).toMatchObject({resume:true,workflowId:"w"});
  expect(()=>parseArgs([...args,"patrol","--only","today"])).toThrow("followup");
});

test("只补指定的失败来源，去重并保留原始分项错误时间",async()=>{
  const calls:string[]=[];
  const client=fixture(calls);
  client.upstreamSchedulingV2Snapshot=async scope=>{
    calls.push("snapshot."+scope);
    return {ok:true,scope,data:{complete:false},cache:{state:"stale",complete:false,failedSections:["quota"],
      sections:{quota:{state:"stale",observedAt:window.start,error:"timeout"}}}};
  };
  const result=await followup(client,config,"frozen",["a","b"],r=>r,{only:"snapshot.b,probeCosts,coverage.b,snapshot.b"});
  expect(calls).toEqual(["frozen","snapshot.b","7/"+window.end,"coverage.b"]);
  expect(result.errors["snapshot.b"]).toContain("quota");
  expect(result.snapshots?.b?.failedSources.quota).toMatchObject({observedAt:window.start,error:"timeout"});
  expect(result.probeCosts?.asOf).toBe(window.end);
  expect(result.report).toBeUndefined();
  expect(Object.keys(result.results)).toEqual(["coverage.b"]);
});

test("单次补查按全批口径包含失败和未知调度，区分刷新与停调",async()=>{
  const calls:string[]=[];
  const client=fixture(calls);
  const failed={provider:"unknown",baseUrl:"https://opencode.ai/zen/go/v1",ok:false,schedulable:false,status:"active"};
  client.upstreamJob=(async()=>{
    calls.push("usage");
    return {ok:true,terminal:true,workflowId:"usage",result:{operation:"usage",results:[
      failed,{...failed,error:"x".repeat(130)},{...failed,ok:true,provider:"opencode-go"},
      {...failed,baseUrl:"https://other.example/v1"},{provider:"command-code",warning:"missing weekly"},
    ]}};
  }) as typeof client.upstreamJob;
  const response=await followup(client,config,"frozen",["a"],r=>r,{workflowId:"usage"});
  expect(calls.filter(k=>k==="usage")).toHaveLength(1);
  expect(response.results.workflow.quotaRefreshGroups).toEqual([
    {provider:"opencode-go",schedulable:false,ok:false,status:"active",count:2,sampleError:"x".repeat(120)+"…",sampleWarning:null},
    {provider:"opencode-go",schedulable:false,ok:true,status:"active",count:1,sampleError:null,sampleWarning:null},
    {provider:"command-code",schedulable:null,ok:null,status:null,count:1,sampleError:null,sampleWarning:"missing weekly"},
  ]);
});
