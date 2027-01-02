import { FingerprintReview, idleSkipIssue } from "./fingerprint-review";
import { addCost, emptyMetrics, metricsRow, probePricer } from "./observability-probe-costs";
import { probeRequestHops } from "./observability-source-coverage";
import { validFingerprints } from "./probe-outcomes";

type Row = Record<string,any>;
type Window = {start:string; end:string; seconds:number; boundary:"[start,end)"};
type Hop = {scope:string; automatic:boolean; fingerprint:boolean; billed:number; cost:number|null};
type Question = {answer:Row; hops:Hop[]};
const round = (n:number) => Number(n.toFixed(6));
const referenceKey = (scope:string,e:Row,at:string) => JSON.stringify([scope,e.accountId,e.model,at]);

function indexEvidence(entries:Row[]) {
  const aliases = new Map<string,Hop|null>();
  const rounds = new Map<string,{row:Row; questions:Question[]}>();
  const references = new Map<string,Hop[]>();
  for (const entry of entries) {
    const {operation_id:id,scope,trigger_type:trigger} = entry;
    const at = new Date(entry.started_at).getTime();
    if (!id || !scope || !["automatic","manual"].includes(trigger) || !Number.isFinite(at))
      throw Error("探活轮次身份或时间缺失");
    const group = rounds.get(id) ?? {row:entry,questions:[] as Question[]};
    rounds.set(id,group);
    if (entry.evidence == null) continue;
    const e = typeof entry.evidence === "string" ? JSON.parse(entry.evidence) : entry.evidence;
    if (!Number.isSafeInteger(e.accountId) || e.accountId <= 0) throw Error("探活题缺少账号编号");
    const automatic = trigger === "automatic";
    const hops = probeRequestHops({evidence:e}).map(({fingerprint,requestId,clientRequestId})=>{
      const hop:Hop = {scope,automatic,fingerprint,billed:0,cost:0};
      for (const name of new Set([requestId,clientRequestId,clientRequestId && "client:"+clientRequestId])) {
        if (!name) continue;
        const key = e.accountId+":"+name;
        // Ambiguous aliases cannot establish attribution. Each ledger row
        // belongs to the platform total exactly once even in this case.
        aliases.set(key,aliases.has(key) ? null : hop);
      }
      return hop;
    });
    group.questions.push({answer:e,hops});
    if (automatic && e.qualityOk === true && e.ordinaryLogRecorded === true && e.fingerprint?.completedAt &&
        !validFingerprints([{mode:e.mode,account_id:e.accountId,trigger_type:trigger,
          model:e.model,fingerprint:e.fingerprint}]).next().done) {
      references.set(referenceKey(scope,e,e.fingerprint.completedAt),hops.filter(x=>x.fingerprint));
    }
  }
  return {aliases,rounds,references};
}

function group() {
  return {total:emptyMetrics(),ordinary:emptyMetrics(),fingerprint:emptyMetrics(),cacheHits:0,
    cacheUnknown:0,rounds:0,questions:0,missingQuestions:0,failedRounds:0,
    ordinaryHops:0,fingerprintHops:0,withoutDebit:0};
}
function summarize(g:ReturnType<typeof group>, seconds:number) {
  const {ordinary,fingerprint,total,...counts} = g;
  const billed = metricsRow(total);
  return {...counts,...billed,ordinary:metricsRow(ordinary),fingerprint:metricsRow(fingerprint),
    knownCostPerQuestionCny:g.questions && billed.knownRecords ? round(total.knownCostCny/g.questions) : null,
    costPerHourCny:billed.costCny == null ? null : round(total.knownCostCny*3600/seconds),
    costPerQuestionCny:billed.costCny == null || !g.questions || g.missingQuestions || g.withoutDebit
      ? null : round(total.knownCostCny/g.questions)};
}

