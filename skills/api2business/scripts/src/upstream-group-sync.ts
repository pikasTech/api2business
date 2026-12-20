import type { AdminHttpClient } from "../../../../src/admin-http-client";
import type { Sub2ApiReadRequest } from "../../../../src/sub2api-read-executor";
import { responseErrorDetail } from "../../../../src/http-response-body";
import { waitForSample } from "./sample-workflow";
import { upstreamStatus } from "./workflow-status-summary";

type Row = Record<string, unknown>;
type Client = Pick<AdminHttpClient, "upstreamUpdate" | "upstreamJob"> & {
  sub2ApiRead(request: Sub2ApiReadRequest): Promise<{ rows: Row[] }>;
};
type Group = { id: number; name: string; platform: string };
type Member = { id: number; groups: number[]; status: string; schedulable: boolean; type: string; platform: string };
type Options = {
  sourceGroup: string | null;
  targetGroup: string | null;
  mode: string | null;
  confirm: boolean;
  json: boolean;
  platform: string | null;
};
type Settings = { url: string; prefix: string; timeoutMs: number; progress: (line: string) => void };

const positive = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const same = (a: number[], b: number[]) => a.length === b.length && a.every((id, i) => id === b[i]);
function ids(value: unknown) {
  if (!Array.isArray(value) || !value.length || !value.every(positive) || new Set(value).size !== value.length)
    throw new Error("分组回读缺失或无效");
  return [...value].sort((a, b) => a - b);
}
function diagnostic(cause: unknown) {
  return responseErrorDetail({ error: cause instanceof Error ? cause.message : cause }) || "未返回错误详情";
}

async function groups(client: Client, opts: Options, prefix: string) {
  const selectors = [opts.sourceGroup?.trim(), opts.targetGroup?.trim()];
  if (!selectors[0] || !selectors[1] || !["add", "remove"].includes(opts.mode ?? ""))
    throw new Error("需要 --source-group、--target-group 和 --mode add|remove");
  const { rows } = await client.sub2ApiRead({
    key: "upstream-group-sync:groups",
    kind: "upstream-group-sync",
    priority: "manual",
    cacheMode: "bypass-cache",
    sql: "SELECT id::int AS id, name, platform FROM groups WHERE deleted_at IS NULL AND status = 'active' ORDER BY id",
    parameters: [],
  });
  const available = rows.filter(
    (g): g is Group =>
      positive(g.id) &&
      typeof g.name === "string" &&
      typeof g.platform === "string" &&
      !g.name.startsWith(prefix) &&
      !g.name.includes("probe-") &&
      (!opts.platform || g.platform === opts.platform),
  );
  const resolve = (selector: string) => {
    const numeric = /^\d+$/u.test(selector);
    const exact = available.filter((g) => (numeric ? g.id === Number(selector) : g.name === selector));
    const matches = numeric || exact.length ? exact : available.filter((g) => g.name.includes(selector));
    if (matches.length !== 1)
      throw new Error(
        "业务分组「" +
          selector +
          "」命中 " +
          matches.length +
          " 个，请核实平台或使用 ID " +
          matches
            .slice(0, 10)
            .map((g) => g.id + "=" + g.name)
            .join(", "),
      );
    return matches[0]!;
  };
  const source = resolve(selectors[0]),
    target = resolve(selectors[1]);
  if (source.id === target.id || source.platform !== target.platform) throw new Error("请选择同一平台的两个不同业务分组");
  return { source, target };
}

