import type { AppConfig } from "./config";
import type { PriorityPlanPolicy } from "./config";
import { buildProcurementAdvice } from "./account-procurement-advice";
import { isOAuthAccount } from "./account-score-eligibility";
import { candyPasses } from "./probe-outcomes";
import { candyEntryPolicy } from "./candy-entry";

type ScoreRow = Record<string, unknown>;

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function record(value: unknown): ScoreRow | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as ScoreRow
    : null;
}

type QualityDimensions = {
  reliabilityScore: number;
  latencyScore: number;
  qualityScore: number;
  reliabilityEvidence: "observed" | "prior";
  latencyEvidence: "observed" | "prior";
};

type EvidenceDimensions = {
  score: number;
  requestScore: number;
  firstTokenScore: number;
  coverageScore: number;
};

type LatencyNormalization = {
  strategy: "linear-penalty";
  evidenceSource: "required-confidence" | "eligible-fallback" | "none";
  evidenceCount: number;
  minimumTtftP95Ms: number | null;
  maximumTtftP95Ms: number | null;
};

function latencyBounds(config: AppConfig, policy: PriorityPlanPolicy): {
  minimumTtftP95Ms: number;
  maximumTtftP95Ms: number;
} {
  const scorePolicy = policy.platform === "grok" ? config.sub2api.grokScorePolicy
    : policy.platform === "deepseek" ? (config.sub2api.deepseekScorePolicy ?? config.sub2api.scorePolicy)
      : policy.platform === "opencode_go" ? (config.sub2api.opencodeScorePolicy ?? config.sub2api.poolScorePolicy ?? config.sub2api.scorePolicy)
        : policy.platform === "gemini" ? (config.sub2api.geminiScorePolicy ?? config.sub2api.scorePolicy)
      : config.sub2api.scorePolicy;
  return {
    minimumTtftP95Ms: scorePolicy.ttftFullScoreMs,
    maximumTtftP95Ms: scorePolicy.ttftZeroScoreMs,
  };
}

function dimensionScore(
  row: ScoreRow,
  keys: string[],
  prior: number,
): { score: number; evidence: "observed" | "prior" } {
  if (number(row.score) === null) return { score: prior, evidence: "prior" };
  const components = record(row.scoreComponents);
  const weights = record(components?.weights);
  if (components === null || weights === null) {
    throw new Error("scored account is missing scoreComponents.weights for linear priority planning");
  }
  const observed = keys.map((key) => ({ value: number(components[key]), weight: number(weights[key]) }))
    .filter((item) => item.value !== null && item.weight !== null && item.weight > 0);
  if (observed.length === 0) return { score: prior, evidence: "prior" };
  const maximum = observed.reduce((sum, item) => sum + item.weight!, 0);
  const earned = observed.reduce((sum, item) => sum + item.value!, 0);
  const evidence = keys.includes("latency") && components.latencyEvidence === "prior"
    ? "prior"
    : "observed";
  return { score: Math.max(0, Math.min(100, 100 * earned / maximum)), evidence };
}

function qualityDimensions(
  row: ScoreRow,
  policy: PriorityPlanPolicy,
  latencyNormalization: LatencyNormalization,
): QualityDimensions {
  const reliability = dimensionScore(row, ["reliability", "failover"], policy.explorationQualityPrior);
  const existingLatency = dimensionScore(row, ["latency"], policy.explorationQualityPrior);
  const measuredTtftP95Ms = number(row.ttftP95Ms);
  const latency = measuredTtftP95Ms !== null
    && existingLatency.evidence === "observed"
    && latencyNormalization.minimumTtftP95Ms !== null
    && latencyNormalization.maximumTtftP95Ms !== null
    ? {
        score: 100 - linearLatencyPenalty(
          measuredTtftP95Ms,
          latencyNormalization.minimumTtftP95Ms,
          latencyNormalization.maximumTtftP95Ms,
        ),
        evidence: "observed" as const,
      }
    : existingLatency;
  const qualityWeight = policy.reliabilityWeight + policy.latencyWeight;
  if (qualityWeight <= 0) throw new Error("sub2api.priorityPlan reliabilityWeight + latencyWeight must be positive");
  return {
    reliabilityScore: reliability.score,
    latencyScore: latency.score,
    qualityScore: (reliability.score * policy.reliabilityWeight + latency.score * policy.latencyWeight) / qualityWeight,
    reliabilityEvidence: reliability.evidence,
    latencyEvidence: latency.evidence,
  };
}

function evidenceDimensions(row: ScoreRow, policy: PriorityPlanPolicy): EvidenceDimensions {
  const attempts = Math.max(0, number(row.observedAttempts) ?? 0);
  const firstTokenSamples = Math.max(0, number(row.firstTokenSamples) ?? 0);
  const coverage = Math.max(0, Math.min(1, number(row.firstTokenCoverage) ?? 0));
  const requestScore = 100 * Math.min(1, attempts / policy.evidenceTargetAttempts);
  const firstTokenScore = 100 * Math.min(1, firstTokenSamples / policy.evidenceTargetFirstTokenSamples);
  const coverageScore = 100 * coverage;
  return {
    score: 0.5 * requestScore + 0.25 * firstTokenScore + 0.25 * coverageScore,
    requestScore,
    firstTokenScore,
    coverageScore,
  };
}

