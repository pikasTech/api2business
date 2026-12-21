import { configureWebProfiles } from './configure-web-profiles';
import { samplePoolQuality } from "./sample-workflow";
import {formatPatrolBrief} from "./patrol-brief";
import {syncGroups} from "./upstream-group-sync";
import {summarizeWorkflowStatus, upstreamStatus} from "./workflow-status-summary";
export {summarizeWorkflowStatus};
import { addSchedulingScope } from "./configure-scope";
import { followup, summarizeFollowup } from "./patrol-followup";
import { collectPatrol } from "./patrol";
import { verifyObservationWindow } from "./observability-fixture";
import { observabilityHelp, configureObservability, compactObservation, checkObservability } from "./observability";
import { configureEconomics } from "./configure-economics";
import { configureIdleProbes } from './configure-idle-probes';
import { configureRetirements } from "./configure-retirements";
import { configureRankingInternalUsers } from './configure-ranking-internal-users';
import { runWebScreenshot } from "./web-screenshot";
import { printReview, runWebReview } from "./web-review";
import { printWebPerformance, webPerformanceSummary } from "./web-performance-summary";
import { historicalBalanceHelp, nativeHelp, operationHelp, priorityHistoryHelp, upstreamsUsageHelp } from "./operation-help";
import { measureQuotaMonitor } from './quota-monitor-measure';
import { sampleQuotaMonitor } from './quota-monitor-sample';
import { readSnapshotAwaitingBackgroundRefresh } from "./snapshot-read";
import { reviewScheduling } from "./scheduling-review";
import { summarizeUpstreamSchedulingSnapshot, verifyScheduling } from "./upstream-scheduling-snapshot-summary";
import { summarizeScoreRanking } from "./score-ranking-summary";
import { randomUUID } from "node:crypto";
import { AdminHttpClient } from "../../../../src/admin-http-client";
import { existsSync, readFileSync } from "node:fs";
import { mergeAccountScores } from "../../../../src/account-score-aggregation";
import { createEmbeddedContext } from "../../../../src/bootstrap";
import { loadConfig, type EmbeddedCliTarget, type HttpCliTarget, type NativeServiceId } from "../../../../src/config";
import type { AppCommand } from "../../../../src/contracts";
import { usesWorkflow } from "../../../../src/contracts";
import { ApplicationDispatcher } from "../../../../src/dispatcher";
import { boundedNativeLogs, nativeAll, nativeLogs, nativeStart, nativeStatus, nativeStop } from "../../../../src/native-services";
import { TemporalGateway } from "../../../../src/temporal-client";
import { emitUserImpact } from "./user-impact-output";
import { emitErrorAggregate } from "./error-aggregate-output";
import { emitErrorDiagnosis, emitErrorInspection } from "./error-diagnose-output";
import { emitCooldownDiagnosis } from "./error-diagnose-output";
import { summarizeErrorCommitStage } from "./error-commit-stage";
import { emitAccountEconomics, emitAccountImportEconomics } from "./account-economics-output";
import { emitOAuthEconomics } from "./oauth-economics-output";
import { emitDailyProfit } from "./daily-profit-output";
import { parseAccountIdSelector } from "../../../../src/account-batch-economics";
import { runBoundedProcess } from "../../../../src/bounded-process";
import { readSecret } from "../../../../src/secrets";
import { runAccountProbeL0, verifyRetirement } from "./account-probe-l0";
import { readProbeReview } from "./probe-review";
import { upstreamCreate } from "./upstream-create";
import { printProbeVerification, verifyIdleProbes } from "./verify-idle-probes";
import { balanceNumber } from "../../../../static/balance-format.js";
import { BugTeamClient } from "./bugteam-client";
import { PublicRecoveryClient } from "./public-recovery-client";
import { PublicRecoveryJobManager, type RecoveryStage } from "./public-recovery-job";
import { readRechargeWalletSnapshot, validateRechargeIdempotencyKey, verifyRechargeWorkflow } from "./upstream-recharge";

type Row = Record<string, unknown>;

interface Parsed {
  configPath: string;
  targetId: string | null;
  command: string[];
  confirm: boolean;
  check: boolean;
  includeRecords: boolean;
  overApiUrl: string | null;
  json: boolean;
  cacheOnly: boolean;
  wait: boolean;
  refresh: boolean;
  summary: boolean;
  id: string | null;
  workflowId: string | null;
  only: string | null;
  resume: boolean;
  brief: boolean;
  requestId: string | null;
  component: NativeServiceId | "all" | null;
  limit: number | null;
  draws: number | null;
  tail: number | null;
  top: number | null;
  calls: number | null;
  days: number | null;
  account: string | null;
  group: string | null;
  start: string | null;
  end: string | null;
  since: string | null;
  until: string | null;
  affectedOnly: boolean;
  file: string | null;
  priority: number | null;
  capacity: number | null;
  rateMultiplier: number | null;
  groups: string | null;
  sourceGroup: string | null;
  targetGroup: string | null;
  proxyId: number | null;
  accounts: string | null;
  costCny: number | null;
  unitCostCny: number | null;
  planType: string | null;
  scope: string | null;
  selection: string | null;
  profile: string | null;
  sessionTtlSeconds: number | null;
  screen: string | null;
  burstCount: number | null;
  burstInterval: string | null;
  manifest: string | null;
  clickSelector: string | null;
  selector: string | null;
  fullPage: boolean;
  model: string | null;
  day: string | null;
  period: string | null;
  externalCostsJson: string | null;
  baseUrl: string | null;
  mode: string | null;
  accountId: number | null;
  stage: string | null;
  suffix: string | null;
  upstreamModel: string | null;
  rate: number | null;
  rechargeCny: number | null;
  amountCny: number | null;
  direction: string | null;
  category: string | null;
  description: string | null;
  remainingUsd: number | null;
  rounds: number | null;
  windowMinutes: number | null;
  page: number | null;
  search: string | null;
  apiKeyStdin: boolean;
  templateOnly: boolean;
  product: string | null;
  quantity: number | null;
  output: string | null;
  format: "sub2" | "cpa" | null;
  hubId: string | null;
  state: string | null;
  beforeId: string | null;
  idempotencyKey: string | null;
  ticketStdin: boolean;
  codeStdin: boolean;
  platform: string | null;
  poolMode: boolean | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const schedulingPlatforms = ["openai", "anthropic", "grok", "deepseek", "opencode_go", "command_code", "gemini"] as const;

export function poolQualityScope(platform: string | null, scope: string | null): string {
  if (platform !== null && scope !== null && platform !== scope) {
    throw new Error("scores pool-quality --platform and --scope must name the same scope");
  }
  const selected = platform ?? scope ?? "codex";
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(selected)) {
    throw new Error("scores pool-quality requires --scope or --platform <configured-scope>");
  }
  return selected;
}

export function assertSchedulingRuntimeQuery(group: string | null, platform: string | null): { group: string; platform: string } {
  const groupId = Number(group);
  if (!group || !/^\d+$/u.test(group) || !Number.isSafeInteger(groupId) || groupId < 1
    || !schedulingPlatforms.includes(platform as typeof schedulingPlatforms[number])) {
    throw new Error("reads runtime requires --group <positive-id> --platform openai|anthropic|grok|deepseek|opencode_go|command_code|gemini");
  }
  return { group, platform: platform! };
}

export function assertErrorsQueryBounds(limit: number | undefined, top: number | undefined): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 10000)) {
    throw new Error("errors --limit 必须是 1–10000 的整数");
  }
  if (top !== undefined && (!Number.isInteger(top) || top < 1 || top > 100)) {
    throw new Error("errors --top 必须是 1–100 的整数；更大窗口请缩小 --start/--end 后分批查询");
  }
}

export function assertObservationWindow(start: string | null | undefined, end: string | null | undefined, now = Date.now()): void {
  const parse = (value: string, flag: string): number => {
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) throw new Error(`errors ${flag} 必须是可解析的 ISO 时间`);
    return timestamp;
  };
  const startMs = start ? parse(start, "--start") : null;
  const endMs = end ? parse(end, "--end") : null;
  if (startMs !== null && endMs !== null && startMs >= endMs) {
    throw new Error("errors --start 必须早于 --end");
  }
  if (endMs !== null && endMs > now + 5_000) {
    throw new Error("errors --end 不能晚于当前时间；请改用已结束的窗口");
  }
}

export function assertObservabilityWindowPair(start: string | null | undefined, end: string | null | undefined): void {
  if (Boolean(start) !== Boolean(end)) {
    throw new Error("observability --start and --end must be supplied together");
  }
}

export function retirementSelectionMode(selection: string | null, scope: string, planType: string): "database-dead" | "database-all" {
  const selected = selection ?? "dead";
  if (selected !== "dead" && selected !== "all") throw new Error("--selection must be dead or all");
  if (selected === "all" && (scope !== "pool" || planType === "all")) {
    throw new Error("--selection all requires --scope pool and one explicit --plan-type");
  }
  return selected === "all" ? "database-all" : "database-dead";
}

function value(args: string[], name: string, signedNumber = false): string | null {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const result = args[index + 1];
  if (!result || (result.startsWith("-") && !(signedNumber && Number.isFinite(Number(result))))) throw new Error(`${name} requires a value`);
  return result;
}

interface SecretInputReader {
  interactive: boolean;
  text: () => Promise<string>;
  stream: () => ReadableStream<Uint8Array>;
}

function validateSecretLine(flag: string, raw: string): string {
  const normalized = raw.trim();
  if (!normalized) {
    throw new Error(`${flag} received empty stdin; provide exactly one non-empty line on stdin and never pass the secret in argv`);
  }
  return normalized;
}

export async function readSecretLine(flag: string, input?: SecretInputReader): Promise<string> {
  const source = input ?? {
    interactive: Boolean(process.stdin.isTTY),
    text: () => Bun.stdin.text(),
    stream: () => Bun.stdin.stream(),
  };
  if (!source.interactive) {
    const lines = (await source.text()).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 1) throw new Error(`${flag} received ${lines.length} non-empty lines; provide exactly one line so no secret is silently ignored`);
    return validateSecretLine(flag, lines[0] ?? "");
  }

  const reader = source.stream().getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) buffered += decoder.decode(value, { stream: true });
      const newline = buffered.search(/[\r\n]/u);
      if (newline >= 0) return validateSecretLine(flag, buffered.slice(0, newline));
      if (done) {
        buffered += decoder.decode();
        return validateSecretLine(flag, buffered);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function normalizeCliArgs(args: string[], defaultConfigPath: string | null): string[] {
  if (defaultConfigPath === null || args.includes("--config")) return args;
  return ["--config", defaultConfigPath, ...args];
}

export function parseArgs(args: string[]): Parsed {
  if (args.filter(item => item === "--over-api").length > 1) throw new Error("--over-api 不能重复指定");
  const overApiUrl = value(args, "--over-api");
  if (value(args, "--target") !== null) throw new Error("--target 已退役；使用 --over-api <绝对 http(s) URL>");
  if (overApiUrl !== null) {
    let selected: URL;
    try { selected = new URL(overApiUrl); }
    catch { throw new Error("--over-api 必须是绝对 http(s) URL"); }
    if (!/^https?:\/\/[^/\s]/iu.test(overApiUrl) || /[?#\\\s]/u.test(overApiUrl)
      || !["http:", "https:"].includes(selected.protocol) || selected.username || selected.password || selected.hash || selected.search) {
      throw new Error("--over-api 必须是无凭据、查询或片段的绝对 http(s) URL");
    }
  }
  const configPath = value(args, "--config");
  if (!configPath) throw new Error("--config is required; run from the Api2Business repository root (where config/api2business.yaml exists) or pass --config <owning-YAML>");
  const optionNames = new Set(["--screen", "--over-api", "--config", "--target", "--id", "--workflow-id", "--only", "--request-id", "--limit", "--top", "--draws", "--component", "--tail", "--calls", "--days", "--account", "--accounts", "--group", "--start", "--end", "--since", "--until", "--day", "--period", "--cost-cny", "--unit-cost-cny", "--amount-cny", "--direction", "--category", "--description", "--plan-type", "--scope", "--selection", "--profile", "--session-ttl-seconds", "--burst-count", "--burst-interval", "--manifest", "--click-selector", "--selector", "--model", "--file", "--output", "--priority", "--capacity", "--rate-multiplier", "--groups", "--source-group", "--target-group", "--proxy-id", "--external-costs-json", "--base-url", "--mode", "--account-id", "--stage", "--suffix", "--rate", "--recharge-cny", "--remaining-usd", "--rounds", "--window-minutes", "--page", "--search", "--product", "--quantity", "--format", "--hub-id", "--state", "--before-id", "--idempotency-key", "--platform", "--pool-mode", "--upstream-model"]);
  const flags = new Set(["--brief", "--resume", "--confirm", "--check", "--include-records", "--json", "--cache-only", "--refresh", "--summary", "--affected-only", "--api-key-stdin", "--template-only", "--ticket-stdin", "--code-stdin", "--card-code-stdin", "--full-page"]);
  const command: string[] = [];
  flags.add("--wait");
  flags.add('--no-build');
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index]!;
    if (optionNames.has(item)) { index += 1; continue; }
    if (flags.has(item)) continue;
    if (item.startsWith("--")) throw new Error(`unknown option ${item}`);
    command.push(item);
  }
  const action = command.join(" ");
  if (action === "upstreams group-sync") {
    const allowed = new Set(["--config","--source-group","--target-group","--mode","--platform","--over-api","--confirm","--json"]);
    const seen = new Set<string>();
    for (const option of args.filter(arg=>arg.startsWith("--"))) {
      if (!allowed.has(option) || seen.has(option)) throw new Error("upstreams group-sync 参数无效或重复 " + option);
      seen.add(option);
    }
    if (!overApiUrl) throw new Error("upstreams group-sync requires --over-api <absolute-http(s)-URL>");
  } else if (args.includes("--source-group") || args.includes("--target-group")) {
    throw new Error("--source-group and --target-group require upstreams group-sync");
  }
  if (command[0] === "native" && overApiUrl !== null)
    throw new Error("native 只操作本机配置的实例，请移除 --over-api");
  if (action === "observability web-performance" && args.includes("--profile")
      && (value(args,"--profile") !== "cpu" || args.includes("--start") || args.includes("--end") || args.includes("--summary"))) {
    throw new Error("网页即时采样使用 --profile cpu，不带历史起止时间或 --summary");
  }
  if (args.includes("--screen") && (!["web screenshot","web review"].includes(action) || !["mobile", "desktop"].includes(value(args,"--screen") ?? "")))
    throw new Error("--screen 仅用于 web screenshot 或 web review，取值 mobile 或 desktop");
  if (action === "web review" || action === "observability web-performance") {
    const allowed = new Set(["--config", "--over-api", "--profile", "--json",
      ...(action === "web review" ? ["--scope","--screen","--rounds","--days","--output","--resume"] : ["--start","--end","--summary"])]);
    for (const arg of args) if (arg.startsWith("--") && !allowed.delete(arg))
      throw new Error(`${action} 不支持或重复指定了 ${arg}，请查看 ${action} --help`);
  }
  if (args.includes("--wait") && (command.join(" ") !== "scores pool-quality-refresh" || !overApiUrl))
    throw new Error("--wait 仅用于 scores pool-quality-refresh --over-api <绝对 http(s) URL>");
  if (args.includes("--brief") && (!["observability patrol","observability followup"].includes(command.join(" ")) ||
    !args.includes("--json") || args.includes("--summary"))) throw new Error("--brief 仅用于 observability patrol/followup --json，不与 --summary 合用");
  if (action !== "observability followup" && (args.includes("--workflow-id") || args.includes("--only") || (args.includes("--resume") && action !== "web review")))
    throw new Error("--workflow-id 和 --only 仅适用于 observability followup，--resume 也适用于 web review");
  if (command.join(" ") === "scores rank" && value(args, "--scope") !== null) {
    throw new Error("scores rank 不支持 --scope；请改用 --group/--account，或用 upstream-scheduling-v2 snapshot --scope <scope>");
  }
  if (args.includes('--no-build') && command.join(' ') !== 'native start') throw new Error('--no-build requires native start');
  const integer = (name: string): number | null => {
    const raw = value(args, name);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
    return parsed;
  };
  const component = value(args, "--component");
  if (component !== null && component !== "all" && component !== "api" && component !== "worker" && component !== "web") throw new Error("--component must be all, api, worker, or web");
  const decimal = (name: string): number | null => {
    const raw = value(args, name);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
    return parsed;
  };
  const finiteDecimal = (name: string): number | null => {
    const raw = value(args, name, true);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) throw new Error(`${name} must be a finite number`);
    return parsed;
  };
  return {
    configPath,
    targetId: value(args, "--target"),
    command,
    confirm: args.includes("--confirm"),
    check: args.includes("--check"),
    includeRecords: args.includes("--include-records"),
    overApiUrl,
    json: args.includes("--json"),
    cacheOnly: args.includes("--cache-only"),
    wait: args.includes("--wait"),
    refresh: args.includes("--refresh"),
    summary: args.includes("--summary"),
    id: value(args, "--id"),
    workflowId: value(args, "--workflow-id"),
    only: value(args, "--only"),
    resume: args.includes("--resume"),
    brief: args.includes("--brief"),
    requestId: value(args, "--request-id"),
    component,
    limit: integer("--limit"),
    draws: integer("--draws"),
    tail: integer("--tail"),
    top: integer("--top"),
    calls: integer("--calls"),
    days: integer("--days"),
    account: value(args, "--account"),
    accounts: value(args, "--accounts"),
    group: value(args, "--group"),
    start: value(args, "--start"),
    end: value(args, "--end"),
    since: value(args, "--since"),
    until: value(args, "--until"),
    day: value(args, "--day"),
    period: value(args, "--period"),
    costCny: decimal("--cost-cny"),
    unitCostCny: decimal("--unit-cost-cny"),
    planType: value(args, "--plan-type"),
    scope: value(args, "--scope"),
    selection: value(args, "--selection"),
    profile: value(args, "--profile"),
    sessionTtlSeconds: integer("--session-ttl-seconds"),
    screen: value(args, "--screen"),
    burstCount: integer("--burst-count"),
    burstInterval: value(args, "--burst-interval"),
    manifest: value(args, "--manifest"),
    clickSelector: value(args, "--click-selector"),
    selector: value(args, "--selector"),
    fullPage: args.includes("--full-page"),
    model: value(args, "--model"),
    affectedOnly: args.includes("--affected-only"),
    file: value(args, "--file"), priority: integer("--priority"), capacity: integer("--capacity"),
    rateMultiplier: (() => {
      const parsed = integer("--rate-multiplier");
      if (parsed !== null && (parsed < 1 || parsed > 1000000)) throw new Error("--rate-multiplier must be an integer from 1 to 1000000");
      return parsed;
    })(),
    sourceGroup: value(args, "--source-group"), targetGroup: value(args, "--target-group"),
    groups: value(args, "--groups"), proxyId: integer("--proxy-id"),
    externalCostsJson: value(args, "--external-costs-json"),
    baseUrl: value(args, "--base-url"), mode: value(args, "--mode"), accountId: integer("--account-id"), stage: value(args, "--stage"), suffix: value(args, "--suffix"), upstreamModel: value(args, "--upstream-model"),
    rate: decimal("--rate"), rechargeCny: decimal("--recharge-cny"),
    amountCny: decimal("--amount-cny"), direction: value(args, "--direction"),
    category: value(args, "--category"), description: value(args, "--description"),
    remainingUsd: finiteDecimal("--remaining-usd"),
    rounds: integer("--rounds"),
    windowMinutes: integer("--window-minutes"),
    page: integer("--page"), search: value(args, "--search"), apiKeyStdin: args.includes("--api-key-stdin"),
    templateOnly: args.includes("--template-only"),
    product: value(args, "--product"), quantity: integer("--quantity"), output: value(args, "--output"),
    format: value(args, "--format") as "sub2" | "cpa" | null, hubId: value(args, "--hub-id"),
    state: value(args, "--state"), beforeId: value(args, "--before-id"), idempotencyKey: value(args, "--idempotency-key"),
    ticketStdin: args.includes("--ticket-stdin"), codeStdin: args.includes("--code-stdin") || args.includes("--card-code-stdin"),
    platform: value(args, "--platform"),
    poolMode: value(args, "--pool-mode") === null ? null
      : value(args, "--pool-mode") === "true" ? true
      : value(args, "--pool-mode") === "false" ? false
      : (() => { throw new Error("--pool-mode must be true or false"); })(),
  };
}

