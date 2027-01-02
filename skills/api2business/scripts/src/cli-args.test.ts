import { summarizeWorkflowStatus } from "./workflow-status-summary";
import { isRootHelpRequest } from "./cli-help";
import { expect, test } from "bun:test";
import { assertErrorsQueryBounds, assertObservabilityWindowPair, assertObservationWindow, assertSchedulingRuntimeQuery, emitUsageCache, normalizeCliArgs, parseArgs, poolQualityScope, priorityHistoryDiagnostics, readSecretLine, selectPriorityHistory, summarizeUsageCache } from "./cli";
import { errorsCooldownsHelp, operationHelp, priorityHistoryHelp, rechargeCandidatesHelp, upstreamsUsageCacheHelp, upstreamsUsageHelp, upstreamWriteHelp } from "./operation-help";
import { summarizeUpstreamSchedulingSnapshot } from "./upstream-scheduling-snapshot-summary";
import { webProbeElementArgs } from "./web-screenshot";

test("historical balance CLI accepts signed USD without consuming the next option", () => {
  const args = ["--config", "config/api2business.yaml", "upstreams", "usage-cache", "restore"];
  for (const remaining of ["-0.00203599", "0", "15.5"]) {
    const parsed = parseArgs([...args, "--remaining-usd", remaining, "--confirm"]);
    expect(parsed.remainingUsd).toBe(Number(remaining));
    expect(parsed.confirm).toBe(true);
    expect(parsed.command).toEqual(["upstreams", "usage-cache", "restore"]);
  }
  for (const invalid of ["--confirm", "NaN", "Infinity", ""]) {
    expect(() => parseArgs([...args, "--remaining-usd", invalid])).toThrow();
  }
  expect(() => parseArgs([...args, "--over-api", "--confirm"])).toThrow();
  const screenshot = parseArgs(["--config", "config/api2business.yaml", "web", "screenshot", "--click-selector", "th[data-sort-key=remaining]", "--selector", "#v2-history-table", "--full-page"]);
  expect(screenshot.clickSelectors).toEqual(["th[data-sort-key=remaining]"]);
  expect(screenshot.selector).toBe("#v2-history-table");
  expect(screenshot.fullPage).toBe(true);
  expect(screenshot.command).toEqual(["web", "screenshot"]);
  expect(webProbeElementArgs(screenshot.clickSelectors, screenshot.selector)).toEqual([
    "--click-selector", "th[data-sort-key=remaining]",
    "--selector", "#v2-history-table",
  ]);
  expect(() => parseArgs(["--config", "config/api2business.yaml", "web", "screenshot", "--selector"])).toThrow("--selector requires a value");
});

test("usage cache human output is bounded and keeps row evidence", () => {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    emitUsageCache({
      ok: true,
      cachedAt: ["2026-11-26T10:00:00Z"],
      lastSuccessfulAt: [null],
      results: Array.from({ length: 15 }, (_, index) => ({
        accountId: index + 1,
        ok: index < 14,
        provider: "command-code",
        schedulable: true,
        queriedAt: "2026-11-26T09:59:00Z",
        quota: { remaining: 5, limit: 10 },
        lowQuotaWarnings: index === 0 ? ["low"] : [],
        error: index < 14 ? "" : "probe failed",
      })),
    });
  } finally {
    console.log = original;
  }
  expect(lines[0]).toBe("API2BUSINESS USAGE CACHE");
  expect(lines[1]).toContain("rows=15");
  expect(lines[1]).toContain("cachedAt=2026-11-26T10:00:00Z");
  expect(lines[2]).toContain("failed=1");
  expect(lines[2]).toContain("lowQuota=1");
  expect(lines[2]).not.toContain("displayLimit");
  expect(lines[3]).toContain("account=1");
  expect(lines).toHaveLength(16);
  expect(lines[15]).toContain("omittedRows=3");
  expect(lines.join("\n")).not.toContain('{"accountId"');
});

