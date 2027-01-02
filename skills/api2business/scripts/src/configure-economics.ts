import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isMap, isScalar, parseDocument } from "yaml";
import { configureWallet } from "./configure-wallet";
import { loadConfig } from "../../../../src/config";

export function configureEconomics(path: string, file: string, confirm: boolean) {
  const input = JSON.parse(readFileSync(file, "utf8"));
  const keys = Object.keys(input ?? {});
  if (keys.includes("walletCnyPerApiUsd")) {
    if (keys.length !== 1) throw new Error("walletCnyPerApiUsd must be applied separately");
    const ledger = loadConfig(path).operations.ledgerYamlPath;
    const result = configureWallet(ledger,input.walletCnyPerApiUsd,confirm);
    return {ok:true,...result,before:{walletCnyPerApiUsd:result.beforeRate},after:{walletCnyPerApiUsd:result.afterRate}};
  }
  const costKey = "accountCostCnyPerApiUsd";
  const isMapping = (k:string) => k === costKey || k === "wechatPricing";
  if (!keys.length || keys.some(k => isMapping(k)
    ? !input[k] || typeof input[k] !== "object" || Array.isArray(input[k])
    : !["codexCostWeight", "balanceUnitCny"].includes(k) || !Number.isFinite(input[k]))) {
    throw new Error("expected numeric codexCostWeight, balanceUnitCny or accountCostCnyPerApiUsd / wechatPricing map");
  }
  const original = readFileSync(path, "utf8");
  const before = loadConfig(path);
  let next = original;
  for (const key of keys) {
    const doc = parseDocument(next);
    const value = JSON.stringify(input[key]);
    const field = key !== "codexCostWeight" ? ["ranking", key] : ["sub2api", "priorityPlan", "costWeight"];
    const node = doc.getIn(field, true);
    if ((isScalar(node) || (isMapping(key) && isMap(node))) && node.range) {
      next = next.slice(0, node.range[0]) + value + (next[node.range[1]-1] === "\n" ? "\n" : "") + next.slice(node.range[1]);
    } else if (!node && key !== "codexCostWeight") {
      const ranking = doc.get("ranking", true);
      if (!isMap(ranking) || !ranking.range) throw new Error("missing ranking configuration");
      const pos = ranking.range[0];
      const indent = next.slice(next.lastIndexOf("\n", pos) + 1, pos);
      next = next.slice(0, pos) + key + ": " + value + "\n" + indent + next.slice(pos);
    } else throw new Error("missing " + field.join("."));
  }
  const tmp = path + "." + randomUUID() + ".tmp";
  const summary = (c: typeof before) => ({codexCostWeight:c.sub2api.priorityPlan.costWeight,
    balanceUnitCny:c.ranking.balanceUnitCny ?? null,
    ...(keys.includes("wechatPricing") ? {wechatEntries:c.ranking.wechatPricing?.entries.length ?? 0,
      wechatRecurring:c.ranking.wechatPricing?.recurring.length ?? 0} : {}),
    ...(keys.includes(costKey) ? {accountCostCnyPerApiUsd:c.ranking.accountCostCnyPerApiUsd} : {})});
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
