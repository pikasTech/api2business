import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isMap, parse, parseDocument } from "yaml";
import { loadConfig } from "../../../../src/config";
import { parseSubscriptionRetirements } from "../../../../src/gateway-service-policy";

type Edit = { path: string; before: string | null; after: string };
const read = (file: string) => readFileSync(file, "utf8");
const current = (file: string) => existsSync(file) ? read(file) : null;
const edgeSource = (name: string) => read(join(import.meta.dir, "../edge", name));

// Files are bind-mounted by directory. Publish each one atomically, data before hooks, YAML last.
function replace(path: string, value: string | null) {
  if (value === null) return rmSync(path);
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, existsSync(path) ? statSync(path).mode & 0o777 : 0o644);
    renameSync(tmp, path);
  } finally { rmSync(tmp,{force:true}); }
}

function publish(edits: Edit[]) {
  const written: Edit[] = [];
  try {
    for (const edit of edits) {
      if (current(edit.path) !== edit.before) throw new Error(`Concurrent change to ${edit.path}, rerun preview`);
      replace(edit.path, edit.after);
      written.push(edit);
      if (read(edit.path) !== edit.after) throw new Error(`Failed to verify ${edit.path}`);
    }
  } catch (error) {
    const failed: string[] = [];
    for (const edit of written.reverse()) {
      try {
        if (current(edit.path) === edit.after) replace(edit.path,edit.before);
        else failed.push(edit.path);
      } catch (rollback) { failed.push(`${edit.path}: ${String(rollback)}`); }
    }
    if (failed.length) throw new Error(`${String(error)}. Check partial rollback: ${failed.join(", ")}`);
    throw error;
  }
}

function edgePlan(config: string, models: Record<string,string>): Edit[] {
  const edge = parse(read(config));
  const dir = edge?.targets?.NC01?.runtime?.luaDirectory;
  if (edge?.kind !== "platform-infra-nginx" || typeof dir !== "string" || !isAbsolute(dir)) {
    throw new Error("expected NC01 runtime.luaDirectory in owning Nginx YAML");
  }
  const edits: Edit[] = [];
  const hint = "retirement-hint.lua";
  for (const [file,after] of [[hint,edgeSource(hint)], [hint + ".json", JSON.stringify(models) + "\n"]] as const) {
    const path = join(dir,file);
    edits.push({path, before:current(path), after});
  }
  for (const [phase,filename] of [["body","capture-response-filter.lua"], ["header","capture-backend.lua"]]) {
    const path = join(dir, filename);
    const before = read(path);
    const hook = edgeSource(`retirement-${phase}.lua`).trimEnd() + "\n";
    if (!read(join(dir,`phase-${phase}.lua`)).includes(`require("hot-loader").run("${filename}")`)) {
      throw new Error(`missing hot phase for ${filename}`);
    }
    // Keep existing logger code byte-for-byte; clearing the map removes our hooks.
    const base = before.replace(hook,"");
    if (/retirement_filter|retirement-hint\.lua/.test(base)) throw new Error(`unexpected retirement hook in ${filename}`);
    edits.push({path,before,after:Object.keys(models).length ? hook + base : base});
  }
  return edits;
}

export function configureRetirements(path: string,file: string,confirm: boolean) {
  const source = read(path);
  const doc = parseDocument(source);
  const root = ["sub2api","gatewayServicePolicy"];
  const field = [...root,"subscriptionRetirements"];
  const node = doc.getIn(root,true);
  const entry = doc.getIn(field,true);
  if (doc.errors.length || !isMap(node) || !node.range || node.flow) throw new Error("expected block gatewayServicePolicy");
  const input = JSON.parse(read(file));
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("expected retirement policy object");
  const policy = loadConfig(path).sub2api.gatewayServicePolicy!;
  const previous = policy.subscriptionRetirements?.edgeConfig;
  if (previous && input.edgeConfig === undefined) input.edgeConfig = previous;
  const next = parseSubscriptionRetirements(input, policy);
  if (previous && previous !== next.edgeConfig && policy.subscriptionRetirements?.groupIds.length) {
    throw new Error("clear the existing edge rules before moving edgeConfig");
  }
  const encoded = JSON.stringify(next);
  let yaml: string;
  if (isMap(entry) && entry.range) {
    const [start,end] = entry.range;
    yaml = source.slice(0,start) + encoded + (source[end-1] === "\n" ? "\n" : "") + source.slice(end);
  } else if (entry === undefined) {
    const [start] = node.range;
    const indent = source.slice(source.lastIndexOf("\n",start-1)+1,start);
    if (!/^ +$/.test(indent)) throw new Error("expected indented gateway policy");
    yaml = source.slice(0,start) + "subscriptionRetirements: " + encoded + "\n" + indent + source.slice(start);
  } else throw new Error("expected subscriptionRetirements map");
  doc.setIn(field,doc.createNode(next));
  const expected = doc.toJS();
  // Insertion order may differ. The one authorized key must account for the entire change.
  const actual = parse(yaml);
  if (JSON.stringify(actual.sub2api.gatewayServicePolicy.subscriptionRetirements) !== encoded) {
    throw new Error("subscription retirement configuration did not round-trip");
  }
  delete expected.sub2api.gatewayServicePolicy.subscriptionRetirements;
  delete actual.sub2api.gatewayServicePolicy.subscriptionRetirements;
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error("unexpected unrelated YAML edits");
  const temp = path + "." + randomUUID() + ".validate";
  try {
    writeFileSync(temp,yaml,{flag:"wx",mode:0o600});
    loadConfig(temp);
  } finally { rmSync(temp,{force:true}); }
  const edgeEdits = next.edgeConfig ? edgePlan(next.edgeConfig,next.models) : [];
  const edits = [...edgeEdits,{path,before:source,after:yaml}].filter(change => change.before !== change.after);
  if (confirm && edits.length) {
    if (read(path) !== source) throw new Error("configuration changed during preview");
    publish(edits);
  }
  return {ok:true, changed:!!edits.length, applied:confirm && !!edits.length, groupIds:next.groupIds, models:next.models,
    edgeConfigured:Boolean(next.edgeConfig), edgeFilesChanged:edgeEdits.filter(e=>e.before!==e.after).length,
    next:"gateway service-policy --over-api <URL> --json", valuesPrinted:false};
}
