import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isMap, parseDocument, stringify } from "yaml";
import { loadConfig } from "../../../../src/config";

// Import just one new scope. Keep all existing YAML, comments and secret references byte-for-byte.
export function addSchedulingScope(path: string, file: string, scope: string, confirm: boolean) {
  const base = ["operations", "upstreamSchedulingV2", "scopes"];
  const source = readFileSync(path, "utf8");
  const scopes = parseDocument(source).getIn(base, true);
  const incoming = parseDocument(readFileSync(file, "utf8")).getIn([...base, scope], true);
  if (!isMap(scopes) || !scopes.range || scopes.flow || !isMap(incoming)) throw new Error("expected YAML scheduling scopes and named scope");
  if (scopes.has(scope)) {
    const current = scopes.get(scope, true);
    if (!isMap(current) || JSON.stringify(current.toJSON()) !== JSON.stringify(incoming.toJSON()))
      throw new Error("scope already exists with different settings");
    return { ok: true, scope, changed: false, applied: false };
  }
  const start = scopes.range[0];
  const indent = source.slice(source.lastIndexOf("\n",start-1)+1,start);
  if (!/^ +$/u.test(indent)) throw new Error("expected block-style scope");
  const block = stringify({[scope]: incoming.toJSON()}).trimEnd().replaceAll("\n", "\n"+indent);
  const next = source.slice(0,start) + block + "\n" + indent + source.slice(start);
  const tmp = path+"."+randomUUID()+".validate";
  writeFileSync(tmp,next,{mode:0o600,flag:"wx"});
  try {
    const policy = loadConfig(tmp).operations.upstreamSchedulingV2?.scopes[scope];
    if (!policy) throw new Error("scope missing after validation");
    if (confirm) {
      if (readFileSync(path,"utf8") !== source) throw new Error("configuration changed during validation");
      writeFileSync(path,next);
    }
    return { ok:true, scope, changed:true, applied:confirm, platform:policy.platform,
      groups:policy.eligibleGroupIds, models:policy.idleProbeModels, features:policy.features };
  } finally { unlinkSync(tmp); }
}
