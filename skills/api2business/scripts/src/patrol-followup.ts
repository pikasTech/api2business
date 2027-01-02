import {fundingParameter} from "../../../../src/wechat-revenue";
import {summarizeWorkflowStatus} from "./workflow-status-summary";
import {readPatrol} from "./patrol";
import {sourceError,reportSummary} from "./patrol-projection";
import {reserves} from "./patrol-reserves";
import {DateTime} from "luxon";
import type {AdminHttpClient} from "../../../../src/admin-http-client";
import type {AppConfig} from "../../../../src/config";
import {userRankingParameters, userRankingQuery} from "../../../../src/user-ranking-database";
import {summarizeScoreRanking} from "./score-ranking-summary";

type Row=Record<string,any>;
type Client=Pick<AdminHttpClient,"observationCosts"|"observationGet"|"rankScores"|"upstreamTemplateCheck"|"upstreamRechargeCandidates"|
  "upstreamJob"|"observationProbeCosts"|"upstreamSchedulingV2Snapshot"|"upstreamUsageCacheRead"|"idleProbeCoverage"|"sub2ApiRead">;
const fields=(r:Row, names:string[])=>Object.fromEntries(names.map(key=>[key,r[key]??null]));
const presentFields=(r:Row, names:string[])=>Object.fromEntries(names
  .filter(key=>r[key]!==undefined)
  .map(key=>[key,r[key]??null]));

function record(value:unknown):Row {
  return value && typeof value==="object" && !Array.isArray(value) ? value as Row : {};
}

function bounded(value:unknown, limit=10) {
  const items=Array.isArray(value) ? value : [];
  return {items:items.slice(0,limit),total:items.length,omitted:Math.max(0,items.length-limit)};
}

function boundedFields(value:unknown, names:string[], limit=10) {
  const boundedValue=bounded(value,limit);
  return {...boundedValue,items:boundedValue.items.map(item=>presentFields(record(item),names))};
}

export function beijingWindow(window:Row) {
  const local=(value:string)=>DateTime.fromISO(value,{zone:"Asia/Shanghai"});
  const start=local(window.start),end=local(window.end);
  if(!start.isValid || !end.isValid || start>=end) throw new Error("报告窗口无效");
  return {start:start.toISO(),end:end.toISO(),midnight:end.startOf("day").toUTC().toISO()};
}

async function today(client:Client,config:AppConfig,window:ReturnType<typeof beijingWindow>) {
  const policy=config.lottery.eligibility;
  const normalize=(items:string[])=>items.map(v=>v.trim().toLowerCase()).filter(Boolean);
  if (!window.midnight || !window.end) throw new Error("报告窗口无效");
  const parameters = userRankingParameters(window.midnight, window.end, window.midnight, [], config.ranking.relayApiKeyIds);
  parameters.push(fundingParameter());
  const filterIndex = parameters.push(JSON.stringify({
    statuses: normalize(policy.statuses),
    roles: normalize(policy.excludedRoles),
    internal: normalize(config.ranking.internalIdentities),
    fields: policy.identityFields,
    excluded: normalize(policy.excludedIdentities),
  }));
  const query=await client.sub2ApiRead({
    key:JSON.stringify(["patrol.today",window.end]),kind:"users.daily-ranking",priority:"manual",cacheMode:"bypass-cache",
    sql:`WITH eligible AS (${userRankingQuery})
      SELECT count(*)::int AS users, COALESCE(sum(requests),0)::bigint AS requests,
        COALESCE(sum(tokens),0)::bigint AS tokens, COALESCE(sum(actual_cost),0)::numeric AS actual_cost
      FROM eligible
      CROSS JOIN jsonb_to_record($${filterIndex}::jsonb)
        AS policy(statuses text[], roles text[], internal text[], fields text[], excluded text[])
      WHERE lower(trim(status))=ANY(policy.statuses)
      AND lower(trim(COALESCE(role,'')))<>ALL(policy.roles)
      AND NOT ARRAY[lower(trim(username)),lower(trim(email)),lower(trim(split_part(email,'@',1)))] && policy.internal
      AND NOT ARRAY[CASE WHEN 'username'=ANY(policy.fields) THEN lower(trim(username)) END,
        CASE WHEN 'email'=ANY(policy.fields) THEN lower(trim(email)) END,
        CASE WHEN 'emailLocalPart'=ANY(policy.fields) THEN lower(trim(split_part(email,'@',1))) END] && policy.excluded`,
    parameters,
  });
  if(!query.rows[0]) throw new Error("用户用量无汇总行");
  return query.rows[0];
}

