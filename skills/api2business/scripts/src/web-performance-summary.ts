import { record, type Row } from "./web-capture-evidence";

type Source = "probe" | "browser";
function counter(row: Row, name: string) {
  const count = row[name];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
    throw new Error(`网页遥测缺少有效的 ${name} 计数`);
  return count;
}

function timing(items: unknown, name: string) {
  const raw = record(items)?.[name];
  if (raw == null) return null;
  const item = record(raw);
  if (!item) throw new Error(`网页遥测指标无效 ${name}`);
  const count = counter(item, "count");
  if (count === 0) return null;
  const { p50, p95 } = item;
  if (typeof p50 !== "number" || !Number.isFinite(p50) || p50 < 0 ||
      typeof p95 !== "number" || !Number.isFinite(p95) || p95 < p50) throw new Error(`网页遥测分位数无效 ${name}`);
  return { count, p50, p95 };
}

function group(raw: unknown) {
  const row = record(raw);
  if (!row || (row.source !== "probe" && row.source !== "browser") ||
    typeof row.page !== "string" || typeof row.revision !== "string" || typeof row.viewport !== "string")
    throw new Error("网页遥测缺少来源、版本、页面或初始视口");
  const visits = counter(row,"visits"), ready = counter(row,"ready");
  const errors = counter(row,"errors"), abandoned = counter(row,"abandoned");
  if (visits !== ready + errors + abandoned) throw new Error("网页遥测访问数与各终态数量不符");
  const firstViewMs = timing(row.timings, "firstViewMs");
  const summaryPaintMs = timing(row.timings, "summaryPaintMs");
  if ((firstViewMs?.count ?? 0) !== ready || (summaryPaintMs?.count ?? 0) > ready)
    throw new Error("网页遥测样本数与就绪计数不符");
  return {
    source: row.source as Source, page: row.page, revision: row.revision, viewport: row.viewport,
    visits, ready, errors, abandoned, prefilled: counter(row, "prefilled"),
    firstViewMs, summaryPaintMs, summaryDomMs: timing(row.timings, "summaryDomMs"),
    blockingMs: timing(row.timings, "blockingMs"), apiMs: timing(row.timings, "apiMs"),
    queueMaxMs: timing(row.timings, "queueMaxMs"), cls: timing(row.timings, "cls"),
    errorMs: timing(row.failureTimings, "errorMs"), leftMs: timing(row.exitTimings, "leftMs"),
  };
}

export function webPerformanceSummary(data: Row) {
  if (data.ok !== true) throw new Error(typeof data.error === "string" ? data.error : "读取网页遥测失败");
  if (!Array.isArray(data.rows)) throw new Error("网页遥测未返回 rows");
  const window = record(data.window);
  if (!window || typeof window.start !== "string" || typeof window.end !== "string" ||
      !(Date.parse(window.start) < Date.parse(window.end))) throw new Error("网页遥测时间窗无效");
  const rows = data.rows.map(group);
  const empty = () => ({ visits: 0, ready: 0, errors: 0, abandoned: 0, painted: 0 });
  const totals = { browser: empty(), probe: empty() };
  for (const row of rows) {
    const total = totals[row.source];
    total.visits += row.visits;
    total.ready += row.ready;
    total.errors += row.errors;
    total.abandoned += row.abandoned;
    total.painted += row.summaryPaintMs?.count ?? 0;
  }
  return { ok: true, window: { start: window.start, end: window.end }, totals, rows };
}

export type WebPerformanceSummary = ReturnType<typeof webPerformanceSummary>;

export function printWebPerformance(summary: WebPerformanceSummary) {
  console.log(`网页首屏  ${summary.window.start} → ${summary.window.end}  单位 ms，按来源和版本分列`);
  for (const source of ["browser", "probe"] as const) {
    const t = summary.totals[source];
    console.log(`${source === "browser" ? "实际访问" : "验收探测"}  访问 ${t.visits}  就绪 ${t.ready}  错误 ${t.errors}  提前离开 ${t.abandoned}  数字实绘样本 ${t.painted}`);
    const rows = summary.rows.filter(row => row.source === source)
      .sort((a,b) => b.errors - a.errors || (b.firstViewMs?.p95 ?? -1) - (a.firstViewMs?.p95 ?? -1));
    if (!rows.length) continue;
    console.log("页面  视口  版本  就绪/访问  实绘P50(样本)  首屏P50/P95  异常/离开（单样本仅列本次值）");
    const ms = (n?: number) => n === undefined ? "-" : String(Math.round(n));
    for (const r of rows.slice(0,30)) {
      console.log([r.page, r.viewport, r.revision, r.ready+"/"+r.visits,
        ms(r.summaryPaintMs?.p50)+"("+(r.summaryPaintMs?.count ?? 0)+")",
        r.firstViewMs && r.firstViewMs.count > 1 ? ms(r.firstViewMs.p50)+"/"+ms(r.firstViewMs.p95) : ms(r.firstViewMs?.p50),
        r.errors+"/"+r.abandoned].join("  "));
    }
    if (rows.length > 30) console.log(`省略 ${rows.length - 30} 组，使用 --summary --json 取得全部分组`);
  }
}
