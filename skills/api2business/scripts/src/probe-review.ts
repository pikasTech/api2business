import { boundedErrorMessage } from "../../../../src/operation-error";
import { probeHistoryPage } from "./probe-history-page";
import { DateTime } from "luxon";
import { checkPlanPenalties, FingerprintReview } from "../../../../src/fingerprint-review";
import { candyPlan } from "./candy-plan";
import { readSnapshotAwaitingBackgroundRefresh } from "./snapshot-read";
import type { AdminHttpClient } from "../../../../src/admin-http-client";

type Client = Pick<AdminHttpClient, "idleProbeHistory" | "upstreamSchedulingV2Snapshot" | "idleProbeCoverage">
  & Partial<Pick<AdminHttpClient, "upstreamSchedulingV2Plan" | "compareProbeCosts">>;
type Row = Record<string, any>;
function accountId(row: Row): number {
  const id = Number(row.accountId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("探活记录缺少账号 ID");
  return id;
}

function requireSuccess(result: Row, source: string) {
  if (result.ok !== true) throw new Error(source + "读取失败：" + (boundedErrorMessage(result) || "未提供错误详情"));
}

function rows(value: unknown, source: string): Row[] {
  if (!Array.isArray(value) || value.some((x) => !x || typeof x !== "object" || Array.isArray(x)))
    throw new Error(source + " 缺少有效记录列表");
  return value;
}

// Coverage ok=false can be a complete query describing uncovered accounts.
// Validate the counts and IDs before treating it as a finding, not an API failure.
function coverageRows(coverage: Row) {
  if (coverage.ok !== true && (coverage.ok !== false || coverage.error || !Array.isArray(coverage.accounts))) {
    requireSuccess(coverage,"探活覆盖");
  }
  const accounts = rows(coverage.accounts,"coverage");
  if (coverage.ok === true) return accounts;
  const required = accounts.filter(x => x.coverageRequired === true);
  const missing = required.filter(x => x.covered === false).map(accountId);
  const ids = new Set(Array.isArray(coverage.missingAccountIds) ? coverage.missingAccountIds : []);
  if (!missing.length || missing.length !== coverage.missingCount || ids.size !== missing.length
      || coverage.missingAccountIds.length !== missing.length || new Set(missing).size !== missing.length
      || required.some(x => typeof x.covered !== "boolean")
      || coverage.targetCount !== required.length || coverage.coveredCount !== required.length - missing.length
      || missing.some(id => !ids.has(id))) {
    throw new Error("探活覆盖回执缺少一致的应测、已测和缺口明细");
  }
  return accounts;
}

function message(error: unknown) {
  return boundedErrorMessage(error);
}

interface WindowOptions { since?: string | null; until?: string | null; threshold?: number; summary?: boolean }

function timestamp(value: string, flag: string) {
  const ms = DateTime.fromISO(value).toMillis();
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(ms))
    throw new Error(flag + " 需要带时区的 ISO 时间");
  return ms;
}

