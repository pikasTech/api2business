import type { AppConfig } from "../../../../src/config";
import { lookupProfile, rankingScreenshotDays, type CaptureScreen, type WebCatalog } from "./web-capture-profile";

export interface ReviewOptions {
  configPath: string;
  overApiUrl: string | null;
  output: string | null;
  resume: boolean;
  profile: string | null;
  screen: string | null;
  scope: string | null;
  days: number | null;
  rounds: number | null;
}

export type ReviewSelection = Pick<ReviewOptions, "profile" | "screen" | "scope" | "days" | "rounds">;
export function selection({ profile, screen, scope, days, rounds }: ReviewOptions): ReviewSelection {
  return { profile, screen, scope, days, rounds };
}

export interface ReviewCase {
  profile: string;
  scope: string | null;
  days: number | null;
  screen: CaptureScreen;
  viewport: string;
  layoutViewports: string[];
  round: number;
}

function names(list: string) {
  const values = [...new Set(list.split(",").map(value => value.trim()))];
  if (values.some(value => !value)) throw new Error("页面或作用域列表不能有空项");
  return values;
}

// Additional YAML profiles may target the same page at a single width.
// A hash route, however, can lead to a distinct panel and must not disappear.
function allPages(catalog: WebCatalog) {
  const unique = new Map<string,{name: string; widthCount: number}>();
  for (const name of Object.keys(catalog.profiles)) {
    const {url, viewports} = lookupProfile(catalog,name);
    const previous = unique.get(url.href);
    if (!previous || previous.widthCount < viewports.length)
      unique.set(url.href, { name, widthCount: viewports.length });
  }
  return [...unique.values()].map(item => item.name);
}

export function reviewPlan(input: ReviewSelection, catalog: WebCatalog, config: AppConfig): ReviewCase[] {
  const { profile, screen, scope, days } = input;
  const rounds = input.rounds ?? 1;
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 30) throw new Error("--rounds 需要 1 至 30 之间的整数");
  if (screen !== null && screen !== "desktop" && screen !== "mobile") throw new Error("--screen 需要 mobile 或 desktop");
  const profiles = profile !== null ? names(profile) : scope !== null ? ["upstream-scheduling-v2"]
    : days !== null ? ["ranking"] : allPages(catalog);
  const scopes = scope === null ? [null] : names(scope);
  if (scope !== null && profiles.some(name => name !== "upstream-scheduling-v2" && name !== "home"))
    throw new Error("--scope 只适用于调度页和首页");
  for (const item of scopes) {
    if (item !== null && !config.operations.upstreamSchedulingV2?.scopes[item]?.enabled)
      throw new Error(`unavailable scope: ${item}`);
  }
  const plan: ReviewCase[] = [];
  for (const name of profiles) {
    const target = lookupProfile(catalog,name);
    rankingScreenshotDays(name, days);
    const screens: CaptureScreen[] = screen ? [screen] : target.desktop === target.mobile ? ["mobile"] : ["desktop", "mobile"];
    for (const item of scopes) for (const initial of screens) {
      const layoutViewports = !screen && initial === "desktop"
        ? target.viewports.filter(v => v !== target.desktop && v !== target.mobile) : [];
      for (let round=1; round<=rounds; round++) plan.push({
        profile: name, scope: item, screen: initial, days, round,
        viewport: target[initial], layoutViewports,
      });
    }
  }
  if (!plan.length) throw new Error("没有可采集的 webProbe 页面");
  return plan;
}
