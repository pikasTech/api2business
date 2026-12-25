import { expect, test } from "bun:test";
import { buildAccountPriorityPlan } from "./account-priority-plan";
import { loadConfig } from "./config";
import { candyAttempts, candyPasses, candyScores } from "./probe-outcomes";

const example = loadConfig("config/api2business.example.yaml");
function fixture() {
  const config = structuredClone(example);
  const scope = config.operations.upstreamSchedulingV2!.scopes.codex!;
  scope.idleProbeMode = "codex-candy";
  scope.features.idleProbe = true;
  const plan = config.sub2api.priorityPlan;
  Object.assign(plan, { fixedPriorities: {}, reservePolicies: {}, costWeight: 10, maximumPriority: 300 });
  const run = (...accounts: Record<string, unknown>[]) => {
    const result = buildAccountPriorityPlan({ accounts }, config);
    const changes = result.changes as Record<string, any>[];
    return { result, changes, change: (id: number) => changes.find(row => row.accountId === id) };
  };
  return { scope, plan, run };
}
function account(id: number, valid = 0, wrong = 0) {
  return {
    accountId: id, platform: "openai", groupIds: [2,3], accountName: "test", priority: 100,
    currentAvailable: true, score: 98, observedAttempts: 1000, failureRate: 0, failoverRate: 0, ttftP95Ms: 2000,
    confidence: "high", usage: {costRateCnyPerApiUsd: 0.1},
    scoreComponents: {reliability: 49, latency: 49, weights: {reliability: 50, latency: 50}},
    ...(valid ? {candy: {valid, wrong, penalty: 60 * wrong / Math.max(3,valid)}} : {}),
  };
}

test("Codex requires complete passes, removes under-sampled accounts from pricing and can demote", () => {
  const {run} = fixture();
  const {result,change} = run(account(1), account(2,1), {...account(3,5,3), usage:{costRateCnyPerApiUsd: 0.8}},
    {...account(4,5,2),priority:300}, account(5,3));
  expect(result).toMatchObject({candyPendingCount:3, eligibleCount:2,
    costRange:{minimumCostRateCnyPerApiUsd:0.1, maximumCostRateCnyPerApiUsd:0.1}});
  for (const id of [1,2,3]) expect(change(id)).toMatchObject({
    priorityMode:"candy-insufficient-passes", desiredPriority:300, change:"update", candyPromotion:{passed:id-1, required:3},
  });
  expect(change(4)?.desiredPriority).toBeLessThan(300);
  expect(change(4)?.candyPromotion).toEqual({passed:3,required:3});
  expect(change(4)?.combinedScore).toBeLessThan(change(5)?.combinedScore);
});

test("cold start, exploration, no cost evidence and idle-probe pause cannot bypass minimum passes", () => {
  const {run,scope,plan} = fixture();
  scope.features.idleProbe = false;
  scope.candyMinimumPasses = 4;
  for (const explorationWeight of [0,2]) {
    plan.explorationWeight = explorationWeight;
    const {change} = run({...account(1,3),score:null,observedAttempts:0, priority:300}, {...account(2,4),usage:null});
    expect(change(1)).toMatchObject({change:"noop",desiredPriority:300,priorityMode:"candy-insufficient-passes",
      candyPromotion:{passed:3,required:4}});
    expect(change(2)?.priorityMode).toBe("topk-tail");
  }
});

test("fixed, OAuth, other platforms and non-candy scopes retain their own policy", () => {
  const {run,scope,plan} = fixture();
  plan.fixedPriorities = {"1":123};
  const {change} = run(account(1), {...account(2),accountType:"oauth"},
    {...account(3),platform:"grok",groupIds:example.sub2api.grokPriorityPlan.eligibleGroupIds});
  expect(change(1)).toMatchObject({priorityMode:"fixed",desiredPriority:123});
  expect(change(2)).toBeUndefined();
  expect(change(3)?.profile).toBe("grok");
  expect(change(3)).not.toHaveProperty("candyPromotion");
  scope.idleProbeMode = "math";
  expect(run(account(4,1)).change(4)?.desiredPriority).toBeLessThan(300);
});

