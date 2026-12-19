export type DocumentFetch = (url: string, init: RequestInit) => Promise<Response>;
type Result = { html?: string; timing: string };
export type DocumentRead = (query: URLSearchParams, cookies: string) => Promise<Result | null>;

function handoff(page: string, name: string, seed: string) {
  // JSON is inert, escaped in raw-text context, consumed once and removed.
  // Never pass user data as a replacement string (it can contain $& or $').
  const marker = '<script data-page="' + name + '">';
  if (!page.includes(marker) || !page.includes("</body>")) throw new Error("Missing document handoff");
  // Omit both the GET and the early formatter when the numbers are already in the HTML.
  page = page.replace(/<script data-cold="1"[^>]*>[^]*?<\/script>/gu, "").replace(marker, '<script data-page="' + name + '" data-filled="1">');
  return page.replace("</body>", () => '<script type="application/json" id="page-initial">' +
    seed.replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e").replace(/&/gu, "\\u0026") + '</script></body>');
}

// Keep all non-template state local to the current navigation. Authentication
// and cache freshness belong to the same API as the regular browser GET.
export async function fillDocument<T>(
  name: string, base: string, path: string, cookieName: string, cookies: string, get: DocumentFetch,
  render: (payload: T) => string | null, hitOnly = false,
): Promise<Result | null> {
  const session = cookies.split(";").map(item => item.trim()).filter(item => item.startsWith(cookieName + "=")).at(-1);
  if (!session || session.length <= cookieName.length + 1) return null;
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
    if (response.status !== 200 || (hitOnly && response.headers.get("x-api2business-cache") !== "hit")) {
      await response.body?.cancel();
      return {timing: "html_skip;dur=" + elapsed()};
    }
    const payload = await response.json() as T;
    const readMs = elapsed();
    if (signal.aborted) return {timing: "html_timeout;dur=" + readMs};
    const timing = response.headers.get("server-timing") ?? "";
    const layer = response.headers.get("x-api2business-cache-layer");
    const rendering = performance.now();
    const page = render(payload);
    if (!page) return {timing: "html_skip;dur=" + elapsed()};
    const html = handoff(page, name, JSON.stringify({path, timing, layer, payload}));
    const renderMs = (performance.now() - rendering).toFixed(1);
    return { html, timing: "html_read;dur=" + readMs + ", html_render;dur=" + renderMs };
  } catch (error) {
    // Only a fixed reason and elapsed time leave the server on this path.
    const reason = signal.aborted ? "html_timeout" : "html_error";
    if (!signal.aborted) console.warn(JSON.stringify({component:name + "-document", errorType:error instanceof Error ? error.name : "unknown"}));
    return { timing: reason + ";dur=" + elapsed() };
  }
}