test("usage cache summary preserves attempts and OpenCode/CommandCode quota coverage", () => {
  const rows = Array.from({ length: 105 }, (_, index) => ({
    accountId: index + 1,
    accountName: `account-${index + 1}`,
    provider: index < 80 ? "opencode-go" : "command-code",
    walletKey: index < 80 ? "https://opencode.ai/zen/go" : "https://api.commandcode.ai/provider",
    schedulable: true,
    ok: true,
    quotaWindows: [
      { window: "five_hour", remainingPercent: 30 + index % 2, resetAt: "2026-12-10T05:00:00Z", complete: true },
      { window: "weekly", remainingPercent: 45, resetAt: "2026-12-15T00:00:00Z", complete: true },
      { window: "monthly", remainingPercent: 60, resetAt: "2027-01-01T00:00:00Z", complete: true },
    ],
    walletBalance: { observedAt: "2026-12-10T00:44:45.885Z", sourceAccountId: 1 },
    queriedAt: "2026-12-10T00:45:00Z",
    lowQuotaWarnings: [],
  }));
  const summary = summarizeUsageCache({
    ok: true,
    cachedAt: ["2026-12-10T00:45:00Z"],
    lastSuccessfulAt: ["2026-12-10T00:44:45Z"],
    results: rows,
    lastAttemptResults: rows.map((row) => ({ accountId: row.accountId, ok: row.accountId !== 5,
      error: row.accountId === 5 ? "HTTP 500" : null, queriedAt: row.queriedAt })),
  });
  expect(summary).toMatchObject({ source: "usage-cache", cacheOnly: true, accountCount: 105,
    succeededCount: 105, failedCount: 0, schedulableCount: 105, omittedAccountCount: 5 });
  expect(summary.accounts as unknown[]).toHaveLength(100);
  const coverage = summary.providerCoverage as Array<Record<string, unknown>>;
  expect(coverage.map((item) => [item.provider, item.accountCount])).toEqual([
    ["opencode-go", 80], ["command-code", 25],
  ]);
  expect((coverage[0]?.windows as Array<Record<string, unknown>>)[0]).toMatchObject({
    window: "five_hour", observed: 80, unknown: 0, minimumRemainingPercent: 30,
  });
  expect((summary.accounts as Array<Record<string, unknown>>)[4]).toMatchObject({ accountId: 5,
    attemptOk: false, attemptError: "HTTP 500" });
});

test("CLI uses the repository config only when --config is omitted", () => {
  const defaultConfig = "config/api2business.yaml";
  expect(normalizeCliArgs(["scores", "rank"], defaultConfig)).toEqual(["--config", defaultConfig, "scores", "rank"]);
  const explicit = ["--config", "config/custom.yaml", "scores", "rank"];
  expect(normalizeCliArgs(explicit, defaultConfig)).toEqual(explicit);
  expect(normalizeCliArgs(["scores", "rank"], null)).toEqual(["scores", "rank"]);
  expect(() => parseArgs(normalizeCliArgs(["scores", "rank"], null)))
    .toThrow("run from the Api2Business repository root");
});

test("root help accepts option-only invocations but not operation names", () => {
  expect(isRootHelpRequest(["--help"])).toBe(true);
  expect(isRootHelpRequest(["--json", "-h"])).toBe(true);
  expect(isRootHelpRequest(["--config", "config/api2business.yaml", "--help"])).toBe(true);
  expect(isRootHelpRequest(["scores", "--help"])).toBe(false);
});

test("errors CLI rejects out-of-range limit and top before the API call", () => {
  expect(() => assertErrorsQueryBounds(200, 60)).not.toThrow();
  expect(() => assertErrorsQueryBounds(undefined, 100)).not.toThrow();
  expect(() => assertErrorsQueryBounds(undefined, 200)).toThrow("errors --top 必须是 1–100 的整数");
  expect(() => assertErrorsQueryBounds(10001, 10)).toThrow("errors --limit 必须是 1–10000 的整数");
  expect(() => assertErrorsQueryBounds(0, 10)).toThrow("errors --limit 必须是 1–10000 的整数");
});

test("errors CLI rejects invalid or future observation windows locally", () => {
  const now = Date.parse("2026-11-13T19:44:30Z");
  expect(() => assertObservationWindow("2026-11-13T19:30:00Z", "2026-11-13T19:44:00Z", now)).not.toThrow();
  expect(() => assertObservationWindow(null, null, now)).not.toThrow();
  expect(() => assertObservationWindow("2026-11-13T19:30:00Z", "2026-11-13T19:46:00Z", now))
    .toThrow("errors --end 不能晚于当前时间");
  expect(() => assertObservationWindow("2026-11-13T19:44:00Z", "2026-11-13T19:30:00Z", now))
    .toThrow("errors --start 必须早于 --end");
  expect(() => assertObservationWindow("not-a-time", null, now))
    .toThrow("errors --start 必须是可解析的 ISO 时间");
});

test("observability cost windows require both boundaries locally", () => {
  expect(() => assertObservabilityWindowPair(null, null)).not.toThrow();
  expect(() => assertObservabilityWindowPair("2026-12-03T16:39:09Z", "2026-12-03T18:39:09Z")).not.toThrow();
  expect(() => assertObservabilityWindowPair(null, "2026-12-03T18:39:09Z"))
    .toThrow("observability --start and --end must be supplied together");
  expect(() => assertObservabilityWindowPair("2026-12-03T16:39:09Z", null))
    .toThrow("observability --start and --end must be supplied together");
});

