import { fingerprintScores } from "../../../../src/probe-outcomes";

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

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

  constructor(private readonly threshold?: number) {}

  round(operationId: string, evidence: Row[]) {
    const before = this.valid;
    let candy = false;
    for (const x of evidence) {
      if (x.mode !== "codex-candy") continue;
      candy = true;
      const id = Number(x.accountId);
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
    return {groups:this.groups, withoutFingerprint:this.missing, attempted:this.sent, unsent:this.groups-this.sent,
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
