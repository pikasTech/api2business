type Row = Record<string, unknown>;

export const CANDY_WINDOW_SIZE = 5;

export function candyPasses(candy: Row | null): number {
  const valid = candy?.valid;
  const wrong = candy?.wrong;
  if (typeof valid !== "number" || !Number.isInteger(valid) || valid < 0 || valid > CANDY_WINDOW_SIZE
    || typeof wrong !== "number" || !Number.isInteger(wrong) || wrong < 0 || wrong > valid) return 0;
  return valid - wrong;
}

// An older row may be the only link between two newer copies of the same
// request. Resolve aliases per account before limiting either scoring window.
function requestKeys(facts: Row[]) {
  const parents = new Map<string,string>();
  const keys = new Map<Row,string>();
  function root(key: string) {
    let node = key;
    while (parents.has(node)) node = parents.get(node)!;
    while (node !== key) {
      const next = parents.get(key)!;
      parents.set(key, node);
      key = next;
    }
    return node;
  }
  for (const fact of facts) {
    const id = Number(fact.account_id);
    if (!Number.isSafeInteger(id)) continue;
    const ids = [fact.client_request_id, fact.request_id]
      .filter((key): key is string => typeof key === "string" && Boolean(key.trim()))
      .map(key => root(id + ":id:" + key.trim()));
    const [first, second] = ids;
    if (!first) continue;
    if (second && first !== second) parents.set(second, first);
    keys.set(fact, first);
  }
  for (const [fact, key] of keys) keys.set(fact, root(key));
  return keys;
}

export function probeWindows(facts: Row[]) {
  const keys = requestKeys(facts);
  return { attempts: candyAttempts(facts, keys), candy: candyScores(facts, keys), reachability: recentProbeOutcomes(facts, keys) };
}

// Store returns newest first. Request aliases must not turn one failure into a streak.
export function recentProbeOutcomes(facts: Row[], keys = requestKeys(facts)) {
  const samples = new Map<number, Map<string, boolean>>();
  for (const fact of facts) {
    const id = Number(fact.account_id);
    if (!Number.isSafeInteger(id) || typeof fact.quality_ok !== "boolean") continue;
    const key = keys.get(fact) ?? (fact.completed_at ? id + ":at:" + fact.completed_at : "");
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
export function candyScores(facts: Row[], keys = requestKeys(facts)) {
  const windows = new Map<number, {valid: number; wrong: number}>();
  const seen = new Set<string>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic" || fact.reachability_only) continue;
    const id = Number(fact.account_id);
    const wrong = fact.quality_ok === false && fact.error_marker === "wrong_answer";
    if (!Number.isSafeInteger(id) || (!wrong && fact.quality_ok !== true)) continue;
    const sample = windows.get(id) ?? {valid: 0, wrong: 0};
    const key = keys.get(fact);
    if (sample.valid >= CANDY_WINDOW_SIZE || !key || seen.has(key)) continue;
    seen.add(key);
    sample.valid++;
    if (wrong) sample.wrong++;
    windows.set(id, sample);
  }
  return new Map(Array.from(windows, ([id, {valid, wrong}]) => {
    const penalty = 60 * wrong / Math.max(3, valid);
    return [id, { valid, wrong, penalty }] as const;
  }));
}

// Include protocol and transport failures in the display denominator only.
export function candyAttempts(facts: Row[], keys = requestKeys(facts)) {
  const summaries = new Map<number, {total:number; wrong:number; abnormal:number}>();
  const seen = new Set<string>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic") continue;
    const id = Number(fact.account_id);
    const summary = summaries.get(id) ?? {total:0,wrong:0,abnormal:0};
    const key = keys.get(fact) ?? (fact.completed_at ? id + ":at:" + fact.completed_at : "");
    if (!Number.isSafeInteger(id) || summary.total >= CANDY_WINDOW_SIZE || !key || seen.has(key)) continue;
    seen.add(key);
    summary.total++;
    if (fact.error_marker === "wrong_answer" && !fact.reachability_only) summary.wrong++;
    else if (!fact.quality_ok || fact.reachability_only) summary.abnormal++;
    summaries.set(id,summary);
  }
  return summaries;
}
