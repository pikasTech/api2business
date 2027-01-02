import { boundedErrorMessage } from "../../../../src/operation-error";
type Row = Record<string, unknown>;

export function probeHistoryPage(history: Row, page: number) {
  const source = "探活历史第 " + page + " 页";
  if (history.ok !== true) {
    throw new Error(source+"读取失败："+(boundedErrorMessage(history) || "未提供错误详情"));
  }
  const meta = history.pagination as Row | undefined;
  const pages = Number(meta?.totalPages);
  if (!Number.isSafeInteger(pages) || pages < 1 || (meta?.page != null && meta.page !== page))
    throw new Error(source + "分页无效");
  const records = history.records;
  if (!Array.isArray(records) || records.some(r => !r || typeof r !== "object" || Array.isArray(r)))
    throw new Error(source + " 缺少有效记录列表");
  return {pages,records:records as Row[]};
}
