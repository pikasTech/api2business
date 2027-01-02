import { boundedErrorMessage } from "../../../../src/operation-error";
import { FingerprintReview } from "../../../../src/fingerprint-review";
import { fingerprintScores } from "../../../../src/probe-outcomes";

type Row = Record<string, unknown>;
const row = (value:unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const list = (v:unknown): Row[] => Array.isArray(v) ? v.filter(row) : [];
const at = (value:unknown) => Date.parse(String(value));

// Use only the scheduling snapshot already requested for verification. Never infer
// a write from a nearby timestamp, a matching priority, or a passing candy result.
export function hotProbeReview(snapshot:Row, since:number, limit:number, ids:number[], threshold:number) {
  const data = row(snapshot.data) ? snapshot.data : {};
  const history = row(data.probeHistory) ? data.probeHistory : {};
  const scoreAt = data.refreshedAt ?? null;
  const priorities = list(data.priorityHistory);
  const seen = new Set<string>();
  const rounds = list(history.records).filter(r => {
    if (r.triggerType !== "automatic" || !(at(r.startedAt) >= since) ||
        typeof r.operationId !== "string" || !r.operationId || seen.has(r.operationId)) return false;
    seen.add(r.operationId);
    return true;
  }).sort((a,b) => at(b.startedAt)-at(a.startedAt)).slice(0,limit).map(r => {
    const evidence = list(r.requestEvidence);
    const counts = {hot:0,recovery:0,rotation:0,unknown:0};
    for (const {selection} of evidence) {
      if (selection === "hot" || selection === "recovery" || selection === "rotation") counts[selection]++;
      else counts.unknown++;
    }
    const plan = priorities.find(p => p.trigger_type === "automatic" && p.probe_operation_id === r.operationId);
    const transitions = list(plan?.probe_transitions);
    const delay = at(plan?.completed_at)-at(r.completedAt);
    const fp = new FingerprintReview(threshold);
    fp.round(String(r.operationId), evidence, at(r.startedAt));
    const summary = fp.summary();
    const accounts = evidence.flatMap(e => {
      const accountId = Number(e.accountId);
      const change = transitions.find(t => t.accountId === accountId);
      if (ids.length ? !ids.includes(accountId) : !change && e.selection !== "hot" && e.selection !== "recovery") return [];
      const sample = fingerprintScores([{trigger_type:"automatic",account_id:accountId,
        mode:e.mode,model:e.model,fingerprint:e.fingerprint}], threshold).get(accountId);
      return [{accountId,selection:e.selection ?? null,requests:e.hotAccountRequestCount ?? null,
        model:e.model ?? null,httpStatus:e.httpStatus ?? null,candy:e.qualityOk ?? null,error:e.errorMarker ?? null,
        fingerprintSampling:e.fingerprintSampling, fingerprint:row(e.fingerprint) ? e.fingerprint.reason : null, confidence:sample?.confidence ?? null,
        transition:change ? {before:change.before,desired:change.desired,selected:change.selected,
          held:change.held,passes:change.passes,required:change.required,reason:change.reason} : null}];
    });
    return {operationId:r.operationId,startedAt:r.startedAt,completedAt:r.completedAt,status:r.status,
      attempted:r.attempted,failed:r.failed,counts,accounts,
      errorSummary:r.errorSummary ? boundedErrorMessage(r.errorSummary) : null,
      missingEvidence:typeof r.attempted === "number" ? Math.max(0,r.attempted-evidence.length) : null,
      fingerprint:{sampling:summary.sampling,scored:summary.scored,low:summary.low,withoutFingerprint:summary.withoutFingerprint,
        reasons:summary.reasons,invalidAccountIds:summary.invalidAccountIds,cache:summary.cache},
      priority:plan ? {id:plan.id,status:plan.status,changed:plan.changed_count,verified:plan.verified_count,
        error:plan.score_error ?? plan.failure_reason ?? null,completedAt:plan.completed_at,
        afterRoundMs:delay >= 0 ? delay : null,
        scoreUpdated: Number.isFinite(at(scoreAt)) && Number.isFinite(at(plan.completed_at))
          ? at(scoreAt) >= at(plan.completed_at) : null} : null};
  });
  return {scoreAt,threshold,historyAvailable:history.ok !== false && Array.isArray(history.records),
    historyError:history.error ? boundedErrorMessage(history.error) : null, observed:rounds.length,rounds};
}
