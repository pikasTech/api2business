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
    const read = async () => {
      const response = await fetch(url, { signal: controller.signal, headers, cache: 'no-store' })
      // Report generation is not replayable. Its headers can start the independent cost read.
      if (!response.ok || url === '/api/observability/report') return { response }
      // A network switch after HTTP 200 rejects the body stream. Keep both
      // stages under the same controller, deadline and single retry budget.
      let body, text
      try {
        if (page === 'upstream-scheduling-v2') {
          text = await response.text()
          const data = JSON.parse(text)
          body = data?.ok ? { data } : { data, text }
        } else body = { data: await response.json() }
      } catch (error) {
        if (error?.name === 'TypeError') globalThis.__a2bBodyInterruptions = (globalThis.__a2bBodyInterruptions ?? 0) + 1
        if (error?.name !== 'SyntaxError') throw error
        // Preserve the existing per-page response diagnostics. Never retry malformed JSON.
        body = { error, text }
      }
      globalThis.__a2bFirstJson ??= new WeakMap()
      globalThis.__a2bFirstJson.set(response, body)
      return { response, body }
    }
    const result = read().catch(error => {
      // Never retry writes or manual refreshes.
      // These initial GETs bypass the generic snapshot, even when the user
      // has not requested a refresh. Their grants are reconciled idempotently.
      const currentRead = url === '/api/lottery?view=summary' || url === '/api/operations/ledger?page=1'
        || url === '/api/operations/audits?page=1'
      if ((refresh && !currentRead) || url === '/api/observability/report' || controller.signal.aborted ||
          error?.name !== 'TypeError' || globalThis.navigator?.onLine === false) throw error
      globalThis.__a2bReadRetries = (globalThis.__a2bReadRetries ?? 0) + 1
      return read()
    }).catch(error => ({ error })).finally(() => clearTimeout(timer))
    pending.set(url, { result, controller, refresh })
  }
  // Only a primary read can drive the early cards. The page module consumes
  // the same promise and wins any race with a changed filter or user action.
  function primary(url, refresh = false, timeoutMs = 20000) {
    start(url, refresh, timeoutMs)
    globalThis.__a2bOnCards = async render => {
      const first = pending.get(url)
      if (!first) return
      const { body } = await first.result
      if (!body || !pending.has(url)) return
      const { data } = await body
      if (!globalThis.__a2bStarted && pending.has(url) && data?.ok) render(data)
    }
  }
  globalThis.__a2bFirstRead = (url, refresh, signal) => {
    const request = pending.get(url)
    if (!request || refresh !== request.refresh) return
    pending.delete(url)
    if (signal.aborted) request.controller.abort()
    else signal.addEventListener('abort', () => request.controller.abort(), { once: true })
    return request.result.then(({ response, error }) => {
      if (error) throw error
      return response
    })
  }
  if (page === 'ranking') {
    const days = query.get('days') ?? '7'
    if (days !== '7' && days !== '30') return
    const filter = query.get('excludeInternal') ?? 'true'
    if (filter !== 'true' && filter !== 'false') return
    const exclude = filter === 'true'
    const url = '/api/ranking?days=' + days + '&excludeInternal=' + exclude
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
    start(url)
  } else if (page === 'quota-monitor') {
    primary('/api/upstreams/quota-summary')
    start('/api/upstreams/quota-monitor-usage?view=dashboard', false, 45000)
  } else if (page === 'oauth-cost') {
    primary('/api/oauth/runtime-summary?profile=codex', false, 60000)
    start('/api/operations/oauth-cost?profile=codex&page=1&archivedPage=1', false, 60000)
  } else if (page === 'upstreams') {
    primary('/api/upstreams/quota-summary')
    start('/api/upstreams/options')
    start('/api/upstreams?page=1')
  } else if (page === 'observability') {
    const report = query.get('report')
    if (!report && location.hash === '#web-performance') {
      globalThis.__a2bPerformanceOnly = true
      document.documentElement.dataset.performanceOnly = 'true'
      start('/api/observability/web-performance?source=browser')
      return
    }
    const url = report ? '/api/observability/reports/' + encodeURIComponent(report) : '/api/observability/report'
    start(url, false, 90000)
    // Let the more important report start first. If scripts have not yet
    // consumed it by the time headers arrive, use that gap to read costs.
    if (!report && !query.has('probeDays') && !query.has('end')) {
      pending.get(url).result.then(({ response }) => {
        if (response?.ok && pending.has(url)) start('/api/observability/probe-costs?days=7', false, 90000)
      })
    }
  } else if (page === 'account-import') {
    start('/api/account-import/options')
  } else if (page === 'bugteam-cost') {
    start('/api/bugteam/cost-monitor?hours=6')
    start('/api/bugteam/purchase/options')
  } else if (page === 'operations') {
    primary('/api/operations/ledger?page=1', true)
    start('/api/operations/audits?page=1', true)
  } else if (page === 'lottery') {
    primary('/api/lottery?view=summary', true)
  }
})()
