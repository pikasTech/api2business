import { expect, test } from "bun:test";
import { probeReview } from "./probe-review";
import { operationHelp } from "./operation-help";

const now = Date.parse("2026-01-01T00:30:00Z");
const round = {
  operationId: "a",
  startedAt: new Date(now - 1800000).toISOString(),
  triggerType: "automatic",
  status: "partial",
  attempted: 1,
  requestEvidence: [{ accountId: 1, reason: "wrong_answer", mode: "codex-candy" }],
};
function fixture() {
  return {
    idleProbeHistory: async (page: number) => ({
      ok: true,
      pagination: { totalPages: 2 },
      records:
        page === 1
          ? [
              { ...round, operationId: "manual", triggerType: "manual" },
              { ...round, operationId: "future", startedAt: new Date(now).toISOString() },
              round,
            ]
          : [
              round,
              {
                ...round,
                operationId: "b",
                status: "failed",
                requestEvidence: [{ accountId: 1, reason: "http_503", mode: "codex-candy" }],
              },
              { ...round, operationId: "old", startedAt: new Date(now - 1800001).toISOString() },
            ],
    }),
    idleProbeCoverage: async () => ({
      ok: true,
      accounts: [
        { accountId: 1, coverageRequired: true },
        { accountId: 2, coverageRequired: true },
        { accountId: 3, modelSkipped: true },
        { accountId: 4, coverageRequired: false },
      ],
    }),
    upstreamSchedulingV2Snapshot: async () => ({
      ok: true,
      data: {
        status: "ready",
        complete: true,
        accounts: [{ accountId: 1, score: 70, priority: 300, candy: { penalty: 20 } }, { accountId: 5 }],
      },
    }),
  };
}

test("review joins current coverage with deduplicated automatic evidence in [start,end)", async () => {
  expect(operationHelp(["accounts", "idle-probe", "review", "--help"])).toMatchObject({
    command: "accounts idle-probe review",
  });
  const result = await probeReview(fixture(), "codex", 30, now);
  expect(result).toMatchObject({
    ok: true,
    mutation: false,
    observed: 1,
    missing: [2],
    modelSkipped: [3],
    rounds: 2,
    failedRounds: ["b"],
    modes: { "codex-candy": 2 },
    reasons: { wrong_answer: 1, http_503: 1 },
  });
  expect(result.accounts[0]).toMatchObject({
    id: 1,
    attempts: 2,
    candyWrong: 1,
    priority: 300,
    candy: { penalty: 20 },
  });
  expect(result.accounts.find((x) => x.id === 5)?.state).toBe("outside_coverage");
});

test("review reports bad input and broken history instead of empty success", async () => {
  const client = fixture();
  await expect(probeReview(client, "codex,claude", 30)).rejects.toThrow("--scope");
  await expect(probeReview(client, "codex", 1441)).rejects.toThrow("--window-minutes");
  await expect(
    probeReview({ ...client, idleProbeHistory: async () => ({ ok: false, error: "timeout" }) }, "codex", 30),
  ).rejects.toThrow("第 1 页读取失败：timeout");
  await expect(
    probeReview({ ...client, idleProbeHistory: async () => ({ ok: true, records: [] }) }, "codex", 30),
  ).rejects.toThrow("分页");
});

test("review retains partial data and exposes cache and missing evidence failures", async () => {
  const client = fixture();
  const result = await probeReview(
    {
      ...client,
      idleProbeHistory: async () => ({
        ok: true,
        pagination: { totalPages: 1 },
        records: [{ ...round, attempted: 2 }],
      }),
      upstreamSchedulingV2Snapshot: async () => ({
        ...(await client.upstreamSchedulingV2Snapshot()),
        cache: { state: "stale", error: "refresh failed" },
      }),
    },
    "codex",
    30,
    now,
  );
  expect(result).toMatchObject({
    ok: false,
    cacheError: "refresh failed",
    issues: [{ attempted: 2, evidence: 1 }],
    observed: 1,
  });
});
