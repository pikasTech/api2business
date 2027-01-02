import {accountingAggregate} from "../../../../src/accounting-aggregate";
import {readFileSync} from "node:fs";
import {DateTime} from "luxon";
import type {AdminHttpClient} from "../../../../src/admin-http-client";
import type {AppConfig} from "../../../../src/config";
import {fundingParameter,parseWechatPricing,wechatRevenueSql} from "../../../../src/wechat-revenue";

type Options = {start:string|null;end:string|null;file:string|null;includeRecords:boolean;affectedOnly:boolean};
type FundingConfig = Pick<AppConfig["ranking"],"wechatPricing"|"balanceUnitCny"|"timezone">;

function windowTime(value:string|null,zone:string,flag:string) {
  const date = value && DateTime.fromISO(value,{zone});
  if (!date || !date.isValid) throw Error("observability funding 需要有效的 "+flag+" ISO 时间");
  return date.toUTC().toISO()!;
}

export function fundingAuditSql(details:boolean,affectedOnly:boolean) {
  const records = details ? `,COALESCE(jsonb_agg(jsonb_build_object(
    'id',credit_id,'userId',user_id,'usedAt',used_at,'units',amount,'cny',cash,
    'estimated',estimated,'bindingMismatch',mismatch)
    ORDER BY used_at,credit_id) ${affectedOnly ? "FILTER (WHERE estimated OR mismatch OR cash IS NULL)" : ""},'[]'::jsonb) AS records` : "";
  return `WITH credits AS (${wechatRevenueSql("$1::timestamptz","$2::timestamptz","$3")}),
    audited AS (SELECT c.*, (e.id IS NOT NULL AND NOT c.matched_entry) AS mismatch FROM credits c
      LEFT JOIN jsonb_to_recordset($3::text::jsonb->'entries') e(id bigint) ON e.id=c.credit_id)
    SELECT count(*)::int AS adjustments,count(*) FILTER (WHERE matched_entry)::int AS matched,
      count(*) FILTER (WHERE mismatch)::int AS mismatches,
      count(*) FILTER (WHERE estimated)::int AS estimated,
      count(*) FILTER (WHERE cash IS NULL)::int AS missing,
      COALESCE(sum(amount) FILTER (WHERE cash=0 AND amount>0),0) AS free_units,
      COALESCE(sum(amount),0) AS net_units,COALESCE(sum(cash),0) AS known_cny
      ${records} FROM audited`;
}

export async function auditFunding(client:Pick<AdminHttpClient,"sub2ApiRead">,config:FundingConfig,options:Options) {
  const start = windowTime(options.start,config.timezone,"--start");
  const end = windowTime(options.end,config.timezone,"--end");
  if (start>=end) throw Error("observability funding 的 --start 必须早于 --end");
  let pricing=config.wechatPricing;
  if (options.file) {
    const raw = readFileSync(options.file,"utf8");
    let input;
    try { input=JSON.parse(raw); }
    catch (cause) { throw Error("无法解析微信核对文件 "+options.file+"，需要 JSON 对象",{cause}); }
    pricing=parseWechatPricing(input?.wechatPricing);
    if (!pricing || Object.keys(input).length!==1) throw Error("核对文件仅接受 wechatPricing 对象");
  }
  const details=options.includeRecords || options.affectedOnly;
  const query=await client.sub2ApiRead({
    key:"users.funding-audit:"+crypto.randomUUID(),kind:"users.usage",
    sql:fundingAuditSql(details,options.affectedOnly),
    parameters:[start,end,fundingParameter(pricing,config.balanceUnitCny)],
    priority:"manual",cacheMode:"bypass-cache",
  });
  const {row,number,integer}=accountingAggregate(query.rows,"微信核对");
  if (details && !Array.isArray(row.records)) throw Error("微信核对缺少入账明细 records");
  const missing=integer("missing"), mismatches=integer("mismatches"), knownCny=number("known_cny");
  const errors = [missing && missing+" 笔缺少折算价",mismatches && mismatches+" 笔用户或额度不匹配"].filter(Boolean);
  return {ok:!errors.length,error:errors.length ? errors.join("，")+"，用 --affected-only 定位" : null,
    source:options.file ? "preview" : "local-config",start,end,queryCompletedAt:query.queryCompletedAt,
    adjustments:integer("adjustments"),matched:integer("matched"),estimated:integer("estimated"),mismatches,missing,
    freeUnits:number("free_units"),netUnits:number("net_units"),knownCny,revenueCny:missing ? null : knownCny,
    ...(details ? {records:row.records} : {})};
}
