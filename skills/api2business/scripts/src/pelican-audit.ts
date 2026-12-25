import {Database} from "bun:sqlite";
import {readFileSync} from "node:fs";
import {DateTime} from "luxon";
import type {AdminHttpClient} from "../../../../src/admin-http-client";
import type {AppConfig} from "../../../../src/config";
import {pelicanPath, readSamples} from "../../../../src/pelican";
import {galleryKeyName, MONITOR_EMAIL} from "../../../../src/probe-identity";

type Client = Pick<AdminHttpClient, "sub2ApiRead" | "priorityHistory">;
type Sample = ReturnType<typeof readSamples>[number];
type Usage = {
  account_id:string|number|null; created_at:string; duration_ms:number|null; reasoning_effort:string;
  upstream_model:string|null; input_tokens:number; output_tokens:number; cache_read_tokens:number|null;
  hits:number; total:number|null;
};
const sql = readFileSync(new URL("../pelican-audit.sql",import.meta.url),"utf8");
const tolerance = 2000;
const iso = (ms:number) => new Date(ms).toISOString();

export function auditSlots(id:string) {
  return [...new Set(id.split(",").map(item => {
    const value = item.trim();
    const slot = /^\d+$/.test(value) ? Number(value)
      : /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      ? DateTime.fromISO(value,{setZone:true}).toMillis() : NaN;
    if (!Number.isSafeInteger(slot) || slot <= 0 || slot > 8640000000000000)
      throw Error("pelican audit --id 需正整数毫秒标识或带时区的 ISO 时间，多个值用逗号分隔");
    return slot;
  }))];
}

