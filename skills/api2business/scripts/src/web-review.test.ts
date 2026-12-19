import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type HttpCliTarget } from "../../../../src/config";
import { operationHelp } from "./operation-help";
import { captureTarget, lookupProfile, profileUrl, readWebCatalog } from "./web-capture-profile";
import { pageDiagnostics, projectCapture } from "./web-capture-evidence";
import { CaptureLoginError, runWebScreenshot } from "./web-screenshot";
import { reviewPlan, type ReviewOptions } from "./web-review-plan";
import { collectReview, type ReviewIO } from "./web-review";

const configPath = "config/api2business.example.yaml";
const config = loadConfig(configPath);
const target = config.runtime.cliTargets.l1 as HttpCliTarget;
const overApiUrl = target.baseUrl;
const catalog = readWebCatalog(configPath,overApiUrl,target);
const options: ReviewOptions = {configPath, overApiUrl, output:null, resume:false, profile:null,
  screen:null, scope:null, days:null, rounds:null};
const temps: string[] = [];
function newFolder() {
  const temp = mkdtempSync(join(tmpdir(),"a2b-review-test-"));
  temps.push(temp);
  return join(temp, "round1");
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir,{recursive:true});
});

const diagnostics = pageDiagnostics({page:{ok:true}});
const measurement = projectCapture({performance:{navigation:[{}],resources:[],marks:[{name:"a2b:first-view",startTimeMs:100}]}});
const processInfo = {exitCode:0,timedOut:false,signal:null,elapsedMs:641,budgetMs:3000,stdoutTruncated:false,stderrTruncated:false};
const okCapture: ReviewIO["capture"] = async (item,dir) => {
  const files = [item.viewport,...item.layoutViewports].map(size=>join(dir,size+".png"));
  for (const path of files) writeFileSync(path,Buffer.from("89504e470d0a1a0a","hex"));
  return {ok:true, error:null, evidenceError:null, diagnostics, measurement,
    retainedScreenshots:files, process:processInfo};
};
const observe: ReviewIO["observe"] = async (start,end) => ({ok:true, window:{start,end}, rows:[]});
function run(change: Partial<ReviewOptions>,io: Partial<ReviewIO> = {}) {
  return collectReview({...options,...change},catalog,config,{capture:okCapture,observe,...io});
}
test("every distinct URL gets direct desktop and mobile opens, preserving the hash panel and deduplicating alternate widths", () => {
  const plan=reviewPlan(options,catalog,config);
  expect(plan.length).toBe(26);
  expect(plan.filter(r=>r.screen==="mobile")).toHaveLength(13);
  expect(plan.some(r=>r.profile==="bugteam-cost-mobile")).toBe(false);
  expect(plan.filter(r=>r.profile==="web-performance")).toHaveLength(2);
  expect(plan.filter(r=>r.profile==="observability")).toHaveLength(2);
  expect(plan.find(r=>r.profile==="ranking"&&r.screen==="desktop")?.layoutViewports).toEqual(["1920x1080","960x600"]);
  expect(plan.filter(r=>r.screen==="mobile").every(r=>!r.layoutViewports.length)).toBe(true);
  expect(reviewPlan({...options,profile:"ranking,home,ranking",screen:"mobile",rounds:3},catalog,config)).toHaveLength(6);
  expect(reviewPlan({...options,days:30},catalog,config).every(item=>item.profile==="ranking"&&item.days===30)).toBe(true);
  expect(reviewPlan({...options,scope:"codex,grok",screen:"desktop"},catalog,config).map(item=>item.scope)).toEqual(["codex","grok"]);
});
test("reject invalid selectors, misleading options, or mismatched origins before starting a browser",async () => {
  for (const change of [{days:8},{days:7,profile:"home"},{profile:"home,"},{rounds:0},{rounds:31},{scope:"absent"},
    {profile:"ranking",scope:"codex"},{profile:"unknown"},{profile:"__proto__"},{screen:"pad"}])
    expect(()=>reviewPlan({...options,...change},catalog,config)).toThrow();
  expect(()=>readWebCatalog(configPath,null,target)).toThrow("--over-api");
  expect(()=>readWebCatalog(configPath,"https://wrong.example.com",target)).toThrow("不一致");
  expect(()=>lookupProfile(catalog,"constructor")).toThrow("unknown");
  for (const path of ["https://elsewhere/","//elsewhere/","/\\elsewhere/"]) expect(()=>profileUrl(path,overApiUrl)).toThrow();
  await expect(run({output:"relative"})).rejects.toThrow("绝对");
  await expect(run({resume:true})).rejects.toThrow("--resume");
  await expect(run({output:newFolder(),resume:true,screen:"mobile"})).rejects.toThrow("沿用");
});
test("one failed page is retried once, with time windows and existing captures kept separate", async () => {
  const output = newFolder();
  const first = await run({output,profile:"home,ranking,upstreams",screen:"mobile"},{
    capture: async (item,folder) => {
      if (item.profile==="ranking") throw new Error("failed Cookie: private-value");
      const result = await okCapture(item,folder);
      return item.profile==="home" ? {...result,diagnostics:{...diagnostics,pageErrors:1}} : result;
    },
  });
  expect(first).toMatchObject({ok:false,executed:3,totals:{failed:1,pageAnomalies:1,captured:2}});
  expect(readFileSync(first.index,"utf8")).not.toContain("private-value");
  const second=await run({output,resume:true});
  expect(second).toMatchObject({ok:true,executed:1,totals:{failed:0,attempts:4,recovered:1,pageAnomalies:1}});
  expect(second.windows).toHaveLength(2);
  expect(second.entries[0]!.attempts).toEqual(first.entries[0]!.attempts);
  expect(second.entries[1]!.attempts[1]!.directory).not.toBe(first.entries[1]!.attempts[0]!.directory);
  const unused=async ():Promise<never>=>{ throw Error("unexpected network activity"); };
  const again=await run({output,resume:true},{capture:unused,observe:unused});
  expect(again).toMatchObject({ok:true,executed:0,windows:second.windows});
  expect(JSON.parse(readFileSync(again.index,"utf8"))).toEqual(again);
  await expect(run({output,profile:"home"})).rejects.toThrow("EEXIST");
});
test("missing or corrupted PNGs only invalidate the affected captures", async () => {
  const output = newFolder();
  const first=await run({output,profile:"ranking,home",screen:"desktop"});
  const paths=first.entries.map(e=>e.attempts[0]!.retainedScreenshots![0]!);
  rmSync(paths[0]!);
  const second=await run({output,resume:true});
  expect(second).toMatchObject({executed:1,ok:true,totals:{recovered:1}});
  expect(second.entries[0]!.attempts[0]!.error).toContain("原截图核验失败");
  writeFileSync(paths[1]!,Buffer.from("89504e470d0a1a0a42","hex"));
  const third=await run({output,resume:true});
  expect(third).toMatchObject({executed:1,ok:true,totals:{recovered:2}});
  expect(third.entries[1]!.attempts[0]!.error).toContain("摘要");
});
test("global login errors pause the batch without repeatedly submitting credentials",async () => {
  const output = newFolder();
  const first = await run({output,profile:"home,ranking",screen:"mobile"},{
    capture:async()=>{throw new CaptureLoginError("HTTP 403");},
  });
  expect(first).toMatchObject({ok:false,executed:1,totals:{failed:1,pending:1}});
  expect(await run({output,resume:true})).toMatchObject({ok:true,executed:2});
});
test("lost telemetry retries only that original window and never claims a shifted window",async()=>{
  const output=newFolder();
  const first=await run({output,profile:"home",screen:"desktop"},{observe:async()=>{throw new Error("outage");}});
  expect(first).toMatchObject({ok:false,telemetryErrors:["outage"],totals:{captured:1}});
  const shifted=await run({output,resume:true},{observe:async(_,end)=>observe(new Date(0).toISOString(),end)});
  expect(shifted).toMatchObject({ok:false,executed:0});
  expect(shifted.telemetryErrors[0]).toContain("不一致");
  const done=await run({output,resume:true});
  expect(done).toMatchObject({ok:true,executed:0});
  expect(done.windows[0]?.report?.window.start).toBe(first.windows[0]!.start);
});
test("interrupted attempts resume without losing the prior observation interval", async () => {
  const output=newFolder();
  const first=await run({output,profile:"ranking,home",screen:"mobile"});
  const partial=JSON.parse(readFileSync(first.index,"utf8"));
  partial.windows=[];
  partial.entries[1].attempts[0].status="running";
  writeFileSync(first.index,JSON.stringify(partial));
  const result=await run({output,resume:true});
  expect(result.entries[1]?.attempts.map(a=>a.status)).toEqual(["interrupted","captured"]);
  expect(result.windows).toHaveLength(2);
  expect(result).toMatchObject({ok:true,executed:1});
  partial.entries[0].viewport="123x456";
  writeFileSync(first.index,JSON.stringify(partial));
  await expect(run({output,resume:true})).rejects.toThrow("配置不一致");
});
async function lateManifest() {
  const output = newFolder();
  const first = await run({output,profile:"home",screen:"mobile"});
  const partial = JSON.parse(readFileSync(first.index,"utf8"));
  partial.windows = [];
  const entry = partial.entries[0];
  const { directory,startedAt } = entry.attempts[0];
  entry.attempts = [{ directory,startedAt,status:"running" }];
  writeFileSync(first.index,JSON.stringify(partial));
  const probe = mkdtempSync("/tmp/web-probe-screenshot-test-");
  temps.push(probe);
  const artifact = (name:string, bytes:Buffer) => {
    const localPath = join(probe,name);
    writeFileSync(localPath,bytes);
    return { localPath, verified:true, sha256:createHash("sha256").update(bytes).digest("hex"), bytes:bytes.length };
  };
  const report = {performance:{navigation:[{}],resources:[],marks:[{name:"a2b:first-view",startTimeMs:100}]}};
  const manifest = {
    kind:"web-probe-screenshot-manifest", generatedAt:new Date().toISOString(), ok:true, valuesRedacted:true,
    result:{exitCode:0,timedOut:false,signal:null,elapsedMs:641},
    page:{ok:true,fullPage:false,waitForSelector:lookupProfile(catalog,entry.profile).readySelector},
    url:lookupProfile(catalog,entry.profile).url.href,viewport:entry.viewport,viewports:[entry.viewport],
    captureReport:artifact("report.json",Buffer.from(JSON.stringify(report))),
    screenshots:[{...artifact("mobile.png",Buffer.from("89504e470d0a1a0a","hex")),dimensions:{width:390,height:844}}],
  };
  return {output,manifest,file:join(directory,"manifest.json")};
}
test("resume checks the late WebProbe result before opening another browser",async()=>{
  const {output,manifest,file}=await lateManifest();
  writeFileSync(file,JSON.stringify(manifest));
  const messages:string[]=[];
  const progress=(message:string)=>messages.push(message);
  const result=await run({output,resume:true},{progress});
  expect(result).toMatchObject({ok:true,executed:0,totals:{recovered:1,attempts:1,captured:1}});
  const restored=result.entries[0]!.attempts[0]!;
  expect(restored).toMatchObject({recoveredFrom:"manifest",finishedAt:manifest.generatedAt,
    measurement:{firstViewMs:100},screenshotDigests:[manifest.screenshots[0]!.sha256]});
  expect(restored.retainedScreenshots![0]).not.toBe(manifest.screenshots[0]!.localPath);
  expect(result.windows[0]?.end).toBe(new Date(Date.parse(manifest.generatedAt)+1).toISOString());
  rmSync(manifest.screenshots[0]!.localPath);
  expect(await run({output,resume:true},{progress})).toMatchObject({ok:true,executed:0,windows:result.windows});
  expect(messages.filter(m=>m.startsWith("restoredFromManifest="))).toEqual(["restoredFromManifest=1"]);
  expect(restored.process?.stdoutTruncated).toBeNull();
});
test("incomplete or unrelated late manifests keep an explicit cause and retry only the interrupted case",async()=>{
  type Manifest = Awaited<ReturnType<typeof lateManifest>>["manifest"];
  const changes: ((m:Manifest)=>void)[]=[
    m=>{m.url+="other";},m=>{m.result.timedOut=true;},m=>{m.generatedAt=new Date(0).toISOString();},
    m=>{m.viewport="1440x900";},m=>{m.page.fullPage=true;},m=>{m.captureReport.sha256="0".repeat(64);},
    m=>{m.screenshots[0]!.sha256="0".repeat(64);},m=>{m.screenshots[0]!.dimensions.width=800;},
    m=>{m.screenshots.length=0;},m=>{m.valuesRedacted=false;},m=>{m.page.ok=false;},
    m=>{m.page.waitForSelector="#stale";},
  ];
  for (const change of changes) {
    const {output,manifest,file}=await lateManifest();
    change(manifest);
    writeFileSync(file,JSON.stringify(manifest));
    const result=await run({output,resume:true});
    expect(result).toMatchObject({ok:true,executed:1,totals:{attempts:2}});
    const first=result.entries[0]!.attempts[0]!;
    expect(first.status).toBe("interrupted");
    expect(first.error).toBeTruthy();
  }
});
test("capture and recovery resolve the same route, parameters and readiness selector",()=>{
  const ranking=captureTarget(catalog,"ranking",{scope:null,days:30});
  expect(ranking.url.search).toBe("?days=30");
  expect(ranking.readySelector).toBe('#ranking-trend-chart[data-days="30"]');
  expect(captureTarget(catalog,"observability",{scope:null,id:"abc",account:"42"}).url.search)
    .toBe("?report=abc&account=42");
  expect(captureTarget(catalog,"home",{scope:"codex"}).url.search).toBe("?scope=codex");
  expect(()=>captureTarget(catalog,"ranking",{scope:"codex"})).toThrow("--scope");
  expect(()=>captureTarget(catalog,"home",{scope:null,id:"bad"})).toThrow("--id");
});
test("a missing first-view marker or incomplete report fails even if the capture child exited zero",async()=>{
  const result=await run({output:newFolder(),profile:"ranking",screen:"mobile"},{capture:async(item,dir)=>({
    ...await okCapture(item,dir),measurement:{...measurement,firstViewMs:null},
  })});
  expect(result.ok).toBe(false);
  expect(result.entries[0]?.attempts[0]?.error).toContain("首屏就绪");
});
test("action-specific help takes precedence over page names passed to the CLI",()=>{
  for (const [command,action] of [["web","review"],["web","screenshot"],["observability","web-performance"]] as const){
    const help=operationHelp([command,action,"--help","--profile","observability"]);
    expect(help).toMatchObject({ok:true,command:command+" "+action});
    expect(help?.usage).toContain("--over-api");
  }
});

test("login page never submits credentials or attaches a session",async()=>{
  let loginCalls=0;
  const dir=newFolder();
  const local=loadConfig(configPath);
  local.monitor.cli.executable="/usr/bin/true";
  local.monitor.cli.workDir=tmpdir();
  const result=await runWebScreenshot({...options,profile:"login",screen:"mobile"},local,target,{
    catalog,directory:dir,includeAdditional:false,
    session:async()=>{loginCalls++;throw new Error("should not request a session");},
  });
  expect(result.session).toMatchObject({present:false,cookieName:null,ttlSeconds:null});
  expect(loginCalls).toBe(0);
  expect(result.ok).toBe(false); // The stub process emitted no browser evidence.
  await expect(runWebScreenshot({...options,profile:"login",sessionTtlSeconds:5},local,target)).rejects.toThrow("登录页");
});