function help(): Record<string, unknown> {
  return {
    ok: true,
    usage: "bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.example.yaml [--over-api <absolute-http(s)-URL>] <command>",
    commands: [
      "config validate | config web-profiles [--confirm] | config economics --file <json> [--confirm] | config add-scope --scope <name> --file <YAML> [--confirm] | config idle-probes --file <scope-policy.json> [--confirm] | config ranking-internal-users --file <identities.json> [--confirm]",
      "backend check",
      "scores get|refresh|rank [--calls N] [--account <id-or-name>] [--group <id-or-exact-name>]|aggregate-smoke",
      "scores pool-quality-refresh [--wait --scope <configured-scope>] --over-api <absolute-http(s)-URL>",
      "scores pool-quality [--scope <configured-scope>] [--platform <same scope>] --over-api <absolute-http(s)-URL> (default codex)",
      "upstream-scheduling-v2 review --since ISO [--summary] [--scope codex] [--accounts ids] [--rounds N] --over-api <absolute-http(s)-URL>",
      "upstream-scheduling-v2 verify --since ISO [--scope name,...] [--rounds N] --over-api <absolute-http(s)-URL>",
      "upstream-scheduling-v2 scopes|plan [--scope <configured-scope>] --over-api <absolute-http(s)-URL> (read-only; Codex phase first)",
      "upstream-scheduling-v2 snapshot [--scope <configured-scope>] [--refresh|--cache-only] [--summary] --over-api <absolute-http(s)-URL> (read-only read-model query; default cache with background refresh)",
      "upstream-scheduling-v2 priority-run --scope <configured-scope> [--confirm] --over-api <absolute-http(s)-URL> (manual priority adjustment)",
      "upstream-scheduling-v2 model-sync plan|run|history [--scope <configured-scope>] [--accounts id,...] [--confirm] --over-api <absolute-http(s)-URL>",
      "reads status --over-api <absolute-http(s)-URL>",
      "reads runtime --group <positive-id> --platform openai|anthropic|grok|deepseek|opencode_go|command_code|gemini --over-api <absolute-http(s)-URL> (read-only live availability/concurrency/native version)",
      "observability patrol|followup|report|web-performance|costs|probe-costs|get|check|configure --help",
      "errors aggregate [--start ISO --end ISO] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>] [--model <exact-id>]",
      "errors diagnose [--start ISO --end ISO] [--request-id <request-id>] [--model <exact-id>] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>]",
      "errors cooldowns [--since <ISO>] [--until <ISO>] [--limit N] [--account <id-or-name>] [--model <exact-id>]",
      "errors inspect --request-id <request-id>",
      "errors commit-stage --request-id <request-id>",
      "errors list [--limit N] [--start ISO --end ISO]",
      "errors external-cutoff-match [--limit N]",
      "errors get --request-id <request-id>",
      "reads query --file <broker-read-request.json> --over-api <absolute-http(s)-URL> (read-only broker)",
      "users impact --start <ISO> --end <ISO> [--affected-only]",
      "users balance-liability [--over-api <absolute-http(s)-URL>]",
      "profit daily-facts --day YYYY-MM-DD [--over-api <absolute-http(s)-URL>]",
      "profit daily [--day YYYY-MM-DD] [--over-api <absolute-http(s)-URL>] (default: today in configured timezone)",
      "lottery status|draw|reset",
      "records list|delete",
      "credit test",
      "api smoke --over-api <absolute-http(s)-URL>",
      "web screenshot --help (单页、连拍、局部截图)",
      "web review --help (全站首屏、指定页面、同窗遥测和失败续采)",
      "workflow status --id <workflow-id> --over-api <absolute-http(s)-URL>",
      "priority history --over-api <absolute-http(s)-URL> [--scope <configured-scope>] [--account <positive-id>]",
      "accounts import --file <json|ndjson|zip> --unit-cost-cny <CNY> [--plan-type k12|plus|team|free] [--priority 1 --capacity 3 --rate-multiplier 1000 --groups 2,3 --proxy-id 0] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts status --id <job-id> --over-api <absolute-http(s)-URL>",
      "accounts inspect --accounts <id-or-range,...> [--over-api <absolute-http(s)-URL>]",
      "config subscription-retirements --file <policy.json> [--confirm]",
      "gateway service-policy [--confirm] --over-api <absolute-http(s)-URL>",
      "gateway verify-retirement --account-id <id> --model <exact-id> --over-api <absolute-http(s)-URL>",
      "accounts models disable-luna --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts delete --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts economics --accounts <id-or-range,...> --cost-cny <amount> (--day YYYY-MM-DD | --start <ISO> --end <ISO>) [--over-api <absolute-http(s)-URL>]",
      "accounts import-economics --day YYYY-MM-DD [--external-costs-json <json>] [--over-api <absolute-http(s)-URL>]",
      "accounts oauth-economics [--profile codex|grok] [--over-api <absolute-http(s)-URL>]",
      "accounts oauth-runtime [--profile codex|grok] [--over-api <absolute-http(s)-URL>]",
      "accounts oauth-runtime-sample --over-api <absolute-http(s)-URL>",
      "accounts idle-probe plan [--accounts <id-or-range,...>] [--scope <configured-scope>] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe review --scope <scope> [--window-minutes N | --since ISO [--until ISO]] [--summary] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe verify --scope <scope,...> --since <ISO> --over-api <absolute-http(s)-URL>",
      "accounts idle-probe history [--scope <configured-scope>] [--page N] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe coverage [--scope <configured-scope>] [--window-minutes N] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe reconcile [--accounts <id-or-range,...>] [--scope <configured-scope>] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe run [--accounts <id-or-range,...>] [--scope <configured-scope>] [--rounds 1..10] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts math-probe --scope codex|claude|grok|deepseek|opencode|commandcode|gemini --accounts <id-or-range,...> [--model <id>] [--json] (L0 direct CLI; no service required)",
      "accounts tool-probe --scope <configured-scope> --accounts <ids> [--model <id>] [--mode exec|submit_sum|submit_product|codex-custom|codex-candy|function] [--json] (L0 independent single-tool probe)",
      "accounts combo-probe --scope <configured-scope> --accounts <ids> [--model <id>] [--mode mixed|functions] [--json] (L0 direct CLI)",
      "accounts lifecycle detect --day YYYY-MM-DD --plan-type k12|plus [--model <id>] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire plan [--day YYYY-MM-DD] [--scope pool|day] [--plan-type k12|plus|team|free|all] [--selection dead|all] [--unit-cost-cny CNY] --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire status --id <plan-id> --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire confirm --id <plan-id> --confirm --over-api <absolute-http(s)-URL>",
      "upstreams list [--page N --search <text>] --over-api <absolute-http(s)-URL>",
      "upstreams capacity --scope <configured-scope> [--capacity <owning-YAML-value>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams usage [--accounts <id-or-range,...>] --over-api <absolute-http(s)-URL>",
      "upstreams models sync --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams model-alias --id <account-id> --model <alias> --upstream-model <upstream-model> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams usage-cache [--accounts <id-or-range,...>] --over-api <absolute-http(s)-URL>",
      "upstreams quota-summary --over-api <absolute-http(s)-URL>",
      "upstreams quota-monitor flow [--days 1..30] [--include-records]|snapshot|sample [--confirm]|measure [--mode source|snapshot --rounds N] --over-api <absolute-http(s)-URL>",
      "upstreams recharge-candidates [--json] --over-api <absolute-http(s)-URL>",
      "upstreams benchmark [--id <account-id> --model <id> --confirm] --over-api <absolute-http(s)-URL>",
      "upstreams benchmark-status --id <benchmark-run-id> --over-api <absolute-http(s)-URL>",
      "upstreams benchmark-history --id <account-id> [--limit 20] --over-api <absolute-http(s)-URL>",
      "upstreams usage-cache restore --id <account-id> --base-url <https-url> --remaining-usd <USD> --since <original-observed-ISO-time> --confirm --over-api <absolute-http(s)-URL>",
      "upstreams template [--accounts <id-or-range,...>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams initialize --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL> (模板、探活及 Codex 强制 Responses)",
      "upstreams isolation --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams create --platform openai|grok|anthropic|deepseek|gemini --base-url <https-url> --suffix <name> --groups <id,id,...> [--pool-mode true|false] [--rate <temporary CNY/API_USD>] [--priority N --capacity N --recharge-cny CNY] --api-key-stdin [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams group-sync --source-group <ID-or-name> --target-group <ID-or-name> --mode add|remove [--platform <platform>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams update --id <account-id> [--base-url <https-url>] [--suffix <name>] [--rate <CNY/API_USD>] [--groups <id,id,...>] [--template-only] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams recharge --base-url <https-url> --recharge-cny <CNY> [--idempotency-key <key>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams recharge-status --id <workflow-id> --over-api <absolute-http(s)-URL>",
      "upstreams recover --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams pause --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams status --id <workflow-id> [--summary --json] --over-api <absolute-http(s)-URL>",
      "payments alipay-revenue (--day YYYY-MM-DD | --period YYYY-MM) [--over-api <absolute-http(s)-URL>]",
      "cash ledger [--period YYYY-MM --page N] --over-api <absolute-http(s)-URL>",
      "cash add --day YYYY-MM-DD --direction income|expense --category <name> --amount-cny <CNY> --description <text> --confirm --over-api <absolute-http(s)-URL>",
      "bugteam login|balance|inventory --product <id> --quantity N|shelves --product <id>|cost-monitor get [--include-records]|sample|pickup order-create|order-status|download|push|take|recoveries list|recoveries claim|redeem",
      "bugteam public-recovery health|status|reclaim|download --base-url <https-origin> --card-code-stdin [--mode 401] [--confirm] [--output <path>]",
      "bugteam public-recovery start --account-id <Sub2API账号ID> --base-url <https-origin> --output <path> --plan-type <type> --confirm（仅创建作业并冻结原账号配置；新账号固定按 ¥0.01 记账）",
      "bugteam public-recovery import --account-id <原OAuth账号ID> --file <已下载JSON> --plan-type <type> --confirm（保留原账号并创建复活副本，固定按 ¥0.01 记账）",
      "bugteam public-recovery status|logs|continue|retry --id <job-id> [--stage health|reclaim|status|download|import-submit|import-status|verify] [--card-code-stdin] [--confirm]",
      "bugteam purchase-import options|create --quantity N [--priority 1 --capacity 16 --rate-multiplier 1000 --groups 2,3 --proxy-id 0] [--confirm] --over-api <absolute-http(s)-URL>|status --id <job-id> --over-api <absolute-http(s)-URL>",
      "native start|stop|status|logs [--component all|api|worker|web] [--tail N] [--no-build for start]",
    ],
    output: "k8s-style text by default; add --json for machine output",
  };
}

