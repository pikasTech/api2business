export type PelicanConfig = {
  groupId: number; groupName: string; model: string; effort: string; timeoutMs: number; keep: number;
};

export function parsePelican(raw: unknown): PelicanConfig | undefined {
  if (raw === undefined) return;
  const cfg = raw as PelicanConfig;
  if (!cfg || !Number.isSafeInteger(cfg.groupId) || cfg.groupId < 1 ||
      typeof cfg.groupName !== "string" || !cfg.groupName.includes("不降智") ||
      typeof cfg.model !== "string" || !cfg.model.trim() ||
      !["low","medium","high","xhigh"].includes(cfg.effort) ||
      !Number.isInteger(cfg.timeoutMs) || cfg.timeoutMs < 1000 || cfg.timeoutMs > 600000 ||
      !Number.isInteger(cfg.keep) || cfg.keep < 1 || cfg.keep > 168) throw Error("invalid pelican configuration");
  const {groupId,groupName,model,effort,timeoutMs,keep} = cfg;
  return {groupId,groupName,model,effort,timeoutMs,keep};
}