function rankingMeasurement(ranking: Record<string, unknown>): Record<string, unknown> {
  return {
    databaseQueries: number(ranking.databaseQueries),
    queryDurationMs: number(ranking.queryDurationMs),
    totalDurationMs: number(ranking.totalDurationMs),
    collectionStartedAt: ranking.collectionStartedAt ?? null,
    queryStartedAt: ranking.queryStartedAt ?? null,
    queryCompletedAt: ranking.queryCompletedAt ?? null,
    collectedAt: ranking.collectedAt ?? null,
  };
}

function costRate(row: ScoreRow): number | null {
  const detected = number(row.detectedCostRateCnyPerApiUsd);
  if (detected !== null && detected > 0) return detected;
  if (typeof row.usage !== "object" || row.usage === null || Array.isArray(row.usage)) return null;
  return number((row.usage as ScoreRow).costRateCnyPerApiUsd);
}

function costSource(row: ScoreRow): "detected" | "manual" | null {
  const detected = number(row.detectedCostRateCnyPerApiUsd);
  if (detected !== null && detected > 0) return "detected";
  return costRate(row) === null ? null : "manual";
}

function linearCostPenalty(cost: number, minimumCost: number, maximumCost: number): number {
  if (maximumCost === minimumCost) return 0;
  return 100 * (Math.min(maximumCost, Math.max(minimumCost, cost)) - minimumCost)
    / (maximumCost - minimumCost);
}

function linearLatencyPenalty(ttftP95Ms: number, minimumTtftP95Ms: number, maximumTtftP95Ms: number): number {
  if (maximumTtftP95Ms === minimumTtftP95Ms) return 0;
  return 100 * (Math.min(maximumTtftP95Ms, Math.max(minimumTtftP95Ms, ttftP95Ms)) - minimumTtftP95Ms)
    / (maximumTtftP95Ms - minimumTtftP95Ms);
}

const ZERO_SAMPLE_FALLBACK_PRIORITY = 150;

function isZeroSample(row: ScoreRow): boolean {
  return number(row.score) === null && Math.max(0, number(row.observedAttempts) ?? 0) === 0;
}

function priorityChange(
  profile: string,
  row: ScoreRow,
  desired: number,
  priorityMode: string,
): Record<string, unknown> {
  const before = number(row.priority);
  if (before === null) throw new Error("planned priority row is missing priority");
  return {
    profile,
    accountId: number(row.accountId),
    accountName: row.accountName,
    score: number(row.score),
    costRateCnyPerApiUsd: costRate(row),
    confidence: row.confidence,
    observedAttempts: row.observedAttempts,
    failureRate: row.failureRate,
    failoverRate: row.failoverRate,
    ttftP95Ms: row.ttftP95Ms,
    beforePriority: before,
    calculatedPriority: desired,
    normalizedPriority: desired,
    configuredPriorityFloor: null,
    priorityFloorApplied: false,
    reservePolicy: null,
    desiredPriority: desired,
    priorityMode,
    change: before === desired ? "noop" : "update",
  };
}

function buildStableRankPriorities(
  ranked: Array<{ row: ScoreRow; combinedScore: number }>,
  hasTail: boolean,
  policy: PriorityPlanPolicy,
): { priorities: number[]; rebalanced: boolean; uniformity: number } {
  const topCount = Math.min(ranked.length, policy.normalizationTopK);
  const prioritySpan = policy.maximumPriority - policy.minimumPriority;
  const normalized = ranked.map((_, index) => {
    const normalizedRank = Math.min(index + 1, policy.normalizationTopK);
    return policy.minimumPriority
      + Math.round((normalizedRank - 1) * prioritySpan / (policy.normalizationTopK - 1));
  });
  if (topCount === 0) return { priorities: normalized, rebalanced: false, uniformity: 1 };

  if (policy.forceNormalizedTopK === true) {
    const top = normalized.slice(0, topCount);
    const gaps = top.slice(1).map((priority, index) => priority - top[index]);
    const uniformity = gaps.length === 0 ? 1 : Math.min(...gaps) / Math.max(...gaps);
    const rebalanced = ranked.some(({ row }, index) => number(row.priority) !== normalized[index]);
    return { priorities: normalized, rebalanced, uniformity };
  }

  const candidates = ranked.slice(0, topCount).map(({ row }, index) => {
    const priority = number(row.priority);
    const minimumAtIndex = policy.minimumPriority + index;
    const maximumAtIndex = policy.maximumPriority - (topCount - index - 1);
    return priority !== null && priority >= minimumAtIndex && priority <= maximumAtIndex
      ? priority
      : null;
  });
  const lengths: number[] = candidates.map((priority) => priority === null ? 0 : 1);
  const sums: number[] = candidates.map((priority) => priority ?? 0);
  const previous = candidates.map(() => -1);
  for (let index = 0; index < candidates.length; index += 1) {
    if (candidates[index] === null) continue;
    for (let prior = 0; prior < index; prior += 1) {
      if (candidates[prior] === null
        || candidates[index]! - candidates[prior]! < index - prior) continue;
      const candidateLength = lengths[prior] + 1;
      const candidateSum = sums[prior] + candidates[index]!;
      if (candidateLength > lengths[index]
        || (candidateLength === lengths[index] && candidateSum > sums[index])) {
        lengths[index] = candidateLength;
        sums[index] = candidateSum;
        previous[index] = prior;
      }
    }
  }
  let anchorEnd = -1;
  for (let index = 0; index < candidates.length; index += 1) {
    if (anchorEnd === -1 || lengths[index] > lengths[anchorEnd]
      || (lengths[index] === lengths[anchorEnd] && sums[index] > sums[anchorEnd])) {
      anchorEnd = index;
    }
  }
  if (anchorEnd === -1 || lengths[anchorEnd] === 0) {
    return { priorities: normalized, rebalanced: false, uniformity: 1 };
  }

  const anchors: number[] = [];
  for (let index = anchorEnd; index >= 0; index = previous[index]) {
    anchors.push(index);
    if (previous[index] === -1) break;
  }
  anchors.reverse();
  const stable = [...normalized];
  const boundaries = [-1, ...anchors, topCount];
  for (const anchor of anchors) stable[anchor] = candidates[anchor]!;
  for (let boundary = 0; boundary < boundaries.length - 1; boundary += 1) {
    const leftIndex = boundaries[boundary];
    const rightIndex = boundaries[boundary + 1];
    const leftPriority = leftIndex === -1 ? policy.minimumPriority - 1 : stable[leftIndex];
    const rightPriority = rightIndex === topCount ? policy.maximumPriority + 1 : stable[rightIndex];
    const gap = rightIndex - leftIndex - 1;
    for (let offset = 1; offset <= gap; offset += 1) {
      stable[leftIndex + offset] = leftPriority
        + Math.round(offset * (rightPriority - leftPriority) / (gap + 1));
    }
  }
  const top = stable.slice(0, topCount);
  const strictlyOrdered = top.every((priority, index) => index === 0 || priority > top[index - 1]);
  const expectedSpan = normalized[topCount - 1] - normalized[0];
  const stableSpan = top[topCount - 1] - top[0];
  const gaps = top.slice(1).map((priority, index) => priority - top[index]);
  const uniformity = gaps.length === 0 ? 1 : Math.min(...gaps) / Math.max(...gaps);
  const normalizedStep = Math.ceil(prioritySpan / (policy.normalizationTopK - 1));
  const distributionGuardEnabled = topCount >= Math.ceil(policy.normalizationTopK / 2);
  const distributionDrifted = distributionGuardEnabled && (
    top[0] > policy.minimumPriority + 2 * normalizedStep
      || top[topCount - 1] < normalized[topCount - 1] - 2 * normalizedStep
      || stableSpan < Math.max(topCount - 1, Math.round(expectedSpan * 0.6))
      || uniformity < policy.minimumPriorityUniformity
  );
  const collidesWithTail = hasTail && top[topCount - 1] === policy.maximumPriority
    && normalized[topCount - 1] < policy.maximumPriority;
  if (!strictlyOrdered || distributionDrifted || collidesWithTail) {
    return { priorities: normalized, rebalanced: true, uniformity };
  }
  return { priorities: stable, rebalanced: false, uniformity };
}