export function isRootHelpRequest(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === "--help" || item === "-h" || item === "--json") continue;
    if (item === "--config" || args[index - 1] === "--config") continue;
    if (!item?.startsWith("-")) return false;
  }
  return true;
}

async function bugTeamCommand(parsed: Parsed, config: ReturnType<typeof loadConfig>): Promise<Record<string, unknown>> {
  if (parsed.command[0] === "bugteam" && parsed.command[1] === "public-recovery") {
    const action = parsed.command[2];
    const directActions = new Set(["health", "status", "reclaim", "download"]);
    if (directActions.has(action ?? "") && (action !== "status" || parsed.baseUrl !== null)) {
      if (!parsed.baseUrl) throw new Error("bugteam public-recovery requires --base-url");
      if (!parsed.codeStdin) throw new Error("bugteam public-recovery requires --card-code-stdin; the redemption code is never accepted in argv");
      const cardCode = await readSecretLine("--card-code-stdin");
      const client = new PublicRecoveryClient(parsed.baseUrl, config.bugTeam.requestTimeoutMs);
      if (action === "health") return await client.health(cardCode);
      if (action === "status") return await client.status(cardCode);
      if (action === "reclaim") {
        if (parsed.mode !== null && parsed.mode !== "401") throw new Error("public recovery only supports --mode 401");
        if (!parsed.confirm) return { ok: true, mutation: false, action: "public-recovery-reclaim", mode: "401", hint: "add --confirm to execute" };
        return await client.reclaim(cardCode, "401");
      }
      if (!parsed.output) throw new Error("bugteam public-recovery download requires --output");
      return await client.download(cardCode, parsed.output);
    }
    if (!parsed.overApiUrl) throw new Error("public recovery job requires --over-api <absolute-http(s)-URL>");
    const target = Object.values(config.runtime.cliTargets).find((candidate) => candidate.mode === "http"
      && new URL(candidate.baseUrl).href.replace(/\/$/u, "") === new URL(parsed.overApiUrl!).href.replace(/\/$/u, ""));
    if (!target || target.mode !== "http") throw new Error("--over-api URL 必须匹配 owning YAML 的 HTTP target");
    const manager = new PublicRecoveryJobManager(config, target);
    if (action === "start") {
      if (parsed.accountId === null || !parsed.baseUrl || !parsed.output || !parsed.planType) {
        throw new Error("public-recovery start requires --account-id, --base-url, --output, and --plan-type");
      }
      if (parsed.planType !== "k12" && parsed.planType !== "plus" && parsed.planType !== "team" && parsed.planType !== "free") throw new Error("--plan-type must be k12, plus, team, or free");
      if (!parsed.confirm) return { ok: true, mutation: false, action: "public-recovery-job", accountId: parsed.accountId, baseUrl: parsed.baseUrl, output: parsed.output, unitCostCny: 0.01, planType: parsed.planType, hint: "add --confirm to create the job and freeze the original OAuth configuration" };
      const job = await manager.create({ accountId: parsed.accountId, baseUrl: parsed.baseUrl, outputPath: parsed.output, unitCostCny: 0.01, planType: parsed.planType });
      return { ...manager.projectJob(job), mutation: true, hint: `continue with: bugteam public-recovery continue --id ${job.id} --card-code-stdin --confirm` };
    }
    if (action === "import") {
      if (parsed.accountId === null || !parsed.file || !parsed.planType) {
        throw new Error("public-recovery import requires --account-id, --file, and --plan-type");
      }
      if (parsed.planType !== "k12" && parsed.planType !== "plus" && parsed.planType !== "team" && parsed.planType !== "free") throw new Error("--plan-type must be k12, plus, team, or free");
      if (!parsed.confirm) return { ok: true, mutation: false, action: "public-recovery-import", accountId: parsed.accountId, file: parsed.file, planType: parsed.planType, unitCostCny: 0.01, hint: "add --confirm to execute" };
      return await manager.importDownloaded({ accountId: parsed.accountId, filePath: parsed.file, planType: parsed.planType });
    }
    if (!parsed.id) throw new Error(`public-recovery ${action ?? ""} requires --id <job-id>`);
    const job = await manager.get(parsed.id);
    if (action === "status") return manager.projectJob(job);
    if (action === "logs") {
      const result = manager.projectJob(job);
      const limit = parsed.limit ?? 100;
      result.logs = job.logs.slice(-limit);
      result.logCount = job.logs.length;
      return result;
    }
    if (action === "continue" || action === "retry") {
      if (!parsed.confirm) return { ok: true, mutation: false, action: `public-recovery-${action}`, jobId: job.id, accountId: job.accountId, stage: action === "retry" ? parsed.stage : job.nextStage, hint: "add --confirm to launch the worker" };
      const stage = action === "retry" ? parsed.stage : null;
      const validStages = new Set<RecoveryStage>(["health", "reclaim", "status", "download", "import-submit", "import-status", "verify"]);
      if (action === "retry" && !stage) throw new Error("public-recovery retry requires --stage");
      if (stage !== null && !validStages.has(stage as RecoveryStage)) throw new Error("--stage must be health, reclaim, status, download, import-submit, import-status, or verify");
      const nextStage = (stage ?? job.nextStage) as RecoveryStage | null;
      const needsCode = PublicRecoveryJobManager.requiresCode(nextStage);
      if (needsCode && !parsed.codeStdin) throw new Error(`stage ${nextStage} requires --card-code-stdin`);
      const cardCode = parsed.codeStdin ? await readSecretLine("--card-code-stdin") : "";
      return await manager.launch(job, parsed.configPath, cardCode, action === "retry" ? nextStage ?? undefined : undefined);
    }
    if (action === "worker") {
      const cardCode = parsed.codeStdin ? await readSecretLine("--card-code-stdin") : "";
      const stage = parsed.stage as RecoveryStage | null;
      if (!stage) throw new Error("public-recovery worker requires --stage");
      return await manager.run(job.id, cardCode, stage);
    }
    throw new Error("bugteam public-recovery requires health, status, reclaim, download, start, logs, continue, retry, or worker");
  }
  const client = new BugTeamClient(config);
  const [group, action, subaction] = parsed.command;
  if (group === "bugteam" && action === "login") {
    await client.login();
    return { ok: true, action: "bugteam-login", authenticated: true, valuesPrinted: false };
  }
  if (group === "bugteam" && action === "balance") return await client.balance();
  if (group === "bugteam" && action === "inventory") {
    if (!parsed.product || parsed.quantity === null || parsed.quantity < 1) throw new Error("bugteam inventory requires --product and positive --quantity");
    return await client.inventory(parsed.product, parsed.quantity);
  }
  if (group === "bugteam" && action === "shelves") {
    if (!parsed.product) throw new Error("bugteam shelves requires --product");
    return await client.inventoryShelves(parsed.product);
  }
  if (group !== "bugteam" || action !== "pickup" && action !== "recoveries" && action !== "redeem") throw new Error(`unknown command: ${parsed.command.join(" ")}`);
  if (action === "pickup" && subaction === "order-create") {
    if (!parsed.product || parsed.quantity === null || parsed.quantity < 1) throw new Error("bugteam pickup order-create requires --product and positive --quantity");
    const key = parsed.idempotencyKey ?? `bugteam-order-${crypto.randomUUID()}`;
    if (!parsed.confirm) return { ok: true, mutation: false, action: "bugteam-order-create", product: parsed.product, quantity: parsed.quantity, idempotencyKey: key, hint: "add --confirm to execute" };
    return await client.createOrder(parsed.product, parsed.quantity, key);
  }
  if (action === "pickup" && subaction === "order-status") {
    if (!parsed.id) throw new Error("bugteam pickup order-status requires --id");
    return await client.orderStatus(parsed.id);
  }
  if (action === "pickup" && subaction === "download") {
    if (!parsed.id || !parsed.output) throw new Error("bugteam pickup download requires --id and --output");
    if (parsed.format !== "sub2" && parsed.format !== "cpa") throw new Error("bugteam pickup download requires --format sub2 or cpa");
    return await client.download(parsed.id, parsed.format, parsed.output);
  }
  if (action === "pickup" && (subaction === "take" || subaction === "push")) {
    if (!parsed.id) throw new Error(`bugteam pickup ${subaction} requires --id`);
    if (!parsed.confirm) return { ok: true, mutation: false, action: `bugteam-${subaction}`, orderId: parsed.id, hubId: parsed.hubId, hint: "add --confirm to execute" };
    const key = parsed.idempotencyKey ?? `bugteam-${subaction}-${parsed.id}`;
    return subaction === "take"
      ? await client.take(parsed.id, key)
      : parsed.hubId ? await client.push(parsed.id, parsed.hubId, key) : (() => { throw new Error("bugteam pickup push requires --hub-id"); })();
  }
  if (action === "recoveries" && subaction === "list") return await client.recoveries(parsed.state, parsed.limit ?? 50, parsed.beforeId);
  if (action === "recoveries" && subaction === "claim") {
    if (!parsed.id || !parsed.output || !parsed.ticketStdin) throw new Error("bugteam recoveries claim requires --id --output --ticket-stdin");
    if (!parsed.confirm) return { ok: true, mutation: false, action: "bugteam-recovery-claim", recoveryId: parsed.id, output: parsed.output, hint: "add --confirm to execute" };
    const ticket = await readSecretLine("--ticket-stdin");
    return await client.claim(parsed.id, ticket, parsed.idempotencyKey ?? `bugteam-recovery-${parsed.id}`, parsed.output);
  }
  if (action === "redeem") {
    if (!parsed.codeStdin) throw new Error("bugteam redeem requires --code-stdin");
    if (!parsed.confirm) return { ok: true, mutation: false, action: "bugteam-redeem", hint: "add --confirm to execute" };
    const code = await readSecretLine("--code-stdin");
    if (!code) throw new Error("--code-stdin received empty stdin");
    return await client.redeem(code, parsed.idempotencyKey ?? `bugteam-redeem-${crypto.randomUUID()}`);
  }
  throw new Error(`unknown command: ${parsed.command.join(" ")}`);
}

const priorityHistoryDisplayLimit = 20;

export function assertPriorityHistoryScope(scope: string | null): void {
  if (scope !== null && !/^[a-z][a-z0-9-]{0,63}$/u.test(scope)) {
    throw new Error("--scope must be a configured lowercase scope name");
  }
}

function priorityHistoryMatches(row: Record<string, unknown>, scope: string): boolean {
  if (row.profile === scope) return true;
  if (Array.isArray(row.profiles) && row.profiles.includes(scope)) return true;
  return String(row.created_by ?? "").match(/^v2-scheduler:([a-z0-9_-]+)$/)?.[1] === scope;
}

export function selectPriorityHistory(value: Record<string, unknown>, scope: string | null): Record<string, unknown> {
  assertPriorityHistoryScope(scope);
  if (scope === null) return { ...value, scope: null, omittedCount: 0 };
  const records = Array.isArray(value.records)
    ? value.records.filter((item) => {
      const row = record(item);
      return row !== null && priorityHistoryMatches(row, scope);
    })
    : value.records;
  const transitions = Array.isArray(value.transitions)
    ? value.transitions.filter((item) => record(item)?.profile === scope)
    : value.transitions;
  const sourceCount = Array.isArray(value.records) ? value.records.length : 0;
  const matchedCount = Array.isArray(records) ? records.length : 0;
  return {
    ...value,
    scope,
    records,
    ...(Array.isArray(value.transitions) ? { transitions } : {}),
    matchedCount,
    omittedCount: Math.max(0, sourceCount - matchedCount),
  };
}