test("operation help returns action-specific contracts without loading config", () => {
  const reconcile = operationHelp(["accounts", "idle-probe", "--scope", "codex", "reconcile", "--confirm", "--help"]);
  expect(reconcile).toMatchObject({ ok: true, command: "accounts idle-probe reconcile" });
  expect(String(reconcile?.usage)).toContain("accounts idle-probe reconcile");
  expect(String(reconcile?.usage)).toContain("--confirm");
  expect(String(reconcile?.verification)).toContain("coverage");
  expect(JSON.stringify(reconcile)).toContain("仓库根自动读取");

  const coverage = operationHelp(["accounts", "idle-probe", "coverage", "--help"]);
  expect(coverage).toMatchObject({ ok: true, command: "accounts idle-probe coverage" });
  expect(String(coverage?.usage)).toContain("accounts idle-probe coverage");
  expect(String(coverage?.usage)).toContain("--window-minutes");
  expect(JSON.stringify(coverage)).toContain("<configured-scope>");
  expect(JSON.stringify(coverage)).not.toContain("codex|claude|grok");

  const report = operationHelp(["observability", "report", "--help"]);
  expect(report).toMatchObject({ ok: true, command: "observability report" });
  expect(String(report?.usage)).toContain("--include-records");
  expect(String(report?.verification)).toContain("sourceCoverage");

  const margin = operationHelp(["observability", "margin", "--help"]);
  expect(margin).toMatchObject({ok:true,command:"observability margin"});
  expect(String(margin?.usage)).toContain("--days 7|30");
  const probeCosts = operationHelp(["observability", "probe-costs", "--help"]);
  expect(probeCosts).toMatchObject({ ok: true, command: "observability probe-costs" });
  expect(String(probeCosts?.usage)).toContain("--days 1..90");
  expect(String(probeCosts?.verification)).toContain("最近完整日");

  expect(() => operationHelp(["observability", "not-an-action", "--help"]))
    .toThrow("unknown observability operation");

  const snapshot = operationHelp(["upstream-scheduling-v2", "--scope", "codex", "snapshot", "--help"]);
  expect(snapshot).toMatchObject({ ok: true, command: "upstream-scheduling-v2 snapshot" });
  expect(String(snapshot?.usage)).toContain("--cache-only");
  expect(String(snapshot?.usage)).toContain("--summary");
  expect(String((snapshot?.options as Record<string, unknown>)["--summary"])).toContain("有界巡检摘要");
  expect(String(snapshot?.verification)).toContain("complete=true");
  expect(JSON.stringify(snapshot)).toContain("<configured-scope>");
  expect(JSON.stringify(snapshot)).not.toContain("codex|claude|grok");

  const priorityRun = operationHelp(["upstream-scheduling-v2", "priority-run", "--help"]);
  expect(priorityRun).toMatchObject({ ok: true, command: "upstream-scheduling-v2 priority-run" });
  expect(String(priorityRun?.usage)).toContain("--confirm");
  expect(JSON.stringify(priorityRun)).toContain("<configured-scope>");
  expect(JSON.stringify(priorityRun)).not.toContain("codex|claude|grok");

  const priorityHistory = priorityHistoryHelp();
  expect(priorityHistory).toMatchObject({ ok: true, command: "priority history" });
  expect(JSON.stringify(priorityHistory)).toContain("owning YAML");
  expect(JSON.stringify(priorityHistory)).not.toContain("codex、claude");

  const rank = operationHelp(["scores", "rank", "--help"]);
  expect(rank).toMatchObject({ ok: true, command: "scores rank" });
  expect(String(rank?.usage)).toContain("--summary");
  expect(String((rank?.options as Record<string, unknown>)["--summary"])).toContain("自动巡检");
  expect(String(rank?.verification)).toContain("refreshedAt");
  expect(operationHelp(["scores", "get", "--help"])).toBeNull();

  const usage = upstreamsUsageHelp();
  expect(usage).toMatchObject({ ok: true, command: "upstreams usage" });
  expect(String(usage.usage)).toContain("--accounts");
  expect(String(usage.verification)).toContain("quotaWindowCoverage");
  expect(String(usage.behavior)).toContain("upstreams status --id");
  expect(operationHelp(["upstreams", "usage", "--help"])).toMatchObject({ command: "upstreams usage" });

  const accountInspect = operationHelp(["accounts", "inspect", "--help"]);
  expect(accountInspect).toMatchObject({ ok: true, command: "accounts inspect" });
  expect(String(accountInspect?.usage)).toContain("--accounts");
  expect(String(accountInspect?.behavior)).toContain("不返回 API Key");

  const readsQuery = operationHelp(["reads", "query", "--help"]);
  expect(readsQuery).toMatchObject({ ok: true, command: "reads query" });
  expect(String(readsQuery?.usage)).toContain("--file");
  expect(String(readsQuery?.behavior)).toContain("单连接 broker");

  const readsRuntime = operationHelp(["reads", "runtime", "--help"]);
  expect(readsRuntime).toMatchObject({ ok: true, command: "reads runtime" });
  expect(String(readsRuntime?.usage)).toContain("--group");
  expect(String(readsRuntime?.usage)).toContain("--platform");
  expect(String(readsRuntime?.verification)).toContain("nativeVersion");

  const usageCache = operationHelp(["upstreams", "usage-cache", "--help"]);
  expect(usageCache).toMatchObject({ ok: true, command: "upstreams usage-cache" });
  expect(String(usageCache?.usage)).toContain("--accounts");
  expect(String(usageCache?.verification)).toContain("lastSuccessfulAt");
  expect(upstreamsUsageCacheHelp()).toMatchObject({ ok: true, command: "upstreams usage-cache" });

  const benchmark = operationHelp(["upstreams", "benchmark", "--help"]);
  expect(benchmark).toMatchObject({ ok: true, command: "upstreams benchmark" });
  expect(String(benchmark?.usage)).toContain("--model");
  expect(String(benchmark?.behavior)).toContain("专用探活 API Key");
  expect(String(benchmark?.verification)).toContain("benchmark-status");

  const benchmarkStatus = operationHelp(["upstreams", "benchmark-status", "--help"]);
  expect(benchmarkStatus).toMatchObject({ ok: true, command: "upstreams benchmark-status" });
  expect(String(benchmarkStatus?.usage)).toContain("<benchmark-run-id>");
  expect(String(benchmarkStatus?.verification)).toContain("probes");

  const benchmarkHistory = operationHelp(["upstreams", "benchmark-history", "--help"]);
  expect(benchmarkHistory).toMatchObject({ ok: true, command: "upstreams benchmark-history" });
  expect(String(benchmarkHistory?.usage)).toContain("--limit");
  expect(String(benchmarkHistory?.behavior)).toContain("不触发评测");

  const rechargeCandidates = operationHelp(["upstreams", "recharge-candidates", "--help"]);
  expect(rechargeCandidates).toMatchObject({ ok: true, command: "upstreams recharge-candidates" });
  expect(String(rechargeCandidates?.verification)).toContain("recommendedCount");
  expect(rechargeCandidatesHelp()).toMatchObject({ ok: true, command: "upstreams recharge-candidates" });

  const errorsAggregate = operationHelp(["errors", "aggregate", "--help"]);
  expect(errorsAggregate).toMatchObject({ ok: true, command: "errors aggregate" });
  expect(String(errorsAggregate?.usage)).toContain("--model");
  expect(String(errorsAggregate?.verification)).toContain("签名");

  const errorsDiagnose = operationHelp(["errors", "diagnose", "--model", "deepseek-v4.1-flash", "--help"]);
  expect(errorsDiagnose).toMatchObject({ ok: true, command: "errors diagnose" });
  expect(String(errorsDiagnose?.usage)).toContain("--request-id");
  expect(String(errorsDiagnose?.verification)).toContain("topN");

  const errorsCooldowns = operationHelp(["errors", "cooldowns", "--account", "1624", "--help"]);
  expect(errorsCooldowns).toMatchObject({ ok: true, command: "errors cooldowns" });
  expect(String(errorsCooldowns?.usage)).toContain("--since");
  expect(String(errorsCooldowns?.verification)).toContain("currentlyActiveEvents");
  expect(errorsCooldownsHelp()).toMatchObject({ ok: true, command: "errors cooldowns" });

  const errorsList = operationHelp(["errors", "list", "--help"]);
  expect(errorsList).toMatchObject({ ok: true, command: "errors list" });
  expect(String(errorsList?.usage)).toContain("--start");
  expect(String(errorsList?.verification)).toContain("probeRowsExcluded");

  const errorsInspect = operationHelp(["errors", "inspect", "--help"]);
  expect(errorsInspect).toMatchObject({ ok: true, command: "errors inspect" });
  expect(String(errorsInspect?.usage)).toContain("--request-id");
  expect(String(errorsInspect?.behavior)).toContain("并行只读");

  const errorsCommitStage = operationHelp(["errors", "commit-stage", "--help"]);
  expect(errorsCommitStage).toMatchObject({ ok: true, command: "errors commit-stage" });
  expect(String(errorsCommitStage?.usage)).toContain("--request-id");
  expect(String(errorsCommitStage?.verification)).toContain("missingReason");

  const walletReconcile = operationHelp(["upstreams", "quota-monitor", "reconcile", "--help"]);
  expect(walletReconcile).toMatchObject({ ok: true, command: "upstreams quota-monitor reconcile" });
  expect(walletReconcile?.usage).toContain("--days 1|3|7");
  const quotaSample = operationHelp(["upstreams", "quota-monitor", "sample", "--help"]);
  expect(quotaSample).toMatchObject({ ok: true, command: "upstreams quota-monitor sample" });
  expect(String(quotaSample?.usage)).toContain("--confirm");
  expect(String(quotaSample?.verification)).toContain("sampledAt");
});