type Options={
  resume?:boolean;
  summary?:boolean;
  only?:string|null;
  workflowId?:string|null;
};

export async function followup(client:Client,config:AppConfig,id:string,scopes:string[],usage:(value:Row)=>Row,options:Options={}) {
  if (!id || !scopes.length) throw new Error("followup 需要 --id 和 --scope");
  const {workflowId,only,resume}=options;
  const sources=["report","probeCosts","today","scores","templates","recharge","reserves","quota",
    ...scopes.flatMap(s=>["coverage."+s,"snapshot."+s])];
  const selected=only?new Set(only.split(",").map(key=>key.trim())):null;
  if(selected && ([...selected].some(key=>!sources.includes(key)) || resume || workflowId))
    throw new Error("--only 使用逗号分隔，不与 --resume、--workflow-id 合用，可选 "+sources.join(", "));
  const started=Date.now();
  const report:Row=await client.observationGet(id);
  if(report.ok!==true) throw new Error(`报告读取失败：${sourceError(report)}`);
  if(report.id!==id) throw new Error("报告 ID 不符");
  const beijing=beijingWindow(report.window);
  const reportMs=Date.now()-started;
  const observedAt=new Date().toISOString();
  const snapshots=[...new Set(scopes)].filter(scope=>resume || selected?.has("snapshot."+scope));
  const probeCosts=resume || selected?.has("probeCosts")===true;
  const patrol=snapshots.length || probeCosts
    ? await readPatrol(client,snapshots,report.window.start,report.window.end,async()=>report,probeCosts)
    : null;
  const errors:Record<string,string>={...patrol?.errors};
  const elapsedMs:Record<string,number>={...patrol?.elapsedMs,report:reportMs};
  const results:Row={};
  async function read(key:string,get:()=>Promise<Row>,project:(r:Row)=>Row) {
    if(selected && !selected.has(key)) return;
    const began=Date.now();
    try {
      const raw=await get();
      if(raw.ok===false && !(key.startsWith("coverage.") && !raw.error && Number.isInteger(raw.missingCount) && raw.missingCount>0)) errors[key]=sourceError(raw);
      results[key]=project(raw);
    } catch(error) {
      errors[key]??=error instanceof Error?error.message:String(error);
    } finally {
      elapsedMs[key]=Date.now()-began;
    }
  }
  await read("today",()=>today(client,config,beijing),r=>r);
  await read("scores",()=>client.rankScores(100,null,null),r=>fields(summarizeScoreRanking(r),
    ["refreshedAt","accountCount","gradeCounts","schedulableCount","currentlyAvailableCount","refreshError"]));
  await read("templates",()=>client.upstreamTemplateCheck([]),r=>fields(r,["targetCount","verifiedCount","misalignedCount","skippedCount"]));
  await read("recharge",()=>client.upstreamRechargeCandidates(),r=>({
    ...fields(r,["candidateCount","recommendedCount","omittedCandidateCount"]),
    review:r.candidates.filter((a:Row)=>["recharge-priority","recharge-review"].includes(a.recommendation))
      .map((a:Row)=>fields(a,["accountId","platform","baseUrl","recommendation","balanceCny","anchorAt","reason"]))
  }));
  await read("reserves",()=>client.observationCosts(),r=>reserves(r,
    config.operations.upstreamManagement.rechargeCandidates.retiredSuppliers,results.recharge?.review??[]));
  const reserve=results.reserves;
  if(reserve?.issues.length || reserve?.omittedWallets>0)
    errors.reserves??=[...reserve.issues,`省略钱包 ${reserve.omittedWallets}`].join(" / ");
  // Give the existing batch time to finish during independent reads.
  if(workflowId) await read("workflow",()=>client.upstreamJob(workflowId),r=>{
    if(r.workflowId!==workflowId) throw new Error("额度工作流 ID 不符");
    if(r.result!=null && r.result.operation!=="usage") throw new Error("非额度工作流");
    const summary=summarizeWorkflowStatus(r);
    return presentFields(summary,["ok","workflowId","state","terminal","error","resultOk","resultStatus",
      "targetCount","succeeded","failed","quotaProviderCoverage","quotaRefreshGroups","quotaWindowCoverage","lowQuotaWarningCount","failedResultGroupCount"]);
  });
  await read("quota",()=>client.upstreamUsageCacheRead([]),r=>{
    const schedulable=r.results.filter((a:Row)=>a.schedulable===true);
    return fields(usage({...r,results:schedulable}),["cachedAt","providerCoverage"]);
  });
  for(const scope of new Set(scopes)) await read("coverage."+scope,()=>client.idleProbeCoverage(120,scope),r=>{
    if(r.scope!==scope) throw new Error("覆盖作用域不匹配");
    return fields(r,["ok","observedAt","targetCount","coveredCount","missingCount","actionableMissingCount","exemptErrorCount"]);
  });
  if((resume || workflowId) && results.recharge && reserve && !options.summary) {
    const included=new Set(reserve.advice.map((item:Row)=>item.walletKey));
    results.recharge.review=results.recharge.review.map((item:Row)=>included.has(item.walletKey)
      ? fields(item,["accountId","platform","baseUrl","recommendation","reason","balanceCny","anchorAt","walletKey"])
      : item);
  }
  return {ok:!Object.keys(errors).length,id,beijing,observedAt,errors,elapsedMs,
    report:resume?patrol?.report:(selected?.has("report")?reportSummary(report):undefined),
    snapshots:patrol?.snapshots,probeCosts:patrol?.probeCosts,results};
}

