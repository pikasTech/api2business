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