function compactAge(value: unknown): string {
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "-";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

function compactText(value: unknown, maximum = 96): string {
  const text = String(value ?? "").trim();
  if (text.length === 0) return "-";
  return text.length <= maximum ? text : `${text.slice(0, maximum - 1)}…`;
}

export function priorityHistoryDiagnostics(row: Record<string, unknown>): Record<string, string> {
  const duration = typeof row.score_query_duration_ms === "number"
    ? row.score_query_duration_ms
    : Number(row.score_query_duration_ms);
  const query = Number.isFinite(duration) && duration >= 0 ? `${(duration / 1000).toFixed(2)}s` : "-";
  const blocked = Array.isArray(row.automation_blocked_reasons)
    ? row.automation_blocked_reasons.map(String).join(",")
    : "";
  const failure = compactText(row.failure_reason);
  const scoreError = compactText(row.score_error);
  const failureDetails = [failure, scoreError].filter((value) => value !== "-").join(" | ");
  const reason = blocked
    || compactText(failureDetails);
  return {
    query,
    snapshotAge: compactAge(row.score_snapshot_age_seconds),
    reason: compactText(reason),
    recovery: compactText(row.recovery_action, 48),
  };
}

function emitPriorityHistory(value: Record<string, unknown>, json: boolean, scope: string | null): void {
  const selected = selectPriorityHistory(value, scope);
  if (json) return emit(selected, true);
  if (selected.account_id !== undefined && selected.account_id !== null) {
    emitPriorityHistoryAccount(selected);
    return;
  }
  const records = Array.isArray(selected.records)
    ? selected.records.map(record).filter((row): row is Record<string, unknown> => row !== null)
    : [];
  const shown = records.slice(0, priorityHistoryDisplayLimit);
  const displayOmitted = records.length - shown.length;
  console.log(`API2BUSINESS PRIORITY HISTORY scope=${String(selected.scope ?? "all")} shown=${shown.length} matched=${records.length} omitted=${String(selected.omittedCount ?? 0)} displayOmitted=${displayOmitted}`);
  console.log("CREATED_AT                 STATUS    PROFILE    CHANGED  APPLIED  MODE                  CREATED_BY");
  if (shown.length === 0) {
    console.log("no priority round in the retained history");
    return;
  }
  for (const row of shown) {
    const counts = record(row.profile_changed_counts);
    const changed = scope !== null && counts && counts[scope] !== undefined ? counts[scope] : row.changed_count;
    const diagnostics = priorityHistoryDiagnostics(row);
    console.log([
      String(row.created_at ?? "-").padEnd(25),
      String(row.status ?? "-").padEnd(8),
      String(row.profile ?? "-").padEnd(9),
      String(changed ?? "-").padStart(7),
      String(row.completed_changed_count ?? "-").padStart(7),
      String(row.write_mode ?? "-").padEnd(20),
      String(row.created_by ?? "-"),
    ].join("  "));
    console.log(`  query=${diagnostics.query} snapshotAge=${diagnostics.snapshotAge} reason=${diagnostics.reason} recovery=${diagnostics.recovery}`);
  }
  if (displayOmitted > 0) console.log(`displayOmitted=${displayOmitted}; use --json for the full matching records`);
}

function emitPriorityHistoryAccount(value: Record<string, unknown>): void {
  const transitions = Array.isArray(value.transitions)
    ? value.transitions.map(record).filter((row): row is Record<string, unknown> => row !== null)
    : [];
  console.log(`API2BUSINESS PRIORITY HISTORY account=${String(value.account_id)} scope=${String(value.scope ?? "all")} transitions=${transitions.length} omitted=${String(value.omittedCount ?? 0)}`);
  console.log("CREATED_AT                 STATUS    PROFILE  BEFORE  DESIRED  CHANGE  MODE        SCORE  FAIL%");
  if (transitions.length === 0) {
    console.log("no priority transition for this account in the retained history");
    return;
  }
  for (const row of transitions) {
    const promotion = record(row.candy_promotion);
    const failure = typeof row.failure_rate === "number" ? `${(row.failure_rate * 100).toFixed(1)}%` : "-";
    const score = typeof row.score === "number" ? row.score.toFixed(1) : "-";
    console.log([
      String(row.created_at ?? "-").padEnd(25),
      String(row.status ?? "-").padEnd(8),
      String(row.profile ?? "-").padEnd(7),
      String(row.before_priority ?? "-").padStart(6),
      String(row.desired_priority ?? "-").padStart(7),
      String(row.change ?? "-").padEnd(6),
      String(row.priority_mode ?? "-").padEnd(10),
      score.padStart(5),
      failure.padStart(6),
      ...(promotion ? [`candy=${promotion.passed}/${promotion.required}`] : []),
    ].join("  "));
  }
}

function emitScoreRanking(value: Record<string, unknown>, json: boolean, summary: boolean): void {
  if (summary) value = summarizeScoreRanking(value);
  if (json) return emit(value, true);
  const accounts = Array.isArray(value.accounts) ? value.accounts.map(record).filter((row): row is Record<string, unknown> => row !== null) : [];
  if (summary) {
    const grades = accounts.length ? accounts.map((row) => String(row.grade ?? "unknown")).reduce<Record<string, number>>((counts, grade) => {
      counts[grade] = (counts[grade] ?? 0) + 1;
      return counts;
    }, {}) : {};
    console.log(`API2BUSINESS ACCOUNT SCORES SUMMARY refreshedAt=${String(value.refreshedAt ?? "-")} accounts=${accounts.length} schedulable=${String(value.schedulableCount ?? "-")} available=${String(value.currentlyAvailableCount ?? "-")} queryDurationMs=${String(value.queryDurationMs ?? "-")}`);
    console.log(`grades=${JSON.stringify(grades)}`);
    return;
  }
  console.log(`API2BUSINESS ACCOUNT SCORES mode=${String(value.mode)} calls=${String(value.recentCallLimit)} accounts=${accounts.length} databaseQueries=${String(value.databaseQueries)} queryDurationMs=${String(value.queryDurationMs)} totalDurationMs=${String(value.totalDurationMs)}`);
  console.log("GRADE  SCORE  CONF    ATTEMPTS  FAIL%   BURST%  SWITCH%  EFFECTIVE%  TTFT_P95  PRIORITY  CURRENT      ACCOUNT  GROUPS");
  for (const row of accounts) {
    const failureRate = typeof row.failureRate === "number" ? `${(row.failureRate * 100).toFixed(1)}%` : "-";
    const burstRate = typeof row.burstFailureRate === "number" ? `${(row.burstFailureRate * 100).toFixed(1)}%` : "-";
    const failoverRate = typeof row.failoverRate === "number" ? `${(row.failoverRate * 100).toFixed(1)}%` : "-";
    const effectiveFailoverRate = typeof row.effectiveFailoverRate === "number" ? `${(row.effectiveFailoverRate * 100).toFixed(1)}%` : "-";
    const ttft = typeof row.ttftP95Ms === "number" ? `${Math.round(row.ttftP95Ms)}ms` : "-";
    const groups = Array.isArray(row.groupNames) ? row.groupNames.join(",") : "-";
    console.log([
      String(row.grade ?? "-").padEnd(5),
      (typeof row.score === "number" ? row.score.toFixed(1) : "-").padStart(5),
      String(row.confidence ?? "-").padEnd(7),
      String(row.attemptCount ?? row.selectedCalls ?? row.observedAttempts ?? 0).padStart(8),
      failureRate.padStart(6),
      burstRate.padStart(7),
      failoverRate.padStart(7),
      effectiveFailoverRate.padStart(10),
      ttft.padStart(9),
      String(row.priority ?? "-").padStart(8),
      (row.currentAvailable === true ? "available" : row.currentAvailable === false ? "unavailable" : "unknown").padEnd(11),
      String(row.accountName ?? "-"),
      groups,
    ].join("  "));
  }
}

function bindRuntimeCommands<T>(value: T, canonicalUrl: string): T {
  if (Array.isArray(value)) return value.map((item) => bindRuntimeCommands(item, canonicalUrl)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    key === "next" && typeof item === "string"
      ? item.replace(/--over-api(?!\s+(?:https?:\/\/|<))/gu, `--over-api ${canonicalUrl}`)
      : bindRuntimeCommands(item, canonicalUrl),
  ])) as T;
}

function emit(value: Record<string, unknown>, json: boolean): void {
  if (value.ok === false) process.exitCode = 1;
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log("API2BUSINESS RESULT");
  console.log("FIELD                 VALUE");
  console.log("--------------------  ------------------------------------------------------------");
  for (const [key, item] of Object.entries(value)) {
    const rendered = item === null || item === undefined ? "-" : typeof item === "object" ? JSON.stringify(item) : String(item);
    console.log(`${key.padEnd(20)}  ${rendered}`);
  }
}

function renderUsageCacheRow(row: Record<string, unknown>): string {
  const quota = row.quota && typeof row.quota === "object" ? row.quota as Record<string, unknown> : {};
  const remaining = quota.remaining === null || quota.remaining === undefined ? "unknown" : String(quota.remaining);
  const total = quota.limit === null || quota.limit === undefined ? "unknown" : String(quota.limit);
  const error = typeof row.error === "string" ? row.error.replace(/\s+/gu, " ") : "";
  return [
    `account=${String(row.accountId ?? "unknown")}`,
    `ok=${String(row.ok)}`,
    `provider=${String(row.provider ?? "unknown")}`,
    `schedulable=${String(row.schedulable ?? "unknown")}`,
    `quota=${remaining}/${total}`,
    `cachedAt=${String(row.queriedAt ?? "unknown")}`,
    `error=${error.length > 180 ? `${error.slice(0, 177)}...` : error}`,
  ].join(" ");
}

export function emitUsageCache(value: Record<string, unknown>): void {
  const rows = (Array.isArray(value.results) ? value.results : []).filter((row): row is Record<string, unknown> => row !== null && typeof row === "object");
  const cachedAt = Array.isArray(value.cachedAt) ? value.cachedAt : [];
  const successfulAt = Array.isArray(value.lastSuccessfulAt) ? value.lastSuccessfulAt.filter((item) => item !== null) : [];
  console.log("API2BUSINESS USAGE CACHE");
  console.log(`ok=${String(value.ok)} rows=${rows.length} cachedAt=${cachedAt.length ? String(cachedAt[0]) : "unknown"} lastSuccessfulAt=${successfulAt.length ? String(successfulAt[0]) : "unknown"}`);
  const failed = rows.filter((row) => row.ok === false).length;
  const low = rows.filter((row) => Array.isArray(row.lowQuotaWarnings) && row.lowQuotaWarnings.length > 0).length;
  console.log(`failed=${failed} lowQuota=${low}`);
  for (const row of rows.slice(0, 12)) console.log(renderUsageCacheRow(row));
  if (rows.length > 12) console.log(`omittedRows=${rows.length - 12}`);
}

const usageCacheSummaryRowLimit = 100;

function quotaWindowSummary(row: Record<string, unknown>): Record<string, unknown>[] {
  const windows = Array.isArray(row.quotaWindows) ? row.quotaWindows : [];
  return windows.map(record).filter((window): window is Record<string, unknown> => window !== null).map((window) => ({
    window: window.window,
    remainingPercent: window.remainingPercent ?? null,
    resetAt: window.resetAt ?? null,
    observedAt: window.observedAt ?? null,
    complete: window.complete === true,
  }));
}

function quotaCoverage(rows: Record<string, unknown>[], provider: "opencode-go" | "command-code"): Record<string, unknown> | null {
  const matches = rows.filter((row) => row.provider === provider);
  if (matches.length === 0) return null;
  const windows = (["five_hour", "weekly", "monthly"] as const).map((name) => {
    const observations = matches.flatMap((row) => quotaWindowSummary(row)).filter((window) => window.window === name && window.complete === true);
    const remaining = observations.map((window) => window.remainingPercent).filter((value): value is number => typeof value === "number");
    const resets = observations.map((window) => window.resetAt).filter((value): value is string => typeof value === "string");
    return {
      window: name,
      observed: observations.length,
      unknown: matches.length - observations.length,
      remainingPercentSum: remaining.length ? remaining.reduce((sum, value) => sum + value, 0) : null,
      minimumRemainingPercent: remaining.length ? Math.min(...remaining) : null,
      earliestResetAt: resets.length ? resets.sort()[0] : null,
    };
  });
  return {
    provider,
    accountCount: matches.length,
    schedulableAccountCount: matches.filter((row) => row.schedulable === true).length,
    attemptedCount: matches.filter((row) => row.ok === true || typeof row.attemptError === "string").length,
    succeededCount: matches.filter((row) => row.ok === true).length,
    failedCount: matches.filter((row) => row.ok !== true).length,
    windows,
  };
}

export function summarizeUsageCache(value: Record<string, unknown>): Record<string, unknown> {
  const rows = (Array.isArray(value.results) ? value.results : []).filter((row): row is Record<string, unknown> => row !== null && typeof row === "object");
  const attempts = new Map<number, Record<string, unknown>>();
  for (const raw of Array.isArray(value.lastAttemptResults) ? value.lastAttemptResults : []) {
    const attempt = record(raw);
    const accountId = Number(attempt?.accountId);
    if (attempt && Number.isSafeInteger(accountId) && accountId > 0) attempts.set(accountId, attempt);
  }
  const projected = rows.map((row) => {
    const accountId = Number(row.accountId);
    const attempt = attempts.get(accountId);
    return {
      accountId: Number.isSafeInteger(accountId) && accountId > 0 ? accountId : null,
      accountName: row.accountName ?? null,
      provider: row.provider ?? "unknown",
      walletKey: row.walletKey ?? null,
      status: row.status ?? null,
      schedulable: row.schedulable ?? null,
      ok: row.ok === true,
      error: row.error ?? null,
      quota: row.quota ?? null,
      quotaWindows: quotaWindowSummary(row),
      walletBalance: row.walletBalance ?? null,
      queriedAt: row.queriedAt ?? null,
      lowQuotaWarnings: Array.isArray(row.lowQuotaWarnings) ? row.lowQuotaWarnings : [],
      attemptOk: attempt?.ok ?? null,
      attemptError: attempt?.error ?? null,
      attemptQueriedAt: attempt?.queriedAt ?? null,
    };
  });
  const displayed = projected.slice(0, usageCacheSummaryRowLimit);
  const cachedAt = (Array.isArray(value.cachedAt) ? value.cachedAt : []).filter((item) => typeof item === "string");
  const successfulAt = (Array.isArray(value.lastSuccessfulAt) ? value.lastSuccessfulAt : []).filter((item) => typeof item === "string");
  return {
    ok: value.ok,
    source: "usage-cache",
    cacheOnly: true,
    cachedAt: cachedAt.slice(0, 10),
    lastSuccessfulAt: successfulAt.slice(0, 10),
    accountCount: rows.length,
    succeededCount: rows.filter((row) => row.ok === true).length,
    failedCount: rows.filter((row) => row.ok !== true).length,
    schedulableCount: rows.filter((row) => row.schedulable === true).length,
    providerCoverage: (["opencode-go", "command-code"] as const).map((provider) => quotaCoverage(rows, provider)).filter((item) => item !== null),
    accounts: displayed,
    omittedAccountCount: Math.max(0, projected.length - displayed.length),
    disclosure: "摘要只读缓存；完整原始结果使用 --json 且不要追加 --summary。未知窗口保持 null，不填零。",
  };
}

export function summarizeLifecycleResponse(value: Record<string, unknown>): Record<string, unknown> {
  const job = record(value.job);
  if (!job) return value;
  const result = record(job.result);
  const summary = record(result?.summary);
  const settlement = record(job.settlement);
  const accounting = record(settlement?.accounting);
  const entry = record(accounting?.entry);
  const logs = Array.isArray(job.logs) ? job.logs.map(record).filter((row): row is Record<string, unknown> => row !== null) : [];
  return {
    target: value.target,
    transport: value.transport,
    ok: value.ok,
    planId: job.id,
    state: job.state,
    day: record(job.settings)?.day,
    selectionMode: record(job.settings)?.selectionMode,
    scope: record(job.settings)?.scope,
    unitCostCny: record(job.settings)?.unitCostCny,
    candidateCount: Array.isArray(job.candidates) ? job.candidates.length : 0,
    excludedRateLimited: summary?.excludedRateLimited ?? null,
    error: job.error ?? null,
    settlement: entry ? {
      accountCount: entry.accountCount,
      grossAcquisitionCostCny: entry.grossAcquisitionCostCny,
      apiAmountUsd: entry.apiAmountUsd,
      grossCnyPerApiUsd: entry.grossCnyPerApiUsd,
      remainingAccountCount: Array.isArray(settlement?.remainingAccountIds) ? settlement.remainingAccountIds.length : null,
    } : null,
    latestLog: logs.at(-1) ?? null,
    next: job.state === "queued" || job.state === "running"
      ? `accounts lifecycle retire status --id ${String(job.id)} --over-api`
      : job.state === "succeeded"
        ? `accounts lifecycle retire confirm --id ${String(job.id)} --confirm --over-api`
        : null,
    disclosure: "add --json for full candidates and logs",
  };
}

function appCommand(parsed: Parsed, config: ReturnType<typeof loadConfig>): AppCommand | Record<string, unknown> {
  const [group, action] = parsed.command;
  if (group === "backend" && action === "check") return { kind: "backend.check" };
  if (group === "scores" && action === "get") return { kind: "scores.get" };
  if (group === "scores" && action === "refresh") return { kind: "scores.refresh" };
  if (group === "scores" && action === "pool-quality-refresh") return { kind: "pool.quality.sample" };
  if (group === "lottery" && action === "status") return { kind: "lottery.status" };
  if (group === "lottery" && action === "draw") return parsed.confirm ? { kind: "lottery.draw" } : { ok: true, mutation: false, action: "lottery-draw", hint: "add --confirm to execute" };
  if (group === "lottery" && action === "reset") {
    const draws = parsed.draws ?? config.lottery.initialDrawCount;
    return parsed.confirm ? { kind: "lottery.reset", draws, includeRecords: parsed.includeRecords } : { ok: true, mutation: false, action: "lottery-reset", draws, includeRecords: parsed.includeRecords, hint: "add --confirm to execute" };
  }
  if (group === "records" && action === "list") return { kind: "records.list", limit: parsed.limit ?? config.records.publicLimit };
  if (group === "records" && action === "delete") {
    if (!parsed.id) throw new Error("records delete requires --id");
    return parsed.confirm ? { kind: "records.delete", id: parsed.id } : { ok: true, mutation: false, action: "record-delete", id: parsed.id, hint: "add --confirm to execute" };
  }
  if (group === "credit" && action === "test") return { kind: "credit.test", execute: parsed.confirm };
  throw new Error(`unknown command: ${parsed.command.join(" ")}`);
}

function isAppCommand(value: AppCommand | Record<string, unknown>): value is AppCommand {
  return typeof value.kind === "string";
}