test("upstream scheduling snapshot summary keeps patrol facts and bounds histories", () => {
  const accounts = Array.from({ length: 12 }, (_, index) => ({
    accountId: index + 1,
    grade: index < 6 ? "A" : "insufficient",
    assessment: index === 0 ? "preferred" : "insufficient-evidence",
    schedulable: index % 2 === 0,
    currentlyAvailable: index < 3,
  }));
  const history = Array.from({ length: 25 }, (_, index) => ({ created_at: `2026-11-29T08:${String(index).padStart(2, "0")}:00Z`, status: "applied" }));
  const summary = summarizeUpstreamSchedulingSnapshot({
    target: "l1",
    canonicalUrl: "https://api2business.hwpod.com",
    ok: true,
    version: "v2",
    scope: "codex",
    platform: "openai",
    data: {
      status: "ready",
      complete: true,
      refreshedAt: "2026-11-29T08:45:00Z",
      accounts,
      poolQuality: { score: 98.5, participation: accounts },
      priorityHistory: history,
      probeHistory: history,
      modelSyncHistory: history,
      errors: [],
      quotaCoverage: { complete: true },
    },
    reconciliation: { status: "matched" },
    cache: { state: "hit", complete: true, sections: { scores: { state: "fresh" } } },
  });
  expect(summary).toMatchObject({ scope: "codex", data: { accountCount: 12, schedulableCount: 6, currentlyAvailableCount: 3 } });
  const data = summary.data as Record<string, unknown>;
  expect(data.gradeCounts).toEqual({ A: 6, insufficient: 6 });
  expect((data.poolQuality as Record<string, unknown>).participation).toHaveLength(10);
  expect((data.poolQuality as Record<string, unknown>).participationOmittedCount).toBe(2);
  expect((data.priorityHistory as Record<string, unknown>).count).toBe(25);
  expect((data.priorityHistory as Record<string, unknown>).latest).toMatchObject({ status: "applied" });
  expect(JSON.stringify(summary).length).toBeLessThan(4_000);
});

