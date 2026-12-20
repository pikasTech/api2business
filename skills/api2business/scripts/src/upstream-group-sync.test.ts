import { SQL } from "bun";
import { expect, test } from "bun:test";
import type { Sub2ApiReadRequest } from "../../../../src/sub2api-read-executor";
import { parseArgs } from "./cli";
import { operationHelp } from "./operation-help";
import { syncGroups } from "./upstream-group-sync";
import { upstreamStatus, summarizeWorkflowStatus } from "./workflow-status-summary";

const options = { sourceGroup: "混池", targetGroup: "保不降智", mode: "add", platform: null, confirm: true, json: true };
const settings = { url: "https://test.example", prefix: "private-", timeoutMs: 5000, progress: () => {} };
const account = (id: number, groups: number[]) => ({
  id,
  groups,
  type: "apikey",
  platform: "openai",
  status: "active",
  schedulable: true,
});
function fixture() {
  const rows = [account(1, [10, 99]), account(2, [10, 20, 98]), account(3, [20, 97])];
  const groups = [
    { id: 10, name: "GPT 混池", platform: "openai" },
    { id: 20, name: "GPT 保不降智", platform: "openai" },
    { id: 99, name: "private-1", platform: "openai" },
    { id: 97, name: "api2business-probe-3", platform: "openai" },
  ];
  const writes: number[] = [];
  const jobs = new Map<string, Record<string, unknown>>();
  const client = {
    async sub2ApiRead(req: Sub2ApiReadRequest) {
      expect(req.cacheMode).toBe("bypass-cache");
      return { rows: structuredClone(req.parameters.length ? rows : groups) };
    },
    async upstreamUpdate(id: number, input: Record<string, unknown>, operationId: string) {
      expect(Object.keys(input)).toEqual(["groupIds"]);
      expect(operationId).toStartWith("upstream-update-" + id + "-");
      const row = rows.find((r) => r.id === id)!;
      row.groups = input.groupIds as number[];
      writes.push(id);
      const workflowId = "wf-" + id;
      jobs.set(workflowId, {
        ok: true,
        workflowId,
        state: "completed",
        terminal: true,
        result: { ok: true, account: { id, groupIds: row.groups } },
      });
      return { ok: true, workflowId, state: "submitted" };
    },
    async upstreamJob(id: string) {
      return jobs.get(id)!;
    },
  };
  return { client, rows, groups, writes };
}

test("group-sync exposes scoped help, explicit route and rejects accidentally ignored selectors", () => {
  expect(operationHelp(["upstreams", "group-sync", "--help"])?.command).toBe("upstreams group-sync");
  const args = [
    "--config",
    "example",
    "upstreams",
    "group-sync",
    "--mode",
    "remove",
    "--source-group",
    "UF",
    "--target-group",
    "20",
  ];
  expect(() => parseArgs(args)).toThrow("--over-api");
  args.push("--over-api", settings.url);
  expect(parseArgs(args)).toMatchObject({ sourceGroup: "UF", targetGroup: "20", mode: "remove", confirm: false });
  for (const invalid of [
    ["--accounts", "1"],
    ["--mode", "add"],
    ["--groups", "10"],
  ])
    expect(() => parseArgs([...args, ...invalid])).toThrow("参数");
});

test("preview, add and repeat preserve all bindings including disabled accounts and independent target members", async () => {
  const { client, rows, writes } = fixture();
  rows[0]!.status = "error";
  rows[0]!.schedulable = false;
  expect(await syncGroups(client, { ...options, confirm: false }, settings)).toMatchObject({
    sourceCount: 2,
    overlapBefore: 1,
    changeCount: 1,
    inactiveCount: 1,
    mutation: false,
    changes: [{ accountId: 1, before: [10, 99], after: [10, 20, 99] }],
  });
  expect(writes).toEqual([]);
  expect(await syncGroups(client, options, settings)).toMatchObject({
    ok: true,
    targetAfter: 3,
    overlapAfter: 2,
    remaining: [],
  });
  expect(rows[0]).toMatchObject({ status: "error", schedulable: false, groups: [10, 20, 99] });
  expect(await syncGroups(client, options, settings)).toMatchObject({ ok: true, mutation: false, changeCount: 0 });
  expect(writes).toEqual([1]);
});

test("remove only touches the intersection and does not transfer unrelated groups", async () => {
  const { client, rows, writes } = fixture();
  expect(await syncGroups(client, { ...options, sourceGroup: "10", mode: "remove" }, settings)).toMatchObject({
    ok: true,
    overlapAfter: 0,
    targetAfter: 1,
  });
  expect(rows.map((a) => a.groups)).toEqual([
    [10, 99],
    [10, 98],
    [20, 97],
  ]);
  expect(writes).toEqual([2]);
});

