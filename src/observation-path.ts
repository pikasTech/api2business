// Only known, constant endpoint names may be retained. Do not copy IDs,
// query strings, account keys or other caller-controlled fragments.
const observedPaths = new Set([
  "operations/ledger", "operations/audits", "operations/cash", "operations/priority-history",
  "operations/procurement", "operations/oauth-cost", "operations/idle-probe", "operations/idle-probe/summary",
  "operations/idle-probe/coverage", "operations/idle-probe/history", "operations/idle-probe/reconcile",
  "upstreams/options", "upstreams/benchmarks", "upstreams/usage-cache", "upstreams/usage-cache/restore",
  "upstreams/quota-monitor-usage", "upstreams/wallet-reconciliation", "upstreams/wallet-flow", "upstreams/quota-summary", "upstreams/quota-monitor-snapshot",
  "upstreams/recharge-candidates", "upstreams/capacity", "upstreams/pool-quality", "upstreams/pool-quality/errors",
  "upstreams/usage", "upstreams/models-sync", "upstreams/model-alias", "upstreams/quota-monitor/sample",
  "upstreams/initialize", "upstreams/template", "upstreams/isolation", "upstreams/recover", "upstreams/pause",
  "oauth/runtime-summary", "oauth/runtime-sample", "oauth/api-key-cutoff", "oauth/api-key-cutoff/history",
  "oauth/api-key-cutoff/restore", "bugteam/cost-monitor", "bugteam/cost-monitor/sample", "bugteam/purchase/options",
  "bugteam/purchase/jobs", "account-import/options", "account-import/preview", "account-import/jobs",
  "account-lifecycle/jobs", "scores/refresh", "scores/rank", "lottery/draw",
].map(name => "/api/" + name));
const pathGroups = new Set(["admin","v2","ranking","status", ...Array.from(observedPaths, name => name.split("/")[2])]);

export function observationPath(path: string): string | null {
  if (!path.startsWith("/api/") || /^\/api\/(?:internal|observability|login|logout)(?:\/|$)/u.test(path)
    || path === "/api/admin/read-status") return null;
  // Never persist free-form path segments, query strings, credentials or request bodies.
  if (/^\/api\/v2\/upstream-scheduling\/(?:scopes|snapshot|plan|probe-history|model-sync(?:\/plan|\/run)?)$/u.test(path)) return path;
  if (observedPaths.has(path)) return path;
  const parts = path.split("/");
  if (!pathGroups.has(parts[2])) return "/api/:operation";
  return parts.slice(0, 3).join("/") + (parts.length > 3 ? "/:operation" : "");
}
