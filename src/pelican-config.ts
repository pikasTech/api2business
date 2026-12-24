export type PelicanConfig = {
  groupId: number; groupName: string; model: string; effort: string; timeoutMs: number; keep: number; retryDelaysMs?: number[];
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
  const {groupId,groupName,model,effort,timeoutMs,keep,retryDelaysMs} = cfg;
  if(retryDelaysMs!==undefined && (!Array.isArray(retryDelaysMs) || retryDelaysMs.length>2 ||
      retryDelaysMs.some((ms,i)=>!Number.isSafeInteger(ms) || ms<1 || ms>600000 || (i>0 && ms<retryDelaysMs[i-1]))))
    throw Error("invalid pelican retryDelaysMs");
  return {groupId,groupName,model,effort,timeoutMs,keep,retryDelaysMs};
}
