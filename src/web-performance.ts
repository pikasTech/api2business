// Every label comes from this finite vocabulary. Full URLs, inputs, client
// exception strings and user/session identities do not belong in telemetry.
const pages = ["upstream-scheduling-v2", "quota-monitor", "observability", "ranking", "lottery",
  "operations", "web-performance", "oauth-cost", "bugteam-cost", "account-import", "upstreams", "login"];
const metrics = ["runtimeErrors", "rejections", "resizeWarnings", "assetErrors", "vitalsErrors", "beaconRetries",
  "firstScriptErrorMs", "shiftStartMs","shiftTable","shiftCards","shiftHeader","shiftChart","shiftForm","shiftOther",
  "styleReadyMs", "largeShiftMs", "largeShiftValue", "largeShiftHeader", "largeShiftTable",
  "largeShiftChart", "largeShiftCards", "largeShiftForm", "largeShiftOther",
  "assetRetryMs", "assetRecoveryMs", "styleRetries", "styleErrors", "previousSnapshot",
  "alternateDaily", "weekViewMs", "weekErrorMs", "monthViewMs", "monthErrorMs", "autoViewMs", "autoErrorMs",
  "oauthRuntimeViewMs", "oauthRuntimeErrorMs", "poolSwitchViewMs", "poolSwitchErrorMs",
  "poolRuntimeViewMs", "poolRuntimeErrorMs", "poolSwitchQueueMs", "poolSwitchQueryMs",
  "scopeSwitchViewMs", "scopeSwitchErrorMs",
  "autoServerMs", "autoRatesMaxMs", "autoQueueMaxMs", "autoQueryMaxMs",
  "beforeModuleBlockingMs", "afterModuleBlockingMs", "longestTaskMs", "bodyInterruptions",
  "headerMs", "documentDownloadMs", "cardsBeforeEndMs", "leftMs", "moduleMs", "documentMs", "ttfbMs", "fcpMs", "lcpMs", "cls", "inpMs", "blockingMs",
  "htmlReadMs", "htmlRenderMs", "htmlTimeoutMs", "htmlSkipMs", "htmlErrorMs", "inDocument", "afterDocumentMs",
  "documentTransferBytes", "documentDecodedBytes", "scriptTransferBytes", "scriptDecodedBytes",
  "scriptCount", "lastScriptEndMs", "moduleStartWaitMs", "scriptDuplicateTransfers",
  "firstScriptStartMs", "scriptQueueMaxMs", "scriptWaitMaxMs", "scriptDownloadMaxMs",
  "ratesMaxMs", "probeRatesMaxMs", "probeServerMs", "probeOperationsMaxMs", "probeQueryMaxMs", "probeQueueMaxMs",
  "probeCostsMs", "probeErrorMs", "summaryDomMs", "readRetries", "proxySendMs", "toHandlerMs", "loopMaxMs", "returnWaitMs",
  "elementSupported", "summaryPaintMs", "readTimeouts", "httpErrors", "networkErrors", "responseErrors",
  "apiDispatchMs", "summaryMs", "proxyMs", "proxyWaitMs", "edgeWaitMs",
  "apiStartMs", "apiEndMs", "apiMs", "apiWaitMs", "downloadMs", "transferBytes", "serverMs",
  "cacheReadMs", "cacheWriteMs", "computeMs", "operationsMaxMs", "queryMaxMs", "queueMaxMs",
  "domMs", "firstViewMs", "afterApiMs", "errorMs", "jsErrors", "misses"];
const oneOf = (value: unknown, allowed: string[]): value is string =>
  typeof value === "string" && allowed.includes(value);

export function webSample(input: Record<string, unknown>) {
  const { id, page, viewport, source, revision, outcome, final } = input;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)
    || !oneOf(page, pages) || !oneOf(viewport, ["desktop","compact","mobile"])
    || !oneOf(source, ["browser","probe"]) || !oneOf(outcome, ["ready","error","left"])
    || typeof final !== "boolean" || typeof revision !== "string" || !/^(?:source|[\w-]{8})$/u.test(revision)
    || !input.metrics || typeof input.metrics !== "object" || Array.isArray(input.metrics)) return null;
  const cache = oneOf(input.cache, ["none","memory","persistent","joined","miss","hit","refreshed","stale","live"])
    ? input.cache : "none";
  const values: Record<string,number> = {};
  for (const key of metrics) {
    const value = (input.metrics as Record<string,unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e9) {
      values[key] = Math.round(value * 1000) / 1000;
    }
  }
  if (outcome === "ready" && values.firstViewMs == null) return null;
  if (outcome !== "ready") delete values.firstViewMs;
  return { id, page, viewport, source, revision, outcome, final, cache, metrics: values };
}
export type WebSample = NonNullable<ReturnType<typeof webSample>>;
export type WebSource = "browser" | "probe";

