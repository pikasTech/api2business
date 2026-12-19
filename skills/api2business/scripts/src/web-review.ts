import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import type { AppConfig, HttpCliTarget } from "../../../../src/config";
import { AdminHttpClient } from "../../../../src/admin-http-client";
import { captureLogin, CaptureLoginError, runWebScreenshot } from "./web-screenshot";
import { readWebCatalog, type WebCatalog } from "./web-capture-profile";
import { record, type Row } from "./web-capture-evidence";
import { reviewPlan, selection, type ReviewCase, type ReviewOptions, type ReviewSelection } from "./web-review-plan";
import { webPerformanceSummary, type WebPerformanceSummary } from "./web-performance-summary";
import { recoverFinishedCapture } from "./web-review-recovery";

type Capture = Pick<Awaited<ReturnType<typeof runWebScreenshot>>, "ok"|"error"|"measurement"|"diagnostics"|"retainedScreenshots"|"process"|"evidenceError">;
type Measured = Pick<Capture,"measurement"|"diagnostics"|"retainedScreenshots"|"process"|"evidenceError">;
interface Attempt extends Partial<Omit<Measured,"process">> {
  process?: Measured["process"] | ReturnType<typeof recoverFinishedCapture>["process"];
  status: "running" | "interrupted" | "failed" | "captured";
  startedAt: string;
  finishedAt?: string;
  directory: string;
  error?: string | null;
  screenshotDigests?: string[];
  recoveredFrom?: "manifest";
}
interface Entry extends ReviewCase { attempts: Attempt[] }
interface ObservedWindow {
  start: string;
  end: string;
  report?: WebPerformanceSummary;
  error?: string;
}
interface State {
  action: "web-review";
  canonicalUrl: string;
  selection: ReviewSelection;
  entries: Entry[];
  windows: ObservedWindow[];
}
export interface ReviewIO {
  capture: (item: ReviewCase, directory: string) => Promise<Capture>;
  observe: (start: string, end: string) => Promise<Row>;
  progress?: (message: string) => void;
}

function safeMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/(Bearer\s+|sk-|Cookie:\s*|password=)\S+/giu, "[redacted]").replace(/\s+/gu," ").slice(0,480);
}

function persist(file: string, state: State) {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp,file);
}

