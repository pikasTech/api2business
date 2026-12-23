import {Database} from "bun:sqlite";
import {readFileSync,mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {runFingerprint} from "./probe-fingerprint";
import {readToolTurn,ToolProbeError} from "./probe-tool-stream";
import type {PelicanConfig} from "./pelican-config";

const prompt=readFileSync(new URL("./pelican.md",import.meta.url),"utf8").trim();
const source="https://simonwillison.net/tags/pelican-riding-a-bicycle/";
const hour=3600000;
type Send=Parameters<typeof runFingerprint>[1];
type Entry={
  slot:number; startedAt:number; model:string; effort:string; status:string;
  durationMs?:number; svg?:string;
  fingerprint?:{confidence:number|null;reason:string;completed:number;bank?:string;prediction?:string;model:string};
};

export function drawing(text:string) {
  // Ignore XML comments before locating the root, including examples of closing tags.
  const svg=text.replace(/<!--[\s\S]*?-->/g,"").match(/<svg\b[\s\S]*?<\/svg\s*>/i)?.[0];
  if (!svg || svg.length>512000 || /<!|<\?|<\s*(?:[\w.-]+:)?(?:script|foreignObject|iframe|image|object|embed)\b|\son\w+\s*=|href\s*=\s*["'](?!#)|url\((?!\s*["']?#)|@import/i.test(svg))
    throw new ToolProbeError("invalid_svg");
  return svg;
}

export function gallery(path:string,cfg:PelicanConfig,bind:()=>Promise<Send>) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new Database(path,{create:true});
  db.exec("CREATE TABLE IF NOT EXISTS samples(slot INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, data TEXT NOT NULL)");
  const save=(entry:Entry)=>db.run("UPDATE samples SET data=? WHERE slot=? AND group_id=?", [JSON.stringify(entry),entry.slot,cfg.groupId]);
  async function collect(now=Date.now()){
    const slot=Math.floor(now/hour)*hour;
    const entry:Entry={slot,startedAt:now,model:cfg.model,effort:cfg.effort,status:"binding"};
    const claim=db.run("INSERT INTO samples VALUES(?,?,?) ON CONFLICT(slot) DO UPDATE SET data=excluded.data WHERE samples.group_id=excluded.group_id AND json_extract(samples.data,'$.status')='binding_failed' AND json_extract(samples.data,'$.startedAt')<excluded.slot+?",[slot,cfg.groupId,JSON.stringify(entry),now-slot-300000]);
    if (!claim.changes) return;
    db.run("DELETE FROM samples WHERE slot < ?",[slot-(cfg.keep-1)*hour]);
    let send:Send;
    try { send=await bind(); }
    catch (e) {
      entry.status="binding_failed";
      console.warn("pelican",e instanceof ToolProbeError?e.message:"binding_failed");
      save(entry);
      // Binding failed before any inference. Recheck after a corrected configuration.
      return;
    }
    entry.status="drawing";
    save(entry);
    const start=Date.now();
    try {
      const response=await send({model:cfg.model,reasoning:{effort:cfg.effort},stream:true,store:false,
        input:[{role:"user",content:prompt}]},AbortSignal.timeout(cfg.timeoutMs));
      const items=await readToolTurn(response,undefined,4*1024*1024);
      const text=items.flatMap(item=>item.type==="message"&&Array.isArray(item.content)?item.content:[])
        .filter(p=>p?.type==="output_text").map(p=>p.text).join("");
      entry.svg=drawing(text);
      entry.status="ready";
    } catch (e) {
      entry.status=e instanceof ToolProbeError?e.message:e instanceof Error&&e.name==="TimeoutError"?"timeout":"transport";
    }
    entry.durationMs=Date.now()-start;
    save(entry);
    const {confidence,reason,completed,bank,prediction,model}=await runFingerprint(cfg.model,send,1,undefined,
      {timeoutMs:cfg.timeoutMs,roundDeadline:Date.now()+cfg.timeoutMs});
    entry.fingerprint={confidence,reason,completed,bank,prediction,model};
    save(entry);
  }
  function report(now=Date.now()){
    const rows=db.query<{data:string},[number,number]>("SELECT data FROM samples WHERE group_id=? ORDER BY slot DESC LIMIT ?").all(cfg.groupId,cfg.keep);
    const samples=rows.map(({data})=>{
      const entry=JSON.parse(data) as Entry;
      const expired=now-entry.startedAt>cfg.timeoutMs*2+60000;
      if(expired && ["binding","drawing"].includes(entry.status)) entry.status="interrupted";
      return {...entry,expired};
    });
    return {prompt,source,model:cfg.model,effort:cfg.effort,keep:cfg.keep,samples};
  }
  function start(){
    const tick=()=>void collect().catch(()=>console.warn("pelican","collection_failed"));
    tick();
    const timer=setInterval(tick,15000);
    return ()=>clearInterval(timer);
  }
  return {start,collect,report};
}
