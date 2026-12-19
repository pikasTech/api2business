#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function fail(message) {
  throw new Error(message);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function snapshotProbeCache(snapshot) {
  const top = object(snapshot);
  const data = object(top.data);
  return object(object(data.probeHistory).cacheSummary ?? object(top.probeHistory).cacheSummary);
}

const baseUrlValue = argument("--base-url");
if (!baseUrlValue) fail("--base-url <absolute-http(s)-URL> is required");
const parsedBase = new URL(baseUrlValue);
if (!/^https?:$/u.test(parsedBase.protocol) || parsedBase.username || parsedBase.password) {
  fail("--base-url must be an absolute HTTP(S) URL without credentials");
}
const baseUrl = parsedBase.origin;
const expectedSnapshot = argument("--snapshot-json");
const checks = [];
const failures = [];

function check(name, ok, evidence) {
  checks.push({ name, ok, evidence });
  if (!ok) failures.push(name);
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: "follow", headers: { "cache-control": "no-cache" } });
  const body = await response.text();
  return { response, body, url: response.url };
}

const pageUrl = `${baseUrl}/upstream-scheduling-v2`;
const page = await fetchText(pageUrl);
const home = await fetchText(baseUrl + "/");
check("home-one-round-trip", home.response.ok && !home.response.redirected &&
  home.body.includes('data-page="upstream-scheduling-v2"'), "首页直接返回调度页面");
check("public-no-user-data", !home.body.includes('data-filled="1"') && !home.body.includes('id="page-initial"'),
  "未登录首页无私有数据");
check("page-http", page.response.ok && /text\/html/iu.test(page.response.headers.get("content-type") ?? ""), `HTTP ${page.response.status} ${page.response.headers.get("content-type") ?? "unknown"}`);
check("probe-cache-summary", page.body.includes('id="v2-probe-cache-title"') && page.body.includes("probe-cache-overview"), "探活缓存命中摘要卡存在");
check("probe-cache-triggers", page.body.includes('data-trigger="automatic"') && page.body.includes('data-trigger="manual"'), "自动与手动探活分组存在");

const appMatch = page.body.match(/href="(\/assets\/app-([\w-]+)\.js)"/u);
check("frontend-revision", Boolean(appMatch), appMatch?.[2] ?? "missing hashed app entry");
check("html-no-store", /no-store/iu.test(page.response.headers.get("cache-control") ?? ""), "HTML 不跨发布缓存");
check("first-data-request", page.body.includes('data-page="upstream-scheduling-v2"') &&
  page.body.indexOf("__a2bFirstRead") >= 0 && page.body.indexOf("__a2bFirstRead") < page.body.indexOf("<style"),
  "首屏读取在样式表之前启动");
check("critical-styles", page.body.includes('rel="preload"') && page.body.includes('as="style"')
  && page.body.includes('class="primary-nav"'), "首屏样式内联且导航随文档返回");
const ranking = await fetchText(baseUrl + "/ranking");
check("public-ranking-no-user-data", !ranking.body.includes('data-filled="1"') && !ranking.body.includes('id="page-initial"'),
  "未登录用量不内嵌私有数据");
check("early-summary", ranking.response.ok && ranking.body.includes("a2b:summary-view") &&
  ranking.body.indexOf("a2b:summary-view") < ranking.body.indexOf('class="ranking-trend"'),
  "用量摘要可以先于图表和列表显示");
check("compiled-entry", !page.body.includes("/@vite/client"), "入口不加载开发客户端");
async function asset(path, name) {
  const file = await fetchText(baseUrl + path);
  check(name + "-http", file.response.ok && /javascript/iu.test(file.response.headers.get("content-type") ?? ""), path);
  const control = file.response.headers.get("cache-control") ?? "";
  check(name + "-cache", /private/iu.test(control) && /immutable/iu.test(control), control);
  return file;
}
const rescue = ranking.body.match(/data-rescue="(\/assets\/rescue-[a-f0-9]{16}\.js)"/u)?.[1];
check("page-preloads", ranking.response.headers.get("link")?.includes('rel=preload; as=script; crossorigin; fetchpriority=high')
  && ranking.body.includes('rel="modulepreload" fetchpriority="high"')
  && !ranking.response.headers.get("link").includes("rescue-"), "首响应携带模块预加载提示，常规加载不请求恢复脚本");
