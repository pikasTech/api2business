import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from "node:fs";
import {isMap,isNode,isScalar,parse,parseDocument} from "yaml";
import {loadConfig} from "../../../../src/config";
import {parsePelican} from "../../../../src/pelican-config";

export function configurePelican(path:string, input:string, confirm:boolean) {
  const source=readFileSync(path,"utf8");
  const doc=parseDocument(source);
  if(doc.errors.length) throw doc.errors[0];
  if(!isMap(doc.contents)) throw Error("expected a configuration mapping");
  const pair=doc.contents.items.find(i=>isScalar(i.key) && i.key.value==="pelican");
  const raw=parse(readFileSync(input,"utf8"));
  const value=raw===null ? undefined : parsePelican(raw);
  if (!value && !pair) return {ok:true,changed:false,applied:false,enabled:false};
  const text=value ? "pelican: "+JSON.stringify(value)+"\n" : "";
  let next=source+"\n"+text;
  if(pair){
    if(!isScalar(pair.key) || !pair.key.range || !isNode(pair.value) || !pair.value.range)
      throw Error("cannot locate pelican section in configuration");
    next=source.slice(0,pair.key.range[0])+text+source.slice(pair.value.range[2]);
  }
  const tmp=path+"."+crypto.randomUUID();
  writeFileSync(tmp,next,{mode:0o600,flag:"wx"});
  try {
    loadConfig(tmp);
    if (confirm && source!==next) {
      if(readFileSync(path,"utf8")!==source) throw Error("configuration changed");
      renameSync(tmp,path);
    }
  } finally { if(existsSync(tmp)) unlinkSync(tmp); }
  return {ok:true,changed:source!==next,applied:confirm && source!==next,enabled:!!value,groupId:value?.groupId};
}