function digests(files: string[], directory: string) {
  if (!files.length) throw new Error("缺少截图");
  return files.map(file => {
    if (!isAbsolute(file) || resolve(file, "..") !== directory) throw new Error("截图目录不匹配");
    const bytes = readFileSync(file);
    if (!bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"))) throw new Error("PNG 文件无效");
    return createHash("sha256").update(bytes).digest("hex");
  });
}

function resume(file: string, catalog: WebCatalog, config: AppConfig, progress: ReviewIO["progress"]) {
  const text = readFileSync(file, "utf8");
  let value: Row | null;
  try { value = record(JSON.parse(text)); }
  catch (cause) { throw new Error(`无法解析原采集进度 ${file}`, {cause}); }
  if (value?.action !== "web-review" || value.canonicalUrl !== catalog.baseUrl || !record(value.selection)
    || !Array.isArray(value.entries) || !Array.isArray(value.windows))
    throw new Error("原采集进度无效或 --over-api 与原入口不一致");
  const plan = reviewPlan(value.selection as ReviewSelection,catalog,config);
  if (value.entries.length !== plan.length) throw new Error("页面集合有变动，请开始新一轮采集");
  let restored = 0;
  const entries = value.entries.map((entry: unknown, i: number) => {
    const row = record(entry);
    const item = plan[i]!;
    if (!row || !Array.isArray(row.attempts) || Object.entries(item).some(([k,v]) => JSON.stringify(row[k]) !== JSON.stringify(v)))
      throw new Error(`第 ${i+1} 项与原配置不一致，请开始新一轮采集`);
    for (const attempt of row.attempts) {
      if (!attempt || !["captured","running","failed","interrupted"].includes(attempt.status)
        || !Number.isFinite(Date.parse(attempt.startedAt)) || typeof attempt.directory !== "string"
        || resolve(attempt.directory, "..") !== resolve(file, ".."))
        throw new Error(`第 ${i+1} 项的采集状态无效`);
      if (attempt.status === "running") {
        attempt.status = "interrupted";
        if (attempt !== row.attempts.at(-1)) continue;
        try {
          Object.assign(attempt,recoverFinishedCapture(attempt.directory,attempt.startedAt,item,catalog,config.monitor.cli.timeoutMs));
          restored++;
        } catch (error) {
          attempt.error = (error as NodeJS.ErrnoException)?.code === "ENOENT"
            ? "采集中断，未保留完整报告或截图" : safeMessage(error);
          progress?.(`case=${i+1} status=interrupted error=${attempt.error}`);
        }
      }
    }
    const previous = row.attempts.at(-1);
    if (previous?.status === "captured") {
      try {
        const files = previous.retainedScreenshots;
        if (!Array.isArray(files) || files.length < 1 + item.layoutViewports.length || previous.measurement?.firstViewMs == null)
          throw new Error("首屏证据不完整");
        const hashes = digests(files,previous.directory);
        if (previous.screenshotDigests && JSON.stringify(hashes) !== JSON.stringify(previous.screenshotDigests))
          throw new Error("PNG 摘要不符");
      } catch (error) {
        previous.status = "failed";
        previous.error = "原截图核验失败，"+safeMessage(error);
      }
    }
    return { ...item, attempts: row.attempts as Attempt[] };
  });
  const windows = value.windows as ObservedWindow[];
  for (const window of windows) {
    if (!window || !(Date.parse(window.start)<Date.parse(window.end))
      || (window.report && (window.report.ok !== true || !Array.isArray(window.report.rows))))
      throw new Error("原采集进度包含无效的遥测时间窗");
  }
  // If interrupted between pages, preserve the original interval separately
  // from the retry. Do not mix the idle time before resume into either window.
  const lastEnd = Date.parse(windows.at(-1)?.end ?? "") || 0;
  const missing = entries.flatMap(row => row.attempts).filter(a => Date.parse(a.startedAt) >= lastEnd);
  if (missing.length) {
    const start = Math.min(...missing.map(a => Date.parse(a.startedAt)));
    const end = Math.max(start+1,...missing.map(a => Date.parse(a.finishedAt ?? a.startedAt)+1));
    windows.push({ start:new Date(start).toISOString(), end:new Date(end).toISOString() });
  }
  if (restored) progress?.(`restoredFromManifest=${restored}`);
  return { action: "web-review", canonicalUrl: catalog.baseUrl, entries,
    selection: value.selection as ReviewSelection, windows } satisfies State;
}

function anomalies(a?: Attempt) {
  const d = a?.diagnostics;
  return !!(d?.pageOk === false || d?.pageErrors || d?.failedResponses || d?.requestFailures
    || d?.upstreamFailures || d?.failures?.length || a?.measurement?.consoleErrors);
}

function overview(entries: Entry[]) {
  const captured = entries.filter(row => row.attempts.at(-1)?.status === "captured");
  const attempted = entries.filter(row => row.attempts.length);
  const attention = entries.filter(row => anomalies(row.attempts.at(-1)));
  const recovered = captured.filter(row => row.attempts.length > 1 || row.attempts.at(-1)?.recoveredFrom);
  return {
    planned: entries.length, captured: captured.length, pending: entries.length - attempted.length,
    failed: attempted.length - captured.length, recovered: recovered.length,
    pageAnomalies: attention.length,
    evidenceWarnings: entries.filter(row => row.attempts.at(-1)?.measurement?.warnings.length).length, attempts: entries.reduce((sum,row) => sum + row.attempts.length,0),
    screenshots: captured.reduce((sum,row) => sum + (row.attempts.at(-1)?.retainedScreenshots?.length ?? 0),0),
  };
}

function outcome(capture: Capture): Partial<Measured> & Pick<Attempt, "status" | "error"> {
  const { measurement, diagnostics, retainedScreenshots, process, evidenceError } = capture;
  const error = capture.error ?? evidenceError ?? (!capture.ok ? "WebProbe 采集失败" :
    measurement?.firstViewMs == null ? "浏览器报告缺少首屏就绪标记" : null);
  return { status: error ? "failed" : "captured", error: error ? safeMessage(error) : null, measurement, diagnostics,
    retainedScreenshots, process, evidenceError: evidenceError ? safeMessage(evidenceError) : null };
}

export async function collectReview(input: ReviewOptions, catalog: WebCatalog, config: AppConfig, io: ReviewIO) {
  if (input.output !== null && !isAbsolute(input.output)) throw new Error("--output 需要绝对目录路径");
  if (input.resume && (!input.output || Object.values(selection(input)).some(value => value !== null)))
    throw new Error("使用 --resume --output 原目录，页面、尺寸、轮次、作用域及天数沿用原计划");
  const plan = input.resume ? [] : reviewPlan(selection(input), catalog, config);
  const directory = input.output ? resolve(input.output) : mkdtempSync(join(tmpdir(),"api2business-review-"));
  const file = join(directory,"review.json");
  if (!input.resume && input.output) {
    mkdirSync(resolve(directory, ".."), { recursive: true, mode: 0o700 });
    mkdirSync(directory,{mode:0o700});
  }
  const state: State = input.resume ? resume(file,catalog,config,io.progress) : {
    action: "web-review", canonicalUrl: catalog.baseUrl, selection: selection(input), windows: [],
    entries: plan.map(item => ({...item,attempts:[]})),
  };
  io.progress?.(`index=${file} planned=${state.entries.length}`);
  let start: string | null = null;
  let executed = 0;
  for (const [index,entry] of state.entries.entries()) {
    if (entry.attempts.at(-1)?.status === "captured") continue;
    const prefix = String(index+1).padStart(3,"0") + "-" + (entry.attempts.length+1);
    const folder = mkdtempSync(join(directory, prefix+"-"));
    const attempt: Attempt = { status:"running", startedAt:new Date().toISOString(), directory:folder };
    start ??= attempt.startedAt;
    entry.attempts.push(attempt);
    persist(file,state);
    io.progress?.(`case=${index+1}/${state.entries.length} profile=${entry.profile} screen=${entry.screen} round=${entry.round} attempt=${entry.attempts.length}`);
    executed++;
    let stop = false;
    try {
      Object.assign(attempt, outcome(await io.capture(entry, folder)));
      if (attempt.status === "captured") attempt.screenshotDigests = digests(attempt.retainedScreenshots ?? [],folder);
    } catch (error) {
      attempt.status = "failed";
      attempt.error = safeMessage(error);
      stop = error instanceof CaptureLoginError;
    }
    attempt.finishedAt = new Date().toISOString();
    persist(file,state);
    io.progress?.(`case=${index+1} status=${attempt.status} firstViewMs=${attempt.measurement?.firstViewMs ?? "-"}${attempt.error ? " error="+attempt.error : ""}`);
    if (stop) break;
  }

  if (start) {
    const end = new Date(Date.now()+1).toISOString();
    state.windows.push({start,end});
    persist(file,state);
  }
  for (const window of state.windows) {
    if (window.report) continue;
    io.progress?.(`phase=telemetry start=${window.start} end=${window.end}`);
    try {
      const report = webPerformanceSummary(await io.observe(window.start,window.end));
      if (Date.parse(report.window.start) !== Date.parse(window.start) || Date.parse(report.window.end) !== Date.parse(window.end))
        throw new Error("遥测响应的起止时间与采集窗口不一致");
      window.report = report;
      delete window.error;
    } catch (error) {
      window.error = safeMessage(error);
    }
    persist(file,state);
  }
  const totals = overview(state.entries);
  const telemetryErrors = state.windows.filter(window => !window.report).map(window => window.error);
  const ok = totals.captured === totals.planned && !telemetryErrors.length;
  const report = { ...state, ok, totals, executed, directory, index: file, telemetryErrors,
    mutation:false, valuesPrinted:false };
  persist(file, report);
  return report;
}

export async function runWebReview(input: ReviewOptions, config: AppConfig, target: HttpCliTarget) {
  const catalog = readWebCatalog(input.configPath,input.overApiUrl,target);
  const session = captureLogin(config,target);
  return collectReview(input,catalog,config,{
    capture: (item,directory) => runWebScreenshot({
      configPath: input.configPath, overApiUrl: input.overApiUrl, profile:item.profile, scope:item.scope,
      days:item.days, screen:item.screen, manifest:join(directory,"manifest.json"),
    },config,target,{directory,catalog,session,round:item.round,includeAdditional:item.layoutViewports.length>0}),
    observe: (start,end) => new AdminHttpClient(config,target).webPerformance(start,end),
    progress: message => process.stderr.write(`API2BUSINESS WEB REVIEW ${message}\n`),
  });
}

export function printReview(result: Awaited<ReturnType<typeof runWebReview>>) {
  const t = result.totals;
  console.log(`浏览器采集  ${t.captured}/${t.planned}  本次执行 ${result.executed}  恢复 ${t.recovered}  待采 ${t.pending}  采集失败 ${t.failed}  页面异常 ${t.pageAnomalies}  截图 ${t.screenshots}`);
  console.log("页面  作用域  初始尺寸  轮次  数字写入ms  就绪ms  传输B  首屏读取  采集结果");
  for (const row of result.entries.slice(0,50)) {
    const a = row.attempts.at(-1), m = a?.measurement;
    const ms = (value?: number | null) => value == null ? "-" : Math.round(value);
    console.log([row.profile,row.scope ?? "-",row.viewport,row.round,ms(m?.summaryDomMs),ms(m?.firstViewMs),
      m?.pageBytes ?? "-",m?.readsBeforeReady ?? "-",a?.status,anomalies(a) ? "需查页面异常" : "",a?.error ?? ""].join("  ").trim());
  }
  if (result.entries.length>50) console.log(`另有 ${result.entries.length-50} 项，详见索引`);
  for (const row of result.entries.filter(entry=>anomalies(entry.attempts.at(-1))).slice(0,12)) {
    const d = row.attempts.at(-1)?.diagnostics;
    for (const issue of d?.failures ?? []) console.error(
      [row.profile,row.screen,issue.method,issue.path,issue.status,issue.error].filter(Boolean).join(" "));
    if (d?.omittedFailures) console.error(`${row.profile} 另有 ${d.omittedFailures} 条失败记录未展开`);
  }
  if (t.evidenceWarnings) console.log(`有 ${t.evidenceWarnings} 项指标不完整，详见 measurement.warnings`);
  for (const window of result.windows) {
    if (!window.report) continue;
    console.log("同窗遥测  "+window.start+" → "+window.end);
    for (const source of ["browser","probe"] as const) {
      const row = window.report.totals[source];
      console.log(`${source === "browser" ? "实际访问" : "验收探测"}  就绪 ${row.ready}/${row.visits}  错误 ${row.errors}  提前离开 ${row.abandoned}  实绘 ${row.painted}`);
    }
  }
  for (const error of result.telemetryErrors) console.error("遥测读取失败 "+error);
  console.log("采集记录与截图索引  "+result.index);
  if (!result.ok) console.log(`续采  web review --resume --output ${JSON.stringify(result.directory)} --over-api ${result.canonicalUrl}`);
}
