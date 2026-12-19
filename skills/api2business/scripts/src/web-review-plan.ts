import type { AppConfig } from "../../../../src/config";
import { lookupProfile, type CaptureScreen, type WebCatalog } from "./web-capture-profile";
import { rankingScreenshotDays } from "./web-screenshot";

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

export function webReviewHelp() {
  return {
    ok: true, command: "web review",
    usage: "bun skills/api2business/scripts/api2business-cli.ts web review --over-api <absolute-http(s)-URL> [--profile NAME[,NAME...]] [--screen mobile|desktop] [--rounds N] [--output DIR] [--json]",
    options: {
      "--profile": "默认按 YAML 路径和片段去重后覆盖全站。可指定多个页面。",
      "--screen": "默认分别从桌面和手机尺寸导航，桌面兼采附加布局。指定一种尺寸只测该尺寸。",
      "--scope": "逗号分隔的已启用作用域，省略页面时只测上游调度。",
      "--days": "直接打开用户用量的 7 或 30 天曲线，等待对应时间窗。省略页面时只测用户用量。",
      "--rounds": "每个组合独立导航的次数，默认 1，范围 1 到 30。单页连拍用 web screenshot。",
      "--output": "新建本次采集的绝对目录，省略时自动分配。进度及报告见目录内 review.json。",
      "--resume": "搭配 --output 原目录，接续未完成和失败的采集。不重复成功项，不重写旧截图。",
      "--json": "返回逐项记录、汇总、异常和时窗遥测。默认显示简表。",
    },
    behavior: "只读正式入口。依次采集，临时登录仅在内存中复用。每次落盘，最后读取同窗网页遥测。不会提交业务操作或发邮件。",
    verification: "先核对未完成、失败、异常和缺失指标，再按路径核图。捕获成功与业务可用分开判断，窗口遥测不等于本批访问。",
  };
}
