import {Database} from "bun:sqlite";
import {readFileSync,mkdirSync} from "node:fs";
import type {AppConfig} from "./config";
import {dirname,resolve} from "node:path";
import {runFingerprint} from "./probe-fingerprint";
import {retryDelay} from "./pelican-retry";
import {readDrawing} from "./pelican-stream";
import {ToolProbeError} from "./probe-tool-stream";
import type {PelicanConfig} from "./pelican-config";

const prompt=readFileSync(new URL("./pelican.md",import.meta.url),"utf8").trim();
const source="https://simonwillison.net/tags/pelican-riding-a-bicycle/";
const hour=3600000;
type Send=Parameters<typeof runFingerprint>[1];
type Entry={
  slot:number; startedAt:number; model:string; effort:string; status:string;
  durationMs?:number; svg?:string; recoveredFrom?:string; bindingReason?:string;
  attempts?:{startedAt:number;status:string;durationMs?:number}[]; retryAt?:number;
  fingerprint?:{confidence:number|null;reason:string;completed:number;bank?:string;prediction?:string;model:string};
};

export function pelicanPath(config:AppConfig){
  return resolve(config.rootDirectory,dirname(config.sub2api.idleProbe.isolation.secretFile),"pelican.sqlite");
}

function failureInfo(error:unknown){
  const code=error instanceof Error && "code" in error ? error.code : null;
  return {type:error instanceof Error?error.name:"unknown",
    code:typeof code==="string" && /^(SQLITE_[A-Z_]+|E[A-Z]+)$/.test(code)?code:undefined};
}

function bindingFailure(entry:Entry,error:unknown){
  entry.bindingReason=error instanceof ToolProbeError?error.message:entry.status;
  console.warn("pelican",entry.slot,entry.status,entry.bindingReason,failureInfo(error));
}

