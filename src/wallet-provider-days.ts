type Row = Record<string,unknown>;
const number = (v:unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const count = (v:unknown) => Number.isSafeInteger(v) ? number(v) : null;

// Project only explicit daily totals. Never substitute lifetime totals, derived
// counters or zeroes for fields the provider did not return.
export function providerDays(payload:unknown) {
  const data = (payload as {daily_usage?:{items?:unknown}} | null)?.daily_usage;
  const items = Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item:Row) => {
    const date = item?.date;
    if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date) return [];
    return [{date,requests:count(item.requests ?? item.request_count ?? item.total_requests),
      input:count(item.input_tokens),output:count(item.output_tokens),tokens:count(item.total_tokens),
      cacheRead:count(item.cache_read_tokens),cacheWrite:count(item.cache_write_tokens),
      basis:number(item.cost),actual:number(item.actual_cost)}];
  });
}
