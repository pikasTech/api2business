import {expect, test} from "bun:test";
import {fingerprintSampler, afterCandy} from "./fingerprint-sampling";
import {loadConfig} from "./config";
import {IdleAccountProbeService, type IdleProbeCandidate} from "./idle-account-probe";
import {FingerprintReview} from "./fingerprint-review";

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
  review.round("sample",[{...ok,mode:"codex-candy",accountId:7,fingerprintSampling:plan}],Date.now());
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

const idleScope = {...scope,fingerprintIdleWindowSeconds:86400,fingerprintIdleIntervalSeconds:3600};
const idle = {...candidate,businessIdle:true};
const stamp = "2027-01-02T00:00:00.000Z";
const low = fact(30,false,.6);
const fresh = {...fact(20),fingerprint:{...fact(20).fingerprint,completedAt:stamp}};
const retest = (age:number, rows:Record<string,unknown>[]=[fresh,low], c=idle, s=idleScope) =>
  fingerprintSampler(s,rows,()=>Date.parse(stamp)+age)(c);

test("idle historical lows use elapsed time, not round count or process uptime",()=>{
  const skipped = retest(3599999,[fact(1,true),fresh,low]);
  expect(skipped).toEqual({reason:"idle_previous_low",every:null,round:2,scheduled:false,
    lastFingerprintAt:stamp,intervalSeconds:3600,idleWindowSeconds:86400});
  expect(retest(3600000,[fact(1,true),fresh,low])).toMatchObject({reason:"idle_previous_low",scheduled:true});
  expect(retest(1,[{...low,fingerprint:{...low.fingerprint,completedAt:stamp}}]).scheduled).toBeFalse();
  expect(retest(-1).scheduled).toBeTrue();
  for (const change of [{qualityOk:false,ordinaryLogRecorded:true},{ordinaryLogRecorded:false,qualityOk:true}])
    expect(afterCandy(skipped,change)).toMatchObject({scheduled:true,reason:"candy_anomaly"});
  const review = new FingerprintReview(.9);
  const answer = {...idle,mode:"codex-candy",qualityOk:true,ordinaryLogRecorded:true,fingerprintSampling:skipped};
  review.round("idle",[answer],Date.parse(stamp)+3599999);
  const broken = new FingerprintReview(.9);
  for (const change of [{selection:"recovery"},{hotAccountRequestCount:1},{businessIdle:false},
    {qualityOk:false},{ordinaryLogRecorded:false},{fingerprint:{}},{fingerprintSampling:{...skipped,lastFingerprintAt:null}}])
    broken.round("bad",[{...answer,...change}],Date.parse(stamp)+1);
  broken.round("expired",[answer],Date.parse(stamp)+3600000);
  expect(broken.summary()).toMatchObject({invalidAccountIds:[7],sampling:{skipped:0,idleIssues:{
    not_idle_rotation:3,ordinary_unconfirmed:2,unexpected_fingerprint:1,invalid_reference_time:1,expired_reference:1}}});
  expect(review.summary()).toMatchObject({sampling:{idle:{skipped:1,scheduled:0}},withoutFingerprint:0,requests:0});
});

test("traffic, recovery, failed or mismatched evidence and disabled settings preserve full retest",()=>{
  for (const c of [{...idle,businessIdle:false},{...idle,hotAccountRequestCount:1},{...idle,recovering:true},
      {...idle,selection:"hot" as const},{...idle,selection:"recovery" as const},{...idle,probeModel:"other"}])
    expect(retest(1,undefined,c).scheduled).toBeTrue();
  expect(fingerprintSampler(idleScope,[fresh,low],()=>Date.parse(stamp))(candidate).scheduled).toBeTrue();
  for (const row of [{...fresh,quality_ok:false},{...fresh,reachability_only:true},fact(12),
      {...fresh,fingerprint:{...fresh.fingerprint,completedAt:"bad"}},{...fact(12,true),quality_ok:false},
      {...fact(12,true),fingerprint:{reason:"timeout"}},{...fact(12),fingerprint:null}])
    expect(retest(1,[row,fresh,low]).scheduled).toBeTrue();
  for (const patch of [{fingerprintHotEvery:1,fingerprintStableEvery:1},{hotAccountProbeSlots:0},{fingerprintIdleIntervalSeconds:0}])
    expect(retest(1,undefined,idle,{...idleScope,...patch}).scheduled).toBeTrue();
  expect(retest(1,[fresh,...history(1)]).reason).toBe("stable");
});