async function embedded(parsed: Parsed, config: ReturnType<typeof loadConfig>, target: EmbeddedCliTarget): Promise<unknown> {
  if (parsed.command[0] === "priority") throw new Error("priority runtime CRUD requires --over-api <absolute-http(s)-URL>");
  if (
    parsed.command.join(" ") === "scores rank"
    || parsed.command[0] === "errors"
    || parsed.command.join(" ") === "users impact"
    || parsed.command.join(" ") === "users balance-liability"
    || parsed.command.join(" ") === "profit daily-facts"
    || parsed.command.join(" ") === "accounts economics"
    || parsed.command.join(" ") === "accounts import-economics"
    || parsed.command.join(" ") === "accounts oauth-economics"
    || parsed.command.join(" ") === "accounts inspect"
    || (parsed.command[0] === "accounts" && parsed.command[1] === "lifecycle")
    || parsed.command.join(" ") === "payments alipay-revenue"
    || parsed.command[0] === "observability"
    || parsed.command[0] === "reads"
  ) {
    throw new Error("Sub2API production reads require the Native API transport");
  }
  if (parsed.command.join(" ") === "scores refresh"
    || parsed.command.join(" ") === "scores pool-quality-refresh"
    || parsed.command.join(" ") === "workflow status") {
    const temporal = await TemporalGateway.connect(config, { taskQueue: target.temporalTaskQueue });
    try {
      if (parsed.command.join(" ") === "scores refresh") return await temporal.submit({ kind: "scores.refresh" });
      if (parsed.command.join(" ") === "scores pool-quality-refresh") return await temporal.submit({ kind: "pool.quality.sample" });
      if (!parsed.id) throw new Error("workflow status requires --id");
      return await temporal.status(parsed.id);
    } finally {
      await temporal.close();
    }
  }
  const command = appCommand(parsed, config);
  if (!isAppCommand(command)) return command;
  const context = createEmbeddedContext(config, target);
  let temporal: TemporalGateway | null = null;
  try {
    if (usesWorkflow(command)) temporal = await TemporalGateway.connect(config, { taskQueue: target.temporalTaskQueue });
    return await new ApplicationDispatcher({ lottery: context.service, scores: context.monitor }, temporal).dispatch(command);
  } finally {
    if (temporal) await temporal.close();
    context.close();
  }
}