function buildPriorityProfile(
  ranking: Record<string, unknown>,
  config: AppConfig,
  profile: string,
  policy: PriorityPlanPolicy,
): Record<string, unknown> {
  if (policy.maximumPriority < policy.minimumPriority) {
    throw new Error("sub2api.priorityPlan.maximumPriority must be >= minimumPriority");
  }
  const totalWeight = policy.reliabilityWeight + policy.latencyWeight
    + policy.costWeight + policy.evidenceWeight + policy.explorationWeight + policy.balanceWeight;
  if (totalWeight <= 0) {
    throw new Error("sub2api.priorityPlan linear weights must total to a positive value");
  }
  const rows = Array.isArray(ranking.accounts)
    ? ranking.accounts.filter((row): row is ScoreRow => typeof row === "object" && row !== null && !Array.isArray(row))
    : [];
  const profileRow = (row: ScoreRow): boolean => {
    const groups = Array.isArray(row.groupIds) ? row.groupIds : [];
    return !isOAuthAccount(row)
      && row.platform === policy.platform
      && groups.some((id) => typeof id === "number" && policy.eligibleGroupIds.includes(id));
  };
  const fixedAccountIds = new Set(Object.keys(policy.fixedPriorities));
  const fixedChanges = rows.flatMap((row) => {
    const accountId = number(row.accountId);
    if (accountId === null || !profileRow(row) || !fixedAccountIds.has(String(accountId))) return [];
    const before = number(row.priority);
    if (before === null) throw new Error("fixed priority row is missing priority");
    const desired = policy.fixedPriorities[String(accountId)];
    return [{
      profile,
      accountId,
      accountName: row.accountName,
      score: number(row.score),
      costRateCnyPerApiUsd: costRate(row),
      confidence: row.confidence,
      observedAttempts: row.observedAttempts,
      failureRate: row.failureRate,
      failoverRate: row.failoverRate,
      ttftP95Ms: row.ttftP95Ms,
      beforePriority: before,
      calculatedPriority: null,
      configuredPriorityFloor: null,
      priorityFloorApplied: false,
      reservePolicy: null,
      priorityMode: "fixed",
      desiredPriority: desired,
      change: before === desired ? "noop" : "update",
    }];
  });
  const priorities: Record<string, number> = Object.fromEntries(
    fixedChanges
      .filter((row) => row.change === "update")
      .map((row) => [String(row.accountId), row.desiredPriority]),
  );
  const scopedRows = rows.filter((row) => {
    const accountId = number(row.accountId);
    return profileRow(row)
      && accountId !== null
      && !fixedAccountIds.has(String(accountId));
  });
  // Apply once, before cost normalization, warm starts, exploration and ranking.
  const required = profile === "codex" ? candyEntryPolicy(config)?.required : undefined;
  const promotion = new Map<ScoreRow, {passed: number; required: number}>();
  const pending = new Set<ScoreRow>();
  if (required !== undefined) for (const row of scopedRows) {
    const passed = candyPasses(record(row.candy));
    promotion.set(row, {passed, required});
    if (passed < required) pending.add(row);
  }
  const hotEnabled = required !== undefined && !!config.operations.upstreamSchedulingV2?.scopes.codex?.hotAccountProbeSlots;
  const held = (row: ScoreRow) => hotEnabled && record(row.hotQuality)?.held === true;
  const promotionSummary = required === undefined ? {} : {
    candyMinimumPasses: required, candyPendingCount: pending.size,
    ...(hotEnabled ? { hotAccountRiskCount: scopedRows.filter(held).length } : {}),
  };
  const availableScopedRows = scopedRows.filter((row) =>
    !held(row) && !pending.has(row) && (!policy.requireCurrentAvailable || row.currentAvailable === true)
    && !(row.probeOutcome === "repeated-failure" && isZeroSample(row)));
  const scoredRows = availableScopedRows.filter((row) => {
    const attempts = Math.max(0, number(row.observedAttempts) ?? 0);
    const hasExplorationEvidence = policy.explorationWeight > 0
      && attempts < policy.explorationTargetAttempts;
    return number(row.score) !== null || hasExplorationEvidence;
  });
  // 关闭探索时，可用零样本账号按当前号池的非尾部均值暖启动；没有可平均账号时回退 150。
  const zeroSampleRows = policy.explorationWeight > 0
    ? []
    : availableScopedRows.filter((row) => row.currentAvailable === true && isZeroSample(row));
  const zeroSampleReferencePriorities = availableScopedRows
    .filter((row) => row.currentAvailable === true)
    .map((row) => number(row.priority))
    .filter((priority): priority is number => priority !== null
      && priority >= policy.minimumPriority
      && priority < policy.maximumPriority);
  const zeroSampleWarmStart = zeroSampleRows.length === 0
    ? null
    : zeroSampleReferencePriorities.length === 0
      ? { priority: ZERO_SAMPLE_FALLBACK_PRIORITY, mode: "zero-sample-fallback" }
      : {
          priority: Math.max(
            policy.minimumPriority,
            Math.min(
              policy.maximumPriority - 1,
              Math.round(zeroSampleReferencePriorities.reduce((sum, priority) => sum + priority, 0)
                / zeroSampleReferencePriorities.length),
            ),
          ),
          mode: "zero-sample-average",
        };
  const zeroSampleAccountIds = new Set(zeroSampleRows.flatMap((row) => {
    const accountId = number(row.accountId);
    return accountId === null ? [] : [accountId];
  }));
  const candidateRows = scoredRows;
  const knownCandidateCosts = candidateRows
    .map((row) => costRate(row))
    .filter((value): value is number => value !== null);
  const averageCandidateCost = knownCandidateCosts.length === 0
    ? null
    : knownCandidateCosts.reduce((sum, value) => sum + value, 0) / knownCandidateCosts.length;
  const resolvedCost = (row: ScoreRow): number | null => costRate(row) ?? averageCandidateCost;
  const resolvedCostSource = (row: ScoreRow): "detected" | "manual" | "imputed-average" | null =>
    costSource(row) ?? (averageCandidateCost === null ? null : "imputed-average");
  const costWeighted = policy.costWeight > 0;
  const eligible = costWeighted
    ? candidateRows.filter((row) => resolvedCost(row) !== null)
    : candidateRows;
  const trustedCosts = eligible
    .filter((row) => row.confidence === policy.requiredConfidence)
    .map((row) => resolvedCost(row))
    .filter((value): value is number => value !== null);
  const fallbackCosts = eligible
    .map((row) => resolvedCost(row))
    .filter((value): value is number => value !== null);
  const trustedCostHasRange = trustedCosts.length > 1
    && Math.min(...trustedCosts) < Math.max(...trustedCosts);
  const costEvidence = trustedCostHasRange ? trustedCosts : fallbackCosts;
  const costEvidenceSource = trustedCostHasRange ? "required-confidence" : "eligible-fallback";
  const costEvidenceFallbackReason = trustedCostHasRange
    ? null
    : trustedCosts.length === 0 ? "no-trusted-costs" : "trusted-cost-range-degenerate";
  const buildTailChanges = (rankedIds = new Set<number | null>()) => scopedRows.flatMap((row) => {
    const accountId = number(row.accountId);
    const before = number(row.priority);
    if (accountId === null || rankedIds.has(accountId) || before === null) return [];
    const warmStart = zeroSampleAccountIds.has(accountId) ? zeroSampleWarmStart : null;
    const desired = warmStart?.priority ?? policy.maximumPriority;
    const mode = pending.has(row) ? "candy-insufficient-passes"
      : held(row) ? "hot-quality-demotion" : warmStart?.mode ?? "topk-tail";
    if (before !== desired) priorities[String(accountId)] = desired;
    return [{
      ...priorityChange(profile, row, desired, mode),
      ...(profile === "codex" && row.candy ? { candy: row.candy } : {}),
      ...(profile === "codex" && row.fingerprint ? { fingerprint: row.fingerprint } : {}),
      ...(hotEnabled && row.hotQuality ? {hotQuality: row.hotQuality} : {}),
      ...(promotion.has(row) ? { candyPromotion: promotion.get(row) } : {}),
    }];
  });
  if (costWeighted && costEvidence.length === 0) {
    const tailChanges = buildTailChanges();
    return {
      ok: true,
      action: "upstream-scheduling-v2-priority-plan",
      mutation: false,
      recentCallLimit: ranking.recentCallLimit,
      profile,
      policy,
      ...rankingMeasurement(ranking),
      anchorScore: null,
      observedAnchorScore: null,
      priorityReferenceScore: policy.referenceScore,
      costRange: null,
      latencyNormalizationRange: {
        strategy: "linear-penalty",
        evidenceSource: "none",
        evidenceCount: 0,
        minimumTtftP95Ms: null,
        maximumTtftP95Ms: null,
      },
      eligibleCount: 0,
      ...promotionSummary,
      fixedCount: fixedChanges.length,
      changedCount: Object.keys(priorities).length,
      priorities,
      changes: [...fixedChanges, ...tailChanges],
      procurementAdvice: profile === "codex"
        ? buildProcurementAdvice(rows.filter((row) => !isOAuthAccount(row)), config, { minimum: 0, maximum: 0 })
        : { enabled: false, statusAlerts: [], recommendations: [] },
    };
  }
  const minimumCost = costEvidence.length === 0 ? null : Math.min(...costEvidence);
  const maximumCost = costEvidence.length === 0 ? null : Math.max(...costEvidence);
  const trustedLatencies = eligible
    .filter((row) => row.confidence === policy.requiredConfidence)
    .map((row) => number(row.ttftP95Ms))
    .filter((value): value is number => value !== null && value >= 0);
  const fallbackLatencies = eligible
    .map((row) => number(row.ttftP95Ms))
    .filter((value): value is number => value !== null && value >= 0);
  const latencyEvidence = trustedLatencies.length > 0 ? trustedLatencies : fallbackLatencies;
  const configuredLatencyBounds = latencyBounds(config, policy);
  const latencyNormalization: LatencyNormalization = latencyEvidence.length === 0
    ? {
        strategy: "linear-penalty",
        evidenceSource: "none",
        evidenceCount: 0,
        minimumTtftP95Ms: null,
        maximumTtftP95Ms: null,
      }
    : {
      strategy: "linear-penalty",
      evidenceSource: trustedLatencies.length > 0 ? "required-confidence" : "eligible-fallback",
      evidenceCount: latencyEvidence.length,
      minimumTtftP95Ms: configuredLatencyBounds.minimumTtftP95Ms,
      maximumTtftP95Ms: configuredLatencyBounds.maximumTtftP95Ms,
    };
  const knownBalances = eligible.map((row) => number(row.accountBalanceCny)).filter((value): value is number => value !== null);
  const minimumBalance = knownBalances.length ? Math.min(...knownBalances) : null;
  const maximumBalance = knownBalances.length ? Math.max(...knownBalances) : null;
  const balanceScore = (row: ScoreRow): number => {
    const balance = number(row.accountBalanceCny);
    if (balance === null || minimumBalance === null || maximumBalance === null) return 50;
    return maximumBalance === minimumBalance ? 100 : 100 * (balance - minimumBalance) / (maximumBalance - minimumBalance);
  };
  const baseEconomicScore = (row: ScoreRow): number => {
    const dimensions = qualityDimensions(row, policy, latencyNormalization);
    const evidence = evidenceDimensions(row, policy);
    const cost = resolvedCost(row);
    const costPenalty = cost !== null && minimumCost !== null && maximumCost !== null
      ? linearCostPenalty(cost, minimumCost, maximumCost)
      : 0;
    const attempts = Math.max(0, number(row.observedAttempts) ?? 0);
    const explorationScore = policy.explorationTargetAttempts > 0
      ? 100 * Math.max(0, 1 - attempts / policy.explorationTargetAttempts)
      : 0;
    return (dimensions.reliabilityScore * policy.reliabilityWeight
      + dimensions.latencyScore * policy.latencyWeight
      + evidence.score * policy.evidenceWeight
      + explorationScore * policy.explorationWeight
      + balanceScore(row) * policy.balanceWeight
      - costPenalty * policy.costWeight) / totalWeight;
  };
  const economicScore = (row: ScoreRow): number => baseEconomicScore(row)
    - (profile === "codex" ? (number(record(row.candy)?.penalty) ?? 0)
      + (number(record(row.fingerprint)?.penalty) ?? 0) : 0);
  const observedAnchorScore = eligible.length === 0
    ? null
    : eligible.reduce((best, row) => Math.max(best, economicScore(row)), -Infinity);
  const priorityReferenceScore = policy.referenceScore;
  const ranked = eligible
    .map((row) => ({ row, combinedScore: economicScore(row) }))
    .sort((left, right) => {
      // Use displayed tenths as transitive buckets; avoid pairwise epsilon comparisons.
      const scoreDifference = Math.round(right.combinedScore * 10) - Math.round(left.combinedScore * 10);
      if (scoreDifference !== 0) return scoreDifference;
      const incumbent = (row: ScoreRow) => {
        const priority = number(row.priority);
        return priority !== null && priority >= policy.minimumPriority && priority < policy.maximumPriority
          ? priority : policy.maximumPriority;
      };
      const order = incumbent(left.row) - incumbent(right.row);
      if (order) return order;
      return number(left.row.accountId)! - number(right.row.accountId)!;
    });
  const stablePriorityPlan = buildStableRankPriorities(ranked, scopedRows.length > ranked.length + zeroSampleAccountIds.size, policy);
  let previousScore: number | null = null;
  let previousRank = 0;
  const dynamicChanges = ranked.map(({ row, combinedScore }, index) => {
    const accountId = number(row.accountId);
    const score = number(row.score);
    const dimensions = qualityDimensions(row, policy, latencyNormalization);
    const evidence = evidenceDimensions(row, policy);
    const cost = resolvedCost(row);
    const costPenalty = cost !== null && minimumCost !== null && maximumCost !== null
      ? linearCostPenalty(cost, minimumCost, maximumCost)
      : 0;
    const latencyValue = number(row.ttftP95Ms);
    const latencyPenalty = latencyValue !== null
      && dimensions.latencyEvidence === "observed"
      && latencyNormalization.minimumTtftP95Ms !== null
      && latencyNormalization.maximumTtftP95Ms !== null
      ? linearLatencyPenalty(
          latencyValue,
          latencyNormalization.minimumTtftP95Ms,
          latencyNormalization.maximumTtftP95Ms,
        )
      : null;
    const attempts = Math.max(0, number(row.observedAttempts) ?? 0);
    const explorationScore = policy.explorationTargetAttempts > 0
      ? 100 * Math.max(0, 1 - attempts / policy.explorationTargetAttempts)
      : 0;
    const weightedBalanceScore = balanceScore(row);
    const before = number(row.priority);
    if (accountId === null || before === null) throw new Error("eligible score row is missing accountId or priority");
    const rank = previousScore === combinedScore ? previousRank : index + 1;
    previousScore = combinedScore;
    previousRank = rank;
    const normalizedRank = Math.min(rank, policy.normalizationTopK);
    const normalizedPriority = policy.minimumPriority
      + Math.round((normalizedRank - 1) * (policy.maximumPriority - policy.minimumPriority)
        / (policy.normalizationTopK - 1));
    const calculated = stablePriorityPlan.priorities[index];
    const reservePolicy = policy.reservePolicies[String(accountId)] ?? null;
    const remainingPercent = number(row.weeklyRemainingPercent);
    const lowRemaining = reservePolicy !== null
      && (remainingPercent === null || remainingPercent < reservePolicy.lowRemainingThresholdPercent);
    const unrestricted = reservePolicy !== null
      && remainingPercent !== null
      && remainingPercent > reservePolicy.unrestrictedRemainingThresholdPercent;
    const reserveWeight = reservePolicy === null || unrestricted
      ? 0
      : lowRemaining
        ? 1
        : (reservePolicy.unrestrictedRemainingThresholdPercent - remainingPercent!)
          / (reservePolicy.unrestrictedRemainingThresholdPercent - reservePolicy.lowRemainingThresholdPercent);
    const weightedFloor = reservePolicy === null || unrestricted
      ? null
      : Math.round(calculated + reserveWeight * (reservePolicy.lowRemainingPriority - calculated));
    const configuredFloor = weightedFloor === null
      ? null
      : Math.min(policy.maximumPriority, Math.max(calculated, weightedFloor));
    const bounded = configuredFloor === null ? calculated : configuredFloor;
    const desired = bounded;
    if (before !== desired) priorities[String(accountId)] = desired;
    return {
      profile,
      accountId,
      accountName: row.accountName,
      score,
      reliabilityScore: dimensions.reliabilityScore,
      latencyScore: dimensions.latencyScore,
      latencyPenalty,
      qualityScore: dimensions.qualityScore,
      reliabilityEvidence: dimensions.reliabilityEvidence,
      latencyEvidence: dimensions.latencyEvidence,
      evidenceScore: evidence.score,
      evidenceRequestScore: evidence.requestScore,
      evidenceFirstTokenScore: evidence.firstTokenScore,
      evidenceCoverageScore: evidence.coverageScore,
      costRateCnyPerApiUsd: cost,
      costPenalty,
      costScore: 100 - costPenalty,
      explorationScore,
      balanceScore: weightedBalanceScore,
      baseCombinedScore: baseEconomicScore(row),
      accountBalanceCny: number(row.accountBalanceCny),
      costSource: resolvedCostSource(row),
      combinedScore,
      ...(profile === "codex" && row.candy ? { candy: row.candy } : {}),
      ...(profile === "codex" && row.fingerprint ? { fingerprint: row.fingerprint } : {}),
      ...(hotEnabled && row.hotQuality ? {hotQuality: row.hotQuality} : {}),
      ...(promotion.has(row) ? { candyPromotion: promotion.get(row) } : {}),
      rank,
      rankCount: ranked.length,
      normalizationTopK: policy.normalizationTopK,
      priorityUniformity: stablePriorityPlan.uniformity,
      priorityRebalanced: stablePriorityPlan.rebalanced,
      confidence: row.confidence,
      observedAttempts: row.observedAttempts,
      failureRate: row.failureRate,
      failoverRate: row.failoverRate,
      ttftP95Ms: row.ttftP95Ms,
      beforePriority: before,
      calculatedPriority: calculated,
      normalizedPriority,
      configuredPriorityFloor: configuredFloor,
      priorityFloorApplied: configuredFloor !== null && bounded !== calculated,
      reservePolicy: reservePolicy === null ? null : {
        weeklyRemainingPercent: remainingPercent,
        lowRemainingThresholdPercent: reservePolicy.lowRemainingThresholdPercent,
        unrestrictedRemainingThresholdPercent: reservePolicy.unrestrictedRemainingThresholdPercent,
        reserveWeight,
        mode: unrestricted ? "unrestricted-cost-aware" : lowRemaining ? "low-remaining-reserve" : "weighted-reserve",
      },
      desiredPriority: desired,
      priorityMode: stablePriorityPlan.rebalanced ? "normalized-rebalance" : "stable-rank",
      change: before === desired ? "noop" : "update",
    };
  });
  const tailChanges = buildTailChanges(new Set(ranked.map(({ row }) => number(row.accountId))));
  const procurementAdvice = profile === "codex"
    ? buildProcurementAdvice(rows.filter((row) => !isOAuthAccount(row)), config, {
      minimum: minimumCost ?? 0,
      maximum: maximumCost ?? 0,
    })
    : { enabled: false, statusAlerts: [], recommendations: [] };
  return {
    ok: true,
    action: "upstream-scheduling-v2-priority-plan",
    mutation: false,
    recentCallLimit: ranking.recentCallLimit,
    profile,
    policy,
    ...rankingMeasurement(ranking),
    anchorScore: eligible.length === 0 ? null : priorityReferenceScore,
    observedAnchorScore,
    priorityReferenceScore,
    costRange: minimumCost === null || maximumCost === null
      ? null
      : { minimumCostRateCnyPerApiUsd: minimumCost, maximumCostRateCnyPerApiUsd: maximumCost },
    costNormalizationRange: {
      strategy: "linear-penalty",
      evidenceSource: costEvidenceSource,
      fallbackReason: costEvidenceFallbackReason,
      evidenceCount: costEvidence.length,
      minimumCostRateCnyPerApiUsd: minimumCost,
      maximumCostRateCnyPerApiUsd: maximumCost,
    },
    latencyNormalizationRange: latencyNormalization,
    eligibleCount: eligible.length,
    ...promotionSummary,
    fixedCount: fixedChanges.length,
    changedCount: Object.keys(priorities).length,
    priorities,
    changes: [...fixedChanges, ...dynamicChanges, ...tailChanges],
    procurementAdvice,
    apply: {
      through: "upstream-scheduling-v2-priority-write",
      target: config.monitor.target,
      writeMode: "backend-api-paced",
      batchSize: config.operations.priorityWrite.batchSize,
      verification: "native-admin-api-read",
    },
  };
}

