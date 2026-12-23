import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from "node:fs";
import {parse,parseDocument} from "yaml";
import {loadConfig} from "../../../../src/config";
import {parsePelican} from "../../../../src/pelican-config";

export function configurePelican(path:string, input:string, confirm:boolean) {
  const source=readFileSync(path,"utf8");
  const doc=parseDocument(source);
  const old=doc.get("pelican",true);
  const raw=parse(readFileSync(input,"utf8"));
  const value=raw===null ? undefined : parsePelican(raw);
  if (!value && !old) return {ok:true,changed:false};
  const text=value ? "pelican: "+JSON.stringify(value)+"\n" : "";
  const pair=doc.contents && "items" in doc.contents ? doc.contents.items.find((i:any)=>i?.key?.value==="pelican") as any : null;
  const next=pair ? source.slice(0,pair.key.range[0])+text+source.slice(pair.value.range[2]) : source+"\n"+text;
  const tmp=path+"."+crypto.randomUUID();
  writeFileSync(tmp,next,{mode:0o600,flag:"wx"});
  try {
    loadConfig(tmp);
    if (confirm && source!==next) {
      if(readFileSync(path,"utf8")!==source) throw Error("configuration changed");
      renameSync(tmp,path);
    }
  } finally { if(existsSync(tmp)) unlinkSync(tmp); }
  return {ok:true,changed:source!==next,applied:confirm,enabled:!!value,groupId:value?.groupId};
}