export function summarizeFollowup(value:Row,limit=3):Row {
  const results=record(value.results);
  const recharge=record(results.recharge);
  const reserves=record(results.reserves);
  const quota=record(results.quota);
  const review=boundedFields(recharge.review,[
    "accountId","walletKey","platform","baseUrl","recommendation","reason","balanceCny","anchorAt","sourceAt",
    "freshness","recent24HoursCny","basis","partial","gapCny","walletSchedulable",
  ],limit);
  const advice=boundedFields(reserves.advice,[
    "walletKey","platforms","sourceAt","freshness","conflict","remainingCny","recent24HoursCny",
    "recentMissing","basis","partial","forecastCny","budgetCny","gapCny","provisionalReserveCny",
    "walletSchedulable",
  ],limit);
  const issues=bounded(reserves.issues,limit);
  const providers=boundedFields(quota.providerCoverage,[
    "provider","accountCount","schedulableAccountCount","attemptedCount","succeededCount","failedCount","windows",
  ],limit);
  const cachedAt=bounded(quota.cachedAt,limit);
  const coverage=Object.fromEntries(Object.entries(results)
    .filter(([key])=>key.startsWith("coverage.")));
  return {
    ...fields(value,["ok","id","beijing","observedAt","target","canonicalUrl","transport","elapsedMs"]),report:value.report,
    snapshots:value.snapshots,probeCosts:value.probeCosts,errors:value.errors??{},
    results:{
      ...coverage,workflow:results.workflow,
      today:results.today??null,
      scores:results.scores??null,
      templates:results.templates??null,
      recharge:{
        ...fields(recharge,["candidateCount","recommendedCount","omittedCandidateCount"]),
        review:review.items,
        reviewTotal:review.total,
        reviewOmitted:review.omitted,
      },
      reserves:{
        ...fields(reserves,["capturedAt","window","walletCount","omittedWallets"]),
        issues:issues.items,
        issuesTotal:issues.total,
        issuesOmitted:issues.omitted,
        advice:advice.items,
        adviceTotal:advice.total,
        adviceOmitted:advice.omitted,
      },
      quota:{
        cachedAt:cachedAt.items,
        cachedAtTotal:cachedAt.total,
        cachedAtOmitted:cachedAt.omitted,
        providerCoverage:providers.items,
        providerCoverageTotal:providers.total,
        providerCoverageOmitted:providers.omitted,
      },
    },
  };
}
