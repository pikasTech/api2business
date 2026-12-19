// Inlined ahead of styles by the multi-page build. Start the very same GET
// the page consumes. No speculative writes, client-side storage or API data in HTML.
;(() => {
  const page = document.currentScript.dataset.page
  const query = new URLSearchParams(location.search)
  const pending = new Map()
  function start(url, refresh = false, timeoutMs = 20000) {
    const controller = new AbortController()
    const headers = { 'content-type': 'application/json' }
    if (refresh) headers['x-api2business-refresh'] = '1'
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const result = fetch(url, { signal: controller.signal, headers, cache: 'no-store' })
      .then(response => ({ response }), error => ({ error }))
      .finally(() => clearTimeout(timer))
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
  if (page === 'ranking') {
    const days = query.get('days') ?? '7'
    if (days !== '7' && days !== '30') return
    const exclude = query.get('excludeInternal') !== 'false'
    const url = '/api/ranking?days=' + days + '&excludeInternal=' + exclude
    start(url, false, 60000)
    // Called after the cards have been parsed. The main module takes ownership
    // when it consumes the GET. Even a slow JSON body is only decoded once.
    globalThis.__a2bOnSummary = async render => {
      const first = pending.get(url)
      if (!first) return
      const { response } = await first.result
      if (!response?.ok || !pending.has(url)) return
      const body = response.json()
      globalThis.__a2bFirstJson = new WeakMap([[response, body]])
      const data = await body
      if (pending.has(url) && data?.ok) render(data.ranking, Number(days), exclude)
    }
  } else if (page === 'upstream-scheduling-v2') {
    const scope = query.get('scope')
    start('/api/v2/upstream-scheduling/scopes')
    start('/api/v2/upstream-scheduling/snapshot' + (scope ? '?scope=' + encodeURIComponent(scope) : ''))
  } else if (page === 'quota-monitor') {
    start('/api/upstreams/quota-summary')
    start('/api/upstreams/quota-monitor-usage', false, 45000)
  } else if (page === 'oauth-cost') {
    start('/api/oauth/runtime-summary?profile=codex')
    start('/api/operations/oauth-cost?profile=codex&page=1&archivedPage=1', false, 60000)
  } else if (page === 'upstreams') {
    start('/api/upstreams/quota-summary')
    start('/api/upstreams/options')
    start('/api/upstreams?page=1')
  } else if (page === 'observability') {
    const report = query.get('report')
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
    start('/api/lottery', true)
  }
})()
