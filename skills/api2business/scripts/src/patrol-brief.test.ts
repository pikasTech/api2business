import { expect, test } from "bun:test";
import { parseArgs } from "./cli";
import { operationHelp } from "./operation-help";
import { formatPatrolBrief } from "./patrol-brief";

test("brief preserves partial failures, freshness, timestamps and the original cost path", () => {
  const value = { ok: false, errors: { "snapshot.b": "timeout" }, report: { id: "frozen" },
    probeCosts: { days: [{ day: "d", knownCostCny: 0 }] },
    snapshots: { a: { complete: true, cache: { state: "stale" }, pool: { sampleStale: false },
      priority: { created_at: "b", verified_count: 0 }, previousAutomaticAt: "a",
      stalledNow: [{ accountId: 7, schedulable: false }], available: { total: 8, omitted: 2 } },
      b: null, c: { complete: false, priority: null, failedSources: { scores: { error: "busy" } } } } };
  const brief = JSON.parse(formatPatrolBrief(value));
  expect(brief).toMatchObject({ ok: false, errors: value.errors, report: value.report });
  expect(brief.probeCosts.days.rows).toEqual([["d", 0]]);
  expect(brief.snapshots.summary.rows).toEqual([["a", true], ["c", false]]);
  expect(brief.snapshots.priority.rows).toEqual([["a", "b", 0, "a"]]);
  expect(brief.snapshots.cache.rows).toEqual([["a", "stale"]]);
  expect(brief.snapshots.details.a.available).toEqual({ total: 8, omitted: 2 });
  expect(brief.snapshots.details.a.stalledNow.rows).toEqual([[7, false]]);
  expect(brief.snapshots.details.b).toBeNull();
  expect(brief.snapshots.details.c.failedSources.scores.error).toBe("busy");
  expect(JSON.parse(formatPatrolBrief({ snapshots: null, probeCosts: null }))).toEqual({ snapshots: null, probeCosts: null });
});

test("brief keeps every wallet and nested quota window including zero and unknown", () => {
  const advice = Array.from({ length: 15 }, (_, i) => ({ walletKey: String(i), gapCny: i }));
  const reason = 'x,[y,{"z":0}';
  const results = { reserves: { advice }, recharge: { review: [{ reason }, { reason, walletKey: "9" }] },
    quota: { providerCoverage: [{ provider: "p", windows: [{ value: 0 }, { value: null }, { value: 1 }] }] },
    workflow: { terminal: true, succeeded: 132, failed: 92 } };
  const text = formatPatrolBrief({ results });
  const brief = JSON.parse(text);
  expect(text.split("\n").length).toBeGreaterThan(15);
  expect(brief.snapshots).toBeUndefined();
  expect(brief.results.reserves.advice.rows).toEqual(advice.map(a => [a.walletKey, a.gapCny]));
  expect(brief.results.recharge.review.rows).toEqual([[reason, null], [reason, "9"]]);
  expect(brief.results.quota.providerCoverage.rows[0][1].rows).toEqual([[0], [null], [1]]);
  expect(brief.results.workflow).toEqual(results.workflow);
});

test("brief is explicit and never accepts the three-row preview", () => {
  const args = ["--config", "config/api2business.yaml", "observability"];
  for (const action of ["patrol", "followup"]) {
    expect(parseArgs([...args, action, "--brief", "--json"]).brief).toBe(true);
    expect(parseArgs([...args, action, "--json"]).brief).toBe(false);
    expect(() => parseArgs([...args, action, "--brief"])).toThrow("--json");
    expect(() => parseArgs([...args, action, "--brief", "--json", "--summary"])).toThrow("--summary");
    expect(JSON.stringify(operationHelp(["observability", action, "--help"]))).toContain("--brief");
  }
  expect(() => parseArgs([...args, "report", "--brief", "--json"])).toThrow("--brief");
});