test("ambiguous, private, missing or mismatched bindings never select the first result", async () => {
  const { client, rows, groups, writes } = fixture();
  groups.push({ id: 21, name: "GPT 混池 v2", platform: "openai" }, { id: 22, name: "other", platform: "grok" });
  for (const name of ["混池", "20", "97", "99", "missing", "other"])
    await expect(syncGroups(client, { ...options, sourceGroup: name }, settings)).rejects.toThrow();
  rows[0]!.groups = [];
  await expect(syncGroups(client, { ...options, sourceGroup: "10" }, settings)).rejects.toThrow("分组回读");
  expect(writes).toEqual([]);
});

test("partial workflow and poll errors keep IDs and redact secrets while other members succeed", async () => {
  const { client, rows, writes } = fixture();
  rows.push(account(4, [10, 42]), account(5, [10, 43]));
  const job = client.upstreamJob;
  client.upstreamJob = async (id) => {
    if (id === "wf-1") throw new Error("network lost sk-abcdef");
    if (id === "wf-4")
      return { ok: true, terminal: true, state: "completed", result: { ok: false, status: "partial", error: "rejected" } };
    return job(id);
  };
  const result = await syncGroups(client, options, settings);
  expect(result).toMatchObject({ ok: false, failedCount: 2, completedCount: 1 });
  expect(result.failures.find((f) => f.accountId === 1)).toMatchObject({
    workflowId: "wf-1",
    error: "network lost [redacted]",
  });
  expect(result.failures.find((f) => f.accountId === 4)?.error).toContain("rejected");
  expect(writes).toContain(5);
});

test("late bindings survive replacement, lost source membership prevents stale writes", async () => {
  const { client, rows, writes } = fixture();
  rows.push(account(4, [10, 44]), account(5, [10, 45]), account(6, [10, 46]), account(7, [10, 47]));
  const job = client.upstreamJob;
  client.upstreamJob = async (id) => {
    if (id === "wf-1") {
      rows.find((a) => a.id === 6)!.groups.push(88);
      rows.find((a) => a.id === 7)!.groups = [20, 47];
    }
    return job(id);
  };
  const result = await syncGroups(client, options, settings);
  expect(result.ok).toBeFalse();
  expect(result.failures.some((f) => f.accountId === 7 && f.stage === "refresh")).toBeTrue();
  expect(rows.find((a) => a.id === 6)?.groups).toEqual([10, 20, 46, 88]);
  expect(writes).not.toContain(7);
});

test("job and final readback each independently detect missing bindings", async () => {
  for (const stage of ["workflow-readback", "readback"]) {
    const { client, rows } = fixture();
    const job = client.upstreamJob;
    client.upstreamJob = async (id) => {
      const status = await job(id);
      if (stage === "readback") rows[0]!.groups = [10, 20];
      else status.result = { ok: true, account: { id: 1, groupIds: [10, 20] } };
      return status;
    };
    const result = await syncGroups(client, options, settings);
    expect(result).toMatchObject({ ok: false, failedCount: 1 });
    expect(result.failures[0]?.stage).toBe(stage);
  }
});

test("status distinguishes failed transport, incomplete work, skipped models and HTTP 200 quality failure", () => {
  const base = { ok: true, state: "completed", terminal: true };
  const response = { httpStatus: 200, stage: "call", qualityOk: false, errorMarker: "unexpected_text", text: "private" };
  const status = upstreamStatus({
    ...base,
    result: {
      operation: "initialize",
      status: "partial",
      ok: false,
      failedCount: 0,
      probeSkippedCount: 1,
      probes: [{ verified: false, results: [{ ok: false, accountId: 42, response }] }],
    },
  });
  const summary = summarizeWorkflowStatus(status);
  expect(summary).toMatchObject({
    ok: false,
    probeSkipped: 1,
    probes: [{ failures: [{ accountId: 42, errorMarker: "unexpected_text" }] }],
  });
  expect(JSON.stringify(summary)).not.toContain("private");
  expect(upstreamStatus({ ...base, result: { ok: true, rateSynchronization: { failedCount: 1 } } }).ok).toBeFalse();
  expect(upstreamStatus({ ...base, result: { ok: true } }).ok).toBeTrue();
  expect(upstreamStatus({ ok: true, terminal: false, state: "running" }).ok).toBeTrue();
  expect(upstreamStatus({ ...base, state: "failed" }).ok).toBeFalse();
  expect(upstreamStatus(base).ok).toBeFalse();
});

