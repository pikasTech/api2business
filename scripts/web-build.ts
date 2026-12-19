import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'

// Every HTML page is a real entry. Strip old source-only revision suffixes so
// imports from HTML and JS share one module identity and one set of listeners.
const root = resolve('static')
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
