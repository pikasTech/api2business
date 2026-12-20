import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parse, parseDocument } from "yaml";
import { normalizeUpstreamWallet, readUpstreamValuationPolicy } from "../../../../src/upstream-valuation";

export function configureWallet(path: string, patch: unknown, confirm: boolean) {
  const entries = patch && typeof patch === "object" && !Array.isArray(patch) ? Object.entries(patch) : [];
  if (entries.length !== 1) throw new Error("walletCnyPerApiUsd requires one wallet");
  const [[key, rate]] = entries;
  const url = URL.parse(key);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || /\s/u.test(key)
    || typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("expected HTTPS wallet URL and positive CNY rate");
  }
  const wallet = normalizeUpstreamWallet(key);
  const original = readFileSync(path, "utf8");
  const doc = parseDocument(original);
  const field = ["profit", "upstreamBalanceCnyPerApiUsdByWallet"];
  const profit = doc.get("profit",true);
  if (!isMap(profit)) throw new Error("invalid ledger profit section");
  const absent = !doc.hasIn(field);
  const map = absent ? profit : doc.getIn(field, true);
  if (doc.errors.length || !isMap(map) || !map.range) throw new Error("invalid ledger wallet map");
  const matches = absent ? [] : map.items.filter(item => isScalar(item.key) && normalizeUpstreamWallet(item.key.value) === wallet);
  if (matches.length > 1) throw new Error("duplicate wallet aliases");
  const existing = matches[0];
  const policy = readUpstreamValuationPolicy(path);
  const beforeRate = policy.walletCnyPerApiUsd[wallet] ?? policy.defaultCnyPerApiUsd;
  const changed = !existing || beforeRate !== rate;
  const receipt = {wallet,beforeRate,afterRate:rate,applied:confirm,changed};
  if (!changed) return receipt;

  let next: string;
  if (existing) {
    const node = existing.value;
    if (!isScalar(node) || !node.range) throw new Error("invalid wallet rate");
    next = original.slice(0,node.range[0]) + rate + original.slice(node.range[1]);
  } else {
    const pos = map.range[0];
    const indent = original.slice(original.lastIndexOf("\n",pos)+1,pos);
    const entry = JSON.stringify(wallet) + ": " + rate;
    const pair = absent ? field[1] + ": {" + entry + "}" : entry;
    next = map.flow
      ? original.slice(0,pos+1) + pair + (map.items.length ? ", " : "") + original.slice(pos+1)
      : original.slice(0,pos) + pair + "\n" + indent + original.slice(pos);
  }
  doc.setIn([...field, existing ? String(existing.key) : wallet],rate);
  if (!isDeepStrictEqual(doc.toJS(),parse(next))) throw new Error("unexpected ledger changes");
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp,next,{flag:"wx",mode:0o600});
    const after = readUpstreamValuationPolicy(tmp);
    if (after.walletCnyPerApiUsd[wallet] !== rate) throw new Error("wallet verification failed");
    if (confirm) {
      // Preserve the ledger's named user ACL as well as its owner and mode.
      execFileSync("cp",["--attributes-only","--preserve=mode,ownership","--",path,tmp]);
      if (readFileSync(path,"utf8") !== original) throw new Error("ledger changed during validation");
      renameSync(tmp,path);
    }
    return receipt;
  } finally { rmSync(tmp,{force:true}); }
}
