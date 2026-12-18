import { DateTime } from "luxon";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { Sub2ApiUser } from "./types";

export type UsageDay = { date: string; actualCost: number; requests: number; tokens: number };

export async function collectUserUsageTrend(
  reads: Sub2ApiReadClient,
  now: Date,
  timezone: string,
  days: 7 | 30,
  excluded: (user: Sub2ApiUser) => boolean,
) {
  const local = DateTime.fromJSDate(now, { zone: timezone }).startOf("day");
  const start = local.minus({ days: days - 1 });
  const parameters = [start.toUTC().toISO(), local.plus({ days: 1 }).toUTC().toISO(), timezone];
  const result = await reads.query<Record<string, unknown>>({
    key: JSON.stringify(["users.usage-trend", ...parameters]),
    kind: "users.usage-trend",
    sql: `SELECT to_char(l.created_at AT TIME ZONE $3, 'YYYY-MM-DD') AS date,
      u.id, u.username, u.email, u.role, u.status,
      COALESCE(SUM(l.actual_cost), 0)::numeric AS actual_cost,
      COUNT(DISTINCT COALESCE(l.request_id, 'usage:' || l.id::text))::int AS requests,
      COALESCE(SUM(l.input_tokens + l.output_tokens), 0)::bigint AS tokens
      FROM usage_logs l JOIN users u ON u.id = l.user_id
      LEFT JOIN api_keys k ON k.id=l.api_key_id
      LEFT JOIN groups g ON g.id=l.group_id
      WHERE LOWER(COALESCE(k.name,'')) NOT LIKE 'api2business-probe-%'
        AND LOWER(COALESCE(g.name,'')) NOT LIKE 'api2business-probe-%'
        AND l.created_at >= $1::timestamptz AND l.created_at < $2::timestamptz
        AND u.deleted_at IS NULL
        AND LOWER(COALESCE(u.role, '')) <> 'admin'
        AND u.email <> 'monitor-user@sub2api.platform-infra.local'
        AND u.email NOT LIKE 'api2business-probe-%@sub2api.platform-infra.local'
      GROUP BY date, u.id ORDER BY date, u.id`,
    parameters,
    priority: "manual",
    cacheMode: "bypass-cache",
  });
  const points: UsageDay[] = Array.from({ length: days }, (_, index) => ({
    date: start.plus({ days: index }).toISODate()!, actualCost: 0, requests: 0, tokens: 0,
  }));
  const byDate = new Map(points.map((point) => [point.date, point]));
  for (const row of result.rows) {
    const user: Sub2ApiUser = {
      id: Number(row.id), username: String(row.username ?? ""), email: String(row.email ?? ""),
      role: String(row.role ?? ""), status: String(row.status ?? ""), balance: 0,
    };
    if (excluded(user)) continue;
    const point = byDate.get(String(row.date));
    if (!point) continue;
    point.actualCost += Number(row.actual_cost ?? 0);
    point.requests += Number(row.requests ?? 0);
    point.tokens += Number(row.tokens ?? 0);
  }
  return { days, timezone, startDate: points[0]!.date, endDate: points.at(-1)!.date, points,
    queryCompletedAt: result.queryCompletedAt, databaseQueries: result.cached ? 0 : 1 };
}
