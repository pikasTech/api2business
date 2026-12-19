// Inlined ahead of styles by the multi-page build. Start the very same GET
// the page consumes. Authenticated, no-store usage documents may already have it.
// No speculative writes or client-side storage.
;(() => {
  const page = document.currentScript.dataset.page
  const query = new URLSearchParams(location.search)
  const pending = new Map()
  function start(url, refresh = false, timeoutMs = 20000) {
    const controller = new AbortController()
    const headers = { 'content-type': 'application/json' }
    if (refresh) headers['x-api2business-refresh'] = '1'
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const read = () => fetch(url, { signal: controller.signal, headers, cache: 'no-store' })
    const result = read().catch(error => {
      // A network switch rejects fetch before any HTTP response. One safe GET
      // may recover within the initial deadline. Never retry writes or manual refreshes.
      // These initial GETs bypass the generic snapshot, even when the user
      // has not requested a refresh. Their grants are reconciled idempotently.
      const currentRead = url === '/api/lottery?view=summary' || url === '/api/operations/ledger?page=1'
        || url === '/api/operations/audits?page=1'
      if ((refresh && !currentRead) || url === '/api/observability/report' || controller.signal.aborted ||
          error?.name !== 'TypeError' || globalThis.navigator?.onLine === false) throw error
      globalThis.__a2bReadRetries = (globalThis.__a2bReadRetries ?? 0) + 1
      return read()
    }).then(response => {
      if (page === 'ranking' && response.ok) {
        const body = response.json().then(data => ({ data }), error => ({ error }))
        globalThis.__a2bFirstJson = new WeakMap([[response, body]])
        return { response, body }
      }
      return { response }
    }).catch(error => ({ error })).finally(() => clearTimeout(timer))
    pending.set(url, { result, controller, refresh })
  }
  globalThis.__a2bFirstRead = (url, refresh, signal) => {
    const request = pending.get(url)
    if (!request || refresh !== request.refresh) return
    pending.delete(url)
    signal.addEventListener('abort', () => request.controller.abort(), { once: true })
    return request.result.then(({ response, error }) => {
      if (error) throw error
      return response
    })
  }
  function fromDocument(url) {
    if (document.currentScript.dataset.filled !== '1') return false
    // The server already rendered the authenticated cards. Let the module reuse
    // the same authenticated payload, without an extra browser round trip.
    globalThis.__a2bFilled = true
    if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('element')) {
      // Install before the parser reaches the card, independent of the module.
      // No DOM text or attributes are collected beyond the fixed metric key.
      try {
        const observer = new PerformanceObserver(list => {
          const key = page === 'ranking' ? 'usage-total' : 'quality-score'
          const entries = /** @type {Array<PerformanceEntry & {identifier:string,renderTime:number}>} */ (list.getEntries())
          const entry = entries.find(e => e.identifier === key && e.renderTime > 0)
          if (entry) {
            globalThis.__a2bElementPaint = entry.renderTime
            observer.disconnect()
            globalThis.__a2bView?.detail?.('cardPaint')
          }
        })
        observer.observe({type:'element', buffered:true})
        globalThis.__a2bElementObserver = observer
      } catch { console.warn('浏览器不支持卡片绘制时间采集') }
    }
    let available = true
    globalThis.__a2bFirstRead = (path, refresh) => {
      if (!available || path !== url || refresh) return
      available = false
      const node = document.getElementById('page-initial')
      if (!node) return
      try {
        const seed = JSON.parse(node.textContent)
        if (seed.path !== url || !seed.payload?.ok) return
        const headers = { 'x-api2business-document': '1', 'server-timing': seed.timing }
        if (page === 'ranking') headers['x-api2business-cache'] = 'hit'
        if (seed.layer) headers['x-api2business-cache-layer'] = seed.layer
        const response = new Response(null, {headers})
        globalThis.__a2bFirstJson = new WeakMap([[response, Promise.resolve({ data: seed.payload })]])
        return Promise.resolve(response)
      } catch {
        console.warn('无法接续首屏数据，将重新读取')
      } finally { node.remove() }
    }
    return true
  }
  if (page === 'ranking') {
    const days = query.get('days') ?? '7'
    if (days !== '7' && days !== '30') return
    const filter = query.get('excludeInternal') ?? 'true'
    if (filter !== 'true' && filter !== 'false') return
    const exclude = filter === 'true'
    const url = '/api/ranking?days=' + days + '&excludeInternal=' + exclude
    if (fromDocument(url)) return
    start(url, false, 60000)
    // Called after the cards have been parsed. The main module takes ownership
    // when it consumes the GET. Even a slow JSON body is only decoded once.
    globalThis.__a2bOnSummary = async render => {
      const first = pending.get(url)
      if (!first) return
      const { body } = await first.result
      if (!body || !pending.has(url)) return
      const { data } = await body
      if (pending.has(url) && data?.ok) render(data.ranking, Number(days), exclude)
    }
  } else if (page === 'upstream-scheduling-v2') {
    const scope = query.get('scope')
    const url = '/api/v2/upstream-scheduling/snapshot?view=dashboard' + (scope ? '&scope=' + encodeURIComponent(scope) : '')
    if (!fromDocument(url)) start(url)
  } else if (page === 'quota-monitor') {
    start('/api/upstreams/quota-summary')
    start('/api/upstreams/quota-monitor-usage?view=dashboard', false, 45000)
  } else if (page === 'oauth-cost') {
    start('/api/oauth/runtime-summary?profile=codex')
    start('/api/operations/oauth-cost?profile=codex&page=1&archivedPage=1', false, 60000)
  } else if (page === 'upstreams') {
    start('/api/upstreams/quota-summary')
    start('/api/upstreams/options')
    start('/api/upstreams?page=1')
  } else if (page === 'observability') {
    const report = query.get('report')
    if (!report && location.hash === '#web-performance') {
      globalThis.__a2bPerformanceOnly = true
      document.documentElement.dataset.performanceOnly = 'true'
      start('/api/observability/web-performance')
      return
    }
    start(report ? '/api/observability/reports/' + encodeURIComponent(report) : '/api/observability/report', false, 90000)
  } else if (page === 'account-import') {
    start('/api/account-import/options')
  } else if (page === 'bugteam-cost') {
    start('/api/bugteam/cost-monitor?hours=6')
    start('/api/bugteam/purchase/options')
  } else if (page === 'operations') {
    start('/api/operations/ledger?page=1', true)
    start('/api/operations/audits?page=1', true)
  } else if (page === 'lottery') {
    start('/api/lottery?view=summary', true)
  }
})()
