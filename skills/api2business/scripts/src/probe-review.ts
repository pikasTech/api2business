import { readSnapshotAwaitingBackgroundRefresh } from "./snapshot-read";
import type { AdminHttpClient } from "../../../../src/admin-http-client";

type Client = Pick<AdminHttpClient, "idleProbeHistory" | "upstreamSchedulingV2Snapshot" | "idleProbeCoverage">;
type Row = Record<string, any>;
function accountId(row: Row): number {
  const id = Number(row.accountId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("探活记录缺少账号 ID");
  return id;
}

function requireSuccess(result: Row, source: string) {
  if (result.ok !== true) throw new Error(source + "读取失败：" + (result.error ?? "未提供错误详情"));
}

function rows(value: unknown, source: string): Row[] {
  if (!Array.isArray(value) || value.some((x) => !x || typeof x !== "object" || Array.isArray(x)))
    throw new Error(source + " 缺少有效记录列表");
  return value;
}

export async function probeReview(client: Client, scope: string | null, minutes: number, now = Date.now()) {
  if (!scope?.trim() || scope.includes(",")) throw new Error("review 需要单个 --scope");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw new Error("--window-minutes 必须为 1 至 1440");
  const start = now - minutes * 60000;
  const seen = new Set<string>();
  const counts = new Map<number, number>();
  const reasons = new Map<string, number>();
  const modes = new Map<string, number>();
  const failedRounds: string[] = [];
  const issues: Row[] = [];
  const statuses = new Map<string, number>();
  const wrong = new Map<number, number>();
  for (let page = 1; page <= 200; page++) {
    const h = await client.idleProbeHistory(page, scope);
    requireSuccess(h, "探活历史第 " + page + " 页");
    const pages = Number((h.pagination as Row)?.totalPages);
    if (!Number.isSafeInteger(pages) || pages < 1) throw new Error("探活历史分页无效");
    let done = false;
    for (const r of rows(h.records, "history")) {
      const t = Date.parse(r.startedAt);
      if (!Number.isFinite(t)) throw new Error("探活历史开始时间无效");
      if (t < start) {
        done = true;
        break;
      }
      if (t >= now || r.triggerType !== "automatic") continue;
      if (!r.operationId) throw new Error("自动轮次缺少 operationId");
      if (seen.has(r.operationId)) continue;
      seen.add(r.operationId);
      if (r.status === "failed") failedRounds.push(r.operationId);
      statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      const evidence = rows(r.requestEvidence, "requestEvidence");
      if (r.errorSummary || r.attempted > evidence.length || r.status === "failed")
        issues.push({
          operationId: r.operationId,
          status: r.status,
          error: r.errorSummary,
          attempted: r.attempted,
          evidence: evidence.length,
        });
      for (const x of evidence) {
        const id = accountId(x);
        counts.set(id, (counts.get(id) ?? 0) + 1);
        const reason = x.reason ?? x.answerClassification ?? "unknown";
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        const mode = x.mode ?? x.requestKind ?? "unknown";
        if (mode === "codex-candy" && reason === "wrong_answer") wrong.set(id, (wrong.get(id) ?? 0) + 1);
        modes.set(mode, (modes.get(mode) ?? 0) + 1);
      }
    }
    if (done || page >= pages) break;
    if (page === 200) throw new Error("历史超过 200 页，请缩短窗口");
  }
  const coverage = await client.idleProbeCoverage(minutes, scope);
  requireSuccess(coverage, "探活覆盖");
  const snapshot = await readSnapshotAwaitingBackgroundRefresh({
    read: () => client.upstreamSchedulingV2Snapshot(scope),
  });
  requireSuccess(snapshot, "评分快照");
  const data = snapshot.data as Row;
  const cache = snapshot.cache as Row | undefined;
  const eligible = new Map(rows(coverage.accounts, "coverage").map((x) => [accountId(x), x]));
  const scores = new Map(rows(data?.accounts, "snapshot").map((x) => [accountId(x), x]));
  const accounts = [...new Set([...scores.keys(), ...eligible.keys(), ...counts.keys()])].map((id) => {
    const x = scores.get(id);
    const current = eligible.get(id);
    const state = !current
      ? "outside_coverage"
      : current.modelSkipped
        ? "model_skipped"
        : current.coverageRequired !== true
          ? "inactive"
          : counts.has(id)
            ? "observed"
            : "missing";
    return {
      id,
      url: x?.baseUrl ?? null,
      score: x?.score ?? null,
      priority: x?.priority ?? null,
      candy: x?.candy ?? null,
      attempts: counts.get(id) ?? 0,
      candyWrong: wrong.get(id) ?? 0,
      state,
    };
  });
  const ids = (state: string) => accounts.filter((x) => x.state === state).map((x) => x.id);
  const evidenceGap = issues.some((issue) => issue.attempted > issue.evidence);
  return {
    ok:
      !evidenceGap &&
      !cache?.error &&
      cache?.state !== "stale" &&
      data.complete !== false &&
      data.status === "ready",
    scope,
    start: new Date(start).toISOString(),
    end: new Date(now).toISOString(),
    snapshotAt: data.refreshedAt,
    snapshotStatus: data.status,
    snapshotComplete: data.complete,
    cacheState: cache?.state,
    cacheError: cache?.error,
    failedSections: cache?.failedSections,
    snapshotErrors: Object.fromEntries(
      Object.entries(data.sectionStatus ?? {}).filter(([, section]) => (section as Row)?.error),
    ),
    rounds: seen.size,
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