export function compareProbeCosts(rows:Row[],entries:Row[],cache:Row[],window:Window,
    scope:string|null,platform?:string,threshold?:number) {
  const {aliases,rounds,references} = indexEvidence(entries);
  const price = probePricer(cache);
  const start = Date.parse(window.start), end = Date.parse(window.end), prior = start-(end-start);
  const buckets = () => ({total:emptyMetrics(),iqTest:emptyMetrics(),automatic:group(),manual:group(),
    otherScopes:emptyMetrics(),unmatched:emptyMetrics(),unmatchedPlatform:emptyMetrics(),ambiguous:0});
  const before = buckets(), after = buckets();
  const charged = new Set<string>();
  for (const row of rows) {
    const time = new Date(row.created_at).getTime();
    if (row.id == null || !Number.isFinite(time)) throw Error("探活账单缺少流水编号或时间");
    if (time >= end || charged.has(String(row.id))) continue;
    charged.add(String(row.id));
    const resolution = price(row);
    const hop = row.is_iq || !row.request_id ? undefined : aliases.get(row.account_id+":"+row.request_id);
    if (hop) {
      hop.billed++;
      hop.cost = resolution.missingRecords || hop.cost == null ? null : hop.cost+resolution.knownCostCny;
    }
    if (time < prior) continue; // Only the skip estimate may use earlier evidence.
    const dest = time < start ? before : after;
    const add = (target:ReturnType<typeof emptyMetrics>) =>
      addCost(target,{...row,accountId:row.account_id},resolution);
    add(dest.total);
    if (row.is_iq) add(dest.iqTest);
    else if (!hop) {
      add(dest.unmatched);
      if (hop === null) dest.ambiguous++;
      if (platform && row.platform === platform) add(dest.unmatchedPlatform);
    } else if (scope && hop.scope !== scope) add(dest.otherScopes);
    else {
      const g = hop.automatic ? dest.automatic : dest.manual;
      add(g.total);
      add(hop.fingerprint ? g.fingerprint : g.ordinary);
      if (row.cache_read_tokens == null) g.cacheUnknown++;
      else if (Number(row.cache_read_tokens)>0) g.cacheHits++;
    }
  }
  function report(dest:ReturnType<typeof buckets>,from:number,to:number) {
    const review = new FingerprintReview(threshold);
    let skipped = 0, matched = 0, estimate = 0, referenceRequests = 0;
    for (const [id,{row,questions}] of rounds) {
      const at = new Date(row.started_at).getTime();
      if (at < from || at >= to || (scope && row.scope !== scope)) continue;
      const automatic = row.trigger_type === "automatic";
      const g = automatic ? dest.automatic : dest.manual;
      g.rounds++;
      g.questions += questions.length;
      g.missingQuestions += Math.max(0,Number(row.attempted_count ?? 0)-questions.length);
      if (row.status === "failed") g.failedRounds++;
      if (automatic) review.round(id,questions.map(q=>q.answer),at);
      for (const {answer:e,hops} of questions) {
        for (const h of hops) {
          if (h.fingerprint) g.fingerprintHops++;
          else g.ordinaryHops++;
          if (!h.billed) g.withoutDebit++;
        }
        const plan = e.fingerprintSampling;
        if (!automatic || plan?.reason !== "idle_previous_low" || plan.scheduled !== false) continue;
        skipped++;
        const ref = references.get(referenceKey(row.scope,e,plan.lastFingerprintAt));
        if (idleSkipIssue(e,at) || !ref || ref.length !== 3 || ref.some(h=>h.billed !== 1 || h.cost == null)) continue;
        matched++;
        referenceRequests += ref.length;
        estimate += ref.reduce((sum,h)=>sum+h.cost!,0);
      }
    }
    return {start:new Date(from).toISOString(),end:new Date(to).toISOString(),
      total:metricsRow(dest.total),iqTest:metricsRow(dest.iqTest),
      automatic:summarize(dest.automatic,window.seconds),manual:summarize(dest.manual,window.seconds),
      otherScopes:metricsRow(dest.otherScopes),unmatched:metricsRow(dest.unmatched),
      unmatchedPlatform:platform ? {platform,...metricsRow(dest.unmatchedPlatform)} : null,
      ambiguous:dest.ambiguous,fingerprint:review.summary(),
      idleEstimate:{skipped,matched,referenceRequests,missing:skipped-matched,
        estimatedAvoidedCny:matched && matched === skipped ? round(estimate) : null}};
  }
  const previous = report(before,prior,start), current = report(after,start,end);
  const delta = (a:number|null,b:number|null) => a == null || b == null ? null : round(b-a);
  return {scope,window,previous,current,delta:{
    totalCostCny:delta(previous.total.costCny,current.total.costCny),
    automaticCostCny:delta(previous.automatic.costCny,current.automatic.costCny),
    automaticPerQuestionCny:delta(previous.automatic.costPerQuestionCny,current.automatic.costPerQuestionCny),
    automaticPerHourCny:delta(previous.automatic.costPerHourCny,current.automatic.costPerHourCny),
  }};
}
