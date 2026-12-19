import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { captureTarget, screenshotFile, screenshotLabel, type WebCatalog } from "./web-capture-profile";
import { pageDiagnostics, readCapture, record } from "./web-capture-evidence";
import type { ReviewCase } from "./web-review-plan";

function artifactPath(value: unknown) {
  const part = record(value);
  const path = part?.localPath;
  if (typeof path !== "string" || !path.startsWith("/tmp/web-probe-screenshot-")
    || resolve(path) !== path || realpathSync(path) !== path || part?.verified !== true
    || typeof part.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(part.sha256))
    throw new Error("浏览器报告或截图缺少已验证的本地副本");
  return path;
}

// The parent can be interrupted while WebProbe finishes writing its result.
// A late manifest is reusable only for this exact navigation and same batch.
export function recoverFinishedCapture(
  directory: string, startedAt: string, item: ReviewCase, catalog: WebCatalog, budgetMs: number,
) {
  const file = join(directory,"manifest.json");
  if (realpathSync(file) !== file) throw new Error("浏览器回执不属于本次目录");
  let manifest;
  try { manifest = record(JSON.parse(readFileSync(file,"utf8"))); }
  catch { throw new Error("中断后未取得完整浏览器回执"); }
  const result = record(manifest?.result);
  if (!manifest || manifest.kind !== "web-probe-screenshot-manifest" || manifest.ok !== true
    || manifest.valuesRedacted !== true || result?.exitCode !== 0 || result.timedOut !== false
    || result.signal != null || typeof result.elapsedMs !== "number" || result.elapsedMs < 0)
    throw new Error("浏览器采集中断或没有成功终态");

  const expected = captureTarget(catalog, item.profile, item);
  const page = record(manifest.page);
  const viewports = [item.viewport,...item.layoutViewports];
  const finishedAt = manifest.generatedAt;
  if (typeof finishedAt !== "string" || !(Date.parse(finishedAt) >= Date.parse(startedAt))
    || Date.parse(finishedAt) > Date.now() || manifest.url !== expected.url.href || manifest.viewport !== item.viewport
    || JSON.stringify(manifest.viewports) !== JSON.stringify(viewports)
    || page?.ok !== true || (page.waitForSelector ?? null) !== expected.readySelector
    || page.fullPage !== (item.days !== null))
    throw new Error("浏览器回执与采集目标或时间不符");

  const reportDir = dirname(artifactPath(manifest.captureReport));
  const measurement = readCapture(manifest);
  if (measurement.firstViewMs === null) throw new Error("浏览器回执缺少首屏就绪标记");
  if (!Array.isArray(manifest.screenshots) || manifest.screenshots.length !== viewports.length)
    throw new Error("中断后未找到全套截图");
  const images = manifest.screenshots.map((entry,i)=>{
    const source = artifactPath(entry);
    if (dirname(source)!==reportDir || !source.endsWith(".png")) throw new Error("截图来源与报告不符");
    const bytes = readFileSync(source);
    if (bytes.length !== entry.bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256
      || !bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")))
      throw new Error("中断后截图校验失败");
    const size = viewports[i]!;
    if (item.days === null && String(entry.dimensions?.width)+"x"+String(entry.dimensions?.height) !== size)
      throw new Error("截图尺寸与采集目标不符");
    return {size,bytes,digest:entry.sha256 as string};
  });
  const label = screenshotLabel(item.profile, item.days, item.round);
  const retainedScreenshots = images.map(({size,bytes})=>{
    const file = join(directory,screenshotFile(label,item.scope,size+"-recovered-"+randomUUID().slice(0,8)));
    writeFileSync(file,bytes,{flag:"wx",mode:0o600});
    return file;
  });
  return {status:"captured",recoveredFrom:"manifest",finishedAt,measurement,diagnostics:pageDiagnostics(manifest),
    retainedScreenshots,screenshotDigests:images.map(image=>image.digest),error:null,evidenceError:null,
    process:{exitCode:0,timedOut:false,signal:null,elapsedMs: result.elapsedMs,budgetMs,
      stdoutTruncated:null,stderrTruncated:null}} as const;
}
