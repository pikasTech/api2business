type Row = Record<string, unknown>;

function object(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function countBy(rows: Row[], field: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = typeof row[field] === "string" && row[field] ? row[field] as string : "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function compactAccount(row: Row): Row {
  return Object.fromEntries([
    "accountId", "accountName", "platform", "grade", "score", "assessment", "confidence",
    "status", "schedulable", "currentlyAvailable", "priority", "observedAttempts",
    "failureRate", "burstFailureRate", "effectiveFailureRate", "ttftP95Ms", "currentError",
  ].flatMap((field) => field in row ? [[field, row[field]]] : []));
}

export function summarizeScoreRanking(value: Row): Row {
  const accounts = Array.isArray(value.accounts)
    ? value.accounts.map(object).filter((row): row is Row => row !== null)
    : [];
  const scored = accounts
    .filter((row) => finite(row.score) !== null)
    .sort((left, right) => Number(right.score) - Number(left.score));
  const scores = scored.map((row) => Number(row.score));
  return {
    target: value.target,
    canonicalUrl: value.canonicalUrl,
    transport: value.transport,
    ok: value.ok,
    mode: value.mode,
    cacheVersion: value.cacheVersion,
    refreshedAt: value.refreshedAt,
    nextRefreshAt: value.nextRefreshAt,
    recentCallLimit: value.recentCallLimit,
    availableCallOptions: value.availableCallOptions,
    accountSelector: value.accountSelector,
    groupSelector: value.groupSelector,
    scoringScope: value.scoringScope,
    accountCount: accounts.length,
    gradeCounts: countBy(accounts, "grade"),
    assessmentCounts: countBy(accounts, "assessment"),
    schedulableCount: accounts.filter((row) => row.schedulable === true).length,
    currentlyAvailableCount: accounts.filter((row) => row.currentlyAvailable === true).length,
    scoreStats: {
      scoredCount: scores.length,
      average: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
      minimum: scores.length ? Math.min(...scores) : null,
      maximum: scores.length ? Math.max(...scores) : null,
    },
    highestScores: scored.slice(0, 5).map(compactAccount),
    lowestScores: scored.slice(-5).reverse().map(compactAccount),
    collection: object(value.collection),
    refreshError: value.refreshError,
    valuesPrinted: value.valuesPrinted,
  };
}
