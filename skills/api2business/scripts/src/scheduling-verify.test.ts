import { test, expect } from "bun:test";
import { verifyScheduling, verifyRounds, summarizeUpstreamSchedulingSnapshot } from "./upstream-scheduling-snapshot-summary";

const start = "2026-12-12T10:00:00Z";
const row = { id: "a", trigger_type: "automatic", created_at: start, completed_at: start,
  status: "applied", changed_count: 0, verified_count: 0 };
const snapshot = { ok: true, scope: "good", cache: { complete: true, state: "refreshed" },
  data: { complete: true, probeHealth: { state: "all-failed" }, priorityHistory: [row, row,
    { ...row, id: "manual", trigger_type: "manual" }, { ...row, id: "old", execution_started_at: "2026-12-11T10:00:00Z" }] } };

test("duplicates, manual and pre-release starts cannot complete observation", () => {
  expect(verifyRounds(snapshot, Date.parse(start), 2)).toMatchObject({ ok: false, errors: ["insufficient-automatic-rounds"] });
  expect(verifyRounds(snapshot, Date.parse(start), 1)).toMatchObject({ ok: true, probeHealth: { state: "all-failed" } });
});

test("missing verification counts and stale cache fail explicitly", () => {
  const stale = { ...snapshot, cache: { ...snapshot.cache, state: "stale", error: "timeout" },
    data: { ...snapshot.data, priorityHistory: [{ ...row, verified_count: null }] } };
  expect(verifyRounds(stale, Date.parse(start), 1).errors).toEqual(["snapshot-incomplete-or-stale", "round-not-verified"]);
  expect(summarizeUpstreamSchedulingSnapshot(stale)).toMatchObject({ cache: { error: "timeout" },
    data: { probeHealth: { state: "all-failed" } } });
});

test("one failed domain does not discard successful domains", async () => {
  const result = await verifyScheduling({
    async upstreamSchedulingV2Scopes() { return {ok: true, scopes: ["bad","good"].map(name =>
      ({name, enabled: true, features: {priorityAutomation: true}}))}; },
    async upstreamSchedulingV2Snapshot(scope) { if (scope === "bad") throw new Error("timeout"); return snapshot; },
  }, null, start, 1);
  expect(result).toMatchObject({ok: false, results: [{scope: "bad", error: "timeout"}, {scope: "good", ok: true}]});
});

test("invalid or reversed completion times and blocked writes cannot pass", () => {
  for (const delta of [{completed_at:"invalid"}, {completed_at:"2026-12-11T00:00:00Z"},
    {automation_blocked_reasons:["incomplete"]}]) {
    const result = verifyRounds({...snapshot, data:{...snapshot.data, priorityHistory:[{...row,...delta}]}}, Date.parse(start), 1);
    expect(result.errors).toContain("round-not-verified");
  }
});

test("scheduled order follows execution start and exposes section errors", () => {
  const result = verifyRounds({...snapshot, data:{...snapshot.data, complete:false,
    sectionStatus:{scores:{state:"failed",error:"read timeout"}},
    priorityHistory:[{...row,id:"later",execution_started_at:"2026-12-12T10:04:00Z",completed_at:"2026-12-12T10:05:00Z"},
      {...row,created_at:"2026-12-12T10:01:00Z",completed_at:"2026-12-12T10:02:00Z"}]}}, Date.parse(start),1);
  expect(result).toMatchObject({ok:false,rounds:[{id:"later"}],sectionErrors:{scores:"read timeout"}});
});

test("failed snapshot sections keep timing and verified writes even on an API failure",async()=>{
  const quota = {state:"stale",error:"quota timeout",durationMs:60004,observedAt:start};
  const data = {...snapshot.data,sectionStatus:{quota}};
  const result = await verifyScheduling({
    upstreamSchedulingV2Scopes:async()=>({ok:true,scopes:[{name:"good",enabled:true,features:{priorityAutomation:true}}]}),
    upstreamSchedulingV2Snapshot:async()=>({...snapshot,ok:false,error:"partial read",data}),
  },"good",start,1);
  expect(result).toMatchObject({ok:false,results:[{ok:false,error:"partial read",sectionFailures:{quota},
    rounds:[{id:row.id}],sectionErrors:{quota:"quota timeout"}}]});
  expect(verifyRounds({...snapshot,data},Date.parse(start),1).ok).toBe(false);
  const unsupported = {...data,sectionStatus:{quota:{state:"unsupported",error:"not applicable"}}};
  expect(verifyRounds({...snapshot,data:unsupported},Date.parse(start),1).ok).toBe(true);
});

test("pending priority plans are still incomplete, not a failed verification", () => {
  const check = (delta:Record<string,unknown>) => verifyRounds({...snapshot,
    data:{...snapshot.data,priorityHistory:[{...row,...delta}]}},Date.parse(start),1);
  expect(check({status:"pending",completed_at:null})).toMatchObject({ok:false,errors:["round-in-progress"]});
  expect(check({changed_count:-1,verified_count:-1}).ok).toBeFalse();
});
