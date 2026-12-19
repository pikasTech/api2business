import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { brotliCompressSync, constants } from 'node:zlib'
import { build } from 'vite'
import Beasties from 'beasties'
import { navigation } from '../static/navigation.js'

// Every HTML page is a real entry. Strip old source-only revision suffixes so
// imports from HTML and JS share one module identity and one set of listeners.
const root = resolve('static')
async function bundle(entry:string, format: 'esm' | 'iife' = 'iife') {
  const result = await Bun.build({
    entrypoints: [resolve(root, entry)], target: 'browser', format, minify: true, splitting: false,
  })
  if (!result.success || result.outputs.length !== 1) throw new AggregateError(result.logs, 'Failed to build ' + entry)
  const code = await result.outputs[0].text()
  if (format === 'iife' && /<\/script/iu.test(code)) throw new Error('Invalid inline script ' + entry)
  return code.trimEnd()
}
const previews = new Map<string,string>()
for (const page of ['operations', 'upstreams', 'oauth-cost', 'lottery', 'quota-monitor']) {
  previews.set(page, await bundle('cards-' + page + '.js'))
}
const recovery = await bundle('asset-recovery.js')
const firstRead = await bundle('first-request.js')
const handoff = await bundle('first-handoff.js')
const summary = await bundle('early-ranking.js')
const panel = await bundle('early-observability.js')
const mark = await bundle('first-mark.js')
const documents = new Map<string,string>()
const entries = readdirSync(root).filter(name => name.endsWith('.html')).map(name => resolve(root, name))
await build({
  configFile: false,
  root,
  appType: 'mpa',
  publicDir: false,
  plugins: [{
    name: 'canonical-local-assets',
    enforce: 'pre',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace(/((?:src|href)="\/[\w-]+\.(?:js|css))\?v=[^"]+"/gu, '$1"')
      },
    },
    transform(code, id) {
      if (!id.startsWith(root + '/') || !id.endsWith('.js')) return
      return code.replace(/(['"])(\.\/[\w-]+\.js)\?v=[^'"]+\1/gu, '$1$2$1')
    },
  }, {
    name: 'first-screen-reads',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const page = /<body[^>]* data-page="([a-z0-9-]+)"/u.exec(html)?.[1]
        if (!page) return
        const hasDocument = page === 'upstream-scheduling-v2' || page === 'ranking'
        const boot = '<script>' + recovery + '</script>'
          + (hasDocument ? '<script data-page="' + page + '">' + handoff + '</script>' : '')
          + (page === 'login' ? '' : '<script data-cold="1" data-page="' + page + '">' + firstRead + '</script>')
        const header = html.replace(/<meta name="viewport"[^>]+>/iu, meta => meta + boot)
          .replace('<div data-shell></div>', () => '<div data-shell>' + navigation(page) + '</div>')
        if (page === 'observability') {
          const anchor = '<div class="perf-controls">'
          if (!header.includes(anchor)) throw new Error('Missing performance controls')
          return header.replace(anchor, () => '<script>' + panel + '</script>' + anchor)
        }
        const preview = previews.get(page)
        if (preview) {
          if (!header.includes('</main>')) throw new Error('Missing card anchor for ' + page)
          return header.replace('</main>', () => '</main><script data-cards>' + preview + '</script>')
        }
        if (page !== 'ranking') return header
        return header.replace('<section class="ranking-trend"', tag =>
          '<script>' + mark + '</script><script data-cold="1">' + summary + '</script>' + tag)
      },
    },
  }],
  build: {
    rolldownOptions: {
      input: entries,
      // Share the small shell and formatters instead of requesting a separate
      // sub-kilobyte file for each. Chart/table code never enters a form page.
      output: {
        codeSplitting: {
          groups: [
            { name: 'app', test: /\/static\/(?:app|web-performance|navigation|format|display-values|balance-format|pager)\.js$|modulepreload-polyfill|preload-helper/u },
            { name: 'charts', test: /\/static\/(?:history-chart|score-visuals|table-sort)\.js$/u },
          ],
        },
      },
    },
    assetsInlineLimit: 0,
    emptyOutDir: true,
  },
})

// Extract only styles matching each page. Retain the immutable, full stylesheet
// for dynamic components and later navigation, without blocking first paint.
const dist = resolve(root, 'dist')
// Reserve the geometry of dynamic rows that can arrive before the full CSS.
const rowStyles = new Map([
  ['upstreams.html', /\.upstream-(?:id-cell|groups|row|table|balance|cost-cell|url-link|status)/],
  ['ranking.html', /\.ranking-(?:user|rank|number|recharge|table)/],
  ['observability.html', /\.perf-row/],
])
const criticalStyles = (name: string, html: string) => new Beasties({
  path: dist, publicPath: '/', remote: false, fonts: false, preload: 'swap',
  mergeStylesheets: false, reduceInlineStyles: false, pruneSource: false,
  allowRules: [/\.usd-/, /\.profit-(?:positive|negative)/, /\.is-active/,
    ...(html.includes('table-wrap') ? [/\.table-scroll/] : []),
    ...(rowStyles.has(name) ? [rowStyles.get(name)!] : [])],
  logLevel: 'warn',
}).process(html)
// The JS entry alone misses HTML-only or inline stylesheet changes. Use one
// deterministic revision across all documents, including preloaded modules.
const pages = readdirSync(dist).filter(name => name !== 'index.html' && name.endsWith('.html')).sort()
const buildHash = createHash('sha256')
for (const name of pages) {
  // A rescue entry contains no imports from the primary module graph and
  // is never preloaded. A failed graph cannot poison its browser cache key.
  const source = readFileSync(resolve(root,name),'utf8')
  const entry = /<script src="\/([\w-]+\.js)(?:\?[^"]*)?"[^>]*type="module"/u.exec(source)?.[1]
  if (!entry) throw new Error('Missing browser entry ' + name)
  const code = await bundle(entry, 'esm')
  const digest = createHash('sha256').update(code).digest('hex').slice(0,16)
  const path = 'assets/rescue-' + digest + '.js'
  writeFileSync(resolve(dist,path),code)
  const html = await criticalStyles(name, readFileSync(resolve(dist, name), 'utf8'))
  if (!html.includes('<style') || !html.includes('rel="preload"')) throw new Error('Missing critical styles: ' + name)
  const output = html
    .replace('<script type="module" crossorigin src=', '<script type="module" data-rescue="/' + path + '" fetchpriority="high" crossorigin src=')
    .replaceAll('<link rel="modulepreload" crossorigin href=', '<link rel="modulepreload" fetchpriority="high" crossorigin href=')
    .replace('<link rel="preload" crossorigin href=', '<link rel="preload" fetchpriority="low" crossorigin href=')
  if (!output.includes('data-rescue="/assets/rescue-')) throw new Error('Missing recovery module ' + name)
  buildHash.update(name).update(output)
  documents.set(name, output)
}
const version = buildHash.digest('hex').slice(0,8)
for (const [name, html] of documents) {
  writeFileSync(resolve(dist,name), html.replace('<body data-page=', '<body data-build="' + version + '" data-page='))
}


// Static, content-addressed modules and CSS can use a denser encoding once
// during the build. HTML can contain authenticated data and is never stored here.
const assets = resolve(dist, 'assets')
for (const name of readdirSync(assets)) {
  if (!/^[\w-]+-[\w-]+\.(?:js|css)$/u.test(name)) continue
  const body = readFileSync(resolve(assets, name))
  const br = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 8 } })
  if (br.byteLength < body.byteLength) writeFileSync(resolve(assets, name + '.br'), br)
}
