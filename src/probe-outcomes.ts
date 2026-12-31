type Row = Record<string, unknown>;

export const CANDY_WINDOW_SIZE = 5;

export function candyPasses(candy: Row | null): number {
  const valid = candy?.valid;
  const wrong = candy?.wrong;
  const abnormal = candy?.abnormal ?? 0;
  if (typeof valid !== "number" || !Number.isInteger(valid) || valid < 0 || valid > CANDY_WINDOW_SIZE
    || typeof wrong !== "number" || !Number.isInteger(wrong) || wrong < 0 || wrong > valid
    || typeof abnormal !== "number" || !Number.isInteger(abnormal) || abnormal < 0 || wrong + abnormal > valid) return 0;
  return valid - wrong - abnormal;
}

// An older row may be the only link between two newer copies of the same
// request. Resolve aliases per account before limiting either scoring window.
export function requestKeys(facts: Row[]) {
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
  const attempts = candyAttempts(facts, keys);
  return { attempts, candy: scoreAttempts(attempts), reachability: recentProbeOutcomes(facts, keys) };
}

// Store returns newest first. Request aliases must not turn one failure into a streak.
export function recentProbeOutcomes(facts: Row[], keys = requestKeys(facts)) {
  const samples = new Map<number, Map<string, boolean>>();
  for (const fact of facts) {
    const id = Number(fact.account_id);
    if (!Number.isSafeInteger(id) || typeof fact.quality_ok !== "boolean") continue;
    if ((fact.cause != null || (fact.trigger_type === "automatic" && fact.mode === "codex-candy"))
      && excludedCause(fact)) continue;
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

// Score the same deduplicated attempts used by the dashboard and promotion.
function scoreAttempts(attempts: ReturnType<typeof candyAttempts>) {
  return new Map(Array.from(attempts).filter(([, value]) => value.total > 0).map(([id, {total, wrong, abnormal}]) => {
    const penalty = probePenalty(wrong + abnormal, total);
    return [id, { valid: total, wrong, abnormal, penalty }] as const;
  }));
}

export function candyScores(facts: Row[]) {
  return scoreAttempts(candyAttempts(facts));
}

export const upstreamProbeCauses = ["upstream-http","upstream-billing","upstream-link","dns","link-timeout"] as const;
const upstreamReasons = new Set<string>(upstreamProbeCauses);
const protocolReasons = new Set(["unexpected_text","call_count","call_type_mismatch","wrong_tool","missing_call_id",
  "invalid_payload","challenge_mismatch","receipt_mismatch"]);

function abnormalReason(fact: Row) {
  if (typeof fact.cause === "string" && upstreamReasons.has(fact.cause)) return fact.cause;
  if (typeof fact.error_marker === "string" && protocolReasons.has(fact.error_marker)) return fact.error_marker;
  return "protocol";
}

function excludedCause(fact: Row) {
  if (fact.cause === "platform-billing" || fact.cause === "billing" || fact.cause === "routing") return fact.cause;
  if (fact.cause === "unknown") return "unknown";
  if (typeof fact.cause === "string" && upstreamReasons.has(fact.cause)) return null;
  if (fact.reachability_only || (typeof fact.error_marker === "string" && /^(http_|timeout|transport_error|stream_timeout|stream_disconnected|sse_idle_timeout)/u.test(fact.error_marker))) return "unknown";
  return null;
}

type CandyAttempts = {
  total: number; wrong: number; abnormal: number;
  excluded?: { "platform-billing"?: number; billing: number; routing: number; unknown: number };
  reasons?: Record<string, number>;
};

export function candyAttempts(facts: Row[], keys = requestKeys(facts)) {
  const summaries = new Map<number, CandyAttempts>();
  const seen = new Set<string>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic") continue;
    const id = Number(fact.account_id);
    const summary: CandyAttempts = summaries.get(id) ?? {total:0,wrong:0,abnormal:0};
    const key = keys.get(fact) ?? (fact.completed_at ? id + ":at:" + fact.completed_at : "");
    if (!Number.isSafeInteger(id) || summary.total >= CANDY_WINDOW_SIZE || !key || seen.has(key)) continue;
    seen.add(key);
    summaries.set(id,summary);
    const excluded = excludedCause(fact);
    if (excluded) {
      summary.excluded ??= {billing:0, routing:0, unknown:0};
      summary.excluded[excluded] = (summary.excluded[excluded] ?? 0) + 1;
      continue;
    }
    summary.total++;
    if (fact.error_marker === "wrong_answer" && !fact.reachability_only) summary.wrong++;
    else if (!fact.quality_ok || fact.reachability_only) {
      summary.abnormal++;
      const reason = abnormalReason(fact);
      summary.reasons ??= {};
      summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
    }
  }
  return summaries;
}

export interface FingerprintScore {
  valid: number;
  low: number;
  penalty: number;
  threshold: number;
  model: string;
  confidence: number;
  bank: string;
}

// Each round already contains three independent replies. Never combine models or bank versions.
export function* validFingerprints(facts: Row[]) {
  const seen = new Set<string>();
  for (const fact of facts) {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic") continue;
    const fp = fact.fingerprint as Row | undefined;
    const id = Number(fact.account_id);
    if (!Number.isSafeInteger(id) || fp?.reason !== "scored" || fp.completed !== 3 ||
        typeof fp.model !== "string" || fp.model !== fact.model || typeof fp.bank !== "string" || !fp.bank ||
        typeof fp.confidence !== "number" || !(fp.confidence >= 0 && fp.confidence <= 1) ||
        !Array.isArray(fp.requests) || fp.requests.length !== 3) continue;
    const aliases = new Set<string>();
    const duplicateOrMissing = fp.requests.some(hop => {
      const keys = new Set([hop?.requestId, hop?.clientRequestId]
        .filter((k): k is string => typeof k === "string" && !!k.trim()).map(k => id + ":" + k.trim()));
      if (!keys.size) return true;
      for (const key of keys) {
        if (aliases.has(key) || seen.has(key)) return true;
        aliases.add(key);
      }
      return false;
    });
    if (duplicateOrMissing) continue;
    for (const key of aliases) seen.add(key);
    yield {fact, id, model:fp.model, bank:fp.bank, confidence:fp.confidence};
  }
}

export function fingerprintScores(facts: Row[], threshold: number) {
  const result = new Map<number, FingerprintScore>();
  for (const {id, model, bank, confidence} of validFingerprints(facts)) {
    const score = result.get(id) ?? {valid:0, low:0, penalty:0, threshold, confidence, model, bank};
    if (score.model !== model || score.bank !== bank || score.valid >= CANDY_WINDOW_SIZE) continue;
    score.valid++;
    if (confidence < threshold) score.low++;
    score.penalty = probePenalty(score.low, score.valid);
    result.set(id,score);
  }
  return result;
}

function probePenalty(failed: number, valid: number) {
  return 60 * failed / Math.max(3, valid);
}

interface HotQuality {
  held: boolean;
  reason: "candy" | "fingerprint";
  passes: number;
  required: number;
  operationId: string;
  model?: string;
  bank?: string;
}

// Replay durable automatic observations, oldest first. Losing traffic is not a recovery signal.
export function hotQualityStates(facts: Row[], threshold: number, required: number) {
  const states = new Map<number, HotQuality>();
  const keys = requestKeys(facts);
  const seen = new Set<string>();
  const ordered = facts.filter(fact => {
    if (fact.mode !== "codex-candy" || fact.trigger_type !== "automatic" ||
        !fact.selection || typeof fact.operation_id !== "string" || !fact.operation_id) return false;
    const key = keys.get(fact);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).reverse();
  const fingerprints = new Map(Array.from(validFingerprints(ordered), fp => [fp.fact, fp]));
  for (const fact of ordered) {
    const id = Number(fact.account_id);
    const state = states.get(id);
    if (fact.selection !== "hot" && !state?.held) continue;
    const fp = fingerprints.get(fact);
    const wrong = fact.quality_ok === false && fact.cause === "reply" && !fact.reachability_only
      && (fact.error_marker === "wrong_answer" || protocolReasons.has(String(fact.error_marker)));
    const operationId = String(fact.operation_id);
    if (wrong || (fp && fp.confidence < threshold)) {
      states.set(id, {held:true, reason:wrong ? "candy" : "fingerprint", passes:0, required, operationId});
    } else if (state?.held && fp && fact.quality_ok === true && !fact.reachability_only && !excludedCause(fact)) {
      if (state.model !== fp.model || state.bank !== fp.bank) state.passes = 0;
      state.model = fp.model;
      state.bank = fp.bank;
      state.passes++;
      state.held = state.passes < required;
      state.operationId = operationId;
    }
  }
  return states;
}
