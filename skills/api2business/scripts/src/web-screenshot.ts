import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AppConfig, HttpCliTarget } from "../../../../src/config";
import { readSecret } from "../../../../src/secrets";
import { runBoundedProcess, type BoundedProcessResult } from "../../../../src/bounded-process";
import { createSessionCookie } from "../../../../src/web-auth";
import { lookupProfile, readWebCatalog, type WebCatalog } from "./web-capture-profile";
import { pageDiagnostics, readCapture, record, type Row, type WebMeasurement } from "./web-capture-evidence";
export { viewportList } from "./web-capture-profile";

export function webScreenshotHelp(): Record<string, unknown> {
  return {
    ok: true, command: "web screenshot",
    usage: "bun skills/api2business/scripts/api2business-cli.ts --over-api <absolute-http(s)-URL> web screenshot [options]",
    options: {
      "--days": "ranking 专用，7 或 30。直达对应趋势，等待该窗口渲染并自动采集完整页面，按天数分开保留。",
      "--screen": "mobile 或 desktop，在目标尺寸直接导航并测量首屏。省略时采集全部尺寸。",
      "--profile": "使用 YAML 配置的桌面、紧凑桌面与手机视口。省略时使用 defaultSmokeProfile",
      "--id": "巡检页读取冻结报告 ID；用于复验同一窗口",
      "--account": "巡检页筛选包含此账号的钱包",
      "--scope": "owning YAML 中已启用的作用域（含自定义 scope）",
      "--session-ttl-seconds": "独立验收会话的正整数期限，必须短于部署配置；省略时使用正式登录会话",
      "--burst-count": "同页截图 1..30 帧；多帧使用 --screen 指定尺寸，默认桌面",
      "--burst-interval": "帧间隔 200ms..10s；默认 1s",
      "--manifest": "完整原始事件的绝对文件路径；父目录不存在时自动创建",
      "--selector": "settle 之后按 CSS 裁切元素；折下表格用它取景，不判定业务通过",
      "--click-selector": "等待前点击排序或分页控件；不能把折下区块留在视口内",
      "--full-page": "采集完整页面高度；不展开页面内部的独立滚动容器",
      "--json": "结构化回执；Cookie 和 Secret 不输出",
    },
    behavior: "从目标尺寸直接导航。登录页使用未登录浏览器，业务页使用独立临时会话。每次采集使用独立目录。",
    verification: "先看 process、diagnostics 和 measurement，再核对 retainedScreenshots。批量采集用 web review。",
    evidence: "默认回执保留有界失败请求；retainedScreenshots 按 profile 和 scope 保留 PNG。截图与原始事件不自动判定业务成功",
  };
}

export function ensureManifestParent(manifest: string): void {
  if (!isAbsolute(manifest)) throw new Error("--manifest must be an absolute file path");
  mkdirSync(dirname(manifest), { recursive: true });
}


export interface ScreenshotOptions {
  overApiUrl: string | null; configPath: string; profile: string | null; scope: string | null;
  id?: string | null; account?: string | null;
  sessionTtlSeconds?: number | null; burstCount?: number | null;
  burstInterval?: string | null; manifest?: string | null;
  clickSelector?: string | null; selector?: string | null;
  fullPage?: boolean; days?: number | null; screen?: string | null;
}

async function login(config: AppConfig, target: HttpCliTarget, sessionTtlSeconds: number | null): Promise<string> {
  const passwordRef = config.runtime.native.env.API2BUSINESS_WEB_PASSWORD;
  if (!passwordRef) throw new Error("runtime.native.env.API2BUSINESS_WEB_PASSWORD is required");
  const password = readSecret(config, passwordRef);
  const response = await fetch(new URL("/api/login", target.baseUrl), {
    method: "POST", redirect: "error",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ username: config.webAuth.username, password }),
    signal: AbortSignal.timeout(Math.min(config.monitor.cli.timeoutMs, 15_000)),
  });
  if (!response.ok) throw new Error(`Api2Business session request failed: HTTP ${response.status}`);
  const cookieHeader = response.headers.get("set-cookie") ?? "";
  const cookiePair = cookieHeader.split(";", 1)[0] ?? "";
  const separator = cookiePair.indexOf("=");
  const cookieName = separator > 0 ? cookiePair.slice(0, separator).trim() : "";
  let cookieValue = separator > 0 ? cookiePair.slice(separator + 1).trim() : "";
  if (cookieName !== config.webAuth.cookieName || cookieValue === "") {
    throw new Error(`Api2Business session response is missing ${config.webAuth.cookieName}`);
  }
  if (sessionTtlSeconds !== null) {
    const sessionRef = config.runtime.native.env.API2BUSINESS_SESSION_SECRET;
    if (!sessionRef) throw new Error("runtime.native.env.API2BUSINESS_SESSION_SECRET is required for a short-lived screenshot session");
    const sessionSecret = readSecret(config, sessionRef);
    const fixture = { ...config, webAuth: { ...config.webAuth, sessionTtlSeconds } };
    cookieValue = createSessionCookie(fixture, { password: "", apiKey: "", sessionSecret }, true)
      .split(";", 1)[0]!.slice(cookieName.length + 1);
  }

  return cookieValue;
}