test("create summary selects the new account mapping and reports nested rate errors separately from detection", () => {
  const result = {
    ok: true,
    operation: "create",
    account: { id: 42 },
    status: "ready",
    modelSync: {
      ok: true,
      accountId: 42,
      results: [
        { accountId: 99, persisted: false },
        { accountId: 42, persisted: true, persistedModelCount: 4 },
      ],
    },
    onboarding: {
      ok: true,
      status: "ready",
      probeVerifiedCount: 0,
      probeSkippedCount: 1,
      probes: [{ verified: false, skipped: true, reason: "no-matching-probe-model", modelSkippedAccountIds: [42] }],
    },
    detection: { ok: false, error: "sk-private" },
    warnings: ["retry sk-private"],
  };
  const base = { ok: true, state: "completed", terminal: true, result };
  const summary = summarizeWorkflowStatus(upstreamStatus(base));
  expect(summary).toMatchObject({
    ok: true,
    accountId: 42,
    probeSkipped: 1,
    probeVerified: 0,
    probes: [{ modelSkippedAccountIds: [42] }],
    modelSync: { accountId: 42, persisted: true, persistedModelCount: 4 },
    warnings: ["retry [redacted]"],
  });
  expect(JSON.stringify(summary)).not.toContain("sk-private");
  const detection = { rateSynchronization: { failedCount: 1, failed: [{ accountId: 42, error: "readback mismatch" }] } };
  expect(summarizeWorkflowStatus(upstreamStatus({ ...base, result: { ...result, detection } }))).toMatchObject({
    ok: false,
    rateSynchronization: { failed: 1, failures: [{ accountId: 42, error: "readback mismatch" }] },
  });
});

test("usage partial failures and missing requested ids are not hidden by successful workflow completion", () => {
  const base = { ok: true, state: "completed", terminal: true };
  for (const detail of [{ failed: 1 }, { unresolvedRequestedAccountIds: [3] }])
    expect(upstreamStatus({ ...base, result: { ok: true, operation: "usage", ...detail } }).ok).toBeFalse();
});

test("timeout retains workflow id and budget, unrelated status changes do not fail a group edit", async () => {
  const { client, rows } = fixture();
  const updates = client.upstreamUpdate;
  client.upstreamUpdate = async (...args) => {
    rows[1]!.status = "paused";
    return updates(...args);
  };
  expect((await syncGroups(client, options, { ...settings, timeoutMs: 1 })).failures[0]).toMatchObject({
    workflowId: "wf-1",
    error: expect.stringContaining("1ms"),
  });
  rows[0]!.groups = [10, 99];
  rows[1]!.status = "active";
  expect((await syncGroups(client, options, settings)).ok).toBeTrue();
});

test("human preview limits failed account details without losing totals", async () => {
  const { client, rows, writes } = fixture();
  for (let id = 10; id < 30; id++) rows.push({ ...account(id, [10]), type: "oauth" });
  expect(await syncGroups(client, { ...options, confirm: false, json: false }, settings)).toMatchObject({
    ok: false,
    failedCount: 20,
    omittedFailures: 10,
    changeCount: 1,
  });
  expect(writes).toEqual([]);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)(
  "PostgreSQL refreshes only the next batch and verifies the full live membership",
  async () => {
    const url = process.env.API2BUSINESS_DATABASE_URL;
    if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
    const db = new SQL(url, { max: 1 });
    const sizes: number[] = [];
    try {
      await db`CREATE TEMP TABLE groups (id bigint PRIMARY KEY, name text, platform text DEFAULT 'openai',
      status text DEFAULT 'active', deleted_at timestamp)`;
      await db`CREATE TEMP TABLE accounts (id bigint PRIMARY KEY, type text DEFAULT 'apikey', platform text DEFAULT 'openai',
      status text DEFAULT 'active', schedulable boolean DEFAULT true, deleted_at timestamp)`;
      await db`CREATE TEMP TABLE account_groups (account_id bigint, group_id bigint)`;
      await db`INSERT INTO groups(id,name) VALUES (10,'混池'),(20,'保不降智'),(99,'private-1')`;
      await db`INSERT INTO accounts(id) SELECT generate_series(1,6)`;
      await db`UPDATE accounts SET deleted_at=now() WHERE id=6`;
      await db`INSERT INTO account_groups VALUES (1,10),(1,99),(2,10),(3,10),(4,10),(5,20),(6,10)`;
      const result = await syncGroups(
        {
          async sub2ApiRead(req) {
            const rows = await db.unsafe(req.sql, req.parameters);
            if (req.parameters.length) sizes.push(rows.length);
            return { rows };
          },
          async upstreamUpdate(id, input) {
            expect(input.groupIds).toEqual(id === 1 ? [10, 20, 99] : [10, 20]);
            await db`INSERT INTO account_groups VALUES (${id},20)`;
            return {
              ok: true,
              state: "completed",
              terminal: true,
              workflowId: "wf-" + id,
              result: { ok: true, account: { id, ...input } },
            };
          },
          async upstreamJob() {
            throw Error("unexpected poll");
          },
        },
        options,
        settings,
      );
      expect(result).toMatchObject({ ok: true, sourceCount: 4, changeCount: 4, overlapAfter: 4, targetAfter: 5 });
      expect(sizes).toEqual([5, 1, 5]);
    } finally {
      await db.close();
    }
  },
);
