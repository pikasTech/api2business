import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isMap, isScalar, parseDocument } from "yaml";
import { loadConfig } from "../../../../src/config";

export function configureEconomics(path: string, file: string, confirm: boolean) {
  const input = JSON.parse(readFileSync(file, "utf8"));
  const keys = Object.keys(input ?? {});
  if (!keys.length || keys.some(k => !["codexCostWeight", "balanceUnitCny"].includes(k)
    || !Number.isFinite(input[k]))) throw new Error("expected codexCostWeight and/or balanceUnitCny as numbers");
  const original = readFileSync(path, "utf8");
  const before = loadConfig(path);
  let next = original;
  for (const key of keys) {
    const doc = parseDocument(next);
    const field = key === "balanceUnitCny" ? ["ranking", key] : ["sub2api", "priorityPlan", "costWeight"];
    const node = doc.getIn(field, true);
    if (isScalar(node) && node.range) {
      next = next.slice(0, node.range[0]) + input[key] + next.slice(node.range[1]);
    } else if (!node && key === "balanceUnitCny") {
      const ranking = doc.get("ranking", true);
      if (!isMap(ranking) || !ranking.range) throw new Error("missing ranking configuration");
      const pos = ranking.range[0];
      const indent = next.slice(next.lastIndexOf("\n", pos) + 1, pos);
      next = next.slice(0, pos) + key + ": " + input[key] + "\n" + indent + next.slice(pos);
    } else throw new Error("missing " + field.join("."));
  }
  const tmp = path + "." + randomUUID() + ".tmp";
  const summary = (c: typeof before) => ({codexCostWeight:c.sub2api.priorityPlan.costWeight,
    balanceUnitCny:c.ranking.balanceUnitCny ?? null});
  try {
    writeFileSync(tmp, next, {flag:"wx",mode:statSync(path).mode & 0o777});
    const after = loadConfig(tmp);
    if (confirm && original !== next) {
      if (readFileSync(path,"utf8") !== original) throw new Error("configuration changed during validation");
      renameSync(tmp,path);
    }
    return {ok:true,before:summary(before),after:summary(after),applied:confirm,changed:original!==next};
  } finally { rmSync(tmp,{force:true}); }
}
