type Row = Record<string, unknown>;

function object(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : null;
}

function rows(value: unknown): Row[] {
  if (Array.isArray(value)) return value.map(object).filter((row): row is Row => row !== null);
  const valueObject = object(value);
  if (valueObject === null) return [];
  for (const key of ["items", "records", "history", "jobs"] as const) {
    if (Array.isArray(valueObject[key])) return rows(valueObject[key]);
  }
  return [];
}

function pick(row: Row, fields: readonly string[]): Row {
  return Object.fromEntries(fields.flatMap((field) => field in row ? [[field, row[field]]] : []));
}

function countBy(rowsToCount: Row[], field: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rowsToCount) {
    const key = typeof row[field] === "string" ? row[field] as string : "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function latest(value: unknown, fields: readonly string[]): Row | null {
  const row = rows(value)[0];
  return row ? pick(row, fields) : null;
}

export function summarizeUpstreamSchedulingSnapshot(snapshot: Row): Row {
  const data = object(snapshot.data) ?? {};
  const accounts = rows(data.accounts);
  const poolQuality = object(data.poolQuality) ?? {};
  const participation = rows(poolQuality.participation).slice(0, 10);
  const participationTotal = rows(poolQuality.participation).length;
  return {
    target: snapshot.target,
    canonicalUrl: snapshot.canonicalUrl,
    transport: snapshot.transport,
    ok: snapshot.ok,
    version: snapshot.version,
    phase: snapshot.phase,
    scope: snapshot.scope,
    platform: snapshot.platform,
    eligibleGroupIds: snapshot.eligibleGroupIds,
    features: snapshot.features,
    data: {
      probeHealth: data.probeHealth,
      status: data.status,
      complete: data.complete,
      refreshedAt: data.refreshedAt,
      lastCompleteAt: data.lastCompleteAt,
      recentCallLimit: data.recentCallLimit,
      accountCount: accounts.length,
      gradeCounts: countBy(accounts, "grade"),
      assessmentCounts: countBy(accounts, "assessment"),
      schedulableCount: accounts.filter((account) => account.schedulable === true).length,
      currentlyAvailableCount: accounts.filter((account) => account.currentlyAvailable === true).length,
      poolQuality: {
        score: poolQuality.score,
        grade: poolQuality.grade,
        failureRate: poolQuality.failureRate,
        observedAttempts: poolQuality.observedAttempts,
        ttftP95Ms: poolQuality.ttftP95Ms,
        sampledAt: poolQuality.sampledAt,
        sampleStale: poolQuality.sampleStale,
        errorAttribution: poolQuality.errorAttribution,
        participation: participation.map((item) => pick(item, ["accountId", "accountName", "ratio", "attempts", "rawAttempts"])),
        participationOmittedCount: Math.max(0, participationTotal - participation.length),
      },
      automation: data.automation,
      quotaCoverage: data.quotaCoverage,
      errors: {
        count: rows(data.errors).length,
        latest: latest(data.errors, ["created_at", "createdAt", "model", "account_id", "account_name", "status_code", "phase", "error_type", "request_id"]),
      },
      priorityHistory: {
        count: rows(data.priorityHistory).length,
        latest: latest(data.priorityHistory, ["created_at", "createdAt", "trigger_type", "triggerType", "status", "mode", "changed_count", "applied_count", "verified_count", "failed_count", "score_error", "blocked_reasons", "recovery_action"]),
      },
      probeHistory: {
        count: rows(data.probeHistory).length,
        latest: latest(data.probeHistory, ["operationId", "triggerType", "startedAt", "completedAt", "status", "planned", "ready", "attempted", "succeeded", "failed", "unready", "durationMs", "errorSummary"]),
      },
      modelSyncHistory: {
        count: rows(data.modelSyncHistory).length,
        latest: latest(data.modelSyncHistory, ["roundId", "operationId", "triggerType", "startedAt", "completedAt", "status", "selectedCount", "attemptedCount", "succeededCount", "failedCount", "changedAccountCount", "changedModelCount", "durationMs", "errorSummary"]),
      },
    },
    reconciliation: snapshot.reconciliation,
    cache: object(snapshot.cache) ? pick(object(snapshot.cache)!, ["state", "capturedAt", "ageMs", "ttlSeconds", "complete", "lastCompleteAt", "failedSections", "error"]) : snapshot.cache,
    valuesPrinted: snapshot.valuesPrinted,
  };
}