async function members(client: Client, source: Group, target: Group, batch?: Change[]) {
  const requested = batch?.map((change) => change.accountId).join(",");
  const { rows } = await client.sub2ApiRead({
    key: "upstream-group-sync:" + source.id + ":" + target.id + ":" + (requested ?? "all"),
    kind: "upstream-group-sync",
    priority: "manual",
    cacheMode: "bypass-cache",
    parameters: requested ? [source.id, target.id, requested] : [source.id, target.id],
    sql: `SELECT a.id::int AS id, a.type, a.platform, a.status, a.schedulable,
      jsonb_agg(ag.group_id ORDER BY ag.group_id) AS groups
      FROM accounts a JOIN account_groups ag ON ag.account_id=a.id
      WHERE a.deleted_at IS NULL
      ${requested ? "AND a.id = ANY(string_to_array($3::text, ',')::bigint[])" : ""}
      AND EXISTS (
        SELECT 1 FROM account_groups m WHERE m.account_id=a.id AND m.group_id IN ($1::bigint,$2::bigint)
      ) GROUP BY a.id ORDER BY a.id`,
  });
  const result = new Map<number, Member>();
  for (const row of rows) {
    if (
      !positive(row.id) ||
      result.has(row.id) ||
      typeof row.status !== "string" ||
      typeof row.schedulable !== "boolean" ||
      typeof row.type !== "string" ||
      typeof row.platform !== "string"
    )
      throw new Error("账号回读字段无效或重复，账号 " + String(row.id));
    const binding = ids(row.groups);
    if (!binding.includes(source.id) && !binding.includes(target.id)) throw new Error("账号分组与查询范围不一致");
    result.set(row.id, {
      id: row.id,
      groups: binding,
      status: row.status,
      schedulable: row.schedulable,
      type: row.type,
      platform: row.platform,
    });
  }
  return result;
}

type Change = { accountId: number; before: number[]; after: number[] };
type Receipt = {
  accountId: number;
  operationId?: string;
  workflowId?: string;
  stage: string;
  error?: string;
  next?: string;
};

async function apply(client: Client, change: Change, settings: Settings): Promise<Receipt> {
  const { accountId, after } = change;
  const operationId = "upstream-update-" + accountId + "-" + crypto.randomUUID();
  const receipt: Receipt = { accountId, operationId, stage: "submit" };
  try {
    settings.progress("提交账号 " + accountId + " " + operationId);
    const submitted = await client.upstreamUpdate(accountId, { groupIds: after }, operationId);
    if (typeof submitted.workflowId !== "string" || !submitted.workflowId.trim())
      throw new Error(responseErrorDetail(submitted) || "提交结果未知，缺少 workflowId，请先回读原分组");
    const workflowId = (receipt.workflowId = submitted.workflowId);
    receipt.stage = "workflow";
    receipt.next = "upstreams status --id " + workflowId + " --over-api " + settings.url + " --json";
    const status = upstreamStatus(
      await waitForSample({ workflowStatus: (id) => client.upstreamJob(id) }, submitted, workflowId, {
        timeoutMs: settings.timeoutMs,
        pollIntervalMs: 250,
        onProgress: (event) =>
          settings.progress("账号 " + accountId + " " + workflowId + " " + event.state + " " + event.elapsedMs + "ms"),
      }),
    );
    if (status.timedOut) throw new Error("等待超时 " + settings.timeoutMs + "ms，先查询原作业");
    const result = status.result as Row | undefined;
    if (status.ok !== true || status.state !== "completed" || status.terminal !== true || result?.ok !== true)
      throw new Error(responseErrorDetail(status) || responseErrorDetail(result) || "作业未成功 " + status.state);
    receipt.stage = "workflow-readback";
    const account = result.account as Row | undefined;
    if (account?.id !== accountId || !same(ids(account.groupIds), after)) throw new Error("作业回读账号或分组不一致");
    return { accountId, workflowId, stage: "completed" };
  } catch (error) {
    if (!receipt.workflowId) receipt.next = "核对 operationId 和实际绑定，避免重复提交";
    return { ...receipt, error: diagnostic(error) };
  }
}