export async function probeReview(client: Client, scope: string | null, windowMinutes: number | null,
  now = Date.now(), expectCandy = false, options: WindowOptions = {}) {
  if (!scope?.trim() || scope.includes(",")) throw new Error("review 需要单个 --scope");
  if (options.until && !options.since) throw new Error("--until 需要 --since");
  if (options.since && windowMinutes != null) throw new Error("--since 与 --window-minutes 不能同时使用");
  const end = options.until ? timestamp(options.until, "--until") : now;
  const start = options.since ? timestamp(options.since, "--since") : end - (windowMinutes ?? 30) * 60000;
  const minutes = options.since ? Math.ceil((end-start)/60000) : windowMinutes ?? 30;
  if (end > now || (options.since && (end <= start || minutes > 1440)))
    throw new Error("复盘需要开始早于结束、截止不晚于当前且不超过 24 小时");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw new Error("--window-minutes 必须为 1 至 1440");
  const fingerprints = new FingerprintReview(options.threshold);
  const [coverageRead, snapshotRead] = await Promise.allSettled([
    client.idleProbeCoverage(minutes, scope),
    options.summary ? null : readSnapshotAwaitingBackgroundRefresh({ read: () => client.upstreamSchedulingV2Snapshot(scope) }),
  ]);
  const coverageError = coverageRead.status === "rejected" ? message(coverageRead.reason) : null;
  const snapshotError = snapshotRead.status === "rejected" ? message(snapshotRead.reason) : null;
  const coverage: Row = coverageRead.status === "fulfilled" ? coverageRead.value : {};
  const snapshot: Row = snapshotRead.status === "fulfilled" && snapshotRead.value ? snapshotRead.value : {};
  if (!options.summary && !snapshotError) requireSuccess(snapshot, "评分快照");
  const data: Row = snapshot.data ?? {};
  const cache = snapshot.cache as Row | undefined;
  const eligible = new Map((coverageError ? [] : coverageRows(coverage)).map((x) => [accountId(x), x]));
  const scores = new Map((options.summary || snapshotError ? [] : rows(data.accounts, "snapshot")).map((x) => [accountId(x), x]));
  const cachedPage = data.probeHistory as Row | undefined;
  const historyPart = data.sectionStatus?.["probe-history"];
  const currentPage = cachedPage?.ok === true && cachedPage.pagination?.page === 1
    && historyPart?.state === "fresh" && Date.parse(historyPart.observedAt) >= end;
  let historyError: string | null = null;
  let historySource = currentPage ? "snapshot" : "history";
  const seen = new Set<string>();
  let latestRound: {operationId:string; startedAt:string; completedAt?:string} | null = null;
  const counts = new Map<number, number>();
  const reasons = new Map<string, number>();
  const modes = new Map<string, number>();
  const failedRounds: string[] = [];
  const issues: Row[] = [];
  const statuses = new Map<string, number>();
  const wallet = {checked:0, failed:0, replenished:0, unknown:0, minimumBeforeUsd:null as number|null, latest:null as Row|null};
  const stages = new Map<string, number>();
  const wrong = new Map<number, number>();
  for (let page = 1; page <= 200; page++) {
    let h: Row;
    try {
      h = page === 1 && currentPage ? cachedPage! : await client.idleProbeHistory(page,scope);
    } catch (error) {
      historyError = `探活历史第 ${page} 页读取失败：${message(error)}`;
      if (page !== 1 || cachedPage?.ok !== true || cachedPage.pagination?.page !== 1) break;
      historySource = "partial-snapshot";
      h = cachedPage;
    }
    let history: ReturnType<typeof probeHistoryPage>;
    try {
      history = probeHistoryPage(h,page);
    } catch (error) {
      if (page === 1) throw error;
      historyError = message(error);
      break;
    }
    let done = false;
    for (const r of history.records as Row[]) {
      const t = Date.parse(r.startedAt);
      if (!Number.isFinite(t)) throw new Error("探活历史开始时间无效");
      if (t < start) {
        done = true;
        break;
      }
      if (t >= end || r.triggerType !== "automatic") continue;
      if (!r.operationId) throw new Error("自动轮次缺少 operationId");
      if (seen.has(r.operationId)) continue;
      seen.add(r.operationId);
      const balance = r.monitorBalance as Row | null;
      if (!balance) wallet.unknown++;
      else {
        if (balance.checkFailed) wallet.failed++;
        else wallet.checked++;
        if (balance.replenished) wallet.replenished++;
        if (Number.isFinite(balance.beforeUsd))
          wallet.minimumBeforeUsd = Math.min(wallet.minimumBeforeUsd ?? Infinity, balance.beforeUsd);
        wallet.latest ??= balance;
      }
      latestRound ??= {operationId:r.operationId,startedAt:r.startedAt,completedAt:r.completedAt};
      if (r.status === "failed") failedRounds.push(r.operationId);
      statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      const evidence = rows(r.requestEvidence, "requestEvidence");
      fingerprints.round(r.operationId,evidence,t);
      if (balance?.checkFailed || r.errorSummary || r.attempted > evidence.length || r.status === "failed")
        issues.push({
          operationId: r.operationId,
          status: r.status,
          error: r.errorSummary ? boundedErrorMessage(r.errorSummary) : (balance?.checkFailed ? "探活余额检查失败" : null),
          attempted: r.attempted,
          evidence: evidence.length,
        });
      for (const x of evidence) {
        const id = accountId(x);
        counts.set(id, (counts.get(id) ?? 0) + 1);
        const reason = x.reason ?? x.answerClassification ?? "unknown";
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        if (x.qualityOk === false) {
          const stage = x.stage === "call" || x.stage === "receipt" ? x.stage : "unknown";
          stages.set(stage, (stages.get(stage) ?? 0) + 1);
        }
        const mode = x.mode ?? x.requestKind ?? "unknown";
        if (mode === "codex-candy" && reason === "wrong_answer") wrong.set(id, (wrong.get(id) ?? 0) + 1);
        modes.set(mode, (modes.get(mode) ?? 0) + 1);
      }
    }
    if (historyError || done || page >= history.pages) break;
    if (page === 200) throw new Error("历史超过 200 页，请缩短窗口");
  }
  const planRows = new Map<number,Row>();
  const fingerprint = fingerprints.summary();
  let penalties: ReturnType<typeof checkPlanPenalties> | undefined;
  let promotion: Row | undefined;
  let planError: string | null = null;
  if (scope === "codex" && (expectCandy || (snapshot.features as Row)?.planRead)) {
    try {
      if (!client.upstreamSchedulingV2Plan) throw new Error("提档计划读取入口缺失");
      const plan: Row = await client.upstreamSchedulingV2Plan(scope);
      requireSuccess(plan,"提档计划");
      if (plan.scope !== scope) throw new Error("提档计划作用域不匹配");
      if (plan.profile?.candyMinimumPasses !== undefined || expectCandy
          || plan.changes?.some((r: Row) => r.candyPromotion)) {
        const {changes,pending,required} = candyPlan(plan);
        penalties = checkPlanPenalties(plan.changes);
        for (const change of changes) planRows.set(change.accountId,change);
        promotion = {generatedAt:plan.generatedAt, required,pendingCount:pending.length,
          pendingTailUpdates:pending.filter(x => x.beforePriority < x.desiredPriority).map(accountId)};
      }
    } catch (error) { planError = message(error); }
  }
  const accounts = [...new Set([...scores.keys(), ...eligible.keys(), ...counts.keys()])].map((id) => {
    const x = scores.get(id);
    const change = planRows.get(id);
    const current = eligible.get(id);
    const state = coverageError ? "coverage_unavailable" : !current
      ? "outside_coverage"
      : current.modelSkipped
        ? "model_skipped"
        : current.coverageRequired !== true
          ? "inactive"
          : counts.has(id)
            ? "observed"
            : historyError ? "history_unavailable" : "missing";
    return {
      id,
      url: x?.baseUrl ?? null,
      score: x?.score ?? null,
      priority: x?.priority ?? null,
      candy: x?.candy ?? null,
      fingerprint: x?.fingerprint ?? null,
      ...(change?.candyPromotion ? {candyPromotion:change.candyPromotion, priorityMode:change.priorityMode,
        desiredPriority:change.desiredPriority} : {}),
      attempts: counts.get(id) ?? 0,
      candyWrong: wrong.get(id) ?? 0,
      state,
    };
  });
  const ids = (state: string) => accounts.filter((x) => x.state === state).map((x) => x.id);
  const evidenceGap = issues.some((issue) => issue.attempted > issue.evidence);
  return {
    ok:
      !coverageError && !snapshotError && !historyError && !planError && !evidenceGap &&
      !fingerprint.invalidAccountIds.length && !penalties?.mismatches.length &&
      !cache?.error &&
      cache?.state !== "stale" &&
      (options.summary === true || (data.complete !== false && data.status === "ready")),
    scope,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    ...(scope === "codex" ? {fingerprint,penalties} : {}),
    snapshotAt: data.refreshedAt,
    snapshotError,
    coverageError,
    historySource,
    historyError,
    planError,
    ...(promotion ? {promotion} : {}),
    coverage: {windowMinutes:minutes, queriedAt:new Date(now).toISOString(), complete:coverage.ok === true && coverage.targetCount > 0, targetCount:coverage.targetCount, coveredCount:coverage.coveredCount,
      missingAccountIds:coverage.missingAccountIds,actionableMissingAccountIds:coverage.actionableMissingAccountIds},
    snapshotStatus: options.summary ? "not_requested" : data.status,
    snapshotComplete: data.complete,
    cacheState: cache?.state,
    cacheError: cache?.error,
    failedSections: cache?.failedSections,
    snapshotErrors: Object.fromEntries(
      Object.entries(data.sectionStatus ?? {}).filter(([, section]) => (section as Row)?.error),
    ),
    rounds: seen.size,
    wallet,
    failureStages: Object.fromEntries(stages),
    latestRound,
    statuses: Object.fromEntries(statuses),
    failedRounds,
    issues,
    modes: Object.fromEntries(modes),
    reasons: Object.fromEntries(reasons),
    observed: ids("observed").length,
    missing: ids("missing"),
    modelSkipped: ids("model_skipped"),
    accounts,
    mutation: false,
  };
}

