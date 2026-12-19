import { observationPath } from "../../../../src/observation-path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export type Row = Record<string, unknown>;
export function record(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : null;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter((row): row is Row => record(row) !== null) : [];
}

function nonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sumTransfers(items: Row[]) {
  let total = 0;
  for (const item of items) {
    const bytes = nonnegative(item.transferSize);
    if (bytes === null) return null;
    total += bytes;
  }
  return total;
}

const telemetryPath = "/api/observability/web-performance";
function pathOf(resource: Row) {
  return typeof resource.path === "string" ? resource.path.split(/[?#]/u, 1)[0]! : "";
}

// Playwright network timestamps start before the document. Only Resource
// Timing entries can be compared with the first-view mark on this timeline.
function businessResources(report: Row, resources: Row[]) {
  const calls = resources.filter(r => pathOf(r).startsWith("/api/") && pathOf(r) !== telemetryPath);
  const same = resources.filter(r => pathOf(r) === telemetryPath);
  if (!same.length) return calls;
  const traffic = rows(report.networkRequests).filter(r => pathOf(r) === telemetryPath);
  if (!traffic.length) return null;
  const reads = traffic.filter(r => r.method === "GET");
  if (!reads.length) return calls;
  // The performance page reads the metrics on the endpoint that also receives
  // beacons. Never count a write as a business read or guess when ambiguous.
  const bodies = same.filter(r => Number(r.decodedBodySize) > 0);
  if (reads.length !== 1 || traffic[0]?.method !== "GET" || reads[0]?.status !== 200 || !bodies.length) return null;
  const first = bodies.reduce((a,b) => Number(a.startTimeMs) <= Number(b.startTimeMs) ? a : b);
  return [...calls, first];
}

export function projectCapture(report: Row) {
  const performance = record(report.performance);
  if (!performance) throw new Error("浏览器报告缺少 performance");
  const document = rows(performance.navigation)[0];
  if (!document) throw new Error("浏览器报告缺少文档导航");
  const marks = rows(performance.marks);
  const mark = (name: string) => nonnegative(marks.find(m => m.name === "a2b:" + name)?.startTimeMs);
  const firstViewMs = mark("first-view");
  const assets = rows(performance.pageAssets);
  const assetsIncomplete = performance.pageAssetsTruncated === true || !Array.isArray(performance.pageAssets)
    || performance.pageAssets.length !== assets.length;
  const resources = rows(performance.resources);
  const resourcesIncomplete = performance.resourcesTruncated === true || !Array.isArray(performance.resources)
    || performance.resources.length !== resources.length;
  const calls = resourcesIncomplete ? null : businessResources(report, resources);
  const warnings: string[] = [];
  if (firstViewMs === null) warnings.push("first_view_unavailable");
  if (assetsIncomplete) warnings.push("page_assets_incomplete");
  if (resourcesIncomplete) warnings.push("resources_incomplete");
  else if (!calls) warnings.push("telemetry_request_ambiguous");
  const timed = calls && calls.every(c => nonnegative(c.startTimeMs) !== null);
  const known = rows(report.consoleMessages);
  const consoleCount = nonnegative(report.consoleCount);
  const consoleErrors = known.filter(event => event.type === "error" || event.level === "error").length;
  if (consoleCount !== null && consoleCount > known.length) warnings.push("console_incomplete");
  return {
    documentTtfbMs: nonnegative(document.responseStartMs),
    documentEndMs: nonnegative(document.responseEndMs),
    moduleMs: mark("module"), summaryDomMs: mark("summary-dom"), summaryFrameMs: mark("summary-view"),
    dataDomMs: mark("data-dom"), firstViewMs,
    documentBytes: nonnegative(document.transferSize),
    pageBytes: assetsIncomplete ? null : sumTransfers([document, ...assets]),
    completedReads: calls?.length ?? null,
    readsBeforeReady: calls && timed && firstViewMs !== null ? calls.filter(r => Number(r.startTimeMs) <= firstViewMs).length : null,
    responseBytes: calls ? sumTransfers(calls) : null,
    consoleErrors: consoleCount === null && !Array.isArray(report.consoleMessages) ? null : consoleErrors,
    warnings,
  };
}

export type WebMeasurement = ReturnType<typeof projectCapture>;

export function readCapture(probe: Row) {
  const artifact = record(probe.captureReport);
  const path = artifact?.localPath;
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("WebProbe 未返回本地采集报告");
  if (artifact?.verified !== true) throw new Error("WebProbe 未核验采集报告");
  const source = readFileSync(path);
  if (artifact.sha256 && createHash("sha256").update(source).digest("hex") !== artifact.sha256)
    throw new Error("WebProbe 采集报告摘要不符");
  let report: Row | null;
  try { report = record(JSON.parse(source.toString("utf8"))); }
  catch (cause) { throw new Error("WebProbe 采集报告 JSON 无效", { cause }); }
  if (!report) throw new Error("WebProbe 采集报告非对象");
  return projectCapture(report);
}

function safeRequestPath(row: Row) {
  if (typeof row.url !== "string" || !URL.canParse(row.url,"https://probe.invalid")) return null;
  const path = new URL(row.url,"https://probe.invalid").pathname;
  if (path === telemetryPath) return path;
  return observationPath(path) ?? (path.startsWith("/assets/") ? "/assets/:file" : null);
}

function failedRequests(page: Row | null) {
  const events = [...rows(page?.failedResponses), ...rows(page?.requestFailures)];
  const failures = events.slice(0,8).map(row => ({
    method: typeof row.method === "string" && /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS)$/u.test(row.method) ? row.method : null,
    path: safeRequestPath(row), status: nonnegative(row.status),
    error: typeof row.failure === "string" && /^net::ERR_[A-Z_]{1,60}$/u.test(row.failure) ? row.failure : null,
  }));
  const counts = (nonnegative(page?.failedResponseCount) ?? 0)+(nonnegative(page?.requestFailureCount) ?? 0);
  return {failures, omittedFailures:Math.max(events.length,counts)-failures.length};
}

export function pageDiagnostics(probe: Row) {
  const page = record(probe.page);
  const capture = record(page?.captureError);
  const field = (value: unknown) => typeof value === "string" && /^[\w.-]{1,90}$/u.test(value) ? value : null;
  return {
    ...failedRequests(page), documentStatus: nonnegative(page?.status),
    stage: field(probe.failureStage) ?? field(capture?.stage),
    reason: field(capture?.reason) ?? field(capture?.name) ?? field(record(probe.error)?.code),
    pageOk: typeof page?.ok === "boolean" ? page.ok : null,
    pageErrors: nonnegative(page?.pageErrorCount), requestFailures: nonnegative(page?.requestFailureCount),
    failedResponses: nonnegative(page?.failedResponseCount), upstreamFailures: nonnegative(page?.upstreamFailureCount),
  };
}
