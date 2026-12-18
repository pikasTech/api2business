import { expect, test } from "bun:test";
import { samplePoolQuality } from "./sample-workflow";
import { operationHelp } from "./operation-help";
import { parseArgs } from "./cli";

const url = "https://example.test";
const at = "2026-12-18T12:15:40.346Z";
const opts = {timeoutMs:1000, sleep:async()=>{}, pollIntervalMs:1};
const client = {
  workflowSubmit: async () => ({ok:true,workflowId:"wf",state:"submitted"}),
  workflowStatus: async () => ({ok:true,state:"completed",terminal:true,result:{ok:true,sampledAt:at,failures:[]}}),
  poolQuality: async () => ({ok:true,platform:"codex",score:99,sampledAt:"2026-12-18T12:15:40.000Z"}),
};

test("quality action help and wait route need no config read", () => {
  for (const action of ["pool-quality","pool-quality-refresh"]) {
    const help = operationHelp(["scores",action,"--help"]);
    expect(help?.command).toBe("scores "+action);
    expect(help?.usage).toContain("--over-api <absolute-http(s)-URL>");
  }
  const args = ["--config","missing","scores","pool-quality-refresh","--wait"];
  expect(()=>parseArgs(args)).toThrow("--over-api");
  expect(parseArgs([...args,"--over-api",url]).wait).toBe(true);
});

test("sample receipt keeps workflow identity and checks the actual sample second", async () => {
  expect(await samplePoolQuality(client,"codex",opts,url)).toMatchObject({ok:true,workflowId:"wf",score:99});
  const stale = {...client,poolQuality:async()=>({ok:true,platform:"codex",sampledAt:"2026-12-18T12:15:39Z"})};
  expect(await samplePoolQuality(stale,"codex",opts,url)).toMatchObject({ok:false,workflowId:"wf"});
});

test("workflow transport and business failures preserve the original ID without reading old data", async () => {
  for (const workflowStatus of [async()=>{throw new Error("offline")},async()=>({
    ok:true,state:"completed",result:{ok:false,failures:["codex"]},
  })]) {
    const result = await samplePoolQuality({...client,workflowStatus,poolQuality:async()=>{throw new Error("unexpected read")}},"codex",opts,url);
    expect(result.ok).toBeFalse();
    expect(result.next).toBe("workflow status --id wf --over-api https://example.test --json");
    expect(result.error).not.toBe("unexpected read");
  }
});