export async function readProbeComparison(client:Pick<Client,"compareProbeCosts">,start:string,end:string,scope:string|null) {
  const from = timestamp(start,"--start"), to = timestamp(end,"--end");
  if (from >= to || to > Date.now() || to-from > 86400000)
    throw Error("探活对比需要开始早于结束、截止不晚于当前且不超过 24 小时");
  if (scope != null && (!scope.trim() || scope.includes(","))) throw Error("探活对比只接受单个 --scope");
  if (!client.compareProbeCosts) throw Error("缺少探活成本对比入口");
  return client.compareProbeCosts(new Date(from).toISOString(),new Date(to).toISOString(),scope);
}

export async function readProbeReview(client: Client,
  args: {scope:string|null;windowMinutes:number|null;since:string|null;until:string|null;summary:boolean;compare?:boolean},
  policy?: {idleProbeMode?:string;fingerprintThresholdPercent?:number}) {
  const result = await probeReview(client,args.scope,args.windowMinutes,Date.now(),policy?.idleProbeMode==="codex-candy",{
    since:args.since,until:args.until,summary:args.summary,
    threshold:policy?.fingerprintThresholdPercent == null ? undefined : policy.fingerprintThresholdPercent/100,
  });
  const comparison = args.compare
    ? await readProbeComparison(client,result.start,result.end,result.scope)
      .catch(error=>({ok:false,errors:{comparison:message(error)}})) : undefined;
  const combined = {...result,ok:result.ok && (!comparison || comparison.ok === true),
    ...(comparison ? {comparison} : {})};
  if (!args.summary) return combined;
  const {accounts, issues, ...summary} = combined;
  return {...summary,issueCount:issues.length,issues:issues.slice(0,3).map(issue => ({
    ...issue,error:typeof issue.error === "string" ? issue.error.slice(0,200) : issue.error,
  }))};
}
