import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { build } from 'vite'
import Beasties from 'beasties'
import { navigation } from '../static/navigation.js'

// Every HTML page is a real entry. Strip old source-only revision suffixes so
// imports from HTML and JS share one module identity and one set of listeners.
const root = resolve('static')
const firstRead = new Bun.Transpiler({ loader: 'js', target: 'browser', minifyWhitespace: true })
  .transformSync(readFileSync(resolve(root, 'first-request.js'), 'utf8'))
const summaryBuild = await Bun.build({
  entrypoints: [resolve(root, 'early-ranking.js')],
  target: 'browser', format: 'iife', minify: true,
})
if (!summaryBuild.success) throw new AggregateError(summaryBuild.logs, 'Failed to build early usage summary')
const summary = await summaryBuild.outputs[0].text()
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
        if (!page || page === 'login') return
        // Preserve the character set and the initial mobile viewport ahead of the first read.
        const header = html.replace(/<meta name="viewport"[^>]+>/iu,
          meta => meta + '<script data-page="' + page + '">' + firstRead + '</script>')
          .replace('<div data-shell></div>', () => '<div data-shell>' + navigation(page) + '</div>')
        if (page !== 'ranking') return header
        return header.replace('<section class="ranking-trend"', tag => '<script>' + summary + '</script>' + tag)
      },
    },
  }, {
    name: 'preload-page-code',
    transformIndexHtml: {
      order: 'post',
      handler(html, { path, bundle }) {
        const module = path === '/upstream-scheduling-v2.html' ? 'upstream-scheduling-v2.js'
          : ['/oauth-cost.html', '/upstreams.html', '/account-import.html'].includes(path) ? 'ledger-pages.js' : null
        if (!module) return
        const chunk = Object.values(bundle ?? {}).find(item =>
          item.type === 'chunk' && item.facadeModuleId === resolve(root, module))
        if (chunk) return [{ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: '/' + chunk.fileName } }]
      },
    },
  }],
  build: {
    rollupOptions: { input: entries },
    assetsInlineLimit: 0,
    emptyOutDir: true,
  },
})

// Extract only styles matching each page. Retain the immutable, full stylesheet
// for dynamic components and later navigation, without blocking first paint.
const dist = resolve(root, 'dist')
const beasties = new Beasties({
  path: dist, publicPath: '/', remote: false, fonts: false, preload: 'swap',
  mergeStylesheets: false, reduceInlineStyles: false, pruneSource: false,
  allowRules: [/\.usd-/, /\.profit-(?:positive|negative)/, /\.is-active/],
  logLevel: 'warn',
})
// The JS entry alone misses HTML-only or inline stylesheet changes. Use one
// deterministic revision across all documents, including preloaded modules.
const pages = readdirSync(dist).filter(name => name !== 'index.html' && name.endsWith('.html')).sort()
const buildHash = createHash('sha256')
for (const name of pages) buildHash.update(name).update(readFileSync(resolve(dist, name)))
const version = buildHash.digest('hex').slice(0,8)
for (const name of pages) {
  const file = resolve(dist, name)
  const html = await beasties.process(readFileSync(file, 'utf8'))
  if (!html.includes('<style') || !html.includes('rel="preload"')) throw new Error('Missing critical styles: ' + name)
  writeFileSync(file, html.replace('<body data-page=', '<body data-build="' + version + '" data-page='))
}
