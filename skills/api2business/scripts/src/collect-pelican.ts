import {Database} from "bun:sqlite";
import {ToolProbeError} from "../../../../src/probe-tool-stream";
import {gallery,drawing,pelicanPath,readSamples} from "../../../../src/pelican";
import {ProbeIsolationService} from "../../../../src/probe-isolation";
import {Sub2ApiClient} from "../../../../src/sub2api-client";
import {readSub2ApiCredentials} from "../../../../src/secrets";
import type {AppConfig} from "../../../../src/config";

export async function collectPelican(config:AppConfig,confirm:boolean,slot?:number) {
  const cfg=config.pelican;
  if(!cfg) throw Error("pelican disabled");
  const plan={command:slot===undefined?"pelican collect":"pelican fingerprint",slot,groupId:cfg.groupId,groupName:cfg.groupName,model:cfg.model,effort:slot===undefined?cfg.effort:"low"};
  if(!confirm) return {...plan,ok:true,mutation:false};
  const probe=new ProbeIsolationService(config,new Sub2ApiClient(config,readSub2ApiCredentials(config)));
  const feed=gallery(pelicanPath(config),
    cfg,()=>probe.galleryChannel(cfg));
  const now=slot??Date.now();
  if(slot===undefined) await feed.collect(now,true);
  else await feed.resumeFingerprint(slot);
  const row=feed.report().samples.find(s=>s.slot===now);
  return {...plan,slot:now,attempts:row?.attempts,bindingReason:row?.bindingReason,ok:row?.status==="ready" && (slot===undefined || row.fingerprint?.completed===3),mutation:true,startedAt:row?.startedAt,status:row?.status,durationMs:row?.durationMs,fingerprint:row?.fingerprint};
}

export function inspectPelican(config:AppConfig,slot?:number) {
  const cfg=config.pelican;
  if(!cfg) throw Error("pelican disabled");
  using db=new Database(pelicanPath(config),{readonly:true});
  const summary={command:"pelican inspect",groupId:cfg.groupId,retryDelaysMs:cfg.retryDelaysMs??[]};
  const {entry,answer,recent}=db.transaction(()=>{
    const samples=readSamples(db,cfg,Date.now(),true);
    const entry=slot===undefined?samples[0]:samples.find(s=>s.slot===slot);
    if(!entry) throw Error("pelican sample not found: group="+cfg.groupId+" slot="+(slot??"latest"));
    const output=db.query<{answer:string},[number,number]>(
      "SELECT answer FROM drawing_outputs WHERE group_id=? AND slot=?"
    ).get(cfg.groupId,entry.slot);
    const recent={
      lastReady:samples.find(s=>s.status==="ready")?.slot??null,
      lastFailure:samples.find(s=>!["ready","binding","drawing"].includes(s.status))?.slot??null,
    };
    return {entry,answer:output?.answer??null,recent};
  })();
  let rejection:string|undefined;
  if(answer===null) rejection="missing_output";
  else {
    try { drawing(answer); } catch (error) {
      if(!(error instanceof ToolProbeError)) throw error;
      rejection=error.message;
    }
  }
  const {status,startedAt,durationMs,recoveredFrom,attempts,retryAt,bindingReason,fingerprint}=entry;
  return {ok:true,...summary,...recent,slot:entry.slot,status,startedAt,durationMs,recoveredFrom,
    attempts,retryAt,bindingReason,fingerprintReason:fingerprint?.reason,
    stored:answer!==null,bytes:Buffer.byteLength(answer??""),recoverable:!rejection,rejection};
}