function account(row:Usage) {
  const id = Number(row.account_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function evidence(row:Usage) {
  return {accountId:account(row),at:row.created_at,upstreamModel:row.upstream_model,
    effort:row.reasoning_effort,durationMs:row.duration_ms,inputTokens:row.input_tokens,
    outputTokens:row.output_tokens,cacheReadTokens:row.cache_read_tokens};
}

export function attribute(rows:Usage[], end:number, duration:number, effort:string, completed?:number) {
  const matches = rows.filter(r => r.reasoning_effort === effort && r.duration_ms != null &&
    Math.abs(r.duration_ms-duration) <= tolerance && Math.abs(Date.parse(r.created_at)-end) <= tolerance);
  // The fifth row is an overflow marker. Never claim uniqueness from a truncated set.
  const overflow = rows.length >= 5;
  const ambiguous = matches.length > 1 || (overflow && Date.parse(rows[4].created_at) <= end+tolerance);
  const draw = !ambiguous && matches.length === 1 && account(matches[0]) ? matches[0] : null;
  const drawing = {state:ambiguous?"ambiguous":draw?"matched":"missing",request:draw && evidence(draw)} as const;
  const hops = rows.filter(r => r !== draw && r.reasoning_effort === "low" && Date.parse(r.created_at) >= end-tolerance);
  let previous = end;
  const contiguous = hops.every(r => {
    const at = Date.parse(r.created_at);
    const valid = r.duration_ms != null && r.duration_ms >= 0 && at >= previous-tolerance &&
      Math.abs(at-r.duration_ms-previous) <= tolerance;
    previous = at;
    return valid;
  });
  const state = completed !== 3 ? "incomplete" : ambiguous || overflow || hops.length > 3 ? "ambiguous"
    : !draw || hops.length < 3 || !hops.every(account) ? "missing" : !contiguous ? "ambiguous"
    : new Set(hops.map(account)).size === 1 ? "matched" : "mixed";
  const requests = state === "matched" || state === "mixed" ? hops.map(evidence) : [];
  return {drawing, fingerprint:{state,accountId:state === "matched"?account(hops[0]):null,requests},
    counts:draw && draw.total != null ? {hits:draw.hits,total:draw.total} : null};
}

type Row = Record<string,unknown>;
export function adjacent(records:Row[], at:number) {
  const rounds = records.flatMap(r => {
    const c = r.account_change as Row | undefined;
    if (c?.profile !== "codex" || !Number.isFinite(Date.parse(String(r.created_at)))) return [];
    const fp = c.fingerprint as Row | undefined;
    const candy = c.candy_promotion as Row | undefined;
    return [{at:String(r.created_at),completedAt:r.completed_at,status:r.status,scoreSnapshotAt:r.score_snapshot_at,
      before:c.before_priority,desired:c.desired_priority,change:c.change,score:c.score,
      confidence:fp?.confidence,penalty:fp?.penalty,candyPassed:candy?.passed,candyRequired:candy?.required}];
  }).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  return {before:rounds.filter(r=>Date.parse(r.at)<=at).at(-1)??null,
    after:rounds.find(r=>Date.parse(r.at)>at)??null};
}

function failure(source:string,error:unknown) {
  const message = error instanceof Error ? error.message : "";
  const reason = message.match(/returned HTTP \d{3}|sub2api_read_[a-z_]+|transport failed|timeout|invalid response/i)?.[0];
  return {source,reason:reason ?? "read_failed"};
}

function localSamples(config:AppConfig) {
  using db = new Database(pelicanPath(config),{readonly:true});
  return readSamples(db,config.pelican!,Date.now(),true);
}

export async function auditPelican(client:Client, config:AppConfig, id:string|null) {
  if (!config.pelican) throw Error("pelican disabled");
  const cfg = config.pelican;
  const requested = id === null ? null : auditSlots(id);
  const samples = localSamples(config);
  const history = new Map<number, Row[] | ReturnType<typeof failure>>();
  let failed = false;
  async function inspect(sample:Sample) {
    const {slot,status,model,effort,fingerprint:fp} = sample;
    const attempt = sample.attempts?.at(-1);
    const base = {slot,time:iso(slot),status,model,effort,attemptStatus:attempt?.status};
    if (status !== "ready" || attempt?.status !== "ready" || attempt.durationMs == null)
      return {...base,state:"no_ready_attempt" as const};
    const end = attempt.startedAt + attempt.durationMs;
    const start = iso(slot-900000), until = iso(slot+900000);
    const windowEnded = Date.now() >= slot+900000;
    let rows:Usage[];
    try {
      const result = await client.sub2ApiRead<Usage>({
        key:`pelican:audit:${cfg.groupId}:${slot}:${end}`,kind:"pelican.audit",sql,
        parameters:[MONITOR_EMAIL,galleryKeyName,cfg.groupId,model,iso(end-tolerance),
          iso(end+cfg.timeoutMs+tolerance),start,until],priority:"manual",cacheMode:"bypass-cache",
      });
      if (!Array.isArray(result.rows) || result.rows.some(r=>!r || !Number.isFinite(Date.parse(r.created_at)))) throw Error("invalid response");
      rows = result.rows;
    } catch (error) {
      const issue = failure("usage",error);
      failed = true;
      return {...base,state:"unavailable" as const,issue};
    }
    const {drawing,fingerprint,counts} = attribute(rows,end,attempt.durationMs,effort,fp?.completed);
    const accountId = drawing.request?.accountId;
    let priority = null;
    if (accountId) {
      if (!history.has(accountId)) {
        try {
          const result = await client.priorityHistory(accountId);
          if (result.ok !== true || Number(result.account_id) !== accountId || !Array.isArray(result.records)
            || result.records.some(r=>!r?.account_change || !Number.isFinite(Date.parse(r.created_at))))
            throw Error("invalid response");
          history.set(accountId,result.records);
        } catch (error) {
          failed = true;
          history.set(accountId,failure("priority",error));
        }
      }
      const rounds = history.get(accountId)!;
      priority = Array.isArray(rounds) ? adjacent(rounds,attempt.startedAt) : {issue:rounds};
    }
    return {...base,state:drawing.state,attemptAt:iso(attempt.startedAt),drawing,
      fingerprint:{...fingerprint,confidence:fp?.confidence??null,reason:fp?.reason??null},
      traffic:{start,until,windowEnded,counts},priority};
  }
  const results: Array<Awaited<ReturnType<typeof inspect>> | {slot:number|null;state:"sample_missing"}> = [];
  for (const slot of requested ?? [samples[0]?.slot??null]) {
    const sample = samples.find(s=>s.slot===slot);
    results.push(sample ? await inspect(sample) : {slot,state:"sample_missing"});
  }
  return {ok:!failed && results.every(r=>r.state!=="sample_missing"),command:"pelican audit",
    mutation:false,groupId:cfg.groupId,results};
}

export function printAudit(report:Awaited<ReturnType<typeof auditPelican>>,url:string) {
  console.log(url,"group",report.groupId,"UTC  drawing  fingerprint  non-monitor  priority (before/after)");
  for (const row of report.results.slice(0,24)) {
    if (!("drawing" in row)) {
      console.log(row.slot??"latest",row.state,"issue" in row ? row.issue.reason : "status" in row ? row.status : "");
      continue;
    }
    const {drawing,fingerprint,traffic,priority} = row;
    const counts = traffic.counts;
    const rounds = !priority ? "?" : "issue" in priority ? priority.issue.reason :
      [priority.before,priority.after].map(r=>r ? r.at+" "+r.status+" "+r.before+"→"+r.desired : "?").join(" / ");
    console.log(row.time,drawing.request?.accountId??drawing.state,fingerprint.accountId??fingerprint.state,
      "confidence="+(fingerprint.confidence?.toFixed(4)??fingerprint.reason??"?"),
      counts ? counts.hits+"/"+counts.total : "?",traffic.windowEnded?"":"partial",rounds);
  }
  if (report.results.length>24) console.log("omitted",report.results.length-24,"use --json");
}