if (rescue) {
  const script = await asset(rescue, "rescue");
  check("entry-recovery", script.body.includes("/api/ranking?days=") && !script.body.includes("/api/operations/cash")
    && !/(?:from|import)\s*["']\.\//u.test(script.body), "用量页可独立恢复，不依赖已失败的模块");
} else check("entry-recovery", false, "缺少脚本恢复入口");
let app = null;
let module = null;
let moduleRevision = null;
if (appMatch) {
  app = await asset(appMatch[1], "app");
  check("first-view-timing", app.body.includes("first-view") && app.body.includes("/api/observability/web-performance"),
    "首屏业务数据标记与性能上报入口存在");
  const moduleMatch = page.body.match(/src="\/assets\/(upstream-scheduling-v2-([\w-]+)\.js)"/u);
  // Check actual query builders in their owning entries. Shared transport
  // can legitimately inspect the path when choosing cache-miss behavior.
  const operations = await fetchText(baseUrl + "/operations");
  const rankingPath = ranking.body.match(/src="(\/assets\/ranking-[\w-]+\.js)"/u)?.[1];
  const ledgerPath = operations.body.match(/src="(\/assets\/operations-[\w-]+\.js)"/u)?.[1];
  const [usageAsset,ledgerAsset] = await Promise.all([
    rankingPath && asset(rankingPath,"ranking"),
    ledgerPath && asset(ledgerPath,"operations"),
  ]);
  const ownsUsage = code => code.includes("/api/ranking?days=");
  const ownsLedger = code => code.includes("/api/operations/cash");
  check("independent-page-entries", usageAsset && ledgerAsset
    && ownsUsage(usageAsset.body) && !ownsLedger(usageAsset.body)
    && ownsLedger(ledgerAsset.body) && !ownsUsage(ledgerAsset.body)
    && !ownsUsage(app.body) && !ownsLedger(app.body)
    && !ranking.body.includes('href="/assets/upstream-scheduling-v2-')
    && !ranking.body.includes(ledgerPath) && !operations.body.includes(rankingPath),
    "共用脚本、用户用量与经营入口独立，账本和排名查询只在所属页面出现");
  check("page-module-revision", Boolean(moduleMatch), moduleMatch?.[2] ?? "missing scheduling import");
  if (moduleMatch) {
    moduleRevision = moduleMatch[2];
    module = await asset("/assets/" + moduleMatch[1], "page-module");
    check("page-module-cache-ui", module.body.includes("v2-probe-") && module.body.includes("data-probe-detail-row"), "缓存摘要和逐账号明细渲染逻辑存在");
  }
}

let snapshot = null;
let cache = null;
if (expectedSnapshot) {
  snapshot = JSON.parse(readFileSync(expectedSnapshot, "utf8"));
  cache = object(object(snapshot).cache);
  const probeCache = snapshotProbeCache(snapshot);
  check("snapshot-cache-state", ["hit", "stale", "refreshed"].includes(String(cache.state ?? "")), `cache.state=${cache.state ?? "missing"}`);
  check("snapshot-cache-complete", cache.complete === true, `cache.complete=${String(cache.complete)}`);
  check("snapshot-probe-cache-summary", Object.keys(probeCache).length > 0, Object.keys(probeCache).length > 0 ? "data.probeHistory.cacheSummary 存在" : "data.probeHistory.cacheSummary 缺失");
}

const result = {
  ok: failures.length === 0,
  baseUrl,
  frontendRevision: appMatch?.[2] ?? null,
  pageModuleRevision: moduleRevision,
  assets: {
    page: { status: page.response.status, bytes: Buffer.byteLength(page.body), sha256: sha256(page.body) },
    app: app ? { status: app.response.status, bytes: Buffer.byteLength(app.body), sha256: sha256(app.body) } : null,
    pageModule: module ? { status: module.response.status, bytes: Buffer.byteLength(module.body), sha256: sha256(module.body) } : null,
  },
  cache: cache ? { state: cache.state ?? null, complete: cache.complete ?? null, capturedAt: cache.capturedAt ?? null } : null,
  checks,
  failures,
  valuesPrinted: false,
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.ok) process.exitCode = 1;
