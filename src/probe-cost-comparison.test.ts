import {expect,test} from "bun:test";
import {compareProbeCosts} from "./probe-cost-comparison";
import {observationWindow,OperationalObservability} from "./operational-observability";
import {loadConfig} from "./config";

const start="2026-02-02T00:00:00.000Z", end="2026-02-02T00:30:00.000Z";
const window=observationWindow(start,end);
const before="2026-02-01T23:30:00.000Z";
const entry=(id:string,at:string,extra={})=>({operation_id:id,trigger_type:"automatic",scope:"codex",
  started_at:at,attempted_count:1,evidence:{accountId:7,requestId:id},...extra});
const cost=(id:string,at=start,extra={})=>({id,account_id:7,request_id:id,created_at:at,first_at:at,platform:"openai",
  records:1,historical_records:1,historical_cost_cny:1,cache_read_tokens:12,...extra});

test("charge clock, round clock, scope, IQ, manual, alias collisions and duplicate ledger IDs stay distinct",()=>{
  const rows=[cost("at-end",end),cost("prior",before),cost("late"),cost("late"),cost("client:tool"),
    cost("manual"),cost("other"),cost("ambiguous"),cost("gallery",start,{is_iq:true}),
    cost("wrong-account",start,{account_id:8,platform:"another"}),cost("unpriced",start,{
      cache_read_tokens:null,historical_records:0,historical_cost_cny:null,rate_fallback_records:1,fallback_cost_usd:2})];
  const evidence=[entry("prior",before),entry("late",before),entry("auto",start,{evidence:JSON.stringify({
    accountId:7,requests:[{clientRequestId:"tool"},{requestId:"unpriced"}],fingerprint:{requests:[{requestId:"absent"}]},
  })}),entry("manual",start,{trigger_type:"manual"}),entry("other",start,{scope:"claude"}),
    entry("ambiguous",start),entry("second",start,{evidence:{accountId:7,clientRequestId:"ambiguous"}}),
    entry("wrong-account",start),entry("at-end",end),entry("empty",start,{evidence:null,status:"failed"})];
  const result=compareProbeCosts(rows,evidence,[{account_id:7,result:{billingMultiplier:{value:2,observedAt:end}}}],
    window,"codex","openai");
  expect(result.previous).toMatchObject({start:before,end:start,total:{requests:1,costCny:1},automatic:{rounds:2,questions:2}});
  expect(result.current).toMatchObject({start,end,total:{requests:8,knownCostCny:7,costCny:null,missingRecords:1},
    automatic:{rounds:5,questions:4,failedRounds:1,missingQuestions:1,requests:3,ordinaryHops:5,fingerprintHops:1,
      cacheHits:2,cacheUnknown:1,withoutDebit:4,ordinary:{requests:3},fingerprint:{requests:0,costCny:null}},
    manual:{requests:1,questions:1},otherScopes:{requests:1},iqTest:{requests:1},unmatched:{requests:2},
    unmatchedPlatform:{requests:1},ambiguous:1});
  expect(result.delta.totalCostCny).toBeNull();
  expect(JSON.stringify(result)).not.toContain("client:tool");
});

test("only a fully billed prior automatic same-model sample estimates a valid skip",()=>{
  const ref="2026-02-01T23:25:00.000Z";
  const common={mode:"codex-candy",accountId:7,model:"m",qualityOk:true,ordinaryLogRecorded:true,cachePrefixFingerprint:"prefix"};
  const previous=entry("old",ref,{evidence:{...common,fingerprint:{completedAt:ref,reason:"scored",completed:3,
    bank:"bank",model:"m",confidence:.5,requests:["a","b","c"].map(requestId=>({requestId}))}}});
  const skip=entry("now",start,{evidence:{...common,requestId:"now",businessIdle:true,hotAccountRequestCount:0,
    selection:"rotation",fingerprintSampling:{reason:"idle_previous_low",scheduled:false,intervalSeconds:3600,
      idleWindowSeconds:86400,lastFingerprintAt:ref}}});
  const bills=[cost("a",ref),cost("b",ref),cost("c",ref),cost("now")];
  const current=compareProbeCosts(bills,[previous,skip],[],window,"codex").current;
  expect(current).toMatchObject({total:{requests:1,costCny:1},automatic:{costPerQuestionCny:1,costPerHourCny:2},
    idleEstimate:{skipped:1,matched:1,estimatedAvoidedCny:3,referenceRequests:3}});
  expect(compareProbeCosts(bills.slice(1),[previous,skip],[],window,"codex").current.idleEstimate.estimatedAvoidedCny).toBeNull();
  expect(compareProbeCosts(bills,[{...previous,trigger_type:"manual"},skip],[],window,"codex").current.idleEstimate.missing).toBe(1);
});

test("failed sources retain independent totals with explicit redacted errors",async()=>{
  const config=loadConfig("config/api2business.example.yaml");
  const store={observedCostRates:async()=>[],getUpstreamUsageCache:async()=>[],
    idleProbeRequestEvidence:async()=>{throw {error:{code:"ROUND_TIMEOUT",message:"timeout sk-sensitive"}};}};
  const svc=new OperationalObservability(config,store as never,{query:async()=>({rows:[cost("a")]})} as never);
  const report=await svc.compareProbeCosts(start,end,"codex");
  expect(report).toMatchObject({ok:false,errors:{rounds:expect.stringContaining("ROUND_TIMEOUT timeout")},current:{total:{costCny:1}}});
  expect(JSON.stringify(report)).not.toContain("sensitive");
  expect(report).not.toHaveProperty("current.automatic");
  await expect(svc.compareProbeCosts(start,end,"invalid")).rejects.toThrow("scope");
  await expect(svc.compareProbeCosts("2026-01-30T00:00:00Z",end,"codex")).rejects.toThrow("24 hours");
});

test("human output keeps errors and incomplete pricing distinct from a confirmed zero",async()=>{
  const {formatProbeCosts}=await import("../skills/api2business/scripts/src/probe-cost-output");
  const report=compareProbeCosts([cost("zero",before,{historical_cost_cny:0}),
    cost("gap",start,{historical_records:0,historical_cost_cny:null,rate_fallback_records:1})],[],[],window,null);
  const output=formatProbeCosts({...report,errors:{walletCache:"unavailable sk-hidden"}});
  expect(output).toContain("¥0.000000");
  expect(output).toContain("缺价 1 笔");
  expect(output).toContain("walletCache 读取失败");
  expect(output).not.toContain("sk-hidden");
  expect(output).toContain("全平台 未知");
});
