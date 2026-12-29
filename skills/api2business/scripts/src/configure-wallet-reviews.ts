import { parseMarginPolicy, type MarginPolicy } from "../../../../src/upstream-margin-policy";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseDocument, parse, isMap, isSeq } from "yaml";
import { loadConfig } from "../../../../src/config";
import { parseWalletReviews } from "../../../../src/wallet-review";

export function configureWalletReviews(path:string, file:string, confirm:boolean) {
  const next = parseWalletReviews(JSON.parse(readFileSync(file,"utf8")));
  const before = loadConfig(path).operations.upstreamManagement.quotaMonitor.walletReviews;
  const changed = !isDeepStrictEqual(before,next);
  const result = {ok:true,changed,applied:changed && confirm,previous:before.length,accounts:next.length,
    intervals:next.reduce((n,r)=>n+r.extras.length+(r.history?.length ?? 0),0),valuesPrinted:false};
  if (changed) writeField(path,"walletReviews",next,confirm);
  return result;
}

export function configureUpstreamMargin(path:string, file:string, confirm:boolean) {
  const next = parseMarginPolicy(JSON.parse(readFileSync(file,"utf8")));
  const previous = loadConfig(path).operations.upstreamManagement.quotaMonitor.upstreamMargin;
  const changed = !isDeepStrictEqual(previous,next);
  if (changed) writeField(path,"upstreamMargin",next,confirm);
  return {ok:true,previous,next,changed,applied:changed && confirm,valuesPrinted:false};
}

function writeField(path:string, key:"walletReviews"|"upstreamMargin",
    next:MarginPolicy|ReturnType<typeof parseWalletReviews>, confirm:boolean) {
  const source = readFileSync(path,"utf8");
  const doc = parseDocument(source);
  const base = ["operations","upstreamManagement","quotaMonitor"];
  const field = [...base,key];
  const parent = doc.getIn(base,true), current = doc.getIn(field,true);
  if (!isMap(parent) || !parent.range || (current && !isSeq(current) && !isMap(current))) throw Error("expected quotaMonitor mapping");
  const pos = parent.range[0];
  const indent = source.slice(source.lastIndexOf("\n",pos)+1,pos);
  const value = JSON.stringify(next);
  const entry = key + ": " + value;
  const text = (isSeq(current) || isMap(current)) && current.range
    ? source.slice(0,current.range[0])+value+source.slice(current.range[1])
    : parent.flow
      ? source.slice(0,pos+1)+entry+(parent.items.length ? ", " : "")+source.slice(pos+1)
      : source.slice(0,pos)+entry+"\n"+indent+source.slice(pos);
  doc.setIn(field,next);
  if (!isDeepStrictEqual(doc.toJS(),parse(text))) throw Error("unexpected changes outside quotaMonitor field");
  const tmp = path+"."+crypto.randomUUID()+".tmp";
  try {
    writeFileSync(tmp,text,{mode:0o600,flag:"wx"});
    if (!isDeepStrictEqual(loadConfig(tmp).operations.upstreamManagement.quotaMonitor[key],next))
      throw Error("quotaMonitor verification failed");
    if (confirm) {
      execFileSync("cp",["--attributes-only","--preserve=mode,ownership","--",path,tmp]);
      if (readFileSync(path,"utf8")!==source) throw Error("configuration changed during validation");
      renameSync(tmp,path);
    }
  } finally { rmSync(tmp,{force:true}); }
}
