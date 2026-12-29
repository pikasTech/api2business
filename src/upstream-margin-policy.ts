export type MarginPolicy = {
  mode: "observe" | "enforce";
  windowHours: number;
  recentHours: number;
  minRequests: number;
  minLossCny: number;
};

export function parseMarginPolicy(value: unknown): MarginPolicy {
  const p = value as MarginPolicy;
  if (!p || typeof p !== "object" || Object.keys(p).length !== 5 ||
    !["observe", "enforce"].includes(p.mode) ||
    !Number.isSafeInteger(p.windowHours) || p.windowHours <= 0 ||
    !Number.isSafeInteger(p.recentHours) || p.recentHours <= 0 || p.recentHours >= p.windowHours ||
    !Number.isSafeInteger(p.minRequests) || p.minRequests <= 0 ||
    !Number.isFinite(p.minLossCny) || p.minLossCny <= 0)
    throw Error("invalid quotaMonitor.upstreamMargin policy");
  return p;
}
