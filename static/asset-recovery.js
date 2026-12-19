// Run before the entry module. A failed ES module (including any of its
// imports) stays failed in this document's module map. Retry once with a
// self-contained build of the same entry, without navigating or replaying GETs.
;(() => {
  const startedHidden = document.visibilityState === 'hidden'
  const viewport = innerWidth <= 600 ? 'mobile' : innerWidth <= 1120 ? 'compact' : 'desktop'
  const metrics = /** @type {Record<string,number>} */ ({})
  globalThis.__a2bAssets = metrics
  // The stylesheet preload can finish after the entry script. Only mark
  // availability of our own build, not arbitrary resources or link targets.
  // Resource load events stop at Document, before the Window listener.
  document.addEventListener('load', event => {
    const node = /** @type {HTMLElement} */ (event.target)
    if (node?.tagName === 'LINK' && /^\/assets\/[\w-]+\.css(?:\?retry=1)?$/u.test(node.getAttribute('href') ?? '')) {
      metrics.styleReadyMs ??= performance.now()
    }
  }, true)
  // These forms submit JSON through the page, never query parameters. If a
  // user presses Enter before the module arrives, retain the text in place.
  document.addEventListener('submit', event => {
    const form = /** @type {HTMLFormElement} */ (event.target)
    if (!event.defaultPrevented && form.method !== 'dialog' && !form.hasAttribute('action')) {
      event.preventDefault()
      if (!document.getElementById('form-loading')) {
        const note = document.createElement('p')
        note.id = 'form-loading'
        note.setAttribute('role','status')
        note.textContent = '正在准备操作，内容已保留。页面就绪后请再提交一次。'
        form.append(note)
      }
    }
  })
  let attempt = false, retriedStyle = false
  function notify(message) {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => notify(message), { once: true })
      return
    }
    const box = document.createElement('div')
    box.className = 'fatal-state'
    box.setAttribute('role','alert')
    box.textContent = message + ' '
    const retry = document.createElement('a')
    retry.href = location.href
    retry.textContent = '重新加载'
    box.append(retry)
    const target = document.querySelector('main') ?? document.body
    target.prepend(box)
  }
  let reported = false
  function report(outcome) {
    const {page, build} = document.body?.dataset ?? {}
    if (reported || startedHidden || !build || !page || page === 'login' || globalThis.__a2bView) return
    reported = true
    const end = performance.now()
    const nav = performance.getEntriesByType('navigation')[0]
    const payload = { id: crypto.randomUUID(), revision: build, viewport,
      page: globalThis.__a2bPerformanceOnly ? 'web-performance' : page, source: navigator.webdriver ? 'probe' : 'browser',
      outcome, final: true, metrics: { ...metrics, documentMs: nav?.responseEnd,
        ...(outcome === 'error' ? { jsErrors: 1, assetErrors: 1, firstScriptErrorMs: end, errorMs: end } : { leftMs: end }) } }
    void fetch('/api/observability/web-performance', { method: 'POST', keepalive: true, cache: 'no-store',
      referrerPolicy: 'no-referrer', headers:{ 'content-type':'application/json' }, body: JSON.stringify(payload) })
      .then(response => { if (!response.ok && response.status !== 401) console.warn('未能记录首屏脚本错误') })
      .catch(() => console.warn('未能记录首屏脚本错误'))
  }
  addEventListener('pagehide', () => report('left'), { once: true })
  addEventListener('error', event => {
    const node = /** @type {HTMLElement} */ (event.target)
    if (node?.tagName === 'LINK' && node.getAttribute('as') === 'style' && !retriedStyle) {
      const file = node.getAttribute('href')
      if (!/^\/assets\/[\w-]+\.css$/u.test(file)) return
      retriedStyle = true
      metrics.styleRetries = 1
      const style = document.createElement('link')
      style.rel = 'stylesheet'
      style.href = file + '?retry=1'
      style.onerror = () => { metrics.styleErrors = 1; notify('未能下载完整样式，部分内容可能显示不全。') }
      document.head.append(style)
    }
    if (node?.tagName !== 'SCRIPT' || attempt || globalThis.__a2bStarted) return
    const path = node.dataset.rescue
    if (!/^\/assets\/rescue-[a-f0-9]{16}\.js$/u.test(path)) return
    attempt = true
    metrics.assetRetryMs = performance.now()
    const rescue = document.createElement('script')
    rescue.type = 'module'
    rescue.src = path
    rescue.onerror = () => {
      notify('未能下载页面脚本，请检查网络后重试。')
      report('error')
    }
    const start = () => { if (!globalThis.__a2bStarted) document.head.append(rescue) }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
    else start()
  }, true)
})()