export class CaptureLoginError extends Error {}

// A batch reuses its own short-lived login only. No cookie is saved for resume.
export function captureLogin(config: AppConfig, target: HttpCliTarget) {
  let session: { cookie: string; expiresAt: number } | undefined;
  return async () => {
    const now = Date.now();
    if (!session || session.expiresAt <= now + config.monitor.cli.timeoutMs) {
      try {
        session = { cookie: await login(config, target, null), expiresAt: now + config.webAuth.sessionTtlSeconds * 1000 };
      } catch (cause) {
        throw new CaptureLoginError("网页验收登录失败，已暂停本批采集。"+(cause instanceof Error ? cause.message : String(cause)), {cause});
      }
    }
    return session.cookie;
  };
}

export interface CaptureContext {
  catalog: WebCatalog;
  directory: string;
  session: () => Promise<string>;
  includeAdditional: boolean;
}

export async function runWebScreenshot(
  parsed: ScreenshotOptions, config: AppConfig, target: HttpCliTarget, context?: CaptureContext,
) {
  const burstCount = parsed.burstCount ?? 1;
  if (!Number.isSafeInteger(burstCount) || burstCount < 1 || burstCount > 30) throw new Error("--burst-count must be from 1 to 30");
  const burstInterval = parsed.burstInterval ?? "1s";
  const intervalMatch = /^([1-9]\d*)(ms|s|m)$/u.exec(burstInterval);
  const intervalMs = intervalMatch ? Number(intervalMatch[1]) * (intervalMatch[2] === "ms" ? 1 : intervalMatch[2] === "s" ? 1000 : 60000) : NaN;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 200 || intervalMs > 10000) throw new Error("--burst-interval must be from 200ms to 10s");
  const sessionTtlSeconds = parsed.sessionTtlSeconds ?? null;
  if (sessionTtlSeconds !== null && (!Number.isSafeInteger(sessionTtlSeconds) || sessionTtlSeconds <= 0 || sessionTtlSeconds >= config.webAuth.sessionTtlSeconds)) {
    throw new Error("--session-ttl-seconds must be positive and shorter than webAuth.sessionTtlSeconds");
  }
  const scheduling = config.operations.upstreamSchedulingV2;
  if (parsed.scope !== null && !scheduling?.scopes[parsed.scope]?.enabled) {
    throw new Error(`unavailable scope: ${parsed.scope}`);
  }

  const catalog = context?.catalog ?? readWebCatalog(parsed.configPath, parsed.overApiUrl, target);
  const profileName = parsed.profile ?? catalog.defaultName;
  if (!profileName) throw new Error("webProbe.defaultSmokeProfile is required");
  const profile = lookupProfile(catalog, profileName);
  const { url, readySelector, settleMs } = profile;
  if (parsed.screen != null && !["desktop","mobile"].includes(parsed.screen)) throw new Error("--screen 需要 mobile 或 desktop");
  if (parsed.scope !== null && !["/","/upstream-scheduling-v2"].includes(url.pathname))
    throw new Error("--scope 只适用于调度页和首页");
  if ((parsed.id || parsed.account) && url.pathname !== "/observability")
    throw new Error("--id 或 --account 只适用于巡检页");
  const initialViewport = parsed.screen === "mobile" ? profile.mobile : profile.desktop;
  const viewports = context?.includeAdditional
    ? profile.viewports.filter(size => size === initialViewport || size !== profile.mobile)
    : profile.viewports;
  const single = burstCount > 1 || (parsed.screen && !context?.includeAdditional);
  if (url.pathname === "/observability") {
    if (parsed.id) url.searchParams.set("report",parsed.id);
    if (parsed.account) url.searchParams.set("account",parsed.account);
  }
  if (parsed.scope !== null) {
    url.searchParams.set("scope", parsed.scope);
  }
  const days = rankingScreenshotDays(profileName, parsed.days);
  if (days !== null) url.searchParams.set("days", String(days));

  const anonymous = url.pathname === "/login";
  if (anonymous && sessionTtlSeconds !== null) throw new Error("登录页不使用 --session-ttl-seconds");
  if (parsed.manifest) ensureManifestParent(parsed.manifest);
  const cookieName = config.webAuth.cookieName;
  const cookieValue = anonymous ? null : context ? await context.session() : await login(config, target, sessionTtlSeconds);
  const env = {...process.env};
  if (cookieValue) env.API2BUSINESS_WEB_PROBE_SESSION_COOKIE = cookieValue;
  else delete env.API2BUSINESS_WEB_PROBE_SESSION_COOKIE;
  const startedAt = Date.now();
  const progress = () => process.stderr.write(`API2BUSINESS WEB SCREENSHOT profile=${profileName} scope=${parsed.scope ?? "default"} phase=capturing elapsedMs=${Date.now() - startedAt}\n`);
  progress();
  const heartbeat = setInterval(progress, 5000);
  const probe = await runBoundedProcess([
    config.monitor.cli.executable,
    config.monitor.cli.entrypoint,
    "web-probe", "screenshot",
    "--url", url.toString(),
    ...(cookieValue ? ["--provided-session-cookie-source", "env:API2BUSINESS_WEB_PROBE_SESSION_COOKIE",
      "--provided-session-cookie-name", cookieName] : []),
    ...(burstCount > 1 ? ["--viewport", initialViewport, "--burst-count", String(burstCount), "--burst-interval", burstInterval]
      : single ? ["--viewport", initialViewport] : ["--viewports", viewports.join(",")]),
    ...(parsed.manifest ? ["--manifest", parsed.manifest] : []),
    ...webProbeElementArgs(parsed.clickSelector, parsed.selector),
    ...(parsed.fullPage || days !== null ? ["--full-page"] : []),
    "--settle-ms", String(settleMs),
    ...(Number.isSafeInteger(profile.timeout)
      ? ["--command-timeout-seconds", String(profile.timeout)] : []),
    ...(days !== null ? ["--wait-for-selector", `#ranking-trend-chart[data-days="${days}"]`]
      : readySelector ? ["--wait-for-selector", readySelector] : []),
    "--json",
  ], {
    cwd: config.monitor.cli.workDir,
    isolated: true,
    env,
    timeoutMs: config.monitor.cli.timeoutMs,
    maxOutputBytes: 2 * 1024 * 1024,
  }).finally(() => clearInterval(heartbeat));

  if (cookieValue && (probe.stdout.includes(cookieValue) || probe.stderr.includes(cookieValue))) {
    throw new Error("WebProbe output contained session material and was blocked");
  }
  const captured = captureResult(probe, { profile: days === null ? profileName : `ranking-${days}d`,
    scope: parsed.scope, directory: context?.directory,
    expected: burstCount > 1 ? burstCount : single ? 1 : viewports.length });
  return {
    ...captured, days, screen: parsed.screen ?? "all", action: "web-screenshot",
    profile: profileName, url: url.toString(), scope: parsed.scope,
    process: { exitCode: probe.exitCode, timedOut: probe.timedOut, signal: probe.signal ?? null,
      elapsedMs: Date.now() - startedAt, budgetMs: config.monitor.cli.timeoutMs,
      stdoutTruncated: probe.stdoutTruncated, stderrTruncated: probe.stderrTruncated },
    session: { cookieName: anonymous ? null : cookieName, present: !anonymous,
      ttlSeconds: anonymous ? null : (sessionTtlSeconds ?? config.webAuth.sessionTtlSeconds),
      fixture: sessionTtlSeconds !== null, valuesPrinted: false },
    mutation: false, valuesPrinted: false,
  };
}

