import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AppConfig, HttpCliTarget } from "../../../../src/config";
import { readSecret } from "../../../../src/secrets";
import { runBoundedProcess, type BoundedProcessResult } from "../../../../src/bounded-process";
import { createSessionCookie } from "../../../../src/web-auth";
import { captureTarget, readWebCatalog, screenshotFile, screenshotLabel, type WebCatalog } from "./web-capture-profile";
import { pageDiagnostics, readCapture, record, type Row, type WebMeasurement } from "./web-capture-evidence";
export { viewportList, rankingScreenshotDays } from "./web-capture-profile";

export function ensureManifestParent(manifest: string): void {
  if (!isAbsolute(manifest)) throw new Error("--manifest must be an absolute file path");
  mkdirSync(dirname(manifest), { recursive: true });
}


export interface ScreenshotOptions {
  overApiUrl: string | null; configPath: string; profile: string | null; scope: string | null;
  id?: string | null; account?: string | null;
  sessionTtlSeconds?: number | null; burstCount?: number | null;
  burstInterval?: string | null; manifest?: string | null;
  clickSelectors?: string[]; selector?: string | null;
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
  round?: number;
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
  const profile = captureTarget(catalog, profileName, parsed);
  const { url, readySelector, settleMs, days } = profile;
  if (parsed.screen != null && !["desktop","mobile"].includes(parsed.screen)) throw new Error("--screen 需要 mobile 或 desktop");
  const initialViewport = parsed.screen === "mobile" ? profile.mobile : profile.desktop;
  const viewports = context?.includeAdditional
    ? profile.viewports.filter(size => size === initialViewport || size !== profile.mobile)
    : profile.viewports;
  const single = burstCount > 1 || (parsed.screen && !context?.includeAdditional);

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
    ...webProbeElementArgs(parsed.clickSelectors, parsed.selector),
    ...(parsed.fullPage || days !== null ? ["--full-page"] : []),
    "--settle-ms", String(settleMs),
    ...(Number.isSafeInteger(profile.timeout)
      ? ["--command-timeout-seconds", String(profile.timeout)] : []),
    ...(readySelector ? ["--wait-for-selector", readySelector] : []),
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
  const captured = captureResult(probe, { profile: screenshotLabel(profileName, days, context?.round, !!parsed.selector),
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

export function webProbeElementArgs(clickSelectors: string[] = [], selector?: string | null): string[] {
  return [
    ...clickSelectors.flatMap(selector => ["--click-selector", selector]),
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
          const suffix = /(\d+x\d+)\.png$/u.exec(basename(child))?.[1];
          const size = typeof probe.viewport === "string" && /^\d+x\d+$/u.test(probe.viewport)
            ? probe.viewport : basename(child, ".png");
          const name = screenshotFile(input.profile, input.scope, suffix ?? size);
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
