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
    cache: object(snapshot.cache) ? pick(object(snapshot.cache)!, ["state", "capturedAt", "ageMs", "ttlSeconds", "complete", "lastCompleteAt", "failedSections"]) : snapshot.cache,
    valuesPrinted: snapshot.valuesPrinted,
  };
}