export function captureResult(
  process: BoundedProcessResult, options: { profile: string; scope: string | null; expected: number; directory?: string },
) {
  const terminal = process.stdoutTruncated ? null : parseWebProbeOutput(process.stdout);
  const probe = record(terminal?.data ?? terminal) ?? {};
  const diagnostics = pageDiagnostics(probe);
  const error = process.timedOut ? "WebProbe 采集超时"
    : process.stdoutTruncated ? "WebProbe 终态输出被截断"
    : !terminal ? "WebProbe 缺少有效终态 JSON"
    : process.exitCode !== 0 || !terminal.ok || probe.ok !== true
      ? ["WebProbe 采集失败", diagnostics.stage, diagnostics.reason].filter(Boolean).join(" ")
      : null;
  let retained: { probe: Row; retainedScreenshots: string[] } = { probe, retainedScreenshots: [] };
  let evidenceError: string | null = null;
  let measurement: WebMeasurement | null = null;
  if (terminal) {
    try { measurement = readCapture(probe); }
    catch (cause) { evidenceError = cause instanceof Error ? cause.message : String(cause); }
    if (probe.screenshot || probe.reviewScreenshot || Array.isArray(probe.screenshots)) {
      const directory = options.directory ?? mkdtempSync("/tmp/api2business-web-screenshots-");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      retained = retainScreenshotCopies(probe, { ...options, directory, copyFile: copyFileSync });
    }
  }
  const screenshots = Array.isArray(probe.screenshots) ? probe.screenshots : [];
  const invalid = screenshots.some(item => record(item)?.verified !== true);
  const count = typeof probe.screenshotCount === "number" ? probe.screenshotCount : screenshots.length;
  const incomplete = invalid || count < options.expected || retained.retainedScreenshots.length < options.expected;
  const failure = error ?? (incomplete ? "WebProbe 已核验的 PNG 不完整" : null);
  return {
    ok: !failure, error: failure, diagnostics, measurement, evidenceError,
    probe: retained.probe, retainedScreenshots: retained.retainedScreenshots,
  };
}

