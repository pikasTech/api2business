import type {UpstreamSchedulingV2Scope} from "./config";
import type {IdleProbeCandidate} from "./idle-account-probe";
import {CANDY_WINDOW_SIZE, requestKeys, validFingerprints} from "./probe-outcomes";

type Row = Record<string, unknown>;
export type FingerprintSampling = {
  reason: "history_unavailable" | "new" | "recovery" | "previous_low" | "model_change" |
    "unverified" | "recent_anomaly" | "hot" | "stable" | "warming" | "candy_anomaly" | "idle_previous_low";
  every: number | null;
  idleWindowSeconds?: number;
  intervalSeconds?: number;
  lastFingerprintAt?: string;
  round: number | null;
  scheduled: boolean;
};

export function idleFingerprintWindow(scope?: UpstreamSchedulingV2Scope) {
  return scope?.hotAccountProbeSlots && scope.fingerprintHotEvery && (scope.fingerprintStableEvery ?? 0) > 1 &&
    scope.fingerprintIdleIntervalSeconds ? scope.fingerprintIdleWindowSeconds ?? 0 : 0;
}

function idleRetest(scope: UpstreamSchedulingV2Scope, candidate: IdleProbeCandidate, rows: Row[],
  last: number, now: () => number): FingerprintSampling | undefined {
  const idleWindowSeconds = idleFingerprintWindow(scope);
  if (!idleWindowSeconds || candidate.selection !== "rotation" || candidate.businessIdle !== true ||
      candidate.hotAccountRequestCount !== 0 || last < 0) return;
  // Only a completed same-model group can start the clock. Planned skips never advance it.
  for (let i = 0; i <= last; i++) {
    const f = rows[i]!;
    if (f.model !== candidate.probeModel || f.quality_ok !== true || f.reachability_only !== false) return;
    if (i < last && (f.fingerprint_skipped !== true || f.fingerprint != null)) return;
  }
  const lastFingerprintAt = (rows[last]!.fingerprint as Row).completedAt;
  if (typeof lastFingerprintAt !== "string") return;
  const age = now() - Date.parse(lastFingerprintAt);
  if (!Number.isFinite(age) || age < 0) return;
  const intervalSeconds = scope.fingerprintIdleIntervalSeconds!;
  return {reason:"idle_previous_low", every:null, round:last+1, idleWindowSeconds,
    intervalSeconds, lastFingerprintAt, scheduled:age >= intervalSeconds*1000};
}

// Use durable, newest-first answers. A global tick would undersample accounts in rotation.
export function fingerprintSampler(scope: UpstreamSchedulingV2Scope, history: Row[] | null, now = Date.now) {
  const facts = (history ?? []).filter(f => f.mode === "codex-candy" && f.trigger_type === "automatic");
  const keys = requestKeys(facts);
  const seen = new Set<string>();
  const byAccount = new Map<number,Row[]>();
  const valid = new Set<Row>();
  const low = new Set<number>();
  for (const {fact, id, confidence} of validFingerprints(facts)) {
    valid.add(fact);
    if (confidence < scope.fingerprintThresholdPercent! / 100) low.add(id);
  }
  for (const fact of facts) {
    const id = Number(fact.account_id);
    const key = keys.get(fact) ?? (fact.completed_at ? id + ":at:" + fact.completed_at : "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const rows = byAccount.get(id) ?? [];
    rows.push(fact);
    byAccount.set(id, rows);
  }

  return (candidate: IdleProbeCandidate): FingerprintSampling => {
    const rows = byAccount.get(candidate.accountId) ?? [];
    const last = rows.findIndex(f => valid.has(f));
    const round = last < 0 ? null : last + 1;
    const full = (reason: FingerprintSampling["reason"]): FingerprintSampling =>
      ({reason, every:1, round, scheduled:true});
    if (!history) return full("history_unavailable");
    if (candidate.selection === "recovery" || candidate.recovering) return full("recovery");
    if (low.has(candidate.accountId)) {
      return idleRetest(scope, candidate, rows, last, now) ?? full("previous_low");
    }
    if (!rows.length) return full("new");
    if (round === null || rows.slice(0,last).some(f => f.fingerprint_skipped !== true)) return full("unverified");
    if (rows.slice(0,round).some(f => f.model !== candidate.probeModel)) return full("model_change");

    let passes = 0;
    for (const f of rows) {
      if (f.model !== candidate.probeModel || f.quality_ok !== true || f.reachability_only !== false) break;
      if (++passes === CANDY_WINDOW_SIZE) break;
    }
    if (passes < scope.candyMinimumPasses!) return full("recent_anomaly");
    const hot = candidate.selection === "hot" || (candidate.hotAccountRequestCount ?? 0) >= scope.hotAccountMinimumRequests!;
    const reason = hot ? "hot" : passes === CANDY_WINDOW_SIZE ? "stable" : "warming";
    const every = reason === "stable" ? scope.fingerprintStableEvery! : scope.fingerprintHotEvery!;
    return {reason, every, round, scheduled:round >= every};
  };
}

// A failed candy never waits for the scheduled sample. Transport stops remain in runFingerprint.
export function afterCandy(plan: FingerprintSampling, candy: Row): FingerprintSampling {
  return !plan.scheduled && (candy.qualityOk !== true || candy.ordinaryLogRecorded !== true)
    ? {...plan, reason:"candy_anomaly", scheduled:true} : plan;
}
