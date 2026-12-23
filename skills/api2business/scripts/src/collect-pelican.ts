import {dirname,resolve} from "node:path";
import {gallery} from "../../../../src/pelican";
import {ProbeIsolationService} from "../../../../src/probe-isolation";
import {Sub2ApiClient} from "../../../../src/sub2api-client";
import {readSub2ApiCredentials} from "../../../../src/secrets";
import type {AppConfig} from "../../../../src/config";

export async function collectPelican(config:AppConfig,confirm:boolean) {
  const cfg=config.pelican;
  if(!cfg) throw Error("pelican disabled");
  const plan={command:"pelican collect",groupId:cfg.groupId,groupName:cfg.groupName,model:cfg.model,effort:cfg.effort};
  if(!confirm) return {...plan,ok:true,mutation:false};
  const probe=new ProbeIsolationService(config,new Sub2ApiClient(config,readSub2ApiCredentials(config)));
  const feed=gallery(resolve(config.rootDirectory,dirname(config.sub2api.idleProbe.isolation.secretFile),"pelican.sqlite"),
    cfg,()=>probe.galleryChannel(cfg));
  const now=Date.now();
  await feed.collect(now,true);
  const row=feed.report().samples.find(s=>s.slot===now);
  return {...plan,ok:row?.status==="ready",mutation:true,startedAt:now,status:row?.status,durationMs:row?.durationMs,fingerprint:row?.fingerprint};
}
