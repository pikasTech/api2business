import {expect, test} from "bun:test";
import {fingerprintSampler, afterCandy} from "./fingerprint-sampling";
import {loadConfig} from "./config";
import {IdleAccountProbeService, type IdleProbeCandidate} from "./idle-account-probe";
import {FingerprintReview} from "../skills/api2business/scripts/src/fingerprint-review";

const settings = loadConfig("config/api2business.example.yaml");
const scope = settings.operations.upstreamSchedulingV2!.scopes.codex!;
Object.assign(scope, {idleProbeMode:"codex-candy",idleProbeModels:["model"],fingerprintBatchSize:4,
  fingerprintThresholdPercent:90,candyMinimumPasses:3,idleProbeCandidateLimit:4,hotAccountProbeSlots:2,
  hotAccountMinimumRequests:3,hotAccountRecoverySlots:1,hotAccountWindowSeconds:900,
  fingerprintHotEvery:5,fingerprintStableEvery:10});
Object.assign(settings.sub2api.idleProbe,{requestJitterMinMs:0,requestJitterMaxMs:0});
const candidate = {accountId:7,probeModel:"model",selection:"rotation",hotAccountRequestCount:0} as IdleProbeCandidate;
function fact(i:number, skip=false, confidence=0.9) {
  return {account_id:7,request_id:"r"+i,operation_id:"op"+i,mode:"codex-candy",trigger_type:"automatic",
    model:"model",quality_ok:true,reachability_only:false,fingerprint_skipped:skip,
    fingerprint:skip ? null : {model:"model",bank:"bank",confidence,completed:3,reason:"scored",
      requests:[1,2,3].map(n=>({clientRequestId:i+"-"+n}))}};
}
const history = (n:number) => Array.from({length:Math.max(n,5)},(_,i)=>fact(i,i<n-1));
const sample = (rows:Record<string,unknown>[]|null, extra:Partial<IdleProbeCandidate>={}) =>
  fingerprintSampler(scope,rows)({...candidate,...extra});

test("per-account cadence survives replay, unrelated rounds, duplicates and traffic changes",()=>{
  for (let n=1;n<=10;n++) {
    const rows = history(n);
    const all = [{...fact(-1),account_id:8},{...fact(-2),trigger_type:"manual"},rows[0]!,...rows];
    expect(sample(all)).toEqual({reason:"stable",every:10,round:n,scheduled:n===10});
    for (const extra of [{hotAccountRequestCount:3},{selection:"hot" as const}])
      expect(sample(all,extra)).toEqual({reason:"hot",every:5,round:n,scheduled:n>=5});
  }
  expect(sample(history(1).slice(0,3))).toMatchObject({reason:"warming",every:5});
  expect(sample(history(1).slice(0,2))).toMatchObject({scheduled:true});
});

test("never thin new, recovering, abnormal, low or missing evidence",()=>{
  const past = history(2);
  expect(sample(null).reason).toBe("history_unavailable");
  expect(sample([]).reason).toBe("new");
  expect(sample(past,{selection:"recovery"}).reason).toBe("recovery");
  expect(sample(past,{recovering:true}).reason).toBe("recovery");
  expect(sample(past,{probeModel:"different"}).reason).toBe("model_change");
  expect(sample([...history(1),fact(7,false,.89)]).reason).toBe("previous_low");
  for (const change of [{quality_ok:false},{reachability_only:true},{model:"other"},{fingerprint:null},
      {fingerprint:{...fact(50).fingerprint,completed:2}}])
    expect(sample([{...fact(50),...change},...past]).scheduled).toBeTrue();
  expect(sample([{...fact(12,false,.1),trigger_type:"manual"},...past]).scheduled).toBeFalse();
});

test("same-round anomalies override a skip, planned skips are neither missing nor scored",()=>{
  const plan=sample(history(1));
  const ok={ordinaryLogRecorded:true,qualityOk:true};
  expect(afterCandy(plan,ok)).toBe(plan);
  for (const change of [{ordinaryLogRecorded:false},{qualityOk:false}])
    expect(afterCandy(plan,{...ok,...change})).toMatchObject({scheduled:true,reason:"candy_anomaly"});
  const review = new FingerprintReview(.9);
  review.round("sample",[{...ok,mode:"codex-candy",accountId:7,fingerprintSampling:plan}]);
  expect(review.summary()).toMatchObject({sampling:{skipped:1,scheduled:0},withoutFingerprint:0,
    scored:0,roundsWithoutScores:0,invalidAccountIds:[]});
});

test("automatic selection uses persisted facts, read failure still probes, manual stays unchanged",async()=>{
  for (const fail of [false,true]) {
    const plans:unknown[]=[];
    const rows=[{account_id:7,account_name:"test",account_status:"active",schedulable:true,
      platform:"openai",group_ids:[2],hot_account_request_count:4}];
    const service=new IdleAccountProbeService(settings,{query:async()=>({rows})} as never,null,{
      bindingLookup:()=>()=>({groupId:2}),automaticToolProbe:async(...args:unknown[])=>{
        plans.push(args[5]);
        return {qualityOk:true,ordinaryLogRecorded:true};
      }
    } as never,async()=>[],async()=>{if(fail) throw Error("history unavailable");return history(2);});
    await service.run([],1,"codex",true);
    await service.run([],1,"codex",false);
    expect(plans).toMatchObject([{parallelism:1,sampling:{scheduled:fail,reason:fail?"history_unavailable":"hot"}},undefined]);
  }
});