test("a later link between client and gateway IDs cannot turn two passes into three", () => {
  const passed = {account_id:1, mode:"codex-candy",trigger_type:"automatic",quality_ok:true};
  const link = {...passed, request_id:"gateway",client_request_id:"client"};
  const independent = {...passed,request_id:"other"};
  const client = {...passed,client_request_id:"client"};
  const gateway = {...passed,request_id:"gateway"};
  for (const sequence of [[client,gateway,independent,link], [link,gateway,client,independent],
    [gateway,independent,client,{...link,quality_ok:false,error_marker:"call_count"}]]) {
    const facts = [...sequence, {...link,account_id:2}];
    expect(candyAttempts(facts).get(1)?.total).toBe(2);
    expect(candyPasses(candyScores(facts).get(1) ?? null)).toBe(2);
    expect(candyPasses(candyScores(facts).get(2) ?? null)).toBe(1);
  }
});

test("automatic exceptions displace older passes in the newest five attempts", () => {
  const pass = {account_id:1, mode:"codex-candy",trigger_type:"automatic",quality_ok:true,request_id:"1",client_request_id:"client:1"};
  const a = [pass,{...pass,request_id:null},{...pass,client_request_id:null}];
  expect(candyAttempts(a).get(1)?.total).toBe(1);
  const facts = [...a, {...pass,client_request_id:null,request_id:" "},
    {...pass,client_request_id:null,request_id:"2",trigger_type:"manual"},
    {...pass,client_request_id:null,request_id:"3",quality_ok:false,reachability_only:true,cause:"upstream-link"},
    {...pass,client_request_id:null,request_id:"4",quality_ok:false,error_marker:"call_count"},
    {...pass,client_request_id:null,request_id:"5",quality_ok:false,error_marker:"http_500",cause:"upstream-http"},
    ...[false,true,false,false,true].map((quality_ok,i)=>({...pass,client_request_id:null,
      quality_ok,request_id:String(6+i),error_marker:quality_ok ? null : "wrong_answer"}))];
  const verdict = candyScores(facts).get(1)!;
  expect(verdict).toEqual({valid:5,wrong:1,abnormal:3,penalty:48});
  expect(candyPasses(verdict)).toBe(1);
  for (const bad of [null, {valid:3,wrong:2,abnormal:2}, {valid:99,wrong:0}, {valid:3,wrong:-1}, {valid:3.1,wrong:0}, {valid:3}]) {
    expect(candyPasses(bad)).toBe(0);
  }
});

test("dynamic Codex rank applies each quality deduction once, with no fingerprint admission rule", () => {
  const {run} = fixture();
  const fingerprint = {valid:1,low:1,penalty:20};
  const {change} = run({...account(1,4,1),fingerprint},account(2,4,1));
  expect(change(1)?.fingerprint).toEqual(fingerprint);
  expect(change(1)?.combinedScore).toBeCloseTo(change(1)?.baseCombinedScore - 35);
  expect(change(2)?.combinedScore).toBeCloseTo(change(1)?.combinedScore + 20);
  expect(change(1)?.candyPromotion).toEqual({passed:3,required:3});
});

test("hot demotion removes qualified accounts from ranking and preserves fixed and candy rules", () => {
  const {run,scope,plan} = fixture();
  scope.hotAccountProbeSlots = 2;
  plan.fixedPriorities = {"3":123};
  const risk = (id:number, valid:number, held = true) => ({...account(id,valid), hotQuality:{held}});
  const {result,change} = run(risk(1,5),risk(2,2),risk(3,5),risk(4,5,false));
  expect(result).toMatchObject({hotAccountRiskCount:2,candyPendingCount:1,eligibleCount:1});
  expect(change(1)).toMatchObject({priorityMode:"hot-quality-demotion",desiredPriority:300});
  expect(change(2)).toMatchObject({priorityMode:"candy-insufficient-passes",desiredPriority:300});
  expect(change(3)).toMatchObject({priorityMode:"fixed",desiredPriority:123});
  expect(change(4)?.desiredPriority).toBeLessThan(300);
  expect(run(risk(2,2,false)).change(2)?.desiredPriority).toBe(300);
});