const builtInPriorityProfiles = new Set(["codex", "claude", "grok", "deepseek", "opencode", "gemini"]);

function basePriorityPolicy(config: AppConfig, platform: string): PriorityPlanPolicy {
  if (platform === "anthropic") return config.sub2api.claudePriorityPlan;
  if (platform === "grok") return config.sub2api.grokPriorityPlan;
  if (platform === "deepseek") return config.sub2api.deepseekPriorityPlan;
  if (platform === "opencode_go") return config.sub2api.opencodePriorityPlan ?? config.sub2api.priorityPlan;
  if (platform === "gemini") return config.sub2api.geminiPriorityPlan ?? config.sub2api.priorityPlan;
  return config.sub2api.priorityPlan;
}

export function buildAccountPriorityPlan(
  ranking: Record<string, unknown>,
  config: AppConfig,
): Record<string, unknown> {
  const codex = buildPriorityProfile(ranking, config, "codex", config.sub2api.priorityPlan);
  const grok = buildPriorityProfile(ranking, config, "grok", config.sub2api.grokPriorityPlan);
  const deepseek = config.sub2api.deepseekPriorityPlan
    ? buildPriorityProfile(ranking, config, "deepseek", config.sub2api.deepseekPriorityPlan)
    : {
        eligibleCount: 0, fixedCount: 0, changedCount: 0, anchorScore: null,
        observedAnchorScore: null, priorityReferenceScore: null, costRange: null,
        priorities: {}, changes: [],
      };
  const claudePolicy = config.sub2api.claudePriorityPlan ?? {
    ...config.sub2api.priorityPlan,
    platform: "anthropic",
    eligibleGroupIds: [],
  };
  const claude = buildPriorityProfile(ranking, config, "claude", claudePolicy);
  const opencode = config.sub2api.opencodePriorityPlan
    ? buildPriorityProfile(ranking, config, "opencode", config.sub2api.opencodePriorityPlan)
    : {
        eligibleCount: 0, fixedCount: 0, changedCount: 0, anchorScore: null,
        observedAnchorScore: null, priorityReferenceScore: null, costRange: null,
        priorities: {}, changes: [],
      };
  const gemini = config.sub2api.geminiPriorityPlan
    ? buildPriorityProfile(ranking, config, "gemini", config.sub2api.geminiPriorityPlan)
    : {
        eligibleCount: 0, fixedCount: 0, changedCount: 0, anchorScore: null,
        observedAnchorScore: null, priorityReferenceScore: null, costRange: null,
        priorities: {}, changes: [],
      };
  const claudeReadOnly = config.operations.writePolicy?.claudeEnabled === true ? claude : {
    // owning YAML 关闭 Claude 写入时只保留资格统计，不把排序结果转成变更。
    ...claude,
    changedCount: 0,
    candidateChangedCount: 0,
    notSelectedChangedCount: 0,
    priorities: {},
    changes: [],
    readOnly: true,
  };
  const customProfiles: Record<string, Record<string, unknown>> = {};
  const customPolicies: Record<string, PriorityPlanPolicy> = {};
  for (const [name, scope] of Object.entries(config.operations.upstreamSchedulingV2?.scopes ?? {})) {
    if (!scope.enabled || builtInPriorityProfiles.has(name)
      || (!scope.features.planRead && !scope.features.priorityAutomation)) continue;
    const policy = {
      ...(scope.priorityPlan ?? basePriorityPolicy(config, scope.platform)),
      platform: scope.platform,
      eligibleGroupIds: [...scope.eligibleGroupIds],
    };
    customPolicies[name] = policy;
    customProfiles[name] = buildPriorityProfile(ranking, config, name, policy);
  }
  const priorities = {
    ...(codex.priorities as Record<string, number>),
    ...(claudeReadOnly.priorities as Record<string, number>),
    ...(grok.priorities as Record<string, number>),
    ...(deepseek.priorities as Record<string, number>),
    ...(opencode.priorities as Record<string, number>),
    ...(gemini.priorities as Record<string, number>),
    ...Object.fromEntries(Object.values(customProfiles).flatMap((profile) =>
      Object.entries(profile.priorities as Record<string, number>))),
  };
  const changes = [
    ...(codex.changes as Array<Record<string, unknown>>),
    ...(claudeReadOnly.changes as Array<Record<string, unknown>>),
    ...(grok.changes as Array<Record<string, unknown>>),
    ...(deepseek.changes as Array<Record<string, unknown>>),
    ...(opencode.changes as Array<Record<string, unknown>>),
    ...(gemini.changes as Array<Record<string, unknown>>),
    ...Object.values(customProfiles).flatMap((profile) => profile.changes as Array<Record<string, unknown>>),
  ];
  const customProfileSummaries = Object.fromEntries(Object.entries(customProfiles).map(([name, profile]) => [name, {
    eligibleCount: profile.eligibleCount,
    fixedCount: profile.fixedCount,
    changedCount: profile.changedCount,
    anchorScore: profile.anchorScore,
    observedAnchorScore: profile.observedAnchorScore,
    priorityReferenceScore: profile.priorityReferenceScore,
    costRange: profile.costRange,
  }]));
  return {
    ...codex,
    policy: { codex: config.sub2api.priorityPlan, claude: claudePolicy, grok: config.sub2api.grokPriorityPlan, ...(config.sub2api.deepseekPriorityPlan ? { deepseek: config.sub2api.deepseekPriorityPlan } : {}), ...(config.sub2api.opencodePriorityPlan ? { opencode: config.sub2api.opencodePriorityPlan } : {}), ...(config.sub2api.geminiPriorityPlan ? { gemini: config.sub2api.geminiPriorityPlan } : {}), ...customPolicies },
    profiles: {
      codex: {
        eligibleCount: codex.eligibleCount,
        ...(codex.candyMinimumPasses === undefined ? {} : {
          ...(codex.hotAccountRiskCount === undefined ? {} : {hotAccountRiskCount: codex.hotAccountRiskCount}),
          candyMinimumPasses: codex.candyMinimumPasses, candyPendingCount: codex.candyPendingCount,
        }),
        fixedCount: codex.fixedCount,
        changedCount: codex.changedCount,
        anchorScore: codex.anchorScore,
        observedAnchorScore: codex.observedAnchorScore,
        priorityReferenceScore: codex.priorityReferenceScore,
        costRange: codex.costRange,
      },
      claude: {
        eligibleCount: claudeReadOnly.eligibleCount,
        fixedCount: claudeReadOnly.fixedCount,
        changedCount: claudeReadOnly.changedCount,
        anchorScore: claudeReadOnly.anchorScore,
        observedAnchorScore: claudeReadOnly.observedAnchorScore,
        priorityReferenceScore: claudeReadOnly.priorityReferenceScore,
        costRange: claudeReadOnly.costRange,
        readOnly: claudeReadOnly.readOnly === true,
      },
      grok: {
        eligibleCount: grok.eligibleCount,
        fixedCount: grok.fixedCount,
        changedCount: grok.changedCount,
        anchorScore: grok.anchorScore,
        observedAnchorScore: grok.observedAnchorScore,
        priorityReferenceScore: grok.priorityReferenceScore,
        costRange: grok.costRange,
      },
      deepseek: {
        eligibleCount: deepseek.eligibleCount,
        fixedCount: deepseek.fixedCount,
        changedCount: deepseek.changedCount,
        anchorScore: deepseek.anchorScore,
        observedAnchorScore: deepseek.observedAnchorScore,
        priorityReferenceScore: deepseek.priorityReferenceScore,
        costRange: deepseek.costRange,
      },
      opencode: {
        eligibleCount: opencode.eligibleCount,
        fixedCount: opencode.fixedCount,
        changedCount: opencode.changedCount,
        anchorScore: opencode.anchorScore,
        observedAnchorScore: opencode.observedAnchorScore,
        priorityReferenceScore: opencode.priorityReferenceScore,
        costRange: opencode.costRange,
      },
      gemini: {
        eligibleCount: gemini.eligibleCount,
        fixedCount: gemini.fixedCount,
        changedCount: gemini.changedCount,
        anchorScore: gemini.anchorScore,
        observedAnchorScore: gemini.observedAnchorScore,
        priorityReferenceScore: gemini.priorityReferenceScore,
        costRange: gemini.costRange,
      },
      ...customProfileSummaries,
    },
    eligibleCount: Number(codex.eligibleCount) + Number(claudeReadOnly.eligibleCount) + Number(grok.eligibleCount) + Number(deepseek.eligibleCount) + Number(opencode.eligibleCount) + Number(gemini.eligibleCount)
      + Object.values(customProfiles).reduce((sum, profile) => sum + Number(profile.eligibleCount ?? 0), 0),
    changedCount: Object.keys(priorities).length,
    priorities,
    changes,
  };
}