test("upstream operation help stays scoped instead of returning the root command table", () => {
  const create = operationHelp(["upstreams", "create", "--help"]);
  expect(create).toMatchObject({ ok: true, command: "upstreams create" });
  expect(create?.secretInput).toMatchObject({ flag: "--api-key-stdin" });
  expect(JSON.stringify(create)).toContain("恰好一行非空");
  expect(String(create?.behavior)).toContain("model_mapping");
  expect(String(create?.verification)).toContain("modelSync");
  expect(create?.commands).toBeUndefined();

  const initialize = operationHelp(["upstreams", "initialize", "--help"]);
  expect(initialize).toMatchObject({ ok: true, command: "upstreams initialize" });
  expect(String((initialize?.options as Record<string, unknown>)["--accounts"])).toContain("必填");
  expect(String(initialize?.behavior)).toContain("不替代 upstreams models sync");
  expect(initialize?.commands).toBeUndefined();

  const template = operationHelp(["upstreams", "template", "-h"]);
  expect(template).toMatchObject({ ok: true, command: "upstreams template" });
  expect(String((template?.options as Record<string, unknown>)["--accounts"])).toContain("最多 100");
  expect(String((template?.options as Record<string, unknown>)["--check"])).toContain("只读");
  expect(String(template?.verification)).toContain("misalignedCount");
  expect(String(template?.verification)).toContain("并集");
  expect(template?.commands).toBeUndefined();

  const list = operationHelp(["upstreams", "list", "--help"]);
  expect(list).toMatchObject({ ok: true, command: "upstreams list" });
  expect(String(list?.behavior)).toContain("只读");
  expect(list?.commands).toBeUndefined();
  expect(() => operationHelp(["upstreams", "not-an-action", "--help"]))
    .toThrow("unknown upstreams operation not-an-action");
  const group = operationHelp(["upstreams", "--help"]);
  expect(group?.operationHelp as string[]).toContain("upstreams initialize --help");

  const workflow = operationHelp(["workflow", "status", "--help"]);
  expect(workflow).toMatchObject({ ok: true, command: "workflow status" });
  expect(String((workflow?.options as Record<string, unknown>)["--id"])).toContain("必填");
  expect(String(workflow?.behavior)).toContain("terminal=true");
  expect(workflow?.commands).toBeUndefined();
});

test("secret stdin accepts one line and rejects empty or ambiguous input", async () => {
  const nonInteractive = (text: string) => ({
    interactive: false,
    text: async () => text,
    stream: () => { throw new Error("stream must not be read in non-interactive mode"); },
  });
  expect(await readSecretLine("--api-key-stdin", nonInteractive("  one-line-secret  \n"))).toBe("one-line-secret");
  await expect(readSecretLine("--api-key-stdin", nonInteractive(""))).rejects.toThrow("empty stdin");
  await expect(readSecretLine("--api-key-stdin", nonInteractive("first\nsecond\n"))).rejects.toThrow("2 non-empty lines");

  const encoder = new TextEncoder();
  const interactive = (text: string) => ({
    interactive: true,
    text: async () => { throw new Error("text must not be read in interactive mode"); },
    stream: () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode(text)); controller.close(); } }),
  });
  expect(await readSecretLine("--api-key-stdin", interactive("one-line-secret\nignored-after-enter\n"))).toBe("one-line-secret");
  await expect(readSecretLine("--api-key-stdin", interactive("one-line-secret"))).resolves.toBe("one-line-secret");
});

