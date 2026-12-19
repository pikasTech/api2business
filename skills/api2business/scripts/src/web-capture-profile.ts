import { readFileSync } from "node:fs";
import type { HttpCliTarget } from "../../../../src/config";
import { record, type Row } from "./web-capture-evidence";

export type CaptureScreen = "mobile" | "desktop";
export interface WebCatalog {
  profiles: Row;
  defaultName: string;
  baseUrl: string;
}

export function readWebCatalog(configPath: string, selected: string | null, target: HttpCliTarget): WebCatalog {
  if (!selected) throw new Error("网页采集需要 --over-api <绝对 http(s) URL>");
  const root = record(Bun.YAML.parse(readFileSync(configPath, "utf8")));
  const webProbe = record(root?.webProbe);
  const profiles = record(webProbe?.smokeProfiles);
  if (!profiles || !Object.keys(profiles).length) throw new Error("webProbe.smokeProfiles 为空或无效");
  const baseUrl = new URL(target.baseUrl).href.replace(/\/$/u, "");
  const origin = record(webProbe?.origin)?.baseUrl;
  if (new URL(selected).href.replace(/\/$/u, "") !== baseUrl ||
      origin !== undefined && (typeof origin !== "string" || new URL(origin).href.replace(/\/$/u, "") !== baseUrl)) {
    throw new Error("webProbe.origin.baseUrl 与 --over-api 指定的 HTTP target 不一致");
  }
  return { profiles, defaultName: String(webProbe?.defaultSmokeProfile ?? ""), baseUrl };
}

export function profileUrl(path: string, baseUrl: string) {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("webProbe 页面路径必须以单斜线开头");
  const url = new URL(path, baseUrl);
  if (url.origin !== new URL(baseUrl).origin || url.username || url.password)
    throw new Error("webProbe 页面路径与 --over-api 来源不一致");
  return url;
}

export function viewportList(desktop: string, mobile: string, extra: unknown = []): string {
  if (!Array.isArray(extra) || extra.some(size => typeof size !== 'string' || !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/u.test(size))) {
    throw new Error("invalid webProbe additionalViewports");
  }
  return [...new Set([desktop, ...extra, mobile])].join(",");
}


export function lookupProfile(catalog: WebCatalog, name: string) {
  const profile = record(catalog.profiles[name]);
  if (!profile || !Object.hasOwn(catalog.profiles, name)) throw new Error(`unknown webProbe smoke profile: ${name}`);
  const path = typeof profile.path === "string" ? profile.path : "";
  const viewport = record(profile.viewport);
  const mobileViewport = record(profile.mobileViewport);
  const readySelector = typeof profile.readySelector === "string" ? profile.readySelector : null;
  const settleMs = Number(profile.settleMs ?? 0);
  if (!viewport || !mobileViewport
    || !Number.isSafeInteger(viewport.width) || !Number.isSafeInteger(viewport.height)
    || !Number.isSafeInteger(mobileViewport.width) || !Number.isSafeInteger(mobileViewport.height)
    || [viewport.width,viewport.height,mobileViewport.width,mobileViewport.height].some(x => Number(x) <= 0)
    || !Number.isSafeInteger(settleMs) || settleMs < 0) {
    throw new Error(`invalid webProbe smoke profile: ${name}`);
  }
  const viewportValue = `${Number(viewport.width)}x${Number(viewport.height)}`;
  const mobileViewportValue = `${Number(mobileViewport.width)}x${Number(mobileViewport.height)}`;

  const viewports = viewportList(viewportValue, mobileViewportValue, profile.additionalViewports).split(",");
  return {
    url: profileUrl(path, catalog.baseUrl), desktop: viewportValue, mobile: mobileViewportValue, viewports,
    readySelector, settleMs, timeout: profile.commandTimeoutSeconds,
  };
}

export function rankingScreenshotDays(profile: string, days?: number | null) {
  if (days == null) return null;
  if (profile !== "ranking" || ![7, 30].includes(days)) throw new Error("--days 仅支持 --profile ranking --days 7|30");
  return days;
}

export function screenshotLabel(name: string, days: number | null, round = 1, element = false) {
  return name + (days === null ? "" : `-${days}d`) + (round > 1 ? `-r${round}` : "") + (element ? "-element" : "");
}

export function screenshotFile(label: string, scope: string | null, viewport: string) {
  const safe = (value: string) => value.replace(/[^a-z0-9._-]+/giu, "-").slice(0, 68);
  return [label, scope ?? "default", viewport].map(safe).join("-") + ".png";
}

// Use exactly the same navigation and readiness condition when checking a late result.
export function captureTarget(catalog: WebCatalog, name: string, input: {
  scope: string | null; days?: number | null; id?: string | null; account?: string | null;
}) {
  const profile = lookupProfile(catalog, name);
  const { url } = profile;
  if (input.scope !== null && !["/", "/upstream-scheduling-v2"].includes(url.pathname))
    throw new Error("--scope 只适用于调度页和首页");
  if ((input.id || input.account) && url.pathname !== "/observability")
    throw new Error("--id 或 --account 只适用于巡检页");
  if (input.id) url.searchParams.set("report", input.id);
  if (input.account) url.searchParams.set("account", input.account);
  if (input.scope !== null) url.searchParams.set("scope", input.scope);
  const days = rankingScreenshotDays(name, input.days);
  if (days !== null) url.searchParams.set("days", String(days));
  const readySelector = days === null ? profile.readySelector : `#ranking-trend-chart[data-days="${days}"]`;
  return { ...profile, days, readySelector };
}
