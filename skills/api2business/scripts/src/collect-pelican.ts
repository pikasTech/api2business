import {dirname,resolve} from "node:path";
import {gallery} from "../../../../src/pelican";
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
  const feed=gallery(resolve(config.rootDirectory,dirname(config.sub2api.idleProbe.isolation.secretFile),"pelican.sqlite"),
    cfg,()=>probe.galleryChannel(cfg));
  const now=slot??Date.now();
  if(slot===undefined) await feed.collect(now,true);
  else await feed.resumeFingerprint(slot);
  const row=feed.report().samples.find(s=>s.slot===now);
  return {...plan,ok:row?.status==="ready" && (slot===undefined || row.fingerprint?.completed===3),mutation:true,startedAt:now,status:row?.status,durationMs:row?.durationMs,fingerprint:row?.fingerprint};
}

export async function inspectPelican(config:AppConfig,slot:number) {
  const cfg=config.pelican;
  if(!cfg) throw Error("pelican disabled");
  const {Database}=await import("bun:sqlite");
  const {drawing}=await import("../../../../src/pelican");
  const db=new Database(resolve(config.rootDirectory,dirname(config.sub2api.idleProbe.isolation.secretFile),"pelican.sqlite"),{readonly:true});
  try {
    const row=db.query<{status:string;answer:string|null},[number,number]>(
      "SELECT json_extract(data,'$.status') AS status,answer FROM samples LEFT JOIN drawing_outputs USING(slot,group_id) WHERE slot=? AND group_id=?"
    ).get(slot,cfg.groupId);
    if(!row) throw Error("sample not found");
    let recoverable=false;
    if(row.answer) {
      try { recoverable=Boolean(drawing(row.answer)); } catch { /* rejected drawing */ }
    }
    return {ok:true,command:"pelican inspect",slot,groupId:cfg.groupId,status:row.status,
      stored:row.answer!==null,bytes:Buffer.byteLength(row.answer??""),recoverable};
  } finally { db.close(); }
}
