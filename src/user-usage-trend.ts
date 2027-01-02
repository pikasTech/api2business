import { probeUserSql } from "./probe-identity";
import { usageWithResets, fundingParameter, type WechatPricing } from "./wechat-revenue";
import { detailGroup, detailSelect, pricedUsage, rankingAggregatesSql } from "./user-ranking-database";
import { usageAmounts, usageMargin, reportMargin } from "./usage-margin";
import { DateTime } from "luxon";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { Sub2ApiUser } from "./types";

export type UsageDay = { date: string; actualCost: number; requests: number; tokens: number };

export async function collectUserUsageTrend(
  reads: Sub2ApiReadClient,
  now: Date,
  timezone: string,
  days: number,
  excluded: (user: Sub2ApiUser) => boolean,
  rates: Record<string, unknown>[] = [],
  unit?: number,
  isSelf: (user: Sub2ApiUser) => boolean = () => false,
  relayIds: number[] = [],
  sharedDayRows?: {rows: Record<string, unknown>[]; queryCompletedAt: string}, details=false, pricing?:WechatPricing,
) {
  const local = DateTime.fromJSDate(now, { zone: timezone }).startOf("day");
  const start = local.minus({ days: days - 1 });
  const since = start.toUTC().toISO(), until = local.plus({ days: 1 }).toUTC().toISO();
  const result = sharedDayRows ?? await reads.query<Record<string, unknown>>({
    key: JSON.stringify(["users.usage-trend", since, until, timezone]),
    kind: "users.usage-trend",
    sql: `${pricedUsage(rates.some(r=>r.review),details,"trend")}, grouped_usage AS (
        SELECT (l.created_at AT TIME ZONE $4)::date AS local_day, l.user_id, l.is_iq,
          ${details ? detailSelect : ""} ${rankingAggregatesSql}
        FROM priced l GROUP BY local_day, l.user_id, l.is_iq${details ? detailGroup : ""}
      ), ${usageWithResets("$4",details)}
      SELECT to_char(usage.local_day, 'YYYY-MM-DD') AS date, usage.*,
        u.username, u.email, u.role, u.status, ${probeUserSql} AS is_probe
      FROM usage JOIN users u ON u.id=usage.user_id WHERE u.deleted_at IS NULL`,
    parameters: [since, until, JSON.stringify(rates), timezone, JSON.stringify(relayIds), fundingParameter(pricing,unit)],
    setupStatements: ["SET LOCAL jit = off", "SET LOCAL random_page_cost = 1"],
    priority: "manual",
    cacheMode: "bypass-cache",
  });
  const points: UsageDay[] = Array.from({ length: days }, (_, index) => ({
    date: start.plus({ days: index }).toISODate()!, actualCost: 0, requests: 0, tokens: 0,
  }));
  const daily = new Map(points.map(point => [point.date, [] as ReturnType<typeof usageAmounts>[]]));
  const personal = new Map(points.map(point => [point.date, [] as ReturnType<typeof usageAmounts>[]]));
  const probes = new Map(points.map(point => [point.date, [] as Record<string, unknown>[]]));
  const byDate = new Map(points.map((point) => [point.date, point]));
  type Amounts = ReturnType<typeof usageAmounts>;
  type Receipt = {creditId:string;units:number;unitCny:number|null;fallback:boolean};
  const resets: (Receipt & {date:string})[] = [];
  const byUser = new Map<string,Amounts>();
  const routes = new Map<string,{date:string;accountId:number|null;model:string;rate:number|null;amounts:Amounts[];users:string[]}>();
  for (const row of result.rows) {
    if (row.is_probe) {
      if (!row.is_detail) probes.get(String(row.date))?.push(row);
      continue;
    }
    const user: Sub2ApiUser = {
      id: Number(row.user_id ?? row.id), username: String(row.username ?? ""), email: String(row.email ?? ""),
      role: String(row.role ?? ""), status: String(row.status ?? ""), balance: 0,
    };
    if (row.is_detail) {
      if (isSelf(user) || user.role.toLowerCase()==="admin" || excluded(user)) continue;
      const date=String(row.date), model=String(row.model ?? "");
      const accountId=row.account_id==null ? null : Number(row.account_id);
      const rate=row.rate_multiplier==null ? null : Number(row.rate_multiplier);
      const key=JSON.stringify([date,accountId,model,rate]);
      if (!routes.has(key)) routes.set(key,{date,accountId,model,rate,amounts:[],users:[]});
      routes.get(key)!.users.push(date+"/"+user.id);
      routes.get(key)!.amounts.push(usageAmounts(row));
      continue;
    }
    if (isSelf(user)) {
      personal.get(String(row.date))?.push(usageAmounts(row));
      continue;
    }
    if (user.role.toLowerCase() === "admin" || excluded(user)) continue;
    const point = byDate.get(String(row.date));
    if (!point) continue;
    const amounts = usageAmounts(row);
    daily.get(point.date)!.push(amounts);
    if (details) {
      byUser.set(point.date+"/"+user.id, amounts);
      for (const receipt of (row.reset_details ?? []) as Receipt[]) resets.push({...receipt,date:point.date});
    }
    point.actualCost += Number(row.actual_cost ?? 0);
    point.requests += Number(row.requests ?? 0);
    point.tokens += Number(row.tokens ?? 0);
  }
  const sales = new Map([...daily].map(([date,amounts]) => [date,usageMargin(amounts,unit)]));
  return { days, timezone, reviewVersion:undefined as string|undefined, startDate: points[0]!.date, endDate: points.at(-1)!.date,
    ...(details ? {resets,routes:[...routes.values()].map(({amounts,users,...scope})=>{
      const e=usageMargin(amounts,unit,sales.get(scope.date)!.matchedRate,users.map(id=>byUser.get(id)!));
      return {...scope,...e};
    })} : {}),
    points: points.map(point => {
      const self = usageMargin(personal.get(point.date)!);
      return { ...point, selfCostCny:self.costCny, selfRecords:self.records, selfMissingRecords:self.missingRecords,
        ...reportMargin(sales.get(point.date)!, probes.get(point.date)!) };
    }),
    queryCompletedAt: result.queryCompletedAt, databaseQueries: sharedDayRows || ("cached" in result && result.cached) ? 0 : 1 };
}

export type UsageTrend = Awaited<ReturnType<typeof collectUserUsageTrend>>;

// A prior window's final day was still open. Always recompute it if it overlaps.
export function closedUsageDays(prior: UsageTrend | undefined, local: DateTime, days: 7 | 30) {
  if (!prior || prior.timezone !== local.zoneName || prior.days !== days
    || !Array.isArray(prior.points) || prior.points.length !== days) return [];
  const start = local.minus({days: days - 1});
  const offset = prior.points.findIndex(point => point?.date === start.toISODate());
  if (offset < 0 || offset >= days - 1) return [];
  const overlap = prior.points.slice(offset);
  if (overlap.at(-1)?.date !== prior.endDate || !overlap.every((point, index) =>
    point?.date === start.plus({days:index}).toISODate()
    && point.profitCny !== undefined && point.selfCostCny !== undefined && point.probeCostCny !== undefined
    && point.iqTestCostCny !== undefined && point.resetCny !== undefined
    && point.resetRecords !== undefined && point.resetUnits !== undefined && point.resetFallbackRecords !== undefined)) return [];
  return overlap.slice(0, -1);
}
