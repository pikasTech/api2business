type Row = Record<string, unknown>;

// Store returns newest first. Request aliases must not turn one failure into a streak.
export function recentProbeOutcomes(facts: Row[]) {
  const samples = new Map<number, Map<string, boolean>>();
  for (const fact of facts) {
    const id = Number(fact.account_id);
    if (!Number.isSafeInteger(id) || typeof fact.quality_ok !== "boolean") continue;
    const key = String(fact.client_request_id || fact.request_id || fact.completed_at || "");
    const pair = samples.get(id) ?? new Map<string, boolean>();
    if (!key || pair.size >= 2 || pair.has(key)) continue;
    pair.set(key, fact.quality_ok);
    samples.set(id, pair);
  }
  return new Map(Array.from(samples, ([id, pair]) => {
    const [latest, previous] = pair.values();
    return [id, latest ? "passed" : previous === false ? "repeated-failure" : "failed"] as const;
  }));
}

export function poolProbeHealth(accounts: Row[], fresh: boolean) {
  const candidates = accounts.filter(row => row.currentAvailable === true);
  const failed = candidates.filter(row => row.probeOutcome === "repeated-failure");
  const passed = candidates.filter(row => row.probeOutcome === "passed");
  const state = !fresh ? "unknown" : !candidates.length ? "no-candidates"
    : failed.length === candidates.length ? "all-failed"
    : passed.length === candidates.length ? "passing"
    : passed.length ? "partial" : "insufficient-evidence";
  return { state, candidates: candidates.length, passed: passed.length,
    repeatedFailures: failed.map(row => row.accountId) };
}

// Newest first. Only completed automatic candy answers carry reasoning evidence.
export function candyScores(facts: Row[]) {
  const windows = new Map<number, Map<string, boolean>>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic" || fact.reachability_only) continue;
    const id = Number(fact.account_id);
    const key = String(fact.client_request_id || fact.request_id || "");
    const wrong = fact.quality_ok === false && fact.error_marker === "wrong_answer";
    if (!Number.isSafeInteger(id) || !key || (!wrong && fact.quality_ok !== true)) continue;
    const sample = windows.get(id) ?? new Map<string, boolean>();
    if (sample.size >= 5 || sample.has(key)) continue;
    sample.set(key, wrong);
    windows.set(id, sample);
  }
  return new Map(Array.from(windows, ([id, sample]) => {
    const wrong = [...sample.values()].filter(Boolean).length;
    const penalty = 60 * wrong / Math.max(3, sample.size);
    return [id, { valid: sample.size, wrong, penalty }] as const;
  }));
}

// Include protocol and transport failures in the display denominator only.
export function candyAttempts(facts: Row[]) {
  const summaries = new Map<number, {total:number; wrong:number; abnormal:number}>();
  const seen = new Set<string>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic") continue;
    const id = Number(fact.account_id);
    const key = fact.client_request_id || fact.request_id || fact.completed_at;
    const summary = summaries.get(id) ?? {total:0,wrong:0,abnormal:0};
    if (!key || summary.total >= 5 || seen.has(id + ":" + key)) continue;
    seen.add(id + ":" + key);
    summary.total++;
    if (fact.error_marker === "wrong_answer" && !fact.reachability_only) summary.wrong++;
    else if (!fact.quality_ok || fact.reachability_only) summary.abnormal++;
    summaries.set(id,summary);
  }
  return summaries;
}
