import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readApiKeyCutoffHistory, recordApiKeyCutoffEvent, type ApiKeyCutoffEvent } from "./api-key-cutoff-ledger";

let dir: string;
function fixture() {
  dir = mkdtempSync(join(tmpdir(),"cutoff-"));
  return join(dir,"history.jsonl");
}
afterEach(()=>rmSync(dir,{recursive:true,force:true}));
function event(id: string): ApiKeyCutoffEvent {
  return {id,operationId:id,action:"cutoff", occurredAt:"2026-12-17T01:00:00Z",
    beforeCount:6, afterCount:0, durationSeconds:60, result:"success",trigger:"manual"};
}
test("a missing or empty history is distinct from an I/O failure",()=>{
  const path=fixture();
  expect(readApiKeyCutoffHistory(path)).toEqual({partial:false,invalidCount:0,events:[],invalidLines:[]});
  writeFileSync(path,"\r\n  \n");
  expect(readApiKeyCutoffHistory(path).partial).toBe(false);
  expect(()=>readApiKeyCutoffHistory(dir)).toThrow(/调度记录读取失败/);
});
test("invalid history rows are bounded and redacted while valid rows and original line positions survive",()=>{
  const path=fixture();
  const valid=event("known");
  writeFileSync(path,["  ",JSON.stringify(event("old")),"{malformed-private","null","{}",
    JSON.stringify({...valid,accountIds:1}),JSON.stringify({...valid,beforeSchedulable:"yes"}),
    ...Array(25).fill("not-valid"), JSON.stringify(valid)].join("\r\n"));
  const read=readApiKeyCutoffHistory(path,1);
  expect(read).toMatchObject({events:[valid],partial:true,invalidCount:30});
  expect(read.invalidLines).toHaveLength(8);
  expect(read.invalidLines.slice(0,2)).toEqual([{line:3,reason:"invalid_json"},{line:4,reason:"invalid_event"}]);
  expect(JSON.stringify(read)).not.toContain("private");
});
test("an event older than the display limit remains idempotent on retry",()=>{
  const path=fixture();
  const history=Array.from({length:108},(_,i)=>JSON.stringify(event(String(i)))).join("\n")+"\n";
  writeFileSync(path,history);
  recordApiKeyCutoffEvent(path,event("0"));
  expect(readFileSync(path,"utf8")).toEqual(history);
  recordApiKeyCutoffEvent(path,event("new"));
  expect(readApiKeyCutoffHistory(path).events).toHaveLength(100);
  expect(readApiKeyCutoffHistory(path).events.at(-1)).toEqual(event("new"));
});
