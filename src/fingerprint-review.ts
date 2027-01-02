import { fingerprintScores } from "./probe-outcomes";

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

// The sampling decision precedes the request. Use the round clock, never the
// time of a later replay or the end of a potentially slow HTTP response.
export function idleSkipIssue(x: Row, roundAt: number): string | null {
  const plan = x.fingerprintSampling;
  if (!row(plan) || plan.reason !== "idle_previous_low" || plan.scheduled !== false) return null;
  if (x.selection !== "rotation" || x.businessIdle !== true || x.hotAccountRequestCount !== 0)
    return "not_idle_rotation";
  if (x.qualityOk !== true || x.ordinaryLogRecorded !== true) return "ordinary_unconfirmed";
  if (x.fingerprint != null) return "unexpected_fingerprint";
  if (!finite(plan.intervalSeconds) || plan.intervalSeconds <= 0 ||
      !finite(plan.idleWindowSeconds) || plan.idleWindowSeconds <= 0) return "missing_interval";
  const age = roundAt - Date.parse(String(plan.lastFingerprintAt));
  if (!Number.isFinite(age) || age < 0) return "invalid_reference_time";
  return age >= plan.intervalSeconds * 1000 ? "expired_reference" : null;
}

// Count observations over the requested interval. The live ranking uses its own rolling window.
export class FingerprintReview {
  private readonly attempted = new Set<number>();
  private readonly scored = new Set<number>();
  private readonly reasons = new Map<string, number>();
  private readonly invalid = new Set<number>();
  private readonly cache = {hit:0, miss:0, unknown:0, readTokens:0};
  private readonly noScores: string[] = [];
  private groups = 0;
  private sent = 0;
  private valid = 0;
  private low = 0;
  private missing = 0;
  private scheduled = 0;
  private skipped = 0;
  private readonly idleIssues = new Map<string,number>();
  private readonly idle = {scheduled:0, skipped:0};
  private readonly samplingReasons = new Map<string, number>();

  constructor(private readonly threshold?: number) {}

  round(operationId: string, evidence: Row[], roundAt: number) {
    const before = this.valid;
    let candy = false;
    for (const x of evidence) {
      if (x.mode !== "codex-candy") continue;
      const id = Number(x.accountId);
      const plan = x.fingerprintSampling;
      if (row(plan) && typeof plan.reason === "string") {
        this.samplingReasons.set(plan.reason, (this.samplingReasons.get(plan.reason) ?? 0) + 1);
        const issue = idleSkipIssue(x, roundAt);
        if (issue) {
          this.idleIssues.set(issue,(this.idleIssues.get(issue) ?? 0)+1);
          this.invalid.add(id);
        }
        if (!issue && plan.scheduled === false && x.fingerprint == null && x.qualityOk === true && x.ordinaryLogRecorded === true) {
          if (plan.reason === "idle_previous_low") this.idle.skipped++;
          this.skipped++;
          continue;
        }
        if (plan.scheduled !== true) this.invalid.add(id);
        else {
          if (plan.reason === "idle_previous_low") this.idle.scheduled++;
          this.scheduled++;
        }
      }
      candy = true;
      if (x.fingerprint == null) { this.missing++; continue; }
      this.groups++;
      const fp = x.fingerprint;
      if (!row(fp) || typeof fp.reason !== "string" || !fp.reason || !Array.isArray(fp.requests)) {
        this.invalid.add(id);
        continue;
      }
      this.reasons.set(fp.reason, (this.reasons.get(fp.reason) ?? 0) + 1);
      if (fp.requests.length) {
        this.sent++;
        this.attempted.add(id);
        if (fp.stream !== true || fp.cacheMode !== "full" || !fp.cachePrefixFingerprint ||
            fp.cachePrefixFingerprint !== x.cachePrefixFingerprint || fp.reason.startsWith("skipped_")) this.invalid.add(id);
      }
      for (const hop of fp.requests) {
        if (!row(hop)) this.invalid.add(id);
        if (hop?.cacheHit === true) this.cache.hit++;
        else if (hop?.cacheHit === false) this.cache.miss++;
        else this.cache.unknown++;
        if (Number.isSafeInteger(hop?.cacheReadTokens) && hop.cacheReadTokens > 0)
          this.cache.readTokens += hop.cacheReadTokens;
      }
      if (fp.reason !== "scored") continue;
      // Reuse the scorer's three-response, model, reference and alias checks per group.
      const sample = fingerprintScores([{trigger_type:"automatic",mode:x.mode,account_id:id,
        model:x.model,fingerprint:fp}], this.threshold ?? 0).get(id);
      if (!sample) { this.invalid.add(id); continue; }
      this.valid++;
      this.scored.add(id);
      this.low += sample.low;
    }
    if (candy && before === this.valid) this.noScores.push(operationId);
  }

  summary() {
    return {sampling:{scheduled:this.scheduled, skipped:this.skipped, idle:this.idle, idleIssues:Object.fromEntries(this.idleIssues), reasons:Object.fromEntries(this.samplingReasons)},
      groups:this.groups, withoutFingerprint:this.missing, attempted:this.sent, unsent:this.groups-this.sent,
      attemptedAccounts:this.attempted.size, scored:this.valid, scoredAccounts:this.scored.size,
      threshold:this.threshold ?? null, low:this.threshold == null ? null : this.low,
      reasons:Object.fromEntries(this.reasons), requests:this.cache.hit+this.cache.miss+this.cache.unknown,
      cache:this.cache, invalidAccountIds:[...this.invalid], roundsWithoutScores:this.noScores.length,
      latestWithoutScores:this.noScores[0] ?? null};
  }
}

export function checkPlanPenalties(changes: Row[]) {
  const mismatches: number[] = [];
  let checked = 0;
  for (const change of changes) {
    const {baseCombinedScore:base, combinedScore:score, candy, fingerprint} = change;
    if (base == null && score == null) continue;
    const penalty = (item: unknown) => item == null ? 0 : row(item) ? item.penalty : undefined;
    const first = penalty(candy);
    const second = penalty(fingerprint);
    checked++;
    if (!finite(base) || !finite(score) || !finite(first) || !finite(second)
        || Math.abs(base - score - first - second) > 0.0001) mismatches.push(Number(change.accountId));
  }
  return {checked,mismatches};
}