export function drawing(text:string) {
  // Ignore XML comments before locating the root, including examples of closing tags.
  if (!/<svg\b/i.test(text) && /&lt;svg\b/i.test(text)) {
    text=text.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&#39;","'").replaceAll("&amp;","&");
  }
  const clean=text.replace(/<!--[\s\S]*?-->/g,"");
  let depth=0, start=0, svg="";
  for (const tag of clean.matchAll(/<\/?svg\b[^>]*>/gi)) {
    if(tag[0].startsWith("</")){
      if(depth && --depth===0){ svg=clean.slice(start,tag.index+tag[0].length); break; }
    } else if(!tag[0].endsWith("/>") && depth++===0) start=tag.index;
  }
  if (!svg || svg.length>512000 || /<!|<\?|<\s*(?:[\w.-]+:)?(?:script|foreignObject|iframe|image|object|embed)\b|\son\w+\s*=|href\s*=\s*["'](?!#)|url\((?!\s*["']?#)|@import/i.test(svg))
    throw new ToolProbeError("invalid_svg");
  if(!/^<svg\b[^>]*\sxmlns\s*=/i.test(svg)) svg=svg.replace(/^<svg\b/i,'<svg xmlns="http://www.w3.org/2000/svg"');
  if(/\bxlink:href\s*=/.test(svg) && !/\sxmlns:xlink\s*=/.test(svg))
    svg=svg.replace(/^<svg\b/,'<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
  return svg;
}

function capture(entry:Entry,result:Awaited<ReturnType<typeof readDrawing>>,store:(text:string)=>void){
  const {text,failure,streamed}=result;
  try {
    entry.svg=drawing(text);
  } catch (error) {
    if(!(error instanceof ToolProbeError)) throw error;
    if(!streamed || streamed===text) throw new ToolProbeError(failure??"invalid_svg");
    entry.svg=drawing(streamed);
    store(streamed);
  }
  if(failure) entry.recoveredFrom=failure;
}

export function readSamples(db:Database,cfg:PelicanConfig,now:number,metadataOnly=false){
  const column=metadataOnly?"json_remove(data,'$.svg')":"data";
  const rows=db.query<{data:string},[number]>(
    `SELECT ${column} AS data FROM samples WHERE group_id=? ORDER BY slot DESC`
  ).all(cfg.groupId);
  return rows.map(({data})=>{
    const entry:Entry=JSON.parse(data);
    const expired=now-(entry.retryAt??entry.attempts?.at(-1)?.startedAt??entry.startedAt)>cfg.timeoutMs*2+60000;
    if(expired && ["binding","drawing"].includes(entry.status)) entry.status="interrupted";
    return {...entry,expired};
  });
}

export function gallery(path:string,cfg:PelicanConfig,bind:()=>Promise<Send>) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new Database(path,{create:true});
  db.exec("CREATE TABLE IF NOT EXISTS samples(slot INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, data TEXT NOT NULL)");
  // Keep the generated answer out of the public JSON, including rejected markup.
  db.exec("CREATE TABLE IF NOT EXISTS drawing_outputs(slot INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, answer TEXT NOT NULL)");
  function recover(){
    const pending=db.query<{slot:number;answer:string},[number]>(
      "SELECT slot,answer FROM samples JOIN drawing_outputs USING(slot,group_id) WHERE group_id=? AND json_extract(data,'$.status') NOT IN ('ready','binding','binding_failed')"
    ).all(cfg.groupId);
    for (const {slot,answer} of pending) {
      let svg:string;
      try { svg=drawing(answer); } catch (error) {
        if(!(error instanceof ToolProbeError)) throw error;
        console.warn("pelican",slot,"recovery_rejected",error.message);
        continue;
      }
      db.run("UPDATE samples SET data=json_set(data,'$.recoveredFrom',json_extract(data,'$.status'),'$.svg',?,'$.status','ready') WHERE slot=? AND group_id=? AND json_extract(data,'$.status') NOT IN ('ready','binding','binding_failed')",[svg,slot,cfg.groupId]);
    }
  }
  const save=(entry:Entry)=>db.run("UPDATE samples SET data=? WHERE slot=? AND group_id=?", [JSON.stringify(entry),entry.slot,cfg.groupId]);
  async function collect(now=Date.now(),manual=false){
    const hourEnd=Date.now()+hour-now%hour;
    const slot=manual ? now : Math.floor(now/hour)*hour;
    const entry:Entry={slot,startedAt:now,model:cfg.model,effort:cfg.effort,status:"binding"};
    const claim=db.run("INSERT INTO samples VALUES(?,?,?) ON CONFLICT(slot) DO UPDATE SET data=excluded.data WHERE samples.group_id=excluded.group_id AND json_extract(samples.data,'$.status')='binding_failed' AND json_extract(samples.data,'$.startedAt')<excluded.slot+?",[slot,cfg.groupId,JSON.stringify(entry),now-slot-300000]);
    if (!claim.changes) return;
    const oldest=Math.floor(now/hour)*hour-(cfg.keep-1)*hour;
    db.run("DELETE FROM samples WHERE slot < ?",[oldest]);
    db.run("DELETE FROM drawing_outputs WHERE slot < ?",[oldest]);
    let send:Send;
    try { send=await bind(); }
    catch (e) {
      entry.status="binding_failed";
      bindingFailure(entry,e);
      save(entry);
      // Binding failed before any inference. Recheck after a corrected configuration.
      return;
    }
    const store=(text:string)=>{
      try { db.run("INSERT OR REPLACE INTO drawing_outputs VALUES(?,?,?)",[slot,cfg.groupId,text]); }
      catch (error) {
        // A failed local write must not be reclassified as a retryable network disconnect.
        console.error("pelican",slot,"drawing_store_failed",failureInfo(error));
        throw new ToolProbeError("drawing_store_failed");
      }
    };
    const start=Date.now();
    const delays=cfg.retryDelaysMs??[];
    entry.attempts=[];
    for(let i=0;i<=delays.length;i++){
      const attempt:{startedAt:number;status:string;durationMs?:number}={startedAt:Date.now(),status:"drawing"};
      entry.attempts.push(attempt);
      entry.status="drawing";
      save(entry);
      let headers:Headers|undefined;
      try {
        const response=await send({model:cfg.model,reasoning:{effort:cfg.effort},stream:true,store:false,
          input:[{role:"user",content:prompt}]},AbortSignal.timeout(cfg.timeoutMs));
        headers=response.headers;
        capture(entry,await readDrawing(response,store),store);
        attempt.status="ready";
      } catch (e) {
        attempt.status=e instanceof ToolProbeError?e.message:e instanceof Error&&e.name==="TimeoutError"?"timeout":headers?"drawing_error":"transport";
      }
      if(attempt.status!=="ready") console.warn("pelican",slot,"attempt",i+1,attempt.status);
      attempt.durationMs=Date.now()-attempt.startedAt;
      const delay=retryDelay(attempt.status,delays[i],headers);
      if(delay===undefined || Date.now()+delay>=hourEnd){
        entry.status=attempt.status;
        break;
      }
      entry.retryAt=Date.now()+delay;
      save(entry);
      await Bun.sleep(delay);
      delete entry.retryAt;
      if(Date.now()>=hourEnd){
        entry.status=attempt.status;
        break;
      }
      try { send=await bind(); }
      catch (error) {
        // This slot already used inference. Do not release it for another scheduled claim.
        entry.status="retry_binding_failed";
        bindingFailure(entry,error);
        entry.durationMs=Date.now()-start;
        save(entry);
        return;
      }
      if(Date.now()>=hourEnd){ entry.status=attempt.status; break; }
    }
    entry.durationMs=Date.now()-start;
    save(entry);
    await fingerprint(entry,send);
  }
  async function resumeFingerprint(slot:number){
    const row=report().samples.find(s=>s.slot===slot);
    if(!row || row.status!=="ready" || row.model!==cfg.model || row.fingerprint)
      throw Error("expected a matching completed drawing without a fingerprint");
    await fingerprint(row,await bind());
  }
  async function fingerprint(entry:Entry,send:Send){
    const {confidence,reason,completed,bank,prediction,model}=await runFingerprint(cfg.model,send,1,undefined,
      {timeoutMs:cfg.timeoutMs,roundDeadline:Date.now()+cfg.timeoutMs});
    const fp={confidence,reason,completed,bank,prediction,model};
    db.run("UPDATE samples SET data=json_set(data,'$.fingerprint',json(?)) WHERE slot=? AND group_id=? AND json_extract(data,'$.fingerprint') IS NULL",[JSON.stringify(fp),entry.slot,cfg.groupId]);
  }
  function report(now=Date.now()){
    const samples=readSamples(db,cfg,now);
    return {prompt,source,model:cfg.model,effort:cfg.effort,keep:cfg.keep,samples};
  }
  function start(){
    recover();
    const tick=()=>{
      const now=Date.now();
      void collect(now).catch(error=>console.error("pelican",Math.floor(now/hour)*hour,"collection_failed",failureInfo(error)));
    };
    tick();
    const timer=setInterval(tick,15000);
    return ()=>clearInterval(timer);
  }
  return {start,collect,report,recover,resumeFingerprint};
}
