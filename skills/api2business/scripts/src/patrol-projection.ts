import {summarizeUpstreamSchedulingSnapshot} from "./upstream-scheduling-snapshot-summary";

type Row = Record<string,unknown>;

function object(value:unknown):Row {
  return value && typeof value==="object" && !Array.isArray(value) ? value as Row : {};
}
function rows(value:unknown) {
  return Array.isArray(value) ? value.map(object) : null;
}
function pick(value:unknown, names:string[]) {
  const row=object(value);
  return Object.fromEntries(names.map(key=>[key,row[key]??null]));
}
function sample(items:Row[]|null, names:string[],limit:number) {
  if (!items) return null;
  return {total:items.length,omitted:Math.max(0,items.length-limit),
    items:items.slice(0,limit).map(item=>pick(item,names))};
}

export function sourceError(r:Row) {
  const error=object(r.error);
  return [error.code??r.code,typeof r.error==="string"?r.error:error.message??r.message]
    .filter(v=>typeof v==="string" && v.trim()).join(": ") || "来源缺少成功回执";
}

export function reportSummary(r:Row) {
  const {id,window,capturedAt,sub2api,api2business,wallets,cost}=r;
  if (!id || !window) throw new Error("报告缺少 ID 或窗口");
  const sub=object(sub2api),api=object(api2business),stalls=object(r.consumptionStalls);
  const signals=rows(stalls.records)?.filter(a=>a.classification==="consumption-stalled");
  const groups=new Map<string,{reasonCodes:unknown;accountIds:unknown[]}>();
  for(const a of signals??[]) {
    const key=JSON.stringify(a.reasonCodes??null);
    const group=groups.get(key)??{reasonCodes:a.reasonCodes??null,accountIds:[]};
    group.accountIds.push(a.accountId);
    groups.set(key,group);
  }
  return {
    id,window,capturedAt,
    channels:r.channels??{status:"not_recorded",complete:false,channels:null},
    ultraFast:r.ultraFast??null,
    sub2api:{
      ...pick(sub.taskScope,["scope","requests","failed","successPercent","ttftP95Ms","ttftKnown","ttftMissing",
        "successSlo","ttftSlo","sourceCoverage","excludedLunaRequests","missingRequestIdRecords"]),
      ...pick(sub,["excludedAdminRecords","excludedAudioRecords","excludedProbeRecords","excludedBusinessLimitRecords"]),
    },
    // Full-system attribution is not scoped to the Luna-excluded SLO.
    allSub2api:{
      ...pick(sub,["requests","failed","recoveredRequests"]),
      families:sample(rows(sub.errorFamilies),["family","requests"],8),
      platforms:sample(rows(sub.platforms),["platform","requests","failed","ttft_known","ttft_p95_ms"],12),
    },
    api2business:{
      ...pick(api,["requests","failed","non5xxSlo","latencySlo","latency_p95_ms","httpFailureSummary"]),
      coverage:pick(api.coverage,["complete","failedWrites","windowSeconds","coveredSeconds","unlocatedFailedWrites"]),
      failures:sample(rows(api.httpFailures),["path","status","completed_at","duration_ms"],3),
    },
    wallets:pick(wallets,["observedAt","walletCount","unknownWallets","staleWallets","sharedWallets","knownBalanceUsd"]),
    cost:pick(cost,["knownCostCny","coveragePercent","missingRecords","complete"]),
    upstreamMargin:r.upstreamMargin??null,
    stalls:stalls.summary??null,
    stalledAccounts:signals?[...groups.values()]:null,
  };
}

function availableProviders(accounts:Row[]|null,groupIds:unknown) {
  if(!accounts || !Array.isArray(groupIds) || !groupIds.length) return null;
  const members=accounts.filter(a=>Array.isArray(a.groupIds) && a.groupIds.some(id=>groupIds.includes(id)));
  const available=members.filter(a=>a.currentlyAvailable===true);
  const providers=new Set<string>();
  let unknownProviders=0;
  for(const a of available) {
    const url=typeof a.baseUrl==="string" ? URL.parse(a.baseUrl) : null;
    if(url?.hostname) providers.add(url.hostname);
    else unknownProviders++;
  }
  return {members:members.length,available:available.length,providers:[...providers],unknownProviders,
    unknownMembership:accounts.filter(a=>!Array.isArray(a.groupIds)).length,
    unknownAvailability:members.filter(a=>typeof a.currentlyAvailable!=="boolean").length};
}

export function snapshotSummary(raw:Row,scope:string,stalled:Set<unknown>|null,ultraGroups?:unknown) {
  if(raw.scope!==scope) throw new Error("快照作用域不匹配");
  const summary=summarizeUpstreamSchedulingSnapshot(raw);
  const data=object(summary.data), original=object(raw.data);
  const rounds=rows(original.priorityHistory)?.filter(row=>row.trigger_type==="automatic")??[];
  const current=rounds[0];
  const previous=rounds.find(row=>row.created_at!==current?.created_at && (!current?.id || row.id!==current.id));
  const accounts=rows(original.accounts);
  const cache=object(raw.cache),sections=object(cache.sections);
  const failedSections=Array.isArray(cache.failedSections)?cache.failedSections:[];
  const failedSources=Object.fromEntries(failedSections.map(key=>[key,pick(sections[key],["state","observedAt","error"])]));
  const failures=accounts?.filter(a=>Number(a.failureRequests)>0)
    .sort((a,b)=>Number(b.failureRequests)-Number(a.failureRequests));
  return {
    ...pick(data,["status","complete","refreshedAt","accountCount","schedulableCount","currentlyAvailableCount","gradeCounts"]),
    ...(scope==="codex"?{ultraFastNow:availableProviders(accounts,ultraGroups)}:{}),
    pool:pick(data.poolQuality,["score","grade","observedAttempts","failureRate","ttftP95Ms","sampledAt","sampleStale"]),
    probeHealth:pick(data.probeHealth,["state","passed","repeatedFailures"]),
    cache:summary.cache,failedSources:failedSections.length?failedSources:undefined,
    priority:current?pick(current,["created_at","status","verified_count","applied_count","changed_count",
      "failed_count","failure_reason","score_error","automation_blocked_reasons","blocked_reasons","recovery_action","write_mode"]):null,
    previousAutomaticAt:previous?.created_at??null,
    errors:data.errors,
    failingAccounts:sample(failures??null,["accountId","grade","observedAttempts","failureRequests","ttftP95Ms","currentlyAvailable"],3),
    available:sample(accounts?.filter(a=>a.currentlyAvailable===true)??null,["accountId","grade"],6),
    stalledNow:stalled && accounts ? accounts.filter(a=>stalled.has(a.accountId))
      .map(a=>pick(a,["accountId","priority","currentlyAvailable","schedulable"])) : null,
  };
}

export function probeSummary(r:Row) {
  const distribution=Object.entries(object(r.distribution));
  const top=Object.fromEntries(distribution.map(([key,items])=>
    [key,rows(items)?.slice(0,3).map(item=>pick(item,["key","label","knownCostCny","requests","costSharePercent","coveragePercent"]))??null]));
  return {...pick(r,["asOf","timezone","coverage","budget"]),
    days:rows(r.days)?.map(day=>pick(day,["day","knownCostCny","missingRecords","coveragePercent","dayComplete"]))??null,
    top,omitted:Object.fromEntries(distribution.map(([key,items])=>[key,Array.isArray(items)?Math.max(0,items.length-3):null]))};
}