export function verifyRounds(snapshot: Row, since: number, required: number) {
  const data = object(snapshot.data);
  const cache = object(snapshot.cache);
  const start = (row: Row) => Date.parse(String(row.execution_started_at ?? row.created_at));
  const seen = new Set<unknown>();
  const rounds = rows(data?.priorityHistory).filter(r => {
    if (r.trigger_type !== "automatic" || !r.id || seen.has(r.id)
      || !(start(r) >= since)) return false;
    seen.add(r.id);
    return true;
  }).sort((a,b) => start(b) - start(a))
    .slice(0, required).map(r => pick(r, ["id", "created_by", "probe_operation_id", "created_at", "execution_started_at", "completed_at", "status",
      "changed_count", "verified_count", "failure_reason", "score_error", "automation_blocked_reasons"]));
  const errors: string[] = [];
  if (snapshot.ok !== true || data?.complete !== true || cache?.complete !== true
    || cache.state !== "refreshed" || cache.error) errors.push("snapshot-incomplete-or-stale");
  if (rounds.length < required) errors.push("insufficient-automatic-rounds");
  if (rounds.some(r => r.status === "pending")) errors.push("round-in-progress");
  if (rounds.some(r => r.status !== "pending" && (r.status !== "applied" || !(Date.parse(String(r.completed_at)) >= start(r))
    || (Array.isArray(r.automation_blocked_reasons) && r.automation_blocked_reasons.length > 0)
    || r.failure_reason || r.score_error
    || !Number.isSafeInteger(r.changed_count) || Number(r.changed_count) < 0
    || r.changed_count !== r.verified_count))) errors.push("round-not-verified");
  const sections = Object.entries(object(data?.sectionStatus) ?? {});
  const sectionErrors = Object.fromEntries(sections
    .flatMap(([key, section]) => object(section)?.error ? [[key, object(section)?.error]] : []));
  const sectionFailures = Object.fromEntries(sections.flatMap(([key, value]) => {
    const section = object(value);
    return section && section.state !== "unsupported" && (section.error ||
      ["stale","failed","unavailable"].includes(String(section.state)))
      ? [[key,pick(section,["state","durationMs","observedAt","error"])]] : [];
  }));
  if ((Object.keys(sectionFailures).length || (Array.isArray(cache?.failedSections) && cache.failedSections.length))
      && !errors.includes("snapshot-incomplete-or-stale")) errors.push("snapshot-incomplete-or-stale");
  return { ok: !errors.length, errors, rounds, sectionErrors, sectionFailures, probeHealth: data?.probeHealth,
    failedSections: cache?.failedSections, error: cache?.error ?? snapshot.error };
}

export async function verifyScheduling(client: {
  upstreamSchedulingV2Scopes(): Promise<Row>;
  upstreamSchedulingV2Snapshot(scope: string, refresh: boolean): Promise<Row>;
}, scope: string | null, since: string | null, required: number,
  onSnapshot?: (name:string, snapshot:Row) => void) {
  if (!since || !/(Z|[+-]\d\d:\d\d)$/u.test(since) || !Number.isFinite(Date.parse(since)))
    throw new Error("--since 需要带时区的 ISO 发布时间");
  if (!Number.isInteger(required) || required < 1 || required > 25) throw new Error("--rounds 需要 1–25");
  const catalog = await client.upstreamSchedulingV2Scopes();
  if (catalog.ok !== true) throw new Error(String(catalog.error ?? "作用域读取失败"));
  const names = rows(catalog.scopes).filter(s => s.enabled === true && object(s.features)?.priorityAutomation === true)
    .map(s => String(s.name));
  const targets = scope ? [...new Set(scope.split(",").map(s => s.trim()))] : names;
  const invalid = targets.filter(s => !names.includes(s));
  if (!targets.length || invalid.length) throw new Error("未知或未启用自动调度的作用域 " + invalid.join(","));
  const results: Row[] = [];
  for (const name of targets) {
    const start = Date.now();
    const progress = () => console.error("verify", name, Date.now() - start, "ms");
    const timer = setInterval(progress, 10000);
    try {
      const snapshot = await client.upstreamSchedulingV2Snapshot(name, true);
      if (snapshot.ok === false && snapshot.error && !snapshot.data) throw new Error(String(snapshot.error));
      if (snapshot.scope !== name) throw new Error("快照作用域不匹配");
      onSnapshot?.(name,snapshot);
      results.push({ scope: name, ...verifyRounds(snapshot, Date.parse(since), required), elapsedMs: Date.now()-start });
    } catch (error) {
      results.push({ scope: name, ok: false, error: error instanceof Error ? error.message : String(error),
        elapsedMs: Date.now()-start });
    } finally {
      clearInterval(timer);
      progress();
    }
  }
  return { ok: results.every(r => r.ok), mutation: false, since, required, results };
}