// Percentiles are computed per page, build, viewport and source. A visit with
// no interaction contributes no INP value. Failed or abandoned visits stay
// in the counts, never as zero-duration successes.
export const webPerformanceSql = `
WITH views AS MATERIALIZED (
  SELECT received_at, page, viewport, source, revision, outcome, cache, metrics
  FROM api2business_web_observations
  WHERE received_at >= $1::timestamptz AND received_at < $2::timestamptz
    AND ($3::text IS NULL OR source=$3::text)
), counted AS (
  SELECT page, viewport, source, revision, COUNT(*)::int AS visits,
    COUNT(*) FILTER (WHERE outcome='ready')::int AS ready,
    COUNT(*) FILTER (WHERE outcome='error')::int AS errors,
    COUNT(*) FILTER (WHERE outcome='left')::int AS abandoned,
    COUNT(*) FILTER (WHERE metrics ? 'inDocument')::int AS prefilled,
    COUNT(*) FILTER (WHERE cache='memory')::int AS memory,
    COUNT(*) FILTER (WHERE cache IN ('hit','persistent','joined'))::int AS hits,
    COUNT(*) FILTER (WHERE metrics ? 'misses')::int AS misses,
    COUNT(*) FILTER (WHERE metrics ? 'readRetries')::int AS "retried",
    COUNT(*) FILTER (WHERE metrics ? 'assetRetryMs')::int AS "assetRetries",
    COUNT(*) FILTER (WHERE metrics ? 'assetRecoveryMs')::int AS "assetsRecovered",
    COUNT(*) FILTER (WHERE metrics ? 'styleRetries')::int AS "styleRetries",
    COUNT(*) FILTER (WHERE metrics ? 'styleErrors')::int AS "styleErrors",
    COUNT(*) FILTER (WHERE metrics ? 'alternateDaily')::int AS "alternateDaily",
    COUNT(*) FILTER (WHERE metrics ? 'previousSnapshot')::int AS "previousSnapshots",
    COUNT(*) FILTER (WHERE metrics ? 'jsErrors')::int AS "scriptErrors",
    COUNT(*) FILTER (WHERE metrics ? 'runtimeErrors')::int AS "runtimeErrors",
    COUNT(*) FILTER (WHERE metrics ? 'rejections')::int AS "rejections",
    COUNT(*) FILTER (WHERE metrics ? 'resizeWarnings')::int AS "resizeWarnings",
    COUNT(*) FILTER (WHERE metrics ? 'assetErrors')::int AS "assetErrors",
    COUNT(*) FILTER (WHERE metrics ? 'vitalsErrors')::int AS "vitalsErrors",
    COUNT(*) FILTER (WHERE metrics ? 'beaconRetries')::int AS "beaconRetries",
    COUNT(*) FILTER (WHERE metrics ? 'readTimeouts')::int AS "readTimeouts",
    COUNT(*) FILTER (WHERE metrics ? 'httpErrors')::int AS "httpErrors",
    COUNT(*) FILTER (WHERE metrics ? 'networkErrors')::int AS "networkErrors",
    COUNT(*) FILTER (WHERE metrics ? 'responseErrors')::int AS "responseErrors",
    MAX(received_at) AS latest
  FROM views GROUP BY page, viewport, source, revision
), samples AS (
  SELECT page, viewport, source, revision, outcome, x.key, COUNT(*)::int AS n,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY x.value::double precision) AS p50,
    percentile_cont(0.95) WITHIN GROUP (ORDER BY x.value::double precision) AS p95
  FROM views CROSS JOIN LATERAL jsonb_each_text(metrics) AS x
  GROUP BY page, viewport, source, revision, outcome, x.key
), measures AS (
  SELECT page, viewport, source, revision,
    jsonb_object_agg(key,stats) FILTER (WHERE outcome='ready' OR key='errorMs') AS timings,
    jsonb_object_agg(key,stats) FILTER (WHERE outcome='error') AS failures,
    jsonb_object_agg(key,stats) FILTER (WHERE outcome='left') AS exits
  FROM (SELECT samples.*, jsonb_build_object('count',n,'p50',round(p50::numeric,3),'p95',round(p95::numeric,3)) AS stats FROM samples) t
  GROUP BY page, viewport, source, revision
)
SELECT counted.*, COALESCE(measures.timings, '{}'::jsonb) AS timings,
  COALESCE(measures.failures, '{}'::jsonb) AS "failureTimings", COALESCE(measures.exits, '{}'::jsonb) AS "exitTimings"
FROM counted LEFT JOIN measures USING (page,viewport,source,revision)
ORDER BY latest DESC, page, viewport, source, revision`;
