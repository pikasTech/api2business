import {DateTime} from "luxon";
import type { UsageTrend } from "../../../../src/user-usage-trend";

const fields = ["records","salesAdjustmentCny","revenueCny","costCny","profitCny"] as const;
type Field = typeof fields[number];
type Totals = Record<Field, number|null>;
const resetFields = ["resetRecords","resetUnits","resetCny","resetFallbackRecords"] as const;
type ResetTotals = Record<typeof resetFields[number],number>;
type Summary = Totals & Pick<UsageTrend["points"][number],"probeCostCny"|keyof ResetTotals>;

export function missingMetric(row:Summary) {
  return [...fields,...resetFields,"probeCostCny" as const].find(field=>!Number.isFinite(row[field]));
}

export function baseline(row:Totals) {
  const delta = row.salesAdjustmentCny;
  if (delta == null || !Number.isFinite(delta)) return null;
  const revenueCny = row.revenueCny == null ? null : row.revenueCny - delta;
  const profitCny = row.profitCny == null ? null : row.profitCny - delta;
  return {revenueCny, profitCny, margin:revenueCny && revenueCny>0 && profitCny!==null ? profitCny/revenueCny : null};
}

// Compare only results of the same request. The live day can change between calls.
export function checkMargin({points,routes,resets}:UsageTrend) {
  const errors:string[] = [];
  const totals=new Map<string,Totals>();
  const receipts=new Map<string,ResetTotals>();
  const start = DateTime.fromISO(points[0]?.date ?? "",{zone:"UTC"});
  for (const [index,point] of points.entries()) {
    if (!start.isValid || point.date !== start.plus({days:index}).toISODate()) {
      errors.push("业务日期缺失、重复或不连续 "+point.date);
    }
    receipts.set(point.date,{resetRecords:0,resetUnits:0,resetCny:0,resetFallbackRecords:0});
    totals.set(point.date,{records:0,salesAdjustmentCny:0,revenueCny:0,costCny:0,profitCny:0});
  }
  if (!Array.isArray(routes)) return {ok:false,days:points.length,routeCount:null,errors:["缺少销售明细 routes"]};
  if (!Array.isArray(resets)) return {ok:false,days:points.length,routeCount:routes.length,errors:["缺少重置到账明细 resets"]};
  const seen = new Set<string>();
  for (const {creditId,date,units,unitCny,fallback} of resets) {
    const row = receipts.get(date);
    if (!row) { errors.push("重置日期超出汇总 "+date); continue; }
    if (!creditId || seen.has(creditId)) { errors.push(date+" 重置到账编号缺失或重复"); continue; }
    seen.add(creditId);
    if (!Number.isFinite(units) || units<=0 || unitCny==null || !Number.isFinite(unitCny) || unitCny<0
      || typeof fallback!=="boolean" || (fallback && unitCny!==points.find(p=>p.date===date)?.balanceUnitCny)) {
      errors.push(date+" 重置额度或折算单价无效");
      continue;
    }
    row.resetRecords++;
    row.resetUnits+=units;
    row.resetCny+=units*unitCny;
    if (fallback) row.resetFallbackRecords++;
  }
  for (const route of routes) {
    const total = totals.get(route.date);
    if (!total) { errors.push("明细日期超出汇总 "+route.date); continue; }
    for (const field of fields) {
      const current = total[field], value = route[field];
      total[field] = current===null || value===null || !Number.isFinite(value) ? null : current+value;
    }
  }
  for (const day of points) {
    const total = totals.get(day.date)!;
    const compare=(label:string,a:number|null,b:number|null)=>{
      if (a===null || b===null || !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a-b)>1e-6) {
        errors.push(day.date+" "+label+" 应为 "+a+"，实得 "+b);
      }
    };
    const reset = receipts.get(day.date)!;
    for (const field of resetFields) compare(field,day[field],reset[field]);
    for (const field of fields) {
      let sum = total[field];
      if (sum!==null && (field==="profitCny" || field==="revenueCny" || field==="salesAdjustmentCny")) sum-=reset.resetCny;
      if (field==="profitCny" && sum!==null) sum=day.probeCostCny===null ? null : sum-day.probeCostCny;
      compare(field,day[field],sum);
    }
    const {actualCost,balanceUnitCny,salesAdjustmentCny,revenueCny,costCny,probeCostCny} = day;
    compare("折算收入",revenueCny,!Number.isFinite(actualCost) || balanceUnitCny==null || salesAdjustmentCny==null ? null : actualCost*balanceUnitCny+salesAdjustmentCny);
    if (revenueCny!=null && revenueCny>0 && day.profitCny!=null) {
      compare("毛利率",day.profitCny/revenueCny,day.margin);
    } else if (day.margin!==null) {
      errors.push(day.date+" 净收入非正或依据不足时毛利率应为空");
    }
    compare("扣探活后毛利",day.profitCny,revenueCny==null || costCny==null || probeCostCny==null ? null : revenueCny-costCny-probeCostCny);
  }
  return {ok:errors.length===0,days:points.length,routeCount:routes.length,resetCount:resets.length,errors};
}