test("priority history scope keeps matching rounds and discloses omissions", () => {
  const records = [
    { id: "ds", profile: "deepseek", profiles: ["deepseek"], created_by: "v2-scheduler:deepseek" },
    { id: "mixed", profile: "combined", profiles: ["codex", "deepseek"] },
    { id: "cx", profile: "codex", profiles: ["codex"] },
    { id: "oc", profile: "opencode", profiles: ["opencode"], created_by: "v2-scheduler:opencode" },
    { id: "free", profile: "codex", profiles: ["codex"], created_by: "v2-scheduler:opencode-free" },
  ];
  const selected = selectPriorityHistory({ ok: true, records }, "deepseek");
  expect(selected.records).toEqual([
    { id: "ds", profile: "deepseek", profiles: ["deepseek"], created_by: "v2-scheduler:deepseek" },
    { id: "mixed", profile: "combined", profiles: ["codex", "deepseek"] },
  ]);
  expect(selected).toMatchObject({ scope: "deepseek", matchedCount: 2, omittedCount: 3 });
  expect(selectPriorityHistory({ records }, "opencode").records).toEqual([
    { id: "oc", profile: "opencode", profiles: ["opencode"], created_by: "v2-scheduler:opencode" },
  ]);
  expect(selectPriorityHistory({ records }, "opencode-free").records).toEqual([
    { id: "free", profile: "codex", profiles: ["codex"], created_by: "v2-scheduler:opencode-free" },
  ]);
  expect(selectPriorityHistory({ records: [] }, "openai")).toMatchObject({ scope: "openai", matchedCount: 0 });
  expect(selectPriorityHistory({ records: [] }, "opencode-free")).toMatchObject({ scope: "opencode-free", matchedCount: 0 });
  expect(() => selectPriorityHistory({ records: [] }, "OpenCode Free")).toThrow("--scope must be a configured lowercase scope name");
});

test("priority history human diagnostics expose query, snapshot age, block and recovery", () => {
  expect(priorityHistoryDiagnostics({
    score_query_duration_ms: 14731.6,
    score_snapshot_age_seconds: 18300,
    automation_blocked_reasons: ["score-query-slow-or-unknown"],
    recovery_action: "inspect-score-query-and-probe-volume",
  })).toEqual({
    query: "14.73s",
    snapshotAge: "5.1h",
    reason: "score-query-slow-or-unknown",
    recovery: "inspect-score-query-and-probe-volume",
  });
  expect(priorityHistoryDiagnostics({
    failure_reason: "score-query-failed",
    score_error: "sub2api_read_query_timeout: query scores.rank exceeded 15000ms",
  }).reason).toContain("sub2api_read_query_timeout");
});

test("pool quality reads the requested scope and runtime evidence accepts deepseek", () => {
  expect(poolQualityScope(null, null)).toBe("codex");
  expect(poolQualityScope("claude", null)).toBe("claude");
  expect(poolQualityScope(null, "deepseek")).toBe("deepseek");
  expect(poolQualityScope("grok", "grok")).toBe("grok");
  expect(poolQualityScope(null, "gemini")).toBe("gemini");
  expect(poolQualityScope(null, "opencode-free")).toBe("opencode-free");
  expect(() => poolQualityScope("OpenAI", null)).toThrow("<configured-scope>");
  expect(() => poolQualityScope("codex", "claude")).toThrow("same scope");
  expect(assertSchedulingRuntimeQuery("131", "deepseek")).toEqual({ group: "131", platform: "deepseek" });
  expect(assertSchedulingRuntimeQuery("665", "gemini")).toEqual({ group: "665", platform: "gemini" });
  expect(assertSchedulingRuntimeQuery("191", "opencode_go")).toEqual({ group: "191", platform: "opencode_go" });
  expect(assertSchedulingRuntimeQuery("193", "command_code")).toEqual({ group: "193", platform: "command_code" });
  expect(() => assertSchedulingRuntimeQuery("131", "codex")).toThrow("deepseek");
});

test("workflow summary exposes partial initialization and an in-flight probe", () => {
  const summary = summarizeWorkflowStatus({ ok: true, state: "completed", terminal: true,
    result: { ok: false, operation: "initialize", status: "partial", verifiedCount: 1,
      probeVerifiedCount: 0, accounts: [{ accountId: 42, responsesMode: "force_responses" }],
      probes: [{ scope: "codex", skipped: true, reason: "in-flight", verified: false }] } });
  expect(summary).toMatchObject({ resultOk: false, onboardingStatus: "partial", configurationVerified: 1,
    probeVerified: 0, probes: [{ skipped: true, reason: "in-flight" }] });
  expect(summary.nextAction).toContain("在途作业");
});

