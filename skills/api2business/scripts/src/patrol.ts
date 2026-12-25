import type { AdminHttpClient } from "../../../../src/admin-http-client";
import {probeSummary,reportSummary,snapshotSummary,sourceError} from "./patrol-projection";

type Client = Pick<AdminHttpClient,"observationReport"|"observationProbeCosts"|"upstreamSchedulingV2Snapshot">;
type Row = Record<string,any>;

export async function collectPatrol(client:Client, scopes:string[], start?:string|null,end?:string|null) {
  if(!start || !end || !scopes.length || !(Date.parse(start)<Date.parse(end)))
    throw new Error("patrol 需要 --scope 和有效的 --start/--end");
  return readPatrol(client,scopes,start,end,()=>client.observationReport(start,end));
}

export async function readPatrol(client:Omit<Client,"observationReport">,scopes:string[],start:string,end:string,loadReport:()=>Promise<Row>,includeProbeCosts=true) {
  const errors:Record<string,string>={};
  const elapsedMs:Record<string,number>={};
  async function read(source:string, query:()=>Promise<Row>, project:(r:Row)=>Row) {
    const began=Date.now();
    try {
      const row=await query();
      if(row.ok!==true) throw new Error(sourceError(row));
      return project(row);
    } catch(error) {
      errors[source]=error instanceof Error?error.message:String(error);
      return null;
    } finally {
      elapsedMs[source]=Date.now()-began;
    }
  }
  const report=await read("report",loadReport,reportSummary);
  if(report?.channels?.status==="unavailable" || report?.channels?.status==="empty")
    errors.channels=report.channels.error??"no_enabled_channel_monitors";
  const stalled=report?.stalledAccounts ? new Set(report.stalledAccounts.flatMap((group:Row)=>group.accountIds)) : null;
  const snapshots:Record<string,Row|null>=Object.create(null);
  for (const scope of new Set(scopes)) {
    snapshots[scope]=await read("snapshot."+scope,()=>client.upstreamSchedulingV2Snapshot(scope),r=>snapshotSummary(r,scope,stalled,report?.ultraFast?.groupIds));
  }
  const probeCosts=includeProbeCosts?await read("probeCosts",()=>client.observationProbeCosts(7,end),probeSummary):undefined;
  if(probeCosts?.asOf && Date.parse(probeCosts.asOf)!==Date.parse(end)) errors.probeCosts="探活成本截止时刻不符";
  if (report && (Date.parse(report.window.start)!==Date.parse(start) || Date.parse(report.window.end)!==Date.parse(end)))
    errors.report="报告窗口不匹配";
  for(const [name,snapshot] of Object.entries(snapshots)) {
    if(snapshot && (snapshot.complete!==true || snapshot.cache?.complete===false || snapshot.cache?.error))
      errors["snapshot."+name]=snapshot.cache?.error ||
        ["快照不完整",snapshot.cache?.state,Array.isArray(snapshot.cache?.failedSections)?snapshot.cache.failedSections.join(","):null].filter(Boolean).join(" / ");
  }
  return {ok:Object.keys(errors).length===0,report,snapshots,probeCosts,errors,elapsedMs};
}
