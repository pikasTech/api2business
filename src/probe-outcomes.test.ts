import { expect, test } from "bun:test";
import { poolProbeHealth, recentProbeOutcomes } from "./probe-outcomes";
import { exhaustedQuotaWindows } from "./upstream-quota-window";

test("unknown percentage uses absolute credits and missing evidence stays unknown", () => {
  const quotaWindows = [69, null, 0, " ", false].map((remaining, window) =>
    ({ complete: true, remainingPercent: null, remaining, window }));
  expect(exhaustedQuotaWindows({ quotaWindows })).toEqual(["2"]);
});

test("deduplicate failed calls, detect all failed and clear on recovery", () => {
  const fact = { account_id: 1, request_id: "a", quality_ok: false };
  const older = { ...fact, request_id: "b" };
  const outcome = recentProbeOutcomes([fact, fact]);
  expect(outcome.get(1)).toBe("failed");
  const rows = [{ currentAvailable: true, accountId: 1, probeOutcome: recentProbeOutcomes([fact, older]).get(1) }];
  expect(poolProbeHealth(rows, true).state).toBe("all-failed");
  expect(poolProbeHealth(rows, false).state).toBe("unknown");
  expect(poolProbeHealth([...rows, {currentAvailable: true}], true).state).toBe("insufficient-evidence");
  rows[0]!.probeOutcome = recentProbeOutcomes([{ ...fact, quality_ok: true }, older]).get(1);
  expect(poolProbeHealth(rows, true).state).toBe("passing");
});
