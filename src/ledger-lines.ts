import { readFileSync } from "node:fs";

// A new ledger can legitimately have no file. An unreadable one is not empty.
export function readLedgerLines<T>(path:string, label:string, parseEntry:(value:unknown,line:number)=>T):T[] {
  let content:string;
  try {
    content=readFileSync(path,"utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==="ENOENT") return [];
    throw error;
  }
  if (!content.trim()) return [];
  return content.trimEnd().split("\n").map((line,index)=>{
    let value:unknown;
    try { value=JSON.parse(line); }
    catch (cause) { throw new Error(`${label}第 ${index+1} 行 JSON 无效`,{cause}); }
    return parseEntry(value,index+1);
  });
}