test("usage workflow summary keeps coverage and groups failures without expanding results", () => {
  const results = Array.from({ length: 30 }, (_, index) => ({
    accountId: index + 1,
    provider: index < 20 ? "unknown" : "sub2api",
    ok: false,
    error: index < 20 ? "usage endpoint unavailable" : "quota parse failed",
  }));
  const summary = summarizeWorkflowStatus({
    ok: true,
    workflowId: "wf-usage",
    state: "completed",
    terminal: true,
    result: {
      ok: true,
      operation: "usage",
      status: "ready",
      targetCount: 30,
      succeeded: 0,
      failed: 30,
      providers: { sub2api: 10, newApi: 0, unknown: 20 },
      quotaWindowCoverage: [{ provider: "opencode-go", windows: [{ window: "five_hour", observed: 12, unknown: 17 }] }],
      quotaProviderCoverage: [{ provider: "command-code", accountCount: 6, succeeded: 2, failed: 4 }],
      lowQuotaWarnings: Array.from({ length: 25 }, (_, index) => ({ accountId: index + 1, window: "monthly", remainingPercent: 0 })),
      results,
    },
  });
  expect(summary).toMatchObject({ workflowId: "wf-usage", targetCount: 30, succeeded: 0, failed: 30,
    lowQuotaWarningCount: 25, failedResultGroupCount: 2 });
  expect((summary.lowQuotaWarnings as unknown[]).length).toBe(20);
  expect(summary.failedResultGroups).toEqual([
    { provider: "unknown", error: "usage endpoint unavailable", errorTruncated: false, count: 20, accountIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], omittedAccountIds: 10 },
    { provider: "sub2api", error: "quota parse failed", errorTruncated: false, count: 10, accountIds: [21, 22, 23, 24, 25, 26, 27, 28, 29, 30], omittedAccountIds: 0 },
  ]);
  expect(summary).not.toHaveProperty("results");
  expect(summary.disclosure).toContain("without --summary");
});

test("usage workflow summary bounds long failure text", () => {
  const summary = summarizeWorkflowStatus({
    ok: true,
    state: "completed",
    terminal: true,
    result: {
      ok: true,
      operation: "usage",
      targetCount: 2,
      succeeded: 0,
      failed: 2,
      results: [
        { accountId: 1, provider: "unknown", ok: false, error: "x".repeat(500) },
        { accountId: 2, provider: "unknown", ok: false, error: "x".repeat(500) },
      ],
    },
  });
  const groups = summary.failedResultGroups as Array<Record<string, unknown>>;
  expect(groups).toHaveLength(1);
  expect(String(groups[0]?.error).length).toBe(241);
  expect(groups[0]).toMatchObject({ errorTruncated: true, count: 2 });
});

test("scores rank rejects unsupported --scope instead of silently returning global ranking", () => {
  expect(() => parseArgs(["--config", "config/api2business.yaml", "scores", "rank", "--scope", "claude"]))
    .toThrow("scores rank 不支持 --scope");
  expect(parseArgs(["--config", "config/api2business.yaml", "scores", "rank", "--calls", "100"]).scope).toBeNull();
  expect(parseArgs(["--config", "config/api2business.yaml", "scores", "rank", "--summary"]).summary).toBe(true);
});

test("upstreams model-alias help stays operation-scoped", () => {
  const help = operationHelp(["upstreams", "model-alias", "--help"]);
  expect(help).toMatchObject({ ok: true, command: "upstreams model-alias" });
  expect(JSON.stringify(help)).toContain("--upstream-model");
});

test("ranking internal identities have an operation-scoped YAML configuration command", () => {
  const help = operationHelp(["config", "ranking-internal-users", "--help"]);
  expect(help).toMatchObject({ ok: true, command: "config ranking-internal-users" });
  expect(String(help?.usage)).toContain("config ranking-internal-users --file");
  expect(String(help?.verification)).toContain("账号数量");
  const parsed = parseArgs(["--config", "config/api2business.yaml", "config", "ranking-internal-users", "--file", "identities.json", "--confirm"]);
  expect(parsed.file).toBe("identities.json");
  expect(parsed.confirm).toBe(true);
  expect(parsed.command).toEqual(["config", "ranking-internal-users"]);
});

test("upstream write and status help keep full operation contracts", () => {
  const recover = operationHelp(["upstreams", "recover", "--help"]);
  expect(recover).toMatchObject({ ok: true, command: "upstreams recover" });
  expect(String(recover?.usage)).toContain("upstreams recover --accounts");
  expect(String(recover?.behavior)).toContain("mutation=false");
  expect(String(recover?.verification)).toContain("upstreams status");

  const status = operationHelp(["upstreams", "status", "--help"]);
  expect(status).toMatchObject({ ok: true, command: "upstreams status" });
  expect(String(status?.usage)).toContain("upstreams status --id");
  expect(String(status?.usage)).toContain("--summary");
  expect(String(status?.behavior)).toContain("只读");

  const update = operationHelp(["upstreams", "update", "--help"]);
  expect(update).toMatchObject({ ok: true, command: "upstreams update" });
  expect(String(update?.usage)).toContain("--template-only");
  expect(String(update?.verification)).toContain("credentials.base_url");

  const modelsSync = operationHelp(["upstreams", "models", "sync", "--help"]);
  expect(modelsSync).toMatchObject({ ok: true, command: "upstreams models sync" });
  expect(String(modelsSync?.usage)).toContain("upstreams models sync --accounts");
  expect(String(modelsSync?.verification)).toContain("不生成 workflow");
  expect(modelsSync).toEqual(upstreamWriteHelp("models sync"));
});