export async function syncGroups(client: Client, opts: Options, settings: Settings) {
  const { source, target } = await groups(client, opts, settings.prefix);
  const before = await members(client, source, target);
  const fromSource = (a: Member) => a.groups.includes(source.id);
  const inTarget = (a: Member) => a.groups.includes(target.id);
  const sourceRows = [...before.values()].filter(fromSource);
  const add = opts.mode === "add";
  const binding = (a: Member) => (add ? ids([...a.groups, target.id]) : a.groups.filter((g) => g !== target.id));
  const changes: Change[] = [],
    failures: Receipt[] = [],
    receipts: Receipt[] = [];
  for (const a of sourceRows) {
    if (inTarget(a) === add) continue;
    if (a.type !== "apikey" || a.platform !== source.platform) {
      failures.push({ accountId: a.id, stage: "plan", error: "账号类型或平台不适用 " + a.type + "/" + a.platform });
      continue;
    }
    changes.push({ accountId: a.id, before: a.groups, after: binding(a) });
  }
  const plan = {
    sourceGroup: source,
    targetGroup: target,
    mode: opts.mode,
    sourceCount: sourceRows.length,
    targetBefore: [...before.values()].filter(inTarget).length,
    overlapBefore: sourceRows.filter(inTarget).length,
    changeCount: changes.length,
    unchangedCount: sourceRows.length - changes.length - failures.length,
    inactiveCount: sourceRows.filter((a) => !a.schedulable || a.status !== "active").length,
  };
  const mutation = opts.confirm && changes.length > 0;
  const visible = <T>(rows: T[]) => (opts.json ? rows : rows.slice(0, 10));
  const summary = {
    ...plan,
    mutation,
    changes: visible(changes),
    omittedChanges: changes.length - visible(changes).length,
  };
  const errors = () => ({
    failures: visible(failures),
    omittedFailures: failures.length - visible(failures).length,
    failedCount: new Set(failures.map((f) => f.accountId)).size,
  });
  if (!mutation)
    return {
      ...summary,
      ok: failures.length === 0,
      ...errors(),
      hint: changes.length ? "核对计划后追加 --confirm" : undefined,
      ...(changes.length
        ? {}
        : {
            targetAfter: plan.targetBefore,
            overlapAfter: plan.overlapBefore,
            remaining: visible(failures).map((f) => f.accountId),
            remainingCount: failures.length,
            completedCount: 0,
          }),
    };

  settings.progress(JSON.stringify(plan));
  // The update API replaces the entire group list. Refresh queued changes
  // between waves so an earlier snapshot cannot wipe a new private binding.
  for (let offset = 0; offset < changes.length; offset += 3) {
    const batch = changes.slice(offset, offset + 3);
    let current = before;
    if (offset) {
      try {
        current = await members(client, source, target, batch);
      } catch (error) {
        for (const change of changes.slice(offset)) {
          failures.push({ accountId: change.accountId, stage: "refresh", error: diagnostic(error) });
        }
        break;
      }
    }
    await Promise.all(
      batch.map(async (change) => {
        const a = current.get(change.accountId);
        if (!a || !fromSource(a) || a.platform !== source.platform || a.type !== "apikey") {
          failures.push({ accountId: change.accountId, stage: "refresh", error: "账号已离开源组或身份变化，未提交" });
          return;
        }
        if (offset) {
          change.before = a.groups;
          if (inTarget(a) === add) {
            change.after = a.groups;
            return;
          }
          change.after = binding(a);
        }
        const receipt = await apply(client, change, settings);
        receipts.push(receipt);
        if (receipt.error) failures.push(receipt);
      }),
    );
  }
  receipts.sort((a, b) => a.accountId - b.accountId);
  const result = {
    ...summary,
    receipts: opts.json ? receipts : undefined,
    completedCount: receipts.filter((r) => !r.error).length,
  };
  try {
    const after = await members(client, source, target);
    for (const change of changes) {
      const a = before.get(change.accountId)!;
      const current = after.get(a.id);
      let error: string | undefined;
      if (!current) error = "回读缺少账号";
      else if (current.platform !== a.platform || current.type !== a.type) error = "账号身份变化";
      else if (!same(current.groups, change.after)) error = "分组不一致，实际 " + current.groups.join(",");
      else if (current.status !== a.status || current.schedulable !== a.schedulable) error = "账号状态或调度开关变化";
      if (error) failures.push({ accountId: a.id, stage: "readback", error });
    }
    const pool = [...after.values()];
    const remaining = pool.filter((a) => fromSource(a) && inTarget(a) !== add).map((a) => a.id);
    return {
      ...result,
      ok: !failures.length && !remaining.length,
      ...errors(),
      remaining: visible(remaining),
      remainingCount: remaining.length,
      targetAfter: pool.filter(inTarget).length,
      overlapAfter: pool.filter((a) => fromSource(a) && inTarget(a)).length,
    };
  } catch (error) {
    return { ...result, ok: false, ...errors(), stage: "readback", error: diagnostic(error), receipts: visible(receipts) };
  }
}
