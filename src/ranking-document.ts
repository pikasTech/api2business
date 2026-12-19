// @ts-expect-error This is the same untyped formatter the browser uses.
import { renderRankingSummary, validRanking, rankingToday } from "../static/ranking-summary.js";
// @ts-expect-error Shared browser and preview renderer.
import { escapeHtml } from "../static/format.js";

type Field = { textContent?: string; innerHTML?: string; className?: string; setAttribute(key: string, value: string): void };
type Read = (url: string, init: RequestInit) => Promise<Response>;
type Result = { html?: string; timing: string };

// The same renderer supplies server and browser values. Text is escaped even
// for error descriptions. Only the two USD cells contain formatter-owned markup.
function render(template: string, ranking: unknown, seed: string) {
  const values = new Map<string, Field>();
  renderRankingSummary((selector: string) => {
    const id = selector.slice(1);
    if (!values.has(id)) values.set(id, {
      setAttribute(key, value) { if (key === "class") this.className = value; },
    });
    return values.get(id);
  }, ranking, true);
  let page = template.replace(/<(strong|p|span|h2) id="((?:profit|ranking)-[a-z-]+)"([^>]*)>[^<]*<\/\1>/gu,
    (match, tag, id, attrs) => {
      const field = values.get(id);
      if (!field) return match;
      values.delete(id);
      const tone = field.className ? ' class="' + escapeHtml(field.className) + '"' : "";
      const value = field.innerHTML ?? escapeHtml(field.textContent ?? "");
      const measure = id === "ranking-active-users" ? ' elementtiming="usage-total"' : "";
      return '<' + tag + ' id="' + id + '"' + attrs + tone + measure + '>' + value + '</' + tag + '>';
    });
  if (values.size || !page.includes('<script data-page="ranking">') || !page.includes("</body>")) {
    throw new Error("ranking summary template incomplete");
  }
  // JSON is inert, escaped in raw-text context, consumed once and removed.
  // Never pass user data as a replacement string (it can contain $& or $').
  page = page.replace('<script data-page="ranking">', '<script data-page="ranking" data-filled="1">');
  return page.replace("</body>", () => '<script type="application/json" id="ranking-initial">' +
    seed.replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e").replace(/&/gu, "\\u0026") + '</script></body>');
}

export function rankingDocument(template: string, base: string, cookieName: string, get: Read = fetch) {
  // The only long-lived state is a public template. A customer response is
  // always scoped to this request and never available to a second navigation.
  return async (query: URLSearchParams, cookies: string): Promise<Result | null> => {
    const days = query.get("days") ?? "7";
    const exclude = query.get("excludeInternal") ?? "true";
    if (!["7", "30"].includes(days) || !["true", "false"].includes(exclude)) return null;
    const session = cookies.split(";").map(item => item.trim()).filter(item => item.startsWith(cookieName + "=")).at(-1);
    if (!session || session.length <= cookieName.length + 1) return null;
    const path = "/api/ranking?days=" + days + "&excludeInternal=" + exclude;
    const start = performance.now();
    const elapsed = () => (performance.now() - start).toFixed(1);
    // Keep an unavailable or cold API off the page's critical path. A late
    // request falls back to the normal front-end GET, never to stale HTML.
    const signal = AbortSignal.timeout(200);
    try {
      const response = await get(new URL(path, base).href, {
        method: "GET", signal, cache: "no-store", redirect: "manual",
        headers: {cookie: session, "x-api2business-proxy-at": String(Date.now())},
      });
      if (response.status !== 200 || response.headers.get("x-api2business-cache") !== "hit") {
        await response.body?.cancel();
        return {timing: "html_skip;dur=" + elapsed()};
      }
      const payload = await response.json() as {ok?: boolean; ranking?: {totals?: unknown; excludeInternal?: boolean; trend?: {endDate: string}; endDate?: string}};
      const readMs = elapsed();
      const rank = payload.ranking;
      if (signal.aborted || payload.ok !== true || !rank?.totals || rank.excludeInternal !== (exclude === "true")
        || !rank.trend || !validRanking(payload, Number(days)) || rank.trend.endDate !== rankingToday(rank.trend)
        || rank.endDate !== rank.trend.endDate) return {timing: "html_skip;dur=" + elapsed()};
      const timing = response.headers.get("server-timing") ?? "";
      const layer = response.headers.get("x-api2business-cache-layer");
      const seed = JSON.stringify({path, timing, layer, payload});
      const rendering = performance.now();
      const html = render(template, rank, seed);
      const renderMs = (performance.now() - rendering).toFixed(1);
      return { html, timing: "html_read;dur=" + readMs + ", html_render;dur=" + renderMs };
    } catch (error) {
      // Only a fixed reason and elapsed time leave the server on this path.
      const name = signal.aborted ? "html_timeout" : "html_error";
      if (!signal.aborted) console.warn(JSON.stringify({component:"ranking-document", errorType:error instanceof Error ? error.name : "unknown"}));
      return { timing: name + ";dur=" + elapsed() };
    }
  };
}