async function remote(parsed: Parsed, config: ReturnType<typeof loadConfig>, target: HttpCliTarget): Promise<unknown> {
  if (parsed.command.join(" ") === "web screenshot") return runWebScreenshot(parsed,config,target);
  if (parsed.command.join(" ") === "web review") return runWebReview(parsed,config,target);
  const client = new AdminHttpClient(config, target);
  if (parsed.command[0] === "observability") {
    if (["report", "consumption-stalls", "costs", "web-performance"].includes(parsed.command[1] ?? "")) {
      assertObservabilityWindowPair(parsed.start, parsed.end);
    }
    if (parsed.command[1] === "web-performance") {
      const report = await client.webPerformance(parsed.start, parsed.end, parsed.profile === "cpu");
      return !parsed.profile && (!parsed.json || parsed.summary) ? webPerformanceSummary(report) : report;
    }
    if (parsed.command[1] === "verify") return await verifyObservationWindow(client, config);
    if (parsed.command[1] === "followup") {
      if (parsed.start || parsed.end) throw new Error("followup 仅使用 --id 的报告窗口");
      if(parsed.only && parsed.summary) throw new Error("--only 已限定来源，无需 --summary");
      const scopes=(parsed.scope??"").split(",").map(s=>s.trim()).filter(Boolean);
      const result=await followup(client,config,parsed.id??"",scopes,summarizeUsageCache,{
        only:parsed.only,resume:parsed.resume,summary:parsed.summary,
        workflowId:parsed.workflowId,
      });
      return parsed.summary ? summarizeFollowup(result) : result;
    }
    if (parsed.command[1] === "patrol") {
      if (parsed.id) throw new Error("已有报告请用 observability get --id");
      const scopes = [...new Set((parsed.scope ?? "").split(",").map(s=>s.trim()).filter(Boolean))];
      return collectPatrol(client, scopes, parsed.start, parsed.end);
    }
    if (parsed.command[1] === "report") return compactObservation(await client.observationReport(parsed.start,parsed.end),parsed.includeRecords);
    if (parsed.command[1] === "consumption-stalls") return await client.observationConsumptionStalls(parsed.start,parsed.end);
    if (parsed.command[1] === "costs") return compactObservation(await client.observationCosts(parsed.start,parsed.end),parsed.includeRecords);
    if (parsed.command[1] === "probe-costs") {
      const days = parsed.days ?? 7;
      if (days < 1 || days > 90) throw new Error("observability probe-costs --days must be from 1 to 90");
      return await client.observationProbeCosts(days,parsed.end);
    }
    if (parsed.command[1] === "get" && parsed.id) return compactObservation(await client.observationGet(parsed.id),parsed.includeRecords);
    if (parsed.command[1] === "check") return await checkObservability(client,parsed.rounds ?? 3);
    throw new Error("observability requires patrol, followup, report, web-performance, consumption-stalls, costs, probe-costs, get --id, check, verify or configure --file");
  }
  const [group, action] = parsed.command;
  if (group === "bugteam" && action === "cost-monitor") {
    const phase = parsed.command[2];
    if (phase === "get") {
      const summary = await client.bugTeamCostSummary();
      if (parsed.includeRecords) return summary;
      return {
        ...summary,
        historyCount: Array.isArray(summary.history) ? summary.history.length : 0,
        history: undefined,
      };
    }
    if (phase === "sample") return await client.bugTeamCostSample();
    throw new Error("bugteam cost-monitor requires get or sample");
  }
  if (group === "bugteam" && action === "purchase-import") {
    const phase = parsed.command[2];
    if (phase === "options") return await client.bugTeamPurchaseOptions();
    if (phase === "status") {
      if (!parsed.id) throw new Error("bugteam purchase-import status requires --id");
      return await client.bugTeamPurchaseImportStatus(parsed.id);
    }
    if (phase === "create") {
      if (parsed.quantity === null || parsed.quantity < 1) throw new Error("bugteam purchase-import create requires positive --quantity");
      const defaults = config.operations.accountImportDefaults;
      const input = {
        quantity: parsed.quantity,
        priority: parsed.priority ?? defaults.priority,
        capacity: parsed.capacity ?? 16,
        rateMultiplier: parsed.rateMultiplier ?? defaults.rateMultiplier,
        groupIds: (parsed.groups ?? defaults.groupIds.join(",")).split(",").map(Number),
        sourceProxyId: parsed.proxyId ?? defaults.sourceProxyId,
        perAccountProxy: false,
      };
      if (!parsed.confirm) return {
        ok: true,
        mutation: false,
        action: "bugteam-purchase-import",
        input,
        hint: "add --confirm to execute",
      };
      return await client.bugTeamPurchaseImport(input);
    }
    throw new Error("bugteam purchase-import requires options, create, or status");
  }
  if (group === "upstreams" && action === "list") return await client.upstreams(parsed.page ?? 1, parsed.search);
  if (group === "upstreams" && action === "capacity") {
    if (!parsed.scope) throw new Error("upstreams capacity requires --scope <configured-scope>");
    const scope = config.operations.upstreamSchedulingV2?.scopes[parsed.scope];
    if (!scope || scope.enabled !== true) throw new Error(`scheduling scope ${parsed.scope} is not enabled`);
    if (scope.accountCapacity === undefined) {
      throw new Error(`operations.upstreamSchedulingV2.scopes.${parsed.scope}.accountCapacity is required`);
    }
    if (parsed.capacity !== null && parsed.capacity !== scope.accountCapacity) {
      throw new Error(`--capacity must match owning YAML value ${scope.accountCapacity}`);
    }
    if (!parsed.confirm) return {
      ok: true,
      mutation: false,
      action: "upstream-scope-capacity",
      scope: parsed.scope,
      platform: scope.platform,
      groupIds: scope.eligibleGroupIds,
      capacity: scope.accountCapacity,
      hint: "add --confirm to update every account in this scope and verify readback",
    };
    return await client.upstreamScopeCapacity(parsed.scope, scope.accountCapacity);
  }
  if (group === "upstreams" && action === "usage") {
    const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
    return await client.upstreamUsage(accountIds, `upstream-usage-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "models" && parsed.command[2] === "sync") {
    if (!parsed.accounts) throw new Error("upstreams models sync requires --accounts");
    const accountIds = parseAccountIdSelector(parsed.accounts);
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-models-sync", accountIds, hint: "add --confirm to execute" };
    const result = await client.upstreamModelsSync(accountIds);
    if (result.ok === false) process.exitCode = 1;
    return result;
  }
  if (group === "upstreams" && action === "model-alias") {
    if (!parsed.id || !parsed.model || !parsed.upstreamModel) throw new Error("upstreams model-alias requires --id, --model, and --upstream-model");
    const accountId = Number(parsed.id);
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("upstreams model-alias requires a positive --id");
    const input = { accountId, model: parsed.model, target: parsed.upstreamModel };
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-model-alias", ...input, hint: "add --confirm to execute" };
    return await client.upstreamModelAlias(input);
  }
  if (group === "upstreams" && action === "usage-cache") {
    if (parsed.command[2] === "restore") {
      const accountId = Number(parsed.id);
      if (!Number.isSafeInteger(accountId) || accountId <= 0 || !parsed.baseUrl || parsed.remainingUsd === null) {
        throw new Error("upstreams usage-cache restore requires --id, --base-url, and --remaining-usd");
      }
      return await client.upstreamUsageCacheRestore({
        accountId, baseUrl: parsed.baseUrl, remainingUsd: parsed.remainingUsd, confirm: parsed.confirm,
        observedAt: parsed.since,
      });
    }
    const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
    return await client.upstreamUsageCacheRead(accountIds);
  }
  if (group === "upstreams" && action === "quota-monitor") {
    if (parsed.command[2] === "flow") return await client.walletFlow(parsed.days ?? 7, parsed.includeRecords);
    if (parsed.command[2] === "snapshot") return await client.quotaMonitorSnapshot();
    if (parsed.command[2] === "sample") {
      if (!parsed.confirm) return {
        ok: true,
        mutation: false,
        action: "upstream-quota-sample",
        hint: "add --confirm to submit and track one quota-monitor sample",
      };
      const timeoutMs = (config.operations.upstreamManagement.quotaSampleTimeoutSeconds + 60) * 1000;
      let lastProgressAt = 0;
      return await sampleQuotaMonitor(client, {
        baseUrl:target.baseUrl,
        timeoutMs,
        onProgress: (event) => {
          const elapsedMs = Number(event.elapsedMs ?? 0);
          if (elapsedMs === 0 || elapsedMs - lastProgressAt >= 10000) {
            lastProgressAt = elapsedMs;
            process.stderr.write(`quota sample ${String(event.workflowId)} state=${String(event.state)} elapsed=${Math.floor(elapsedMs / 1000)}s\n`);
          }
        },
      });
    }
    if (parsed.command[2] === "measure") return await measureQuotaMonitor(client, parsed.mode ?? "snapshot", parsed.rounds ?? 1);
    throw new Error("upstreams quota-monitor requires flow, snapshot, sample, or measure");
  }
  if (group === "upstreams" && action === "quota-summary") return await client.upstreamQuotaSummary();
  if (group === "upstreams" && action === "recharge-candidates") return await client.upstreamRechargeCandidates();
  if (group === "upstreams" && action === "benchmark") {
    if (!parsed.id) return await client.upstreamBenchmarks();
    const id = Number(parsed.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("upstreams benchmark requires a positive --id");
    const model = parsed.model ?? config.operations.upstreamBenchmark.model;
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-benchmark", accountId: id, model, provider: config.operations.upstreamBenchmark.provider, hint: "add --confirm to execute" };
    return await client.upstreamBenchmark(id, model);
  }
  if (group === "upstreams" && action === "benchmark-status") {
    if (!parsed.id) throw new Error("upstreams benchmark-status requires --id");
    return await client.upstreamBenchmarkDetail(parsed.id);
  }
  if (group === "upstreams" && action === "benchmark-history") {
    const id = Number(parsed.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("upstreams benchmark-history requires a positive --id");
    return await client.upstreamBenchmarkHistory(id, parsed.limit ?? 20);
  }
  if (group === "upstreams" && action === "template") {
    const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
    if (parsed.check) {
      if (parsed.confirm) throw new Error("upstreams template --check cannot be combined with --confirm");
      return await client.upstreamTemplateCheck(accountIds);
    }
    if (!parsed.confirm) return {
      ok: true,
      mutation: false,
      action: "upstream-template",
      accountIds,
      scope: accountIds.length ? "selected" : "all-api-key",
      hint: "add --confirm to execute; pass only one platform's account IDs so other platforms stay unchanged",
    };
    return await client.upstreamTemplate(accountIds, `upstream-template-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "initialize") {
    const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
    if (!accountIds.length) throw new Error("upstreams initialize requires --accounts");
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-initialize", accountIds,
      plan: { failoverTemplate: "same-platform", probeIsolation: true, manualProbe: true, codexResponsesMode: "force_responses" },
      hint: "add --confirm to execute" };
    return await client.upstreamInitialize(accountIds, `upstream-initialize-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "isolation") {
    if (!parsed.accounts) throw new Error("upstreams isolation requires --accounts");
    const accountIds = parseAccountIdSelector(parsed.accounts);
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-isolation", accountIds, hint: "add --confirm to execute" };
    return await client.upstreamIsolation(accountIds, `upstream-isolation-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "status") {
    if (!parsed.id) throw new Error("upstreams status requires --id");
    return upstreamStatus(await client.upstreamJob(parsed.id));
  }
  if (group === "upstreams" && action === "recharge-status") {
    if (!parsed.id) throw new Error("upstreams recharge-status requires --id");
    return await verifyRechargeWorkflow(client, { workflowId: parsed.id });
  }
  if (group === "upstreams" && action === "create") {
    return await upstreamCreate(client, config, parsed, readSecretLine);
  }
  if (group === "upstreams" && action === "group-sync") {
    return syncGroups(client, parsed, {
      url:target.baseUrl, prefix:config.sub2api.idleProbe.isolation.groupNamePrefix, timeoutMs:config.monitor.cli.timeoutMs,
      progress:line => process.stderr.write(line+"\n"),
    });
  }
  if (group === "upstreams" && action === "update") {
    const id = Number(parsed.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("upstreams update requires a positive --id");
    if (parsed.baseUrl === null && parsed.suffix === null && parsed.rate === null && parsed.groups === null && !parsed.templateOnly) throw new Error("upstreams update requires --base-url, --suffix, --rate, --groups, or --template-only");
    const input = {
      ...(parsed.baseUrl === null ? {} : { baseUrl: parsed.baseUrl }),
      ...(parsed.suffix === null ? {} : { suffix: parsed.suffix }),
      ...(parsed.rate === null ? {} : { rateCnyPerApiUsd: parsed.rate }),
      ...(parsed.groups === null ? {} : { groupIds: parsed.groups.split(",").map(Number) }),
    };
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-update", accountId: id, plan: input, hint: "add --confirm to execute" };
    return await client.upstreamUpdate(id, input, `upstream-update-${id}-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "recharge") {
    if (parsed.rechargeCny === null || !parsed.baseUrl) {
      throw new Error("upstreams recharge requires --base-url and --recharge-cny");
    }
    if (parsed.id) throw new Error("upstreams recharge accepts --base-url, not --id");
    const walletSnapshot = await readRechargeWalletSnapshot(client, parsed.baseUrl);
    const walletAccountIds = walletSnapshot.accountIds;
    if (walletAccountIds.length === 0) throw new Error(`upstreams recharge found no API-key accounts for wallet ${walletSnapshot.baseUrl}`);
    const accountId = walletAccountIds[0]!;
    const operationId = validateRechargeIdempotencyKey(
      parsed.idempotencyKey ?? `upstream-recharge-${accountId}-${crypto.randomUUID()}`,
    );
    if (!parsed.confirm) return {
      ok: true, mutation: false, action: "upstream-recharge", accountId,
      wallet: {
        baseUrl: walletSnapshot.baseUrl,
        accountIds: walletAccountIds.slice(0, 100),
        accountCount: walletAccountIds.length,
        accountIdsTruncated: walletAccountIds.length > 100,
        advertisedPages: walletSnapshot.advertisedPages,
        pagesRead: walletSnapshot.pagesRead,
      },
      idempotencyKey: operationId,
      plan: { amountCny: parsed.rechargeCny },
      hint: "add --confirm to execute; timeout retry must reuse this --idempotency-key",
    };
    let submitted: Record<string, unknown>;
    try {
      submitted = await client.upstreamRecharge(accountId, parsed.rechargeCny, operationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}; recharge submission outcome may be unknown; reuse --idempotency-key ${operationId} for any retry, never generate a new key`);
    }
    const workflowId = typeof submitted.workflowId === "string" && submitted.workflowId.trim() ? submitted.workflowId : null;
    let verification: Record<string, unknown>;
    if (!workflowId) {
      verification = {
        ok: false,
        verificationStatus: "unavailable",
        reason: "recharge submission response did not include workflowId",
      };
    } else {
      try {
        verification = await verifyRechargeWorkflow(client, {
          workflowId,
          expected: {
            baseUrl: walletSnapshot.baseUrl,
            amountCny: parsed.rechargeCny,
            operationId,
            anchorAccountId: accountId,
            walletAccountIds,
          },
        });
      } catch (error) {
        verification = {
          ok: false,
          verificationStatus: "unavailable",
          reason: "initial read-only recharge verification failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const verificationStatus = String(verification.verificationStatus ?? "unavailable");
    return {
      ...submitted,
      action: "upstream-recharge",
      accountId,
      wallet: { baseUrl: walletSnapshot.baseUrl, accountIds: walletAccountIds.slice(0, 100), accountCount: walletAccountIds.length, accountIdsTruncated: walletAccountIds.length > 100 },
      idempotencyKey: operationId,
      verification,
      warning: verificationStatus === "verified"
        ? null
        : "充值已提交；初始核验尚未达到 verified，不要用新幂等键重复充值，请按 next 查询原 workflow。",
      next: workflowId ? `upstreams recharge-status --id ${workflowId} --over-api` : null,
    };
  }
  if (group === "upstreams" && action === "recover") {
    if (!parsed.accounts) throw new Error("upstreams recover requires --accounts");
    const accountIds = parseAccountIdSelector(parsed.accounts);
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-recover", accountIds, hint: "add --confirm to execute" };
    return await client.upstreamRecover(accountIds, `upstream-recover-${crypto.randomUUID()}`);
  }
  if (group === "upstreams" && action === "pause") {
    if (!parsed.accounts) throw new Error("upstreams pause requires --accounts");
    const accountIds = parseAccountIdSelector(parsed.accounts);
    if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-pause", accountIds, hint: "add --confirm to set schedulable=false without deleting the accounts" };
    return await client.upstreamPause(accountIds, `upstream-pause-${crypto.randomUUID()}`);
  }
  if (group === "payments" && action === "alipay-revenue") {
    return await client.alipayRevenue({ day: parsed.day, period: parsed.period });
  }
  if (group === "cash" && action === "add") {
    if (!parsed.day || !/^\d{4}-\d{2}-\d{2}$/u.test(parsed.day)
      || (parsed.direction !== "income" && parsed.direction !== "expense")
      || !parsed.category?.trim() || parsed.amountCny === null || !parsed.description?.trim()) {
      throw new Error("cash add requires --day, --direction income|expense, --category, --amount-cny, and --description");
    }
    if (!parsed.confirm) return {
      ok: true, mutation: false, action: "cash-add",
      plan: { occurredOn: parsed.day, direction: parsed.direction, category: parsed.category, amountCny: parsed.amountCny, description: parsed.description },
      hint: "add --confirm to execute",
    };
    return await client.addCash({
      occurredOn: parsed.day,
      direction: parsed.direction,
      category: parsed.category.trim(),
      amountCny: parsed.amountCny,
      description: parsed.description.trim(),
    });
  }
  if (group === "cash" && action === "ledger") {
    return await client.ledger(parsed.period ?? undefined, parsed.page ?? 1);
  }
  if (group === "users" && action === "balance-liability") {
    return await client.userBalanceLiability();
  }
  if (group === "profit" && action === "daily-facts") {
    if (!parsed.day) throw new Error("profit daily-facts requires --day");
    return await client.dailyProfitFacts(parsed.day);
  }
  if (group === "profit" && action === "daily") {
    const day = parsed.day ?? new Date().toLocaleDateString("sv-SE", { timeZone: config.monitor.timezone });
    return await client.dailyProfit(day);
  }
  if (group === "accounts" && action === "economics") {
    if (!parsed.accounts) throw new Error("accounts economics requires --accounts");
    if (parsed.costCny === null) throw new Error("accounts economics requires --cost-cny");
    return await client.accountBatchEconomics({
      accountIds: parseAccountIdSelector(parsed.accounts),
      costCny: parsed.costCny,
      day: parsed.day,
      start: parsed.start,
      end: parsed.end,
    });
  }
  if (group === "accounts" && action === "import-economics") {
    if (!parsed.day) throw new Error("accounts import-economics requires --day");
    let externalCosts: unknown = [];
    if (parsed.externalCostsJson !== null) {
      try { externalCosts = JSON.parse(parsed.externalCostsJson); }
      catch { throw new Error("--external-costs-json must be valid JSON"); }
    }
    return await client.accountImportEconomics({ day: parsed.day, externalCosts });
  }
  if (group === "accounts" && action === "oauth-economics") {
    const profile = parsed.profile ?? "codex";
    if (profile !== "codex" && profile !== "grok") throw new Error("--profile must be codex or grok");
    return await client.oauthPoolEconomics(profile);
  }
  if (group === "accounts" && action === "oauth-runtime") {
    const profile = parsed.profile ?? "codex";
    if (profile !== "codex" && profile !== "grok") throw new Error("--profile must be codex or grok");
    return await client.oauthRuntimeSummary(profile);
  }
  if (group === "accounts" && action === "oauth-runtime-sample") {
    return await client.workflowSubmit({ kind: "oauth.runtime.sample" });
  }
  if (group === "accounts" && action === "idle-probe") {
    const verb = parsed.command[2];
    const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
    if (verb === "review") return readProbeReview(client,parsed,config.operations.upstreamSchedulingV2?.scopes.codex);
    if (verb === 'verify') return verifyIdleProbes(client, config, parsed.scope, parsed.since);
    if (verb === "plan") return await client.idleProbePlan(accountIds, parsed.scope);
    if (verb === "history") return await client.idleProbeHistory(parsed.page ?? 1, parsed.scope);
    if (verb === "coverage") return await client.idleProbeCoverage(parsed.windowMinutes ?? 20, parsed.scope);
    if (verb === "reconcile") {
      if (!parsed.confirm) return {
        ok: true,
        mutation: false,
        action: "account-idle-probe-reconcile",
        accountIds,
        scope: parsed.scope ?? null,
        hint: "add --confirm to execute",
      };
      return await client.idleProbeReconcile(accountIds, parsed.scope);
    }
    if (verb === "run") {
      const rounds = parsed.rounds ?? 1;
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error("--rounds must be an integer from 1 to 10");
      if (!parsed.confirm) return {
        ok: true,
        mutation: false,
        action: "account-idle-probe",
        accountIds,
        rounds,
        scope: parsed.scope ?? null,
        hint: "add --confirm to execute",
      };
      return await client.idleProbeRun(accountIds, rounds, parsed.scope);
    }
    throw new Error("accounts idle-probe requires plan, history, review, verify, coverage, reconcile, or run");
  }
  if (group === "accounts" && action === "delete") {
    if (!parsed.accounts) throw new Error("accounts delete requires --accounts");
    return await client.deleteAccounts(parseAccountIdSelector(parsed.accounts), parsed.confirm);
  }
  if (group === "accounts" && action === "import") {
    if (!parsed.file) throw new Error("accounts import requires --file");
    if (parsed.unitCostCny === null) throw new Error("accounts import requires --unit-cost-cny in CNY");
    const defaults = config.operations.accountImportDefaults;
    const inferredPlanType = parsed.unitCostCny < defaults.freeCostThresholdCny ? "free"
      : parsed.unitCostCny > defaults.plusCostThresholdCny ? "plus" : "k12";
    const planType = parsed.planType ?? inferredPlanType;
    if (planType !== "k12" && planType !== "plus" && planType !== "team" && planType !== "free") {
      throw new Error("--plan-type must be k12, plus, team, or free");
    }
    const groupIds = (parsed.groups ?? defaults.groupIds.join(",")).split(",").map(Number);
    const zip = parsed.file.toLowerCase().endsWith(".zip");
    return await client.accountImport({ content: readFileSync(parsed.file, zip ? "base64" : "utf8"), inputFormat: zip ? "zip" : "json",
      priority: parsed.priority ?? defaults.priority,
      capacity: parsed.capacity ?? defaults.capacity,
      rateMultiplier: parsed.rateMultiplier ?? defaults.rateMultiplier,
      groupIds, sourceProxyId: parsed.proxyId ?? defaults.sourceProxyId,
      unitCostCny: parsed.unitCostCny, planType, confirm: parsed.confirm });
  }
  if (group === "accounts" && action === "lifecycle") {
    const verb = parsed.command[2];
    if (verb === "detect") {
      if (!parsed.day) throw new Error("accounts lifecycle detect requires --day");
      if (parsed.planType !== "k12" && parsed.planType !== "plus") throw new Error("--plan-type must be k12 or plus");
      return await client.accountLifecycleDetect({ day: parsed.day, planType: parsed.planType, model: parsed.model, confirm: parsed.confirm });
    }
    if (verb === "retire") {
      const phase = parsed.command[3];
      if (phase === "plan") {
        if (parsed.confirm) throw new Error("retire plan does not accept --confirm; create the plan first");
        const scope = parsed.scope ?? "pool";
        if (scope !== "pool" && scope !== "day") throw new Error("--scope must be pool or day");
        const planType = parsed.planType ?? "all";
        if (planType !== "k12" && planType !== "plus" && planType !== "team" && planType !== "free" && planType !== "all") {
          throw new Error("--plan-type must be k12, plus, team, free, or all");
        }
        const day = parsed.day ?? new Date().toLocaleDateString("sv-SE", { timeZone: config.monitor.timezone });
        const selectionMode = retirementSelectionMode(parsed.selection, scope, planType);
        if (parsed.unitCostCny !== null && (scope !== "pool" || planType === "all")) {
          throw new Error("--unit-cost-cny requires --scope pool and one explicit --plan-type");
        }
        return await client.accountLifecycleDetect({ day, planType, scope, unitCostCny: parsed.unitCostCny ?? undefined,
          selectionMode, confirm: false });
      }
      if (!parsed.id) throw new Error(`accounts lifecycle retire ${phase ?? ""} requires --id`);
      if (phase === "status") return await client.accountLifecycleStatus(parsed.id);
      if (phase === "confirm") {
        if (!parsed.confirm) return { ok: true, mutation: false, planId: parsed.id,
          hint: `review with accounts lifecycle retire status --id ${parsed.id}, then add --confirm` };
        const status = await client.accountLifecycleStatus(parsed.id);
        const job = record(status.job);
        const settings = record(job?.settings);
        if (!job || (settings?.selectionMode !== "database-error" && settings?.selectionMode !== "database-dead" && settings?.selectionMode !== "database-all")) throw new Error("retire confirm requires a database retirement plan");
        const settlement = record(job.settlement);
        const remaining = Array.isArray(settlement?.remainingAccountIds) ? settlement.remainingAccountIds.length : 0;
        if (job.state !== "succeeded" && !(job.state === "failed" && remaining > 0)) {
          throw new Error(`retirement plan must be succeeded or have resumable remaining accounts; current state is ${String(job.state)}`);
        }
        return await client.accountLifecycleSettle(parsed.id);
      }
      throw new Error("accounts lifecycle retire requires plan, status, or confirm");
    }
    if (!parsed.id) throw new Error(`accounts lifecycle ${verb ?? ""} requires --id`);
    if (verb === "status") return await client.accountLifecycleStatus(parsed.id);
    throw new Error("accounts lifecycle requires detect, status, or retire plan|status|confirm");
  }
  if (group === "accounts" && action === "status") {
    if (!parsed.id) throw new Error("accounts status requires --id");
    return await client.accountImportStatus(parsed.id);
  }
  if (group === "gateway" && action === "service-policy") return await client.gatewayServicePolicy(parsed.confirm);
  if (group === "gateway" && action === "verify-retirement") {
    if (!parsed.accountId || !parsed.model) throw new Error("gateway verify-retirement requires --account-id and --model");
    return verifyRetirement(config,parsed.accountId,parsed.model,await client.gatewayServicePolicy(false));
  }
  if (group === "accounts" && action === "inspect") {
    if (!parsed.accounts) throw new Error("accounts inspect requires --accounts");
    return await client.inspectAccounts(parseAccountIdSelector(parsed.accounts));
  }
  if (group === "accounts" && action === "models" && parsed.command[2] === "disable-luna") {
    if (!parsed.accounts) throw new Error("accounts models disable-luna requires --accounts");
    return await client.disableLunaForAccounts(parseAccountIdSelector(parsed.accounts), parsed.confirm);
  }
  if (group === "priority" && action === "history") {
    assertPriorityHistoryScope(parsed.scope);
    if (parsed.account === null) return await client.priorityHistory();
    if (!/^[1-9]\d*$/u.test(parsed.account)) throw new Error("--account must be a positive integer account id");
    return await client.priorityHistory(Number(parsed.account));
  }
  if (group === "backend" && action === "check") return await client.backendCheck();
  if (group === "upstream-scheduling-v2") {
    if (action === "review") return reviewScheduling(client, config, parsed.scope, parsed.since,
      parsed.rounds ?? 2, parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [], parsed.summary);
    if (action === "verify") return verifyScheduling(client, parsed.scope, parsed.since, parsed.rounds ?? 2);
    if (action === "scopes") return await client.upstreamSchedulingV2Scopes();
    if (action === "snapshot") {
      let snapshot: Row;
      if (parsed.refresh || parsed.cacheOnly) {
        snapshot = await client.upstreamSchedulingV2Snapshot(parsed.scope, parsed.refresh && !parsed.cacheOnly);
      } else {
        snapshot = await readSnapshotAwaitingBackgroundRefresh({
          read: () => client.upstreamSchedulingV2Snapshot(parsed.scope, false),
        });
      }
      return parsed.summary ? summarizeUpstreamSchedulingSnapshot(snapshot) : snapshot;
    }
    if (action === "plan") return await client.upstreamSchedulingV2Plan(parsed.scope);
    if (action === "priority-run") {
      const scope = parsed.scope;
      if (!scope) throw new Error("upstream-scheduling-v2 priority-run requires --scope <configured-scope>");
      if (!config.operations.upstreamSchedulingV2?.scopes[scope]?.enabled) {
        throw new Error(`upstream-scheduling-v2 priority-run scope is not configured: ${scope}`);
      }
      const recentCallLimit = config.operations.upstreamSchedulingV2?.automation.recentCallLimit
        ?? config.monitor.recentCallLimit;
      if (!parsed.confirm) {
        return {
          ok: true,
          mutation: false,
          action: "upstream-scheduling-v2-priority-run",
          scope,
          recentCallLimit,
          hint: "add --confirm to execute",
        };
      }
      return await client.upstreamSchedulingV2PriorityRun(
        `manual:v2-priority:${scope}:${randomUUID()}`,
        scope,
        recentCallLimit,
      );
    }
    if (action === "model-sync") {
      const subcommand = parsed.command[2] ?? "plan";
      const accountIds = parsed.accounts ? parseAccountIdSelector(parsed.accounts) : [];
      if (subcommand === "plan") return await client.upstreamSchedulingV2ModelSyncPlan(parsed.scope, accountIds);
      if (subcommand === "history") return await client.upstreamSchedulingV2ModelSyncHistory(parsed.scope, parsed.page ?? 1);
      if (subcommand === "run") {
        if (!parsed.confirm) return { ok: true, mutation: false, action: "upstream-scheduling-v2-model-sync", scope: parsed.scope ?? "codex", accountIds, hint: "add --confirm to execute" };
        return await client.upstreamSchedulingV2ModelSyncRun(parsed.scope, accountIds);
      }
    }
    throw new Error("upstream-scheduling-v2 requires scopes, review, verify, snapshot, priority-run, plan, or model-sync plan|run|history");
  }
  if (group === "scores" && action === "get") return await client.scores();
  if (group === "scores" && action === "pool-quality") {
    return await client.poolQuality(poolQualityScope(parsed.platform, parsed.scope));
  }
  if (group === "scores" && action === "pool-quality-refresh") {
    if (!parsed.wait) return await client.workflowSubmit({ kind: "pool.quality.sample" });
    const scope = poolQualityScope(parsed.platform, parsed.scope);
    return samplePoolQuality(client, scope, {
      timeoutMs:config.monitor.cli.timeoutMs,
      onProgress: event => process.stderr.write(`pool-quality ${event.workflowId} ${event.state} ${event.elapsedMs}ms\n`),
    }, target.baseUrl);
  }
  if (group === "scores" && action === "refresh") return await client.workflowSubmit({ kind: "scores.refresh" });
  if (group === "scores" && action === "rank") {
    return await client.rankScores(parsed.calls ?? config.monitor.recentCallLimit, parsed.account, parsed.group);
  }
  if (group === "reads" && action === "status") return await client.readStatus();
  if (group === "reads" && action === "runtime") {
    const runtimeQuery = assertSchedulingRuntimeQuery(parsed.group, parsed.platform);
    return await client.schedulingRuntime(runtimeQuery.group, runtimeQuery.platform);
  }
  if (group === "reads" && action === "query") {
    if (!parsed.file) throw new Error("reads query requires --file <broker-read-request.json>");
    const request = JSON.parse(readFileSync(parsed.file, "utf8"));
    const result = await client.sub2ApiRead(request);
    return { ok: true, mode: "sub2api-read-broker", ...result, valuesPrinted: false };
  }
  if (group === "errors" && action === "aggregate") {
    assertErrorsQueryBounds(parsed.limit ?? undefined, parsed.top ?? undefined);
    assertObservationWindow(parsed.start, parsed.end);
    return await client.errorAggregate(
      parsed.limit ?? config.monitor.errorAggregateLimit,
      parsed.top ?? config.monitor.errorAggregateTop,
      parsed.account,
      parsed.group,
      parsed.model,
      parsed.start,
      parsed.end,
    );
  }
  if (group === "errors" && action === "diagnose") {
    assertErrorsQueryBounds(parsed.requestId ? undefined : parsed.limit ?? undefined, parsed.top ?? undefined);
    assertObservationWindow(parsed.start, parsed.end);
    return await client.errorDiagnose(
      parsed.requestId ? 1 : (parsed.limit ?? config.monitor.errorAggregateLimit),
      parsed.top ?? config.monitor.errorAggregateTop,
      parsed.account,
      parsed.group,
      parsed.model,
      parsed.requestId ? [parsed.requestId] : null,
      parsed.start,
      parsed.end,
    );
  }
  if (group === "errors" && action === "cooldowns") {
    const until = parsed.until ?? parsed.end ?? new Date().toISOString();
    const since = parsed.since ?? parsed.start ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    return await client.cooldownDiagnosis(parsed.limit ?? 1000, since, until, parsed.account, parsed.model);
  }
  if (group === "errors" && action === "inspect") {
    if (!parsed.requestId) throw new Error("errors inspect requires --request-id");
    assertErrorsQueryBounds(undefined, parsed.top ?? undefined);
    const [diagnosis, detail] = await Promise.all([
      client.errorDiagnose(1, parsed.top ?? config.monitor.errorAggregateTop, null, null, null, [parsed.requestId], null, null),
      client.errorRequest(parsed.requestId),
    ]);
    return {
      ok: true,
      mode: "error-inspect",
      requestId: parsed.requestId,
      queryPlan: { parallel: true, operations: ["errors.diagnose", "errors.get"] },
      diagnosis,
      detail,
      valuesPrinted: false,
    };
  }
  if (group === "errors" && action === "commit-stage") {
    if (!parsed.requestId) throw new Error("errors commit-stage requires --request-id");
    const result = await client.sub2ApiRead<Record<string, unknown>>({
      key: `errors:commit-stage:${parsed.requestId}`,
      kind: "errors.commit-stage",
      sql: "SELECT id, created_at, account_id, message, extra FROM ops_system_logs WHERE request_id = $1 ORDER BY created_at, id",
      parameters: [parsed.requestId],
      priority: "manual",
      cacheMode: "bypass-cache",
    });
    return summarizeErrorCommitStage(parsed.requestId, result.rows);
  }
  if (group === "errors" && action === "list") {
    assertObservationWindow(parsed.start, parsed.end);
    return await client.errorList(
      parsed.limit ?? config.monitor.errorAggregateLimit,
      parsed.start ?? null,
      parsed.end ?? null,
    );
  }
  if (group === "errors" && action === "external-cutoff-match") {
    return await client.externalCutoffMatches(parsed.limit ?? config.monitor.errorAggregateLimit);
  }
  if (group === "errors" && action === "get") {
    if (!parsed.requestId) throw new Error("errors get requires --request-id");
    return await client.errorRequest(parsed.requestId);
  }
  if (group === "users" && action === "impact") {
    if (!parsed.start || !parsed.end) throw new Error("users impact requires --start and --end");
    return await client.userImpact(parsed.start, parsed.end, parsed.affectedOnly);
  }
  if (group === "workflow" && action === "status") {
    if (!parsed.id) throw new Error("workflow status requires --id");
    return await client.workflowStatus(parsed.id);
  }
  if (group === "lottery" && action === "status") return await client.status();
  if (group === "lottery" && action === "draw") return parsed.confirm ? await client.draw() : { ok: true, mutation: false, action: "lottery-draw", hint: "add --confirm to execute" };
  if (group === "lottery" && action === "reset") {
    const draws = parsed.draws ?? config.lottery.initialDrawCount;
    return parsed.confirm ? await client.reset(draws, parsed.includeRecords) : { ok: true, mutation: false, action: "lottery-reset", draws, includeRecords: parsed.includeRecords, hint: "add --confirm to execute" };
  }
  if (group === "records" && action === "list") return await client.records(parsed.limit ?? config.records.publicLimit);
  if (group === "records" && action === "delete") {
    if (!parsed.id) throw new Error("records delete requires --id");
    return parsed.confirm ? await client.deleteRecord(parsed.id) : { ok: true, mutation: false, action: "record-delete", id: parsed.id, hint: "add --confirm to execute" };
  }
  if (group === "credit" && action === "test") return await client.creditTest(parsed.confirm);
  if (group === "api" && action === "smoke") {
    const [status, scores, ranking, lottery] = await Promise.all([client.serviceStatus(), client.scores(), client.ranking(), client.lottery()]);
    const refreshed = await client.workflowSubmit({ kind: "scores.refresh" });
    return {
      ok: status.ok === true && scores.ok === true && refreshed.ok === true && ranking.ok === true && lottery.ok === true,
      action: "api2business-api-smoke",
      checks: { status: status.ok === true, scores: scores.ok === true, refreshSubmitted: refreshed.ok === true, ranking: ranking.ok === true, lottery: lottery.ok === true },
      workflowId: refreshed.workflowId,
      runId: refreshed.runId,
      state: refreshed.state,
      next: "workflow status --id <workflowId>",
      valuesPrinted: false,
    };
  }
  throw new Error(`unknown command: ${parsed.command.join(" ")}`);
}


function aggregateSmoke(): Record<string, unknown> {
  const account = (groupId: number, groupName: string, successRequests: number, failureRequests: number, ttftP95Ms: number, apiAmountUsd: number) => ({
    accountId: 15, accountName: "lyon9801 0.0", groupId, groupName, status: "active", currentlyAvailable: true, priority: 1,
    successRequests, failureRequests, observedAttempts: successRequests + failureRequests, streamSuccessRequests: successRequests,
    firstTokenSamples: successRequests, ttftP95Ms, usage: { requestCount: successRequests, tokenCount: successRequests * 1000, apiAmountUsd },
  });
  const scored = { ...account(3, "自用", 100, 0, 10_591, 1), score: 72.3, scoreComponents: { weights: { reliability: 48, failover: 10, latency: 37 } } };
  const rows = mergeAccountScores([scored, account(2, "混合池", 50, 1, 13_206, 0.5)]);
  const row = rows[0] ?? {};
  const checks = {
    uniqueAccount: rows.length === 1,
    groupsMerged: Array.isArray(row.groupNames) && row.groupNames.length === 2,
    scorePreserved: row.score === 72.3,
    policyWeightsPreserved: record(row.scoreComponents)?.weights !== undefined
      && record(record(row.scoreComponents)?.weights)?.reliability === 48,
  };
  return { ok: Object.values(checks).every(Boolean), action: "account-score-aggregate-smoke", checks, mutation: false };
}

export async function runCli(args: string[]): Promise<void> {
  const wantsJson = args.includes("--json");
  const wantsHelp = args.includes("--help") || args.includes("-h");
  try {
    const selectedOperationHelp = wantsHelp ? operationHelp(args) : null;
    if (selectedOperationHelp) return emit(selectedOperationHelp, wantsJson);
    if (wantsHelp && args.some((item, index) => item === "priority" && args[index + 1] === "history")) return emit(priorityHistoryHelp(), wantsJson);
    if (wantsHelp && args.some((item, index) => item === "upstreams" && args[index + 1] === "capacity")) {
      return emit({ ok: true, command: "upstreams capacity",
        usage: "bun skills/api2business/scripts/api2business-cli.ts --config <owning-YAML> upstreams capacity --scope <configured-scope> [--capacity <owning-YAML-value>] [--confirm] --over-api <absolute-http(s)-URL> [--json]",
        behavior: "默认预览；--confirm 读取该作用域全部分组成员，批量写入 owning YAML 的 accountCapacity，并逐账号回读。",
        boundary: "该命令只设置每个账号的原生 concurrency，不创建分组级全局并发门，也不修改其他作用域。",
      }, wantsJson);
    }
    if (wantsHelp && args.includes("native")) return emit(nativeHelp(args[args.indexOf("native") + 1]), wantsJson);
    if (wantsHelp && args.some((item, index) => item === "upstreams" && args[index + 1] === "usage")) return emit(upstreamsUsageHelp(), wantsJson);
    if (wantsHelp && args.some((item, index) => item === "upstreams" && args[index + 1] === "usage-cache" && args[index + 2] === "restore")) return emit(historicalBalanceHelp(), wantsJson);
    if (wantsHelp && args.includes("gateway")) return emit({ ok: true,
      commands: ["gateway service-policy [--confirm] --over-api <absolute-http(s)-URL> [--json]"],
      behavior: "默认预览原生准入和订阅退役名单。--confirm 提交异步作业，再用 workflow status 查询终态。--json 展开分组。",
    }, wantsJson);
    if (wantsHelp && args.includes("observability")) return emit(observabilityHelp,wantsJson);
    if (wantsHelp && isRootHelpRequest(args)) return emit(help(), wantsJson);
    if (wantsHelp) {
      const requested = args.filter((item) => item !== "--help" && item !== "-h").join(" ");
      emit({ ok: false, error: "operation_help_not_found", command: requested,
        next: "run the root --help command to choose a supported operation; operation help never falls back to the full command table" }, wantsJson);
      process.exitCode = 1;
      return;
    }
    if (args.length === 0) return emit(help(), wantsJson);
    const defaultConfigPath = existsSync("config/api2business.yaml") ? "config/api2business.yaml" : null;
    const parsed = parseArgs(normalizeCliArgs(args, defaultConfigPath));
    if (parsed.command.join(" ") === "accounts idle-probe history" && parsed.limit !== null)
      throw new Error("accounts idle-probe history 不支持 --limit，请用 --page N 分页");
    if (parsed.cacheOnly && parsed.refresh) throw new Error("--refresh 与 --cache-only 不能同时使用");
    if ((parsed.cacheOnly || parsed.refresh) && !(parsed.command[0] === "upstream-scheduling-v2" && parsed.command[1] === "snapshot")) {
      throw new Error("--refresh/--cache-only 只适用于 upstream-scheduling-v2 snapshot");
    }
    const summaryCommand = parsed.command.join(" ");
    if (parsed.summary && !["accounts idle-probe review","upstream-scheduling-v2 review","upstream-scheduling-v2 snapshot","scores rank","upstreams status","upstreams usage-cache","observability followup","observability web-performance"].includes(summaryCommand)) {
      throw new Error("--summary 只适用于 accounts idle-probe review、upstream-scheduling-v2 review、upstream-scheduling-v2 snapshot、scores rank、upstreams usage-cache、upstreams status、observability followup 或 observability web-performance");
    }
    if (parsed.command.join(" ") === "observability configure") {
      if (!parsed.file) throw new Error("observability configure requires --file");
      return emit(configureObservability(parsed.configPath,parsed.file,parsed.confirm),parsed.json);
    }
    if (summaryCommand === "config subscription-retirements") {
      if (!parsed.file || parsed.overApiUrl) throw new Error("config subscription-retirements requires local --file");
      return emit(configureRetirements(parsed.configPath,parsed.file,parsed.confirm),parsed.json);
    }
    if (summaryCommand === 'config idle-probes') {
      if (!parsed.file || parsed.overApiUrl) throw new Error('config idle-probes requires --file and targets the local owning YAML');
      return emit(configureIdleProbes(parsed.configPath,parsed.file,parsed.confirm),parsed.json);
    }
    const config = loadConfig(parsed.configPath);
    if (parsed.command.join(" ") === "config web-profiles") {
      if (parsed.overApiUrl) throw new Error("config web-profiles targets the local owning YAML");
      return emit(configureWebProfiles(parsed.configPath, parsed.confirm), parsed.json);
    }
    if (parsed.command.join(" ") === "config add-scope") {
      if (!parsed.file || !parsed.scope || parsed.overApiUrl) throw new Error("config add-scope requires --scope and --file and targets the local owning YAML");
      return emit(addSchedulingScope(parsed.configPath, parsed.file, parsed.scope, parsed.confirm), parsed.json);
    }
    if (parsed.command.join(" ") === "config economics") {
      if (!parsed.file || parsed.overApiUrl) throw new Error("config economics requires local --file");
      return emit(configureEconomics(parsed.configPath, parsed.file, parsed.confirm), parsed.json);
    }
    if (parsed.command.join(' ') === 'config ranking-internal-users') {
      if (!parsed.file || parsed.overApiUrl) throw new Error('config ranking-internal-users requires --file and targets the local owning YAML');
      return emit(configureRankingInternalUsers(parsed.configPath, parsed.file, parsed.confirm), parsed.json);
    }
    if (parsed.command.join(" ") === "config validate") return emit({
      ok: true, configPath: config.configPath, kind: config.kind, service: config.metadata.name,
      temporalNamespace: config.temporal.namespace,
      temporalTaskQueue: config.temporal.taskQueue,
      cliTargets: Object.fromEntries(Object.entries(config.runtime.cliTargets).map(([id, target]) => [id, target.mode === "embedded" ? { mode: target.mode, temporalTaskQueue: target.temporalTaskQueue } : { mode: target.mode }])),
      serverTargets: Object.fromEntries(Object.entries(config.runtime.serverTargets).map(([id, target]) => [id, { temporalTaskQueue: target.temporalTaskQueue, scoreScheduleWorkflowId: target.scoreScheduleWorkflowId }])),
      refreshIntervalMinutes: config.monitor.refreshIntervalMinutes, recentCallLimit: config.monitor.recentCallLimit,
      automaticCreditEnabled: config.lottery.automaticCredit.enabled, valuesPrinted: false,
    }, parsed.json);
    if (["accounts math-probe", "accounts tool-probe", "accounts combo-probe"].includes(parsed.command.join(" "))) {
      const result = await runAccountProbeL0(parsed, config);
      if (!result.ok) process.exitCode = 1;
      return emit(result, parsed.json);
    }
    if (parsed.command[0] === "bugteam" && !["purchase-import", "cost-monitor"].includes(parsed.command[1] ?? "")) {
      return emit(await bugTeamCommand(parsed, config), parsed.json);
    }
    if (parsed.command.join(" ") === "scores aggregate-smoke") return emit(aggregateSmoke(), parsed.json);
    if (parsed.command[0] === "native") {
      const action = parsed.command[1];
      const noBuild = args.includes('--no-build');
      if (noBuild && action !== 'start') throw new Error('--no-build requires native start');
      if (action !== "start" && action !== "stop" && action !== "status" && action !== "logs") {
        throw new Error(`unknown native action ${action ?? ""}`);
      }
      if (parsed.component === null || parsed.component === "all") {
        const all = nativeAll(config, action, parsed.tail ?? 40, noBuild);
        if (action === "logs" && !parsed.json && Array.isArray(all.components))
          all.components = all.components.map(row => boundedNativeLogs(row));
        return emit(all, parsed.json);
      }
      const result = action === "start" ? nativeStart(config, parsed.component, undefined, noBuild)
        : action === "stop" ? nativeStop(config, parsed.component)
        : action === "status" ? nativeStatus(config, parsed.component)
        : nativeLogs(config, parsed.component, parsed.tail ?? 40);
      return emit(action === "logs" && !parsed.json ? boundedNativeLogs(result) : result, parsed.json);
    }
    const nativeReadCommand = (
      parsed.command[0] === "web" ||
      parsed.command[0] === "gateway" ||
      parsed.command.join(' ') === 'accounts idle-probe verify' ||
      parsed.command.join(' ') === 'accounts idle-probe review' ||
      parsed.command.join(" ") === "scores rank"
      || parsed.command[0] === "upstream-scheduling-v2"
      || parsed.command[0] === "observability"
      || parsed.command[0] === "reads"
      || parsed.command[0] === "errors"
      || parsed.command.join(" ") === "users impact"
      || parsed.command.join(" ") === "users balance-liability"
      || parsed.command.join(" ") === "profit daily-facts"
      || parsed.command.join(" ") === "profit daily"
      || parsed.command.join(" ") === "accounts economics"
      || parsed.command.join(" ") === "accounts import-economics"
      || parsed.command.join(" ") === "accounts oauth-economics"
      || parsed.command.join(" ") === "accounts inspect"
      || parsed.command.join(" ") === "upstreams recharge-candidates"
      || parsed.command.join(" ") === "upstreams recharge-status"
      || (parsed.command[0] === "accounts" && parsed.command[1] === "lifecycle")
      || parsed.command.join(" ") === "payments alipay-revenue"
    );
    let targetId: string;
    if (parsed.overApiUrl) {
      const selected = new URL(parsed.overApiUrl);
      const matches = Object.entries(config.runtime.cliTargets).filter(([, candidate]) =>
        candidate.mode === "http" && new URL(candidate.baseUrl).href.replace(/\/$/u, "") === selected.href.replace(/\/$/u, ""));
      if (matches.length !== 1) throw new Error("--over-api URL 必须唯一匹配 owning YAML 的 HTTP target");
      targetId = matches[0]![0];
    } else {
      if (nativeReadCommand) throw new Error("业务查询必须提供 --over-api <绝对 http(s) URL>");
      targetId = config.runtime.defaultCliTarget;
    }
    const target = config.runtime.cliTargets[targetId];
    if (!target) throw new Error(`runtime.cliTargets.${targetId} does not exist`);
    if (target.mode === "http" && !parsed.overApiUrl) throw new Error("HTTP 操作必须提供 --over-api <绝对 http(s) URL>");
    const result = target.mode === "embedded" ? await embedded(parsed, config, target) : await remote(parsed, config, target);
    const routedResult = target.mode === "http" ? bindRuntimeCommands(result, target.baseUrl) : result;
    const output: Record<string, unknown> = { target: targetId, canonicalUrl: target.mode === "http" ? target.baseUrl : null, transport: target.mode === "embedded" ? "local-dispatcher" : "http", ...routedResult as Record<string, unknown> };
    if (output.ok === false) process.exitCode = 1;
    if (!parsed.json && summaryCommand === "web review") printReview(result as Awaited<ReturnType<typeof runWebReview>>);
    else if (!parsed.json && summaryCommand === "observability web-performance" && !parsed.profile) printWebPerformance(result as ReturnType<typeof webPerformanceSummary>);
    else if (parsed.json && ["observability patrol","observability followup"].includes(summaryCommand)) console.log(parsed.brief?formatPatrolBrief(output):JSON.stringify(output));
    else if (parsed.command.join(" ") === "scores rank") emitScoreRanking(output, parsed.json, parsed.summary);
    else if (parsed.command.join(' ') === 'accounts idle-probe verify' && !parsed.json) printProbeVerification(output);
    else if (["upstream-scheduling-v2 verify","upstream-scheduling-v2 review"].includes(summaryCommand) && !parsed.json) {
      console.log(output.canonicalUrl, "since", output.since, "required", output.required);
      for (const item of output.results as Row[]) {
        const rounds = (item.rounds as Row[] | undefined)?.map(r =>
          [r.created_at, r.status, r.verified_count ?? "?", "/", r.changed_count ?? "?", r.failure_reason, r.score_error].join(" ")).join(" | ");
        console.log(item.scope, item.ok ? "PASS" : "FAIL", (item.probeHealth as Row | undefined)?.state ?? "unknown",
          rounds ?? "", (item.errors as string[] | undefined)?.join(",") ?? "", item.error ?? "", item.failedSections ?? "", item.sectionErrors ?? "");
      }
      if (output.error) console.error(output.error);
      if (output.promotion) {
        const { accounts, ...summary } = output.promotion as Row;
        console.log("Codex", JSON.stringify(summary));
        if (parsed.accounts) for (const row of accounts as Row[]) console.log(JSON.stringify(row));
      }
    }
    else if (parsed.command.join(" ") === "priority history") emitPriorityHistory(output, parsed.json, parsed.scope);
    else if (output.ok !== false && (summaryCommand === "scores pool-quality" || (summaryCommand === "scores pool-quality-refresh" && parsed.wait))) emitPoolQuality(output, parsed.json);
    else if (parsed.command.join(" ") === "errors aggregate") emitErrorAggregate(output, parsed.json);
    else if (parsed.command.join(" ") === "errors diagnose") emitErrorDiagnosis(output, parsed.json);
    else if (parsed.command.join(" ") === "errors cooldowns") emitCooldownDiagnosis(output, parsed.json);
    else if (parsed.command.join(" ") === "errors inspect") emitErrorInspection(output, parsed.json);
    else if (parsed.command.join(" ") === "users impact") emitUserImpact(output, parsed.json);
    else if (parsed.command.join(" ") === "accounts economics") emitAccountEconomics(output, parsed.json);
    else if (parsed.command.join(" ") === "accounts import-economics") emitAccountImportEconomics(output, parsed.json);
    else if (parsed.command.join(" ") === "accounts oauth-economics") emitOAuthEconomics(output, parsed.json);
    else if (parsed.command.join(" ") === "profit daily") emitDailyProfit(output, parsed.json);
    else if (parsed.command.join(" ") === "upstreams recharge-candidates") emitRechargeCandidates(output, parsed.json);
    else if (parsed.command.join(" ") === "upstreams usage-cache" && parsed.summary) emit(summarizeUsageCache(output), parsed.json);
    else if (parsed.command.join(" ") === "upstreams usage-cache" && !parsed.json) emitUsageCache(output);
    else if (parsed.command[0] === "accounts" && parsed.command[1] === "lifecycle" && !parsed.json) emit(bindRuntimeCommands(summarizeLifecycleResponse(output), target.mode === "http" ? target.baseUrl : "") as Record<string, unknown>, false);
    else if (parsed.command.join(" ") === "reads query" && !parsed.json) emitReadQuery(output);
    else if (parsed.command.join(" ") === "gateway service-policy" && !parsed.json) {
      const groups = Array.isArray(output.groups) ? output.groups as Array<Record<string, unknown>> : [];
      emit({ ...output, groups: undefined, platforms: [...new Set(groups.map((row) => String(row.platform)))].map((platform) => ({
        platform, groups: groups.filter((row) => row.platform === platform).length,
        changed: groups.filter((row) => row.platform === platform && row.changed).length,
      })) }, false);
    }
    else emit(["workflow status", "upstreams status"].includes(parsed.command.join(" ")) && (parsed.summary || !parsed.json) ? summarizeWorkflowStatus(output) : output, parsed.json);
  } catch (error) {
    emit({ ok: false, error: error instanceof Error ? error.message : String(error), valuesPrinted: false }, wantsJson);
    process.exitCode = 1;
  }
}

const readQueryRowLimit = 50;
const readQueryColumnLimit = 12;

function renderReadCell(value: unknown): string {
  if (value === null || value === undefined) return "-";
  const text = (typeof value === "object" ? JSON.stringify(value) : String(value)).replace(/\s+/gu, " ");
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export function emitReadQuery(value: Record<string, unknown>): void {
  const rows = Array.isArray(value.rows) ? value.rows : [];
  const visible = rows.slice(0, readQueryRowLimit);
  console.log(
    `API2BUSINESS READ QUERY ok=${String(value.ok)}`
    + ` rows=${rows.length}`
    + ` cached=${String(value.cached)}`
    + ` queryMs=${String(value.queryDurationMs)}`,
  );
  if (visible.length === 0) {
    console.log("无投影行");
    return;
  }
  const keys = [...new Set(visible.flatMap((row) => row && typeof row === "object" ? Object.keys(row) : []))].slice(0, readQueryColumnLimit);
  console.log(keys.join("\t"));
  for (const row of visible) {
    const record: Record<string, unknown> = row && typeof row === "object"
      ? row as Record<string, unknown>
      : { value: row };
    console.log(keys.map((key) => renderReadCell(record[key])).join("\t"));
  }
  if (rows.length > visible.length) {
    console.log(`omitted=${rows.length - visible.length} disclosure=add --json for the complete projected rows`);
  }
}

function emitPoolQuality(value: Record<string, unknown>, json: boolean): void {
  if (json) return emit(value, true);
  const participation = Array.isArray(value.participation) ? value.participation : [];
  console.log(
    `API2BUSINESS POOL QUALITY platform=${String(value.platform ?? "-")}`
    + ` score=${String(value.score ?? "-")}`
    + ` grade=${String(value.grade ?? "-")}`
    + ` window=${String(value.recentCallLimit ?? "-")}`
    + ` attempts=${String(value.observedAttempts ?? "-")}`
    + ` success=${String(value.successRequests ?? "-")}`
    + ` failure=${String(value.failureRequests ?? "-")}`
    + ` failover=${String(value.failoverRequests ?? "-")}/${String(value.failoverRecovered ?? "-")}`
    + ` ttftP95Ms=${String(value.ttftP95Ms ?? "-")}`
    + ` sampledAt=${String(value.sampledAt ?? "-")}`,
  );
  console.log(`PARTICIPANTS ${participation.length}`);
  console.log("ATTEMPTS  RATIO  ACCOUNT");
  for (const item of participation) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    console.log([
      String(row.attempts ?? 0).padStart(8),
      String(row.ratio ?? 0).padStart(6),
      String(row.accountName ?? `#${String(row.accountId ?? "-")}`),
    ].join("  "));
  }
}

function emitRechargeCandidates(value: Record<string, unknown>, json: boolean): void {
  if (json) return emit(value, true);
  const allRows = Array.isArray(value.candidates) ? value.candidates.map(record).filter((row): row is Record<string, unknown> => row !== null) : [];
  const displayLimit = typeof value.displayLimit === "number" ? value.displayLimit : allRows.length;
  const rows = allRows.slice(0, displayLimit);
  const omitted = Math.max(0, allRows.length - rows.length);
  console.log(`API2BUSINESS RECHARGE CANDIDATES threshold=¥${String(value.lowBalanceThresholdCny)} lookback=${String(value.lookbackHours)}h candidates=${allRows.length} shown=${rows.length} omitted=${omitted} queryMs=${String(value.queryDurationMs)} totalMs=${String(value.totalDurationMs)}`);
  console.log("RANK  SCORE  ACTION                 REASON                       BALANCE  ANCHOR                 REQ  FAIL%  TTFT_P95  API_USD  COST_CNY  ACCOUNT");
  for (const [index, row] of rows.entries()) {
    const rate = typeof row.failureRate === "number" ? `${(row.failureRate * 100).toFixed(1)}%` : "-";
    const anchor = String(row.anchorAt ?? "-").replace("T", " ").slice(0, 19);
    console.log([
      String(index + 1).padStart(4),
      (typeof row.recommendationScore === "number" ? row.recommendationScore.toFixed(1) : "-").padStart(6),
      String(row.recommendation ?? "-").padEnd(22),
      String(row.reason ?? "-").padEnd(28),
      (typeof row.balanceCny === "number" ? `¥${balanceNumber(row.balanceCny, 2)}` : "-").padStart(8),
      anchor.padEnd(22), String(row.observedAttempts ?? 0).padStart(3), rate.padStart(6),
      (typeof row.ttftP95Ms === "number" ? `${Math.round(row.ttftP95Ms)}ms` : "-").padStart(9),
      (typeof row.usage === "object" && row.usage !== null ? Number((row.usage as Record<string, unknown>).apiAmountUsd ?? 0).toFixed(4) : "0").padStart(8),
      (typeof row.usage === "object" && row.usage !== null && typeof (row.usage as Record<string, unknown>).upstreamCostCny === "number" ? Number((row.usage as Record<string, unknown>).upstreamCostCny).toFixed(2) : "-").padStart(8),
      String(row.accountName ?? "-"),
    ].join("  "));
  }
  if (!rows.length) console.log("无欠费或低于阈值的上游账号");
}
