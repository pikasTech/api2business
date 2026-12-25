import { expect, test } from "bun:test";
import { loadConfig } from "../../../../src/config";
import { parseArgs } from "./cli";
import { hotProbeReview } from "./hot-probe-review";
import { reviewScheduling } from "./scheduling-review";

const since = "2026-12-25T18:00:00Z";
const completed = "2026-12-25T18:01:00Z";
const done = "2026-12-25T18:01:01.510Z";
const sample = {accountId:7,selection:"hot",hotAccountRequestCount:77,answerRaw:"private",model:"model",
  qualityOk:true,mode:"codex-candy",cachePrefixFingerprint:"prefix",fingerprint:{
    stream:true,cacheMode:"full",cachePrefixFingerprint:"prefix",confidence:.9,reason:"scored",completed:3,
    model:"model",bank:"bank",requests:[1,2,3].map(i=>({requestId:"private"+i,cacheHit:i>1}))}};
const probe = {operationId:"observed",startedAt:since,completedAt:completed,triggerType:"automatic",
  attempted:3,errorSummary:'score snapshot: timeout {"api_key":"private value"}',
  requestEvidence:[sample,{accountId:2,selection:"rotation",mode:"codex-candy"}]};
const plan = {id:"plan",trigger_type:"automatic",created_at:completed,status:"applied",completed_at:done,
  probe_operation_id:"observed",changed_count:1,verified_count:1,probe_transitions:[
    {accountId:7,before:99,desired:300,selected:true,passes:0,required:2,held:true,reason:"fingerprint"}]};
const snapshot = {scope:"codex",ok:true,cache:{state:"refreshed",complete:true},data:{refreshedAt:since,
  complete:true,priorityHistory:[{...plan,id:"other",probe_operation_id:"other"},plan],
  probeHistory:{records:[{...probe,triggerType:"manual"},probe,probe]}}};

test("one review joins only exact IDs, distinguishes missing evidence and never displays payloads", () => {
  const result = hotProbeReview(snapshot, Date.parse(since), 4, [], .95);
  expect(result).toMatchObject({observed:1,rounds:[{counts:{hot:1,rotation:1},missingEvidence:1,
    accounts:[{accountId:7,confidence:.9,transition:{held:true,before:99,desired:300}}],
    errorSummary:expect.stringContaining("score snapshot: timeout"),
    priority:{id:"plan",afterRoundMs:1510,scoreUpdated:false},fingerprint:{scored:1,low:1,withoutFingerprint:1,cache:{hit:2,miss:1}}}]});
  expect(JSON.stringify(result)).not.toContain("private");
  const unmatched = hotProbeReview({...snapshot,data:{...snapshot.data,priorityHistory:[]}},Date.parse(since),1,[2],.95);
  expect(unmatched.rounds[0]).toMatchObject({priority:null,accounts:[{accountId:2,transition:null}]});
  expect(hotProbeReview(snapshot,Date.parse(done),2,[],.95).observed).toBe(0);
  expect(hotProbeReview({},0,1,[],.95).historyAvailable).toBeFalse();
});

test("summary uses a single snapshot, plan and native read even with selected accounts", async()=>{
  const config = loadConfig("config/api2business.example.yaml");
  Object.assign(config.operations.upstreamSchedulingV2!.scopes.codex!,{enabled:true,idleProbeMode:"codex-candy",
    candyMinimumPasses:3,hotAccountProbeSlots:2,fingerprintThresholdPercent:95});
  config.sub2api.priorityPlan.maximumPriority = 300;
  const calls:string[] = [];
  const client = {
    upstreamSchedulingV2Scopes:async()=>({ok:true,scopes:[{name:"codex",enabled:true,features:{priorityAutomation:true}}]}),
    upstreamSchedulingV2Snapshot:async()=>{calls.push("snapshot");return snapshot;},
    upstreamSchedulingV2Plan:async()=>{calls.push("plan");return {ok:true,scope:"codex",generatedAt:done,
      profile:{candyMinimumPasses:3,candyPendingCount:0,hotAccountRiskCount:1},
      changes:[{accountId:7,beforePriority:300,desiredPriority:300,priorityMode:"hot-quality-demotion",
        hotQuality:{held:true},candyPromotion:{passed:4,required:3}}]};},
    sub2ApiRead:async()=>{calls.push("native");return {rows:[{id:7,priority:300,status:"active",schedulable:true,
      external_usage:0,self_usage:0,unknown_usage:0,error_rows:0}]};},
  };
  const result = await reviewScheduling(client as never,config,"codex",since,1,[7],true);
  expect(result).toMatchObject({ok:true,hotProbes:{current:[{accountId:7,priority:300,held:true}]},promotion:{held:[7]}});
  expect(result).not.toHaveProperty("promotion.accounts");
  expect(calls).toEqual(["snapshot","plan","native"]);
});

test("history pagination points directly to the supported option",()=>{
  expect(()=>parseArgs(["--config","unused","accounts","idle-probe","history","--page-size","2"])).toThrow("--page N");
});
