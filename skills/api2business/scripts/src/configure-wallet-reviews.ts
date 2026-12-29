import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseDocument, parse, isMap, isSeq } from "yaml";
import { loadConfig } from "../../../../src/config";
import { parseWalletReviews } from "../../../../src/wallet-review";

export function configureWalletReviews(path:string, file:string, confirm:boolean) {
  const source = readFileSync(path,"utf8");
  const doc = parseDocument(source);
  const base = ["operations","upstreamManagement","quotaMonitor"];
  const field = [...base,"walletReviews"];
  const parent = doc.getIn(base,true), current = doc.getIn(field,true);
  const next = parseWalletReviews(JSON.parse(readFileSync(file,"utf8")));
  const before = loadConfig(path).operations.upstreamManagement.quotaMonitor.walletReviews;
  const changed = !isDeepStrictEqual(before,next);
  const result = {ok:true,changed,applied:changed && confirm,previous:before.length,accounts:next.length,
    intervals:next.reduce((n,r)=>n+r.extras.length+(r.history?.length ?? 0),0),valuesPrinted:false};
  if (!changed) return result;
  if (!isMap(parent) || !parent.range || (current && !isSeq(current))) throw Error("expected quotaMonitor mapping");
  const pos = parent.range[0];
  const indent = source.slice(source.lastIndexOf("\n",pos)+1,pos);
  const value = JSON.stringify(next);
  const entry = "walletReviews: " + value;
  const text = isSeq(current) && current.range
    ? source.slice(0,current.range[0])+value+source.slice(current.range[1])
    : parent.flow
      ? source.slice(0,pos+1)+entry+(parent.items.length ? ", " : "")+source.slice(pos+1)
      : source.slice(0,pos)+entry+"\n"+indent+source.slice(pos);
  doc.setIn(field,next);
  if (!isDeepStrictEqual(doc.toJS(),parse(text))) throw Error("unexpected changes outside walletReviews");
  const tmp = path+"."+crypto.randomUUID()+".tmp";
  try {
    writeFileSync(tmp,text,{mode:0o600,flag:"wx"});
    if (!isDeepStrictEqual(loadConfig(tmp).operations.upstreamManagement.quotaMonitor.walletReviews,next))
      throw Error("walletReviews verification failed");
    if (confirm) {
      execFileSync("cp",["--attributes-only","--preserve=mode,ownership","--",path,tmp]);
      if (readFileSync(path,"utf8")!==source) throw Error("configuration changed during validation");
      renameSync(tmp,path);
    }
    return result;
  } finally { rmSync(tmp,{force:true}); }
}
