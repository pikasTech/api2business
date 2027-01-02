import {DateTime} from "luxon";
import type { UsageTrend } from "../../../../src/user-usage-trend";

const fields = ["records","salesAdjustmentCny","revenueCny","costCny","profitCny"] as const;
type Field = typeof fields[number];
type Totals = Record<Field, number|null>;
type Summary = Totals & {probeCostCny:number|null};

export function missingMetric(row:Summary) {
  return [...fields,"probeCostCny" as const].find(field=>!Number.isFinite(row[field]));
}

export function baseline(row:Totals) {
  const delta = row.salesAdjustmentCny;
  if (delta == null || !Number.isFinite(delta)) return null;
  const revenueCny = row.revenueCny == null ? null : row.revenueCny - delta;
  const profitCny = row.profitCny == null ? null : row.profitCny - delta;
  return {revenueCny, profitCny, margin:revenueCny && revenueCny>0 && profitCny!==null ? profitCny/revenueCny : null};
}

// Compare only results of the same request. The live day can change between calls.
export function checkMargin({points,routes}:UsageTrend) {
  const errors:string[] = [];
  const totals=new Map<string,Totals>();
  const start = DateTime.fromISO(points[0]?.date ?? "",{zone:"UTC"});
  for (const [index,point] of points.entries()) {
    if (!start.isValid || point.date !== start.plus({days:index}).toISODate()) {
      errors.push("业务日期缺失、重复或不连续 "+point.date);
    }
    totals.set(point.date,{records:0,salesAdjustmentCny:0,revenueCny:0,costCny:0,profitCny:0});
  }
  if (!Array.isArray(routes)) return {ok:false,days:points.length,routeCount:null,errors:["缺少销售明细 routes"]};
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
    for (const field of fields) {
      const sum = total[field];
      const actual = field==="profitCny" && sum!==null && day.probeCostCny!==null ? sum-day.probeCostCny : sum;
      compare(field,day[field],actual);
    }
    const {actualCost,balanceUnitCny,salesAdjustmentCny,revenueCny,costCny,probeCostCny} = day;
    compare("折算收入",revenueCny,!Number.isFinite(actualCost) || balanceUnitCny==null || salesAdjustmentCny==null ? null : actualCost*balanceUnitCny+salesAdjustmentCny);
    compare("扣探活后毛利",day.profitCny,revenueCny==null || costCny==null || probeCostCny==null ? null : revenueCny-costCny-probeCostCny);
  }
  return {ok:errors.length===0,days:points.length,routeCount:routes.length,errors};
}
