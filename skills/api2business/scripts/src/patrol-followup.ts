import {reserves} from "./patrol-reserves";
import {DateTime} from "luxon";
import type {AdminHttpClient} from "../../../../src/admin-http-client";
import type {AppConfig} from "../../../../src/config";
import {userRankingQuery} from "../../../../src/user-ranking-database";
import {summarizeScoreRanking} from "./score-ranking-summary";

type Row=Record<string,any>;
type Client=Pick<AdminHttpClient,"observationCosts"|"observationGet"|"rankScores"|"upstreamTemplateCheck"|"upstreamRechargeCandidates"|
  "upstreamUsageCacheRead"|"idleProbeCoverage"|"sub2ApiRead">;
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

function sourceError(r:Row) {
  const error=r.error;
  return [error?.code??r.code,typeof error==="string"?error:error?.message??r.message]
    .filter(v=>typeof v==="string" && v.trim()).join(": ") || "来源返回 ok=false";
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
  const query=await client.sub2ApiRead({
    key:JSON.stringify(["patrol.today",window.end]),kind:"users.daily-ranking",priority:"manual",cacheMode:"bypass-cache",
    sql:`WITH eligible AS (${userRankingQuery})
      SELECT count(*)::int AS users, sum(requests)::bigint AS requests,
        sum(tokens)::bigint AS tokens, sum(actual_cost)::numeric AS actual_cost
      FROM eligible
      WHERE lower(trim(status))=ANY(ARRAY(SELECT jsonb_array_elements_text($4::jsonb))) AND lower(trim(role))<>ALL(ARRAY(SELECT jsonb_array_elements_text($5::jsonb)))
      AND NOT ARRAY[lower(trim(username)),lower(trim(email)),lower(trim(split_part(email,'@',1)))] && ARRAY(SELECT jsonb_array_elements_text($6::jsonb))
      AND NOT ARRAY[CASE WHEN 'username'=ANY(ARRAY(SELECT jsonb_array_elements_text($7::jsonb))) THEN lower(trim(username)) END,
        CASE WHEN 'email'=ANY(ARRAY(SELECT jsonb_array_elements_text($7::jsonb))) THEN lower(trim(email)) END,
        CASE WHEN 'emailLocalPart'=ANY(ARRAY(SELECT jsonb_array_elements_text($7::jsonb))) THEN lower(trim(split_part(email,'@',1))) END] && ARRAY(SELECT jsonb_array_elements_text($8::jsonb))`,
    parameters:[window.midnight,window.end,window.midnight,...[normalize(policy.statuses),normalize(policy.excludedRoles),
      normalize(config.ranking.internalIdentities),policy.identityFields,normalize(policy.excludedIdentities)].map(value=>JSON.stringify(value))]
  });
  if(!query.rows[0]) throw new Error("用户用量无汇总行");
  return query.rows[0];
}

export async function followup(client:Client,config:AppConfig,id:string,scopes:string[],usage:(value:Row)=>Row) {
  if (!id || !scopes.length) throw new Error("followup 需要 --id 和 --scope");
  const report:Row=await client.observationGet(id);
  if(report.ok!==true) throw new Error(`报告读取失败：${sourceError(report)}`);
  if(report.id!==id) throw new Error("报告 ID 不符");
  const beijing=beijingWindow(report.window);
  const errors:Record<string,string>={};
  const results:Row={};
  async function read(key:string,get:()=>Promise<Row>,project:(r:Row)=>Row) {
    try {
      const raw=await get();
      if(raw.ok===false && !(key.startsWith("coverage.") && !raw.error && Number.isInteger(raw.missingCount) && raw.missingCount>0)) errors[key]=sourceError(raw);
      results[key]=project(raw);
    } catch(error) {
      errors[key]??=error instanceof Error?error.message:String(error);
    }
  }
  const observedAt=new Date().toISOString();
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
  await read("quota",()=>client.upstreamUsageCacheRead([]),r=>{
    const schedulable=r.results.filter((a:Row)=>a.schedulable===true);
    return fields(usage({...r,results:schedulable}),["cachedAt","providerCoverage"]);
  });
  for(const scope of new Set(scopes)) await read("coverage."+scope,()=>client.idleProbeCoverage(120,scope),r=>{
    if(r.scope!==scope) throw new Error("覆盖作用域不匹配");
    return fields(r,["ok","observedAt","targetCount","coveredCount","missingCount","actionableMissingCount","exemptErrorCount"]);
  });
  return {ok:!Object.keys(errors).length,id,beijing,observedAt,results,errors};
}

export function summarizeFollowup(value:Row,limit=3):Row {
  const results=record(value.results);
  const recharge=record(results.recharge);
  const reserves=record(results.reserves);
  const quota=record(results.quota);
  const review=boundedFields(recharge.review,[
    "accountId","platform","baseUrl","recommendation","reason","balanceCny","anchorAt","sourceAt",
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
    ...fields(value,["ok","id","beijing","observedAt","target","canonicalUrl","transport"]),
    errors:value.errors??{},
    results:{
      ...coverage,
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
