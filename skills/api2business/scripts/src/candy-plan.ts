import { CANDY_WINDOW_SIZE } from "../../../../src/probe-outcomes";

type Row = Record<string, unknown>;
function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("提档计划记录无效");
  return value as Row;
}
function integer(value: unknown, field: string, min = 0) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw new Error("提档计划字段无效 " + field);
  return value;
}

export function candyPlan(plan: Row) {
  if (plan.ok !== true) throw new Error(String(plan.error ?? "提档计划读取失败"));
  if (plan.scope !== "codex") throw new Error("提档计划作用域不匹配");
  const profile = record(plan.profile);
  const required = integer(profile.candyMinimumPasses, "candyMinimumPasses", 2);
  if (required > CANDY_WINDOW_SIZE || !Array.isArray(plan.changes) || !plan.changes.length)
    throw new Error("提档计划缺少有效门槛或账号明细");
  const seen = new Set<number>();
  const changes = plan.changes.map(value => {
    const row = record(value);
    const accountId = integer(row.accountId, "accountId", 1);
    if (seen.has(accountId)) throw new Error("提档账号重复 " + accountId);
    seen.add(accountId);
    const priorityMode = row.priorityMode;
    if (typeof priorityMode !== "string" || !priorityMode) throw new Error("提档模式缺失 " + accountId);
    const beforePriority = integer(row.beforePriority, "beforePriority");
    const desiredPriority = integer(row.desiredPriority, "desiredPriority");
    const base = {accountId, priorityMode, beforePriority, desiredPriority};
    if (priorityMode === "fixed") return {...base, candyPromotion: null};
    const progress = record(row.candyPromotion);
    const passed = integer(progress.passed, "passed");
    if (progress.required !== required || passed > CANDY_WINDOW_SIZE ||
        (passed < required) !== (priorityMode === "candy-insufficient-passes"))
      throw new Error("提档进度与模式不符 " + accountId);
    const risk = row.hotQuality == null ? null : record(row.hotQuality);
    const held = risk?.held === true;
    if ((risk && typeof risk.held !== "boolean") ||
        ((priorityMode === "hot-quality-demotion") !== (held && passed >= required)))
      throw new Error("热门降权状态与模式不符 " + accountId);
    return {...base, ...(held ? {held:true} : {}), candyPromotion:{passed,required}};
  });
  const pending = changes.filter(x => x.priorityMode === "candy-insufficient-passes");
  if (pending.length !== profile.candyPendingCount) throw new Error("糖果题待积累数量与明细不符");
  if (profile.hotAccountRiskCount != null &&
      changes.filter(c => "held" in c && c.held).length !== profile.hotAccountRiskCount)
    throw new Error("热门降权数量与明细不符");
  return {required, changes, pending};
}
