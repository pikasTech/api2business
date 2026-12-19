import { expect,test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pageDiagnostics, projectCapture, readCapture } from "./web-capture-evidence";
import { captureResult } from "./web-screenshot";
import { webPerformanceSummary } from "./web-performance-summary";
import { runBoundedProcess } from "../../../../src/bounded-process";

const route = "/api/observability/web-performance";
const report = {
  performance: {
    navigation: [{ transferSize: 123, responseStartMs: 52, responseEndMs: 71 }],
    pageAssets: [{ transferSize: 14 }, { transferSize: 0 }],
    marks: [{ name:"a2b:summary-dom", startTimeMs:100 }, { name:"a2b:first-view", startTimeMs:201 }],
    resources: [
      { path:route, startTimeMs:148, transferSize:300, decodedBodySize:452 },
      { path:"/api/ranking", startTimeMs:248, transferSize:540 },
    ],
  },
  networkRequests: [{path:route,method:"POST",status:200}],
  consoleMessages: [{ type:"warning" }, { type:"error", text:"never print this" }],
};

test("counts completed business reads by navigation timing, excludes telemetry uploads and separates bytes", () => {
  const view = projectCapture(report);
  expect(view).toMatchObject({
    firstViewMs:201, summaryDomMs:100, summaryFrameMs:null, documentTtfbMs:52, documentBytes:123,
    pageBytes:137, readsBeforeReady:0, completedReads:1, responseBytes:540, consoleErrors:1, warnings:[],
  });
  expect(view).not.toHaveProperty("summaryPaintMs");
  expect(JSON.stringify(view)).not.toContain("never print");
  const perf = projectCapture({ ...report, networkRequests:[{path:route,method:"GET",status:200}, ...report.networkRequests] });
  expect(perf).toMatchObject({readsBeforeReady:1,completedReads:2,responseBytes:840});
  const unknown = projectCapture({...report,networkRequests:[]});
  expect(unknown.readsBeforeReady).toBeNull();
  expect(unknown.warnings).toContain("telemetry_request_ambiguous");
});

test("incomplete performance evidence stays unknown, not zero", () => {
  const partial = projectCapture({performance:{...report.performance,marks:[],resourcesTruncated:true,pageAssetsTruncated:true}});
  expect(partial).toMatchObject({firstViewMs:null,readsBeforeReady:null,completedReads:null,pageBytes:null,responseBytes:null});
  expect(partial.warnings).toEqual(["first_view_unavailable","page_assets_incomplete","resources_incomplete"]);
  expect(() => projectCapture({})).toThrow("performance");
  expect(() => projectCapture({performance:{}})).toThrow("文档导航");
});

test("read failures name the artifact and malformed JSON does not expose its contents", () => {
  const directory=mkdtempSync(join(tmpdir(),"review-evidence-"));
  const file=join(directory,"raw.json");
  const captureReport={localPath:file,verified:true};
  try {
    expect(() => readCapture({captureReport})).toThrow("raw.json");
    writeFileSync(file,"private data");
    expect(() => readCapture({captureReport})).toThrow(/^WebProbe 采集报告 JSON 无效$/);
    const bytes=JSON.stringify(report);
    writeFileSync(file,bytes);
    expect(() => readCapture({captureReport:{...captureReport,verified:false}})).toThrow("未核验");
    expect(() => readCapture({captureReport:{...captureReport,sha256:"wrong"}})).toThrow("摘要不符");
    const sha256=createHash("sha256").update(bytes).digest("hex");
    expect(readCapture({captureReport:{...captureReport,sha256}})).toEqual(projectCapture(report));
  } finally { rmSync(directory,{recursive:true}); }
});

