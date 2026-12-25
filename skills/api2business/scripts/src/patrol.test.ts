import {expect,test} from "bun:test";
import {collectPatrol} from "./patrol";
import {compactObservation} from "./observability";

const start="2026-12-12T09:00:00Z",end="2026-12-12T11:00:00Z";
test("patrol preserves a single frozen report and healthy scopes after partial failure",async()=>{
  const calls:string[]=[];
  const result=await collectPatrol({
    async observationReport(a,b) {
      calls.push([a,b].join("/"));
      return {ok:true,id:"frozen",window:{start,end}};
    },
    async upstreamSchedulingV2Snapshot(scope) {
      if (scope==="broken") throw new Error("timeout");
      return {ok:true,scope,data:{complete:true}};
    },
    async observationProbeCosts(days,until) {
      calls.push([days,until].join("/"));
      return {ok:false,error:"queue busy"};
    },
  },["broken","live"],start,end);
  expect(calls).toEqual([start+"/"+end,"7/"+end]);
  expect(result.ok).toBe(false);
  expect(result.report?.id).toBe("frozen");
  expect(result.snapshots.live?.complete).toBe(true);
  expect(result.errors).toEqual({"snapshot.broken":"timeout",probeCosts:"queue busy"});
});
test("nested wallet totals survive repeated truncation and full re-projection",()=>{
  const records=Array.from({length:12},(_,accountId)=>({accountId}));
  const bounded={records,total:18,omitted:6};
  const first=compactObservation({wallets:{wallets:bounded},cost:{accounts:bounded}},false);
  const second=compactObservation(first,true);
  expect(second.walletSummary).toEqual({total:18,omitted:8});
  expect(second.cost.accountSummary).toEqual(second.walletSummary);
});

test("mismatched report and incomplete snapshots remain visible for targeted follow-up",async()=>{
  const result=await collectPatrol({
    async observationReport(){return {ok:true,id:"old",window:{start,end:start}};},
    async upstreamSchedulingV2Snapshot(scope){return {ok:true,scope,data:{complete:false}};},
    async observationProbeCosts(){return {ok:true,days:[]};},
  },["live"],start,end);
  expect(result.ok).toBe(false);
  expect(result.report?.id).toBe("old");
  expect(result.errors.report).toBeDefined();
  expect(result.errors["snapshot.live"]).toBeDefined();
  expect(result.probeCosts).not.toBeNull();
});

test("a failed monitor source preserves SLO and codex-only UltraFast availability",async()=>{
  const result=await collectPatrol({
    async observationReport(){return {ok:true,id:"new",window:{start,end},
      channels:{status:"unavailable",error:"history_failed"},ultraFast:{groupIds:[727]},
      sub2api:{taskScope:{successSlo:{status:"met"}}}};},
    async upstreamSchedulingV2Snapshot(scope){return {ok:true,scope,data:{complete:true,accounts:[
      {groupIds:[727],currentlyAvailable:true,baseUrl:"https://a.example/private"},
      {groupIds:[727],currentlyAvailable:false,baseUrl:"https://b.example"},
      {groupIds:[2],currentlyAvailable:true,baseUrl:"https://c.example"},
    ]}};},
    async observationProbeCosts(){return {ok:true,days:[]};},
  },["codex"],start,end);
  expect(result.errors).toEqual({channels:"history_failed"});
  expect(result.report?.sub2api.successSlo.status).toBe("met");
  expect(result.snapshots.codex?.ultraFastNow).toMatchObject({members:2,available:1,providers:["a.example"]});
});