export function webProbeElementArgs(clickSelector?: string | null, selector?: string | null): string[] {
  return [
    ...(clickSelector ? ["--click-selector", clickSelector] : []),
    ...(selector ? ["--selector", selector] : []),
  ];
}

export function retainScreenshotCopies(
  probe: Record<string, unknown>,
  input: {
    profile: string;
    scope: string | null;
    directory: string;
    copyFile: (from: string, to: string) => void;
  },
): { probe: Record<string, unknown>; retainedScreenshots: string[] } {
  const copied = new Map<string, string>();
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    const current = record(value);
    if (!current) return value;
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(current)) {
      if (key === "localPath" && typeof child === "string" && isRetainableScreenshot(child)) {
        let destination = copied.get(child);
        if (!destination) {
          const name = retainedScreenshotName(input.profile, input.scope, child);
          destination = join(input.directory, name);
          if ([...copied.values()].includes(destination)) destination = join(input.directory, `${copied.size + 1}-${name}`);
          input.copyFile(child, destination);
          copied.set(child, destination);
        }
        next[key] = destination;
      } else {
        next[key] = rewrite(child);
      }
    }
    return next;
  };
  return {
    probe: rewrite(probe) as Record<string, unknown>,
    retainedScreenshots: [...copied.values()],
  };
}

function isRetainableScreenshot(path: string): boolean {
  return path.startsWith("/tmp/") && path.endsWith(".png") && !path.includes("..");
}

function retainedScreenshotName(profile: string, scope: string | null, source: string): string {
  const viewport = /(\d+x\d+)\.png$/u.exec(basename(source))?.[1] ?? basename(source, ".png");
  const safe = (value: string) => value.replace(/[^a-z0-9._-]+/giu, "-");
  return `${safe(profile)}-${safe(scope ?? "default")}-${safe(viewport)}.png`;
}

export function parseWebProbeOutput(stdout: string): Record<string, unknown> | null {
  // WebProbe 的进度行与终态 JSON 可以共存；终态也可以是多行格式。
  const lines = stdout.trim().split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index]!.trim().startsWith("{")) continue;
    try {
      const result = record(JSON.parse(lines.slice(index).join("\n")));
      if (result && typeof result.ok === "boolean") return result;
    } catch { /* 继续寻找完整终态，不把进度事件当结果。 */ }
  }
  return null;
}

export function rankingScreenshotDays(profile: string, days?: number | null) {
  if (days == null) return null;
  if (profile !== "ranking" || ![7, 30].includes(days)) throw new Error("--days 仅支持 --profile ranking --days 7|30");
  return days;
}