test("measure first navigation directly at the selected owning viewport", () => {
  const cmd = ["--config","config/api2business.yaml","web","screenshot","--over-api","https://api2business.example"];
  expect(parseArgs([...cmd,"--screen","mobile"]).screen).toBe("mobile");
  expect(parseArgs([...cmd,"--screen","desktop"]).screen).toBe("desktop");
  expect(parseArgs(cmd).screen).toBeNull();
  expect(() => parseArgs([...cmd,"--screen","invalid"])).toThrow("--screen");
});

test("live API CPU measurement cannot be confused with a historical window", () => {
  const args=["--config","config/api2business.example.yaml","observability","web-performance","--over-api","https://example.test"];
  expect(parseArgs([...args,"--profile","cpu"]).profile).toBe("cpu");
  expect(()=>parseArgs([...args,"--profile","cpu","--start","2026-03-01"])).toThrow("历史");
  expect(()=>parseArgs([...args,"--profile","desktop"])).toThrow("cpu");
});

test("batch review arguments and web telemetry reject irrelevant, duplicate or unsafe destinations",()=>{
  const config=["--config","config/api2business.example.yaml"];
  const batch=[...config,"web","review","--over-api"];
  const good=[...batch,"https://api2business.example.com"];
  expect(parseArgs([...good,"--profile","home,ranking","--screen","mobile","--rounds","3"])).toMatchObject({
    command:["web","review"],profile:"home,ranking",screen:"mobile",rounds:3,overApiUrl:good.at(-1)});
  expect(parseArgs([...good,"--resume","--output","/tmp/demo"])).toMatchObject({resume:true,output:"/tmp/demo"});
  for (const invalid of ["https:domain.test","http:/domain.test","http:///domain.test","http://u:p@domain.test",
    "https://domain.test?","https://domain.test#","ftp://domain.test","http://domain.test/ no"]) {
    expect(()=>parseArgs([...batch,invalid])).toThrow("--over-api");
  }
  for (const bad of [["--rounds","3","--rounds","4"],["--summary"],["--confirm"],["--selector","h1"]])
    expect(()=>parseArgs([...good,...bad])).toThrow("web review");
  expect(()=>parseArgs([...config,"native","status","--over-api","https://example.test"])).toThrow("--over-api");
  expect(()=>parseArgs([...config,"observability","web-performance","--profile","cpu","--summary"])).toThrow("cpu");
  expect(parseArgs([...config,"observability","web-performance","--summary"])).toMatchObject({summary:true});
});

test("missing history timings are distinct from measured zero", () => {
  expect(priorityHistoryDiagnostics({score_snapshot_age_seconds:null,score_query_duration_ms:null}))
    .toMatchObject({query:"-",snapshotAge:"-"});
  expect(priorityHistoryDiagnostics({score_snapshot_age_seconds:0,score_query_duration_ms:0}))
    .toMatchObject({query:"0.00s",snapshotAge:"0s"});
});


test("wallet evidence opens the panel and account in order, and rejects an incomplete click", () => {
  const args = ["--config","config/api2business.yaml","web","screenshot",
    "--click-selector","#reconcile-open","--click-selector","[data-wallet-index]"];
  const parsed = parseArgs(args);
  expect(webProbeElementArgs(parsed.clickSelectors,"#reconciliation")).toEqual([
    "--click-selector","#reconcile-open","--click-selector","[data-wallet-index]","--selector","#reconciliation",
  ]);
  expect(() => parseArgs([...args,"--click-selector"])).toThrow("--click-selector requires a value");
});

test("probe reports never silently discard window flags",()=>{
  const args=["--config","config/api2business.yaml"];
  const cost=[...args,"observability","probe-costs"];
  const review=[...args,"accounts","idle-probe","review"];
  const start="2026-12-01T00:00:00Z", end="2026-12-01T00:30:00Z";
  expect(parseArgs([...cost,"--start",start,"--end",end,"--scope","codex"])).toMatchObject({start,end,scope:"codex"});
  expect(parseArgs([...cost,"--end",end,"--days","1"])).toMatchObject({days:1,end});
  expect(parseArgs([...review,"--compare","--summary","--scope","codex"])).toMatchObject({compare:true,summary:true});
  for (const flags of [["--start",start],["--days","1","--start",start,"--end",end],["--since",start],
    ["--end",end,"--end",end],["--scope","codex"],["--compare"]])
    expect(()=>parseArgs([...cost,...flags])).toThrow();
  expect(()=>parseArgs([...review,"--start",start,"--end",end])).toThrow();
  expect(String(operationHelp(["accounts","idle-probe","review","--help"])?.usage)).toContain("--compare");
});