const base = { stdout:"",stderr:"private process detail",exitCode:0,timedOut:false,stdoutTruncated:false,stderrTruncated:false };
const capture = { profile:"ranking", scope:null, expected:1 };
test("the child process cannot report success with a truncated result, timeout or missing screenshot", () => {
  const child = { ...base, stdout:'{"ok":true}' };
  expect(captureResult(child,capture)).toMatchObject({ok:false,error:"WebProbe 已核验的 PNG 不完整"});
  expect(captureResult({...child,stdoutTruncated:true},capture).error).toContain("截断");
  expect(captureResult({...child,timedOut:true},capture).error).toContain("超时");
  const malformed=captureResult({...base,stdout:"untrusted secret"},capture);
  expect(malformed.error).toContain("JSON");
  expect(JSON.stringify(malformed)).not.toContain("secret");
  expect(JSON.stringify(malformed)).not.toContain("private");
  const failure=captureResult({...base,exitCode:1,stdout:JSON.stringify({ok:false,data:{
    ok:false, failureStage:"page.readiness", page:{ok:false,captureError:{reason:"browser-timeout"}}}})},capture);
  expect(failure.diagnostics).toMatchObject({stage:"page.readiness",reason:"browser-timeout",pageOk:false});
  expect(failure.error).toContain("browser-timeout");
});

test("bounded processes retain timeout, signal, truncation and start failure separately",async()=>{
  const options = {cwd:process.cwd(),env:{},timeoutMs:4000,isolated:true,maxOutputBytes:3};
  const text = await runBoundedProcess(["/usr/bin/printf","1234"],options);
  expect(text).toMatchObject({exitCode:0,timedOut:false,signal:null,stdout:"123",stdoutTruncated:true});
  const timeout=await runBoundedProcess(["/usr/bin/sleep","10"],{...options,timeoutMs:80});
  expect(timeout).toMatchObject({exitCode:124,timedOut:true,signal:"SIGTERM"});
  await expect(runBoundedProcess(["/missing-a2b-binary"],options)).rejects.toThrow("启动失败");
},15000);

const entry={page:"ranking",viewport:"mobile",revision:"abcdefgh",source:"probe",visits:2,ready:1,errors:1,
  abandoned:0,prefilled:1,timings:{firstViewMs:{count:1,p50:10,p95:10}},failureTimings:{errorMs:{count:1,p50:18,p95:18}}};
const window={start:"2026-03-12T10:00:00Z",end:"2026-03-12T10:10:00Z"};
test("summary groups samples and does not synthesize visits, first paints or merged percentiles", () => {
  const empty=webPerformanceSummary({ok:true,window,rows:[]});
  expect(empty.totals.browser.visits).toBe(0);
  const overall=webPerformanceSummary({ok:true,window,rows:[
    entry,{...entry,source:"browser",revision:"ijklmnop",timings:{...entry.timings,summaryPaintMs:{count:1,p50:5,p95:5}}},
    {...entry,source:"browser",viewport:"desktop",visits:1,ready:0,errors:0,abandoned:1,timings:{},prefilled:0},
  ]});
  expect(overall.rows).toHaveLength(3);
  expect(overall.totals.browser).toEqual({visits:3,ready:1,errors:1,abandoned:1,painted:1});
  expect(overall.totals.probe).toEqual({visits:2,ready:1,errors:1,abandoned:0,painted:0});
  expect(overall.rows[0]).toMatchObject({summaryPaintMs:null,errorMs:{count:1,p50:18,p95:18}});
  expect(overall.rows[2]?.firstViewMs).toBeNull();
  expect(()=>webPerformanceSummary({ok:false,error:"timeout"})).toThrow("timeout");
  for (const bad of [null,{...entry,visits:9},{...entry,timings:{}},{...entry,source:"unknown"}])
    expect(()=>webPerformanceSummary({ok:true,window,rows:[bad]})).toThrow();
});

test("failed requests report the endpoint, HTTP status or abort without retaining query values or dynamic ids",()=>{
  const output=pageDiagnostics({page:{status:200,failedResponseCount:2,requestFailureCount:9,
    failedResponses:[{method:"POST",status:502,url:"https://private.example"+route+"?private=1"},
      {method:"GET",status:404,url:"/api/upstreams/private/command"}],
    requestFailures:[{url:"/api/lottery?view=private",method:"GET",failure:"net::ERR_ABORTED"},
      ...Array(8).fill({url:"/private",failure:"private",method:"private"})]}});
  expect(output.failures.slice(0,3)).toEqual([
    {path:route,method:"POST",status:502,error:null},
    {path:"/api/upstreams/:operation",method:"GET",status:404,error:null},
    {path:"/api/lottery",method:"GET",status:null,error:"net::ERR_ABORTED"}]);
  expect(output.omittedFailures).toBe(3);
  expect(JSON.stringify(output)).not.toContain("private");
});
