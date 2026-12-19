import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "./src/config";
import { schedulingDocument } from "./src/scheduling-document";
import { rankingDocument } from "./src/ranking-document";
import { constants, createBrotliCompress, createGzip } from "node:zlib";
import { webEncoding } from "./src/web-encoding";

const configPath = process.env.API2BUSINESS_CONFIG_PATH;
const runtimeId = process.env.API2BUSINESS_RUNTIME_ID;
if (!configPath) throw new Error("Vite requires API2BUSINESS_CONFIG_PATH");
if (!runtimeId) throw new Error("Vite requires API2BUSINESS_RUNTIME_ID");

const config = loadConfig(configPath);
const target = config.runtime.serverTargets[runtimeId];
if (!target) throw new Error(`runtime.serverTargets.${runtimeId} does not exist`);

// HTML and source URLs may change between deploys. Only compiled files with
// content hashes are safe to reuse without a network round trip.
const frontendNoStoreHeaders = {
  "Cache-Control": "private, no-store, max-age=0, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
  "Surrogate-Control": "no-store",
};

const frontendRevision = createHash("sha256")
    .update(readdirSync(resolve(process.cwd(), "static"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:html|js|css)$/u.test(entry.name) && !entry.name.includes(".test."))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${entry.name}\0${readFileSync(join(resolve(process.cwd(), "static"), entry.name))}`)
    .join("\0"))
  .digest("hex")
  .slice(0, 16);

const frontendRevisionPlugin = {
  name: "api2business-frontend-revision",
  transformIndexHtml(html: string) {
    return html.replace(/((?:\/|\.\/)[\w-]+\.js|(?:\/|\.\/)styles\.css)\?v=[^"'&\s]+/gu, `$1?v=${frontendRevision}`);
  },
  transform(code: string, id: string) {
    if (!id.split("?", 1)[0].endsWith(".js")) return null;
    // 所有本地模块都随同一个部署版本变化，尤其是额度分组和可用性模块。
    return code.replace(/(["'])((?:\.\/|\/)[\w-]+\.js)(?:\?v=[^"']+)?\1/gu, `$1$2?v=${frontendRevision}$1`);
  },
};

const pageRoutePlugin: Plugin = {
  name: "api2business-page-routes",
  configureServer(server) {
    server.middlewares.use((request, _response, next) => {
      const [pathname, query = ""] = String(request.url ?? "").split("?", 2);
      if (pathname === "/upstream-scheduling-v2") request.url = `/upstream-scheduling-v2.html${query ? `?${query}` : ""}`;
      if (pathname === "/observability") request.url = `/observability.html${query ? `?${query}` : ""}`;
      next();
    });
  },
};

// The interval starts before proxy dispatch and stops at upstream headers.
// It contains application time. A wait before the API handler now stays visible.
const proxyStart = new WeakMap<object, { start: number; dispatch?: number }>();
const apiProxy: ProxyOptions = {
  target: target.webApiBaseUrl, changeOrigin: true,
  bypass(request) {
    // Both listeners share the host clock. Always replace untrusted client input.
    request.headers["x-api2business-proxy-at"] = String(Date.now());
    proxyStart.set(request, { start: performance.now() });
  },
  configure(proxy) {
    proxy.on("proxyReq", (_outgoing, request) => {
      const timing = proxyStart.get(request);
      if (timing) timing.dispatch = performance.now() - timing.start;
    });
    proxy.on("proxyRes", (response, request) => {
      const timing = proxyStart.get(request);
      if (!timing) return;
      proxyStart.delete(request);
      const duration = (performance.now() - timing.start).toFixed(1);
      const dispatch = timing.dispatch == null ? null : "proxy_send;dur=" + timing.dispatch.toFixed(1);
      const existing = response.headers["server-timing"];
      response.headers["server-timing"] = [existing, "proxy;dur=" + duration, dispatch].filter(Boolean).join(", ");
    });
  },
};

const listener = {
  host: target.webListenHost,
  port: target.webListenPort,
  allowedHosts: target.webAllowedHosts,
  strictPort: true,
  proxy: {
    "/api": apiProxy,
    "/health": { target: target.webApiBaseUrl, changeOrigin: true },
  },
};

const builtPages: Plugin = {
  name: "api2business-built-pages",
  configurePreviewServer(server) {
    // Limit both route rewrites and browser caching to real build outputs.
    const dist = resolve(server.config.root, "dist");
    const pages = new Set(readdirSync(dist).filter(name => name.endsWith(".html")).map(name => "/" + name.slice(0, -5)));
    const filledRanking = pages.has("/ranking") ? rankingDocument(
      readFileSync(join(dist, "ranking.html"), "utf8"), target.webApiBaseUrl, config.webAuth.cookieName,
    ) : null;
    const filledDashboard = pages.has("/upstream-scheduling-v2") ? schedulingDocument(
      readFileSync(join(dist, "upstream-scheduling-v2.html"), "utf8"), target.webApiBaseUrl, config.webAuth.cookieName,
    ) : null;
    const paths = readdirSync(join(dist, "assets"));
    const assets = new Set(paths.filter(name => !name.endsWith(".br")).map(name => "/assets/" + name));
    const encoded = new Map<string, { bytes: Buffer; type: string; tag: string }>();
    for (const name of paths) {
      if (!/^[\w-]+-[\w-]+\.(?:js|css)\.br$/u.test(name)) continue;
      const path = "/assets/" + name.slice(0, -3);
      if (!assets.has(path)) continue;
      const bytes = readFileSync(join(dist, "assets", name));
      const type = path.endsWith(".css") ? "text/css" : "text/javascript";
      const tag = '"' + createHash("sha256").update(bytes).digest("hex").slice(0, 32) + '"';
      encoded.set(path, { bytes, type, tag });
    }
    // Header preload can start when headers arrive. Match the anonymous CORS
    // mode and script destination of the later ES module graph. Keep real
    // modulepreload elements in the document so the browser also compiles it.
    const hints = new Map<string,string>();
    for (const page of pages) {
      const file = readFileSync(join(dist,page + ".html"),"utf8");
      const links = Array.from(file.matchAll(/<(?:script type="module"|link rel="modulepreload")[^>]*? (?:src|href)="(\/assets\/[\w-]+\.js)"/gu),
        match => match[1]!).filter(path => assets.has(path));
      if (links.length) hints.set(page, Array.from(new Set(links), path => "<" + path + ">; rel=preload; as=script; crossorigin; fetchpriority=high").join(", "));
    }
    server.middlewares.use((request, response, next) => {
      const url = request.url ?? "/";
      const path = url.split("?", 1)[0];
      if (assets.has(path)) {
        response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
        const variant = encoded.get(path);
        if (variant) response.setHeader("Vary", "Accept-Encoding");
        if (variant && (request.method === "GET" || request.method === "HEAD") && !request.headers?.range
            && webEncoding(request.headers?.["accept-encoding"]) === "br") {
          response.setHeader("ETag", variant.tag);
          if (request.headers["if-none-match"] === variant.tag) {
            response.statusCode = 304;
            return response.end();
          }
          response.setHeader("Content-Type", variant.type + "; charset=utf-8");
          response.setHeader("Content-Encoding", "br");
          response.setHeader("Content-Length", variant.bytes.byteLength);
          return response.end(request.method === "HEAD" ? undefined : variant.bytes);
        }
      } else if (!path.startsWith("/api/") && path !== "/health") {
        for (const [name, value] of Object.entries(frontendNoStoreHeaders)) response.setHeader(name, value);
        // Serve the home document on the first round trip. The browser
        // normalises its address after validating the selected platform.
        const page = path === "/" ? "/upstream-scheduling-v2" : path;
        if (pages.has(page)) request.url = page + ".html" + url.slice(path.length);
        const preload = hints.get(page);
        if (preload && request.method === "GET") response.setHeader("Link",preload);
        const fill = page === "/ranking" ? filledRanking : page === "/upstream-scheduling-v2" ? filledDashboard : null;
        if (fill && request.method === "GET" && request.headers?.cookie) {
          const params = new URLSearchParams(url.slice(path.length));
          void fill(params, request.headers.cookie).then(result => {
            if (response.destroyed) return;
            if (result) response.setHeader("Server-Timing", result.timing);
            if (!result?.html) return next();
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.setHeader("Vary", "Cookie, Accept-Encoding");
            const encoding = webEncoding(request.headers?.["accept-encoding"]);
            if (!encoding) return response.end(result.html);
            response.setHeader("Content-Encoding", encoding);
            const encoder = encoding === "br"
              ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
              : createGzip({ level: 4 });
            encoder.on("error", err => response.destroy(err));
            encoder.pipe(response);
            // Release the visible part first. Reuse the same compression
            // dictionary for the rest and never split inside a user value.
            const marker = page === "/ranking" ? '<section class="ranking-trend"' : '<section class="probe-cache-overview"';
            const split = result.html.indexOf(marker);
            if (split <= 0) return encoder.end(result.html);
            response.setHeader("X-Accel-Buffering","no");
            encoder.write(result.html.slice(0,split));
            encoder.flush(encoding === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH);
            encoder.end(result.html.slice(split));
          }).catch(next);
          return;
        }
      }
      next();
    });
  },
};

export default defineConfig({
  appType: "mpa",
  plugins: [frontendRevisionPlugin, pageRoutePlugin, builtPages],
  root: "static",
  server: {
    headers: frontendNoStoreHeaders,
    ...listener,
    // The HTTP file boundary is the frontend, not the workspace containing config.
    fs: { strict: true, allow: [resolve(process.cwd(), "static")] },
    watch: { usePolling: true, interval: 300 },
  },
  // Vite inherits server.headers when omitted and would override the per-file
  // Cache-Control selected by builtPages at the end of the asset pipeline.
  preview: { ...listener, headers: {} },
});
