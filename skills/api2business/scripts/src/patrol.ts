import type { AdminHttpClient } from "../../../../src/admin-http-client";
import { summarizeUpstreamSchedulingSnapshot } from "./upstream-scheduling-snapshot-summary";

type Client = Pick<AdminHttpClient,"observationReport"|"observationProbeCosts"|"upstreamSchedulingV2Snapshot">;
type Row = Record<string,any>;

function pick(row:Row|undefined, fields:string[]) {
  return Object.fromEntries(fields.map(key=>[key,row?.[key] ?? null]));
}

function reportSummary(r:Row) {
  const {id,window,capturedAt,sub2api,api2business,wallets,cost,consumptionStalls}=r;
  if (!id || !window) throw new Error("报告缺少 ID 或窗口");
  return {
    id,window,capturedAt,
    sub2api:pick(sub2api?.taskScope,["requests","failed","successPercent","ttftP95Ms","successSlo","ttftSlo","sourceCoverage"]),
    api2business:pick(api2business,["requests","failed","non5xxSlo","latencySlo","coverage"]),
    wallets:pick(wallets,["observedAt","walletCount","unknownWallets","staleWallets","sharedWallets","knownBalanceUsd"]),
    cost:pick(cost,["knownCostCny","coveragePercent","missingRecords","complete"]),
    stalls:consumptionStalls?.summary ?? null,
  };
}

function snapshotSummary(raw:Row, scope:string) {
  if(raw.scope!==scope) throw new Error("快照作用域不匹配");
  const summary=summarizeUpstreamSchedulingSnapshot(raw);
  const data=summary.data as Row;
  const automatic=Array.isArray(raw.data?.priorityHistory)
    ?raw.data.priorityHistory.find((row:Row)=>row.trigger_type==="automatic"):null;
  return {
    ...pick(data,["status","complete","refreshedAt","accountCount","currentlyAvailableCount","gradeCounts"]),
    pool:pick(data.poolQuality,["score","failureRate","ttftP95Ms","sampledAt","sampleStale"]),
    cache:summary.cache,
    priority:automatic?pick(automatic,["created_at","status","verified_count","applied_count","changed_count",
      "failed_count","score_error","automation_blocked_reasons","blocked_reasons","recovery_action","write_mode"]):null,
    errors:data.errors,
  };
}

function probeSummary(r:Row) {
  const top=Object.fromEntries(Object.entries(r.distribution ?? {}).map(([key,items])=>
    [key,Array.isArray(items)?items.slice(0,3).map(item=>pick(item,["key","label","knownCostCny","requests"])):null]));
  return {...pick(r,["asOf","timezone","coverage","budget"]),
    days:r.days?.map((day:Row)=>pick(day,["day","knownCostCny","coveragePercent","dayComplete"])) ?? null,top};
}

export async function collectPatrol(client:Client, scopes:string[], start?:string|null,end?:string|null) {
  if(!start || !end || !scopes.length || !(Date.parse(start)<Date.parse(end)))
    throw new Error("patrol 需要 --scope 和有效的 --start/--end");
  const errors:Record<string,string>={};
  const elapsedMs:Record<string,number>={};
  async function read(source:string, query:()=>Promise<Row>, project:(r:Row)=>Row) {
    const began=Date.now();
    try {
      const row=await query();
      if(row.ok!==true) throw new Error(String(row.error ?? "缺少成功回执"));
      return project(row);
    } catch(error) {
      errors[source]=error instanceof Error?error.message:String(error);
      return null;
    } finally {
      elapsedMs[source]=Date.now()-began;
    }
  }
  const report=await read("report",()=>client.observationReport(start,end),reportSummary);
  const snapshots:Record<string,Row|null>=Object.create(null);
  for (const scope of scopes) {
    snapshots[scope]=await read("snapshot."+scope,()=>client.upstreamSchedulingV2Snapshot(scope),r=>snapshotSummary(r,scope));
  }
  const probeCosts=await read("probeCosts",()=>client.observationProbeCosts(7,end),probeSummary);
  if (report && (Date.parse(report.window.start)!==Date.parse(start) || Date.parse(report.window.end)!==Date.parse(end)))
    errors.report="报告窗口不匹配";
  for(const [name,snapshot] of Object.entries(snapshots)) {
    if(snapshot && (snapshot.complete!==true || snapshot.cache?.complete===false || snapshot.cache?.error))
      errors["snapshot."+name]=snapshot.cache?.error || "快照不完整";
  }
  return {ok:Object.keys(errors).length===0,report,snapshots,probeCosts,errors,elapsedMs};
}
