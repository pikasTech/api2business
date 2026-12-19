// RUM is best effort. Never include request URLs, response values, user names,
// client error text or a persistent browser identifier in a report.
const endpoint = '/api/observability/web-performance'

export function watchFirstView(page) {
  if (!page || typeof performance.mark !== 'function') return
  const metrics = globalThis.__a2bAssets ?? {}
  const initialWidth = innerWidth
  const viewport = initialWidth <= 600 ? 'mobile' : initialWidth <= 1120 ? 'compact' : 'desktop'
  const source = navigator.webdriver ? 'probe' : 'browser'
  const revision = document.body.dataset.build ?? /\/app-([\w-]+)\.js/u.exec(document.querySelector('[src*="/assets/app-"],[href*="/assets/app-"]')?.outerHTML ?? '')?.[1] ?? 'source'
  const id = crypto.randomUUID()
  const reads = new Map()
  const rankingReads = page === 'ranking' ? new WeakMap() : null
  let documentRead
  let outcome, framePending = false, firstSent = false, ended = false
  let canReport = page !== 'login'
  let hidden = document.visibilityState === 'hidden'
  let cache = 'none'
  let beforeModule = 0, afterModule = 0, longestTask = 0, sendNumber = 0
  let observer, elementObserver
  const warn = () => console.warn('未能采集网页性能数据')
  const mark = name => performance.mark('a2b:' + name)
  const safe = fn => (...args) => { try { return fn(...args) } catch { warn() } }
  mark('module')
  metrics.moduleMs = performance.now()
  if (metrics.assetRetryMs != null) metrics.assetRecoveryMs = Math.max(0, metrics.moduleMs - metrics.assetRetryMs)
  function tasks(entries) {
    for (const entry of entries) {
      // Only the part beyond the 50 ms allowance is blocking. Split a
      // straddling task at module start rather than charging it twice.
      const blocked = Math.max(0, entry.duration - 50)
      const early = Math.min(blocked, Math.max(0, metrics.moduleMs - entry.startTime - 50))
      beforeModule += early
      afterModule += blocked - early
      longestTask = Math.max(longestTask, entry.duration)
    }
  }
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
    observer = new PerformanceObserver(list => tasks(list.getEntries()))
    observer.observe({ type: 'longtask', buffered: true })
  }
  const cardKey = page === 'ranking' ? 'usage-total' : page === 'upstream-scheduling-v2' ? 'quality-score' : 'primary-total'
  elementObserver = globalThis.__a2bElementObserver
  // The early cards can have painted before this module loaded. The buffer
  // supplies the actual paint time, not the observer's registration time.
  if (!elementObserver && ['ranking', 'upstream-scheduling-v2', 'operations', 'upstreams', 'oauth-cost', 'quota-monitor', 'lottery', 'observability', 'bugteam-cost'].includes(page)
      && globalThis.PerformanceObserver?.supportedEntryTypes?.includes('element')) {
    try {
      elementObserver = new PerformanceObserver(list => {
        const entries = /** @type {Array<PerformanceEntry & {identifier:string,renderTime:number}>} */ (list.getEntries())
        const entry = entries.find(e => e.identifier === cardKey && e.renderTime > 0)
        if (entry) {
          globalThis.__a2bElementPaint = entry.renderTime
          elementObserver.disconnect()
          globalThis.__a2bView?.detail?.('cardPaint')
        }
      })
      elementObserver.observe({type:'element', buffered:true})
    } catch { elementObserver = undefined; warn() }
  }
  // A removed element can precede a text node in the attribution list.
  // Never send a selector, DOM text, URL, stack, or error description.
  function shiftRegion(entry) {
    for (const source of entry.sources ?? []) {
      const node = source.node?.closest ? source.node : source.node?.parentElement
      if (!node?.closest) continue
      if (node.closest('header,nav,.topbar,.page-head,[data-shell]')) return 'shiftHeader'
      if (node.closest('table,.table-wrap,.table-scroll,.table-section,.table-toolbar,.table-footer,.perf-row')) return 'shiftTable'
      if (node.closest('svg,.history-chart,.ranking-trend')) return 'shiftChart'
      if (node.closest('article,.slo-grid,.metric-strip,.quota-group-cards,.probe-summary,.usage-profit,.profit-grid,.live-head-kpis')) return 'shiftCards'
      if (node.closest('form,button,select,input,.perf-controls,.view-perf')) return 'shiftForm'
    }
    return 'shiftOther'
  }
  // FCP, LCP and CLS often arrive in separate observer tasks just after
  // first paint. Merge only late metrics. Immediate reports (including
  // pagehide) already contain them and cancel the outstanding flush.
  let supplementTimer
  function reportLateMetrics() {
    if (!firstSent || ended || supplementTimer != null) return
    supplementTimer = setTimeout(safe(() => {
      supplementTimer = undefined
      publish(false, true)
    }), 300)
  }
  const metricsFor = (metric, key) => {
    if (key === 'cls' && (metrics.shiftStartMs == null || (metric.value > 0.1 && metrics.largeShiftMs == null))) {
      const moves = metric.entries?.filter(entry => entry.value > 0 && !entry.hadRecentInput) ?? []
      if (moves.length && metrics.shiftStartMs == null) {
        metrics.shiftStartMs = moves[0].startTime
        metrics[shiftRegion(moves[0])] = 1
      }
      // A tiny first movement can be unrelated to the window that passes
      // the Web Vitals "good" threshold. Capture its largest contributor once.
      if (moves.length && metric.value > 0.1 && metrics.largeShiftMs == null) {
        const peak = moves.reduce((a, b) => a.value >= b.value ? a : b)
        metrics.largeShiftMs = peak.startTime
        metrics.largeShiftValue = peak.value
        metrics[shiftRegion(peak).replace('shift','largeShift')] = 1
        reportLateMetrics()
      }
    }
    const firstLateVital = firstSent && metrics[key] == null
    metrics[key] = metric.value
    // First display can precede the buffered vital observers. Send one update
    // if needed, even when a browser terminates without a pagehide event.
    if (firstLateVital) reportLateMetrics()
  }
  // The vital observers use buffered entries. Keep their code out of the
  // critical bundle and register before the user backgrounds the document.
  const collectVitals = () => import('web-vitals').then(({ onLCP, onCLS, onINP, onFCP }) => {
    const changes = { reportAllChanges: true }
    onFCP(m => metricsFor(m, 'fcpMs'))
    onLCP(m => metricsFor(m, 'lcpMs'), changes)
    onCLS(m => metricsFor(m, 'cls'), changes)
    onINP(m => metricsFor(m, 'inpMs'), changes)
  }).catch(() => {
    metrics.vitalsErrors = 1
    warn()
    if (firstSent && !ended) publish(false, true)
  })
  if (document.readyState === 'complete') void collectVitals()
  else addEventListener('load', collectVitals, { once: true })

  function timings() {
    const nav = performance.getEntriesByType('navigation')[0]
    if (nav) {
      for (const {name, duration} of nav.serverTiming ?? []) {
        const key = {html_read:'htmlReadMs', html_render:'htmlRenderMs', html_timeout:'htmlTimeoutMs', html_skip:'htmlSkipMs', html_error:'htmlErrorMs'}[name]
        if (key) metrics[key] = duration
      }
      metrics.documentMs = nav.responseEnd
      if (nav.responseStart > 0) {
        metrics.headerMs = nav.responseStart
        metrics.documentDownloadMs = Math.max(0, nav.responseEnd - nav.responseStart)
      }
      metrics.documentTransferBytes = nav.transferSize
      metrics.documentDecodedBytes = nav.decodedBodySize
      if (nav.requestStart > 0) metrics.ttfbMs = nav.responseStart - nav.requestStart
    }
    // Count only completed, same-site production JS files needed by this
    // page. Deduplicate links also consumed by module imports and exclude
    // the deferred metrics library. Never serialize resource names.
    const scripts = new Map()
    let duplicateTransfers = 0
    for (const entry of performance.getEntriesByType('resource')) {
      if (!(entry.responseEnd > 0) || entry.responseEnd > metrics.moduleMs) continue
      const url = new URL(entry.name, location.href)
      if (url.origin !== location.origin || !/^\/assets\/[\w-]+\.js$/u.test(url.pathname)) continue
      const prior = scripts.get(url.pathname)
      if (!prior || (!prior.transferSize && entry.transferSize)) scripts.set(url.pathname, entry)
      if (prior?.transferSize > 0 && entry.transferSize > 0 && prior !== entry) duplicateTransfers++
    }
    if (scripts.size) {
      const assets = [...scripts.values()]
      metrics.scriptCount = scripts.size
      metrics.scriptDuplicateTransfers = duplicateTransfers
      const fetches = assets.filter(item => item.transferSize > 0 && item.requestStart > 0 &&
        item.requestStart >= item.startTime && item.responseStart >= item.requestStart && item.responseEnd >= item.responseStart)
      if (fetches.length) {
        metrics.firstScriptStartMs = Math.min(...fetches.map(item => item.startTime))
        metrics.scriptQueueMaxMs = Math.max(...fetches.map(item => item.requestStart - item.startTime))
        metrics.scriptWaitMaxMs = Math.max(...fetches.map(item => item.responseStart - item.requestStart))
        metrics.scriptDownloadMaxMs = Math.max(...fetches.map(item => item.responseEnd - item.responseStart))
      }
      metrics.scriptTransferBytes = assets.reduce((n, item) => n + item.transferSize, 0)
      metrics.scriptDecodedBytes = assets.reduce((n, item) => n + item.decodedBodySize, 0)
      metrics.lastScriptEndMs = Math.max(...assets.map(item => item.responseEnd))
      metrics.moduleStartWaitMs = metrics.moduleMs - metrics.lastScriptEndMs
    }
    if (globalThis.__a2bBodyInterruptions) metrics.bodyInterruptions = globalThis.__a2bBodyInterruptions
    if (globalThis.__a2bReadRetries) metrics.readRetries = globalThis.__a2bReadRetries
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]
    if (fcp) metrics.fcpMs = fcp.startTime
    if (observer) {
      tasks(observer.takeRecords())
      metrics.blockingMs = beforeModule + afterModule
      metrics.beforeModuleBlockingMs = beforeModule
      metrics.afterModuleBlockingMs = afterModule
      if (longestTask) metrics.longestTaskMs = longestTask
      observer.disconnect()
    }
    if (documentRead) {
      metrics.inDocument = 1
      if (metrics.firstViewMs != null && nav) metrics.afterDocumentMs = Math.max(0, metrics.firstViewMs - nav.responseEnd)
      cache = documentRead.cache
      servicePhases(documentRead)
      return
    }
    const entries = performance.getEntriesByType('resource').filter(entry => reads.has(entry.name))
    if (!entries.length) return
    const last = entries.reduce((a, b) => a.responseEnd > b.responseEnd ? a : b)
    metrics.apiStartMs = Math.min(...entries.map(entry => entry.startTime))
    metrics.apiEndMs = last.responseEnd
    metrics.apiMs = last.duration
    metrics.transferBytes = entries.reduce((n, entry) => n + entry.transferSize, 0)
    if (last.requestStart > 0 && last.responseStart >= last.requestStart) {
      metrics.apiDispatchMs = Math.max(0, last.requestStart - last.startTime)
      metrics.apiWaitMs = last.responseStart - last.requestStart
      metrics.downloadMs = last.responseEnd - last.responseStart
    }
    const read = reads.get(last.name)
    cache = read.cache
    if (metrics.firstViewMs != null) metrics.afterApiMs = Math.max(0, metrics.firstViewMs - last.responseEnd)
    servicePhases(read)
  }

  function servicePhases(read, kind = '') {
    const phases = kind === 'auto' ? {
      app: 'autoServerMs', rates_max: 'autoRatesMaxMs', broker_query_max: 'autoQueryMaxMs', broker_queue_max: 'autoQueueMaxMs',
    } : kind === 'probe' ? {
      app: 'probeServerMs', ops_max: 'probeOperationsMaxMs', rates_max: 'probeRatesMaxMs',
      broker_query_max: 'probeQueryMaxMs', broker_queue_max: 'probeQueueMaxMs',
    } : { proxy_send: 'proxySendMs', to_handler: 'toHandlerMs',
      loop_max: 'loopMaxMs', proxy: 'proxyMs', app: 'serverMs', cache_read: 'cacheReadMs',
      cache_write: 'cacheWriteMs', compute: 'computeMs', ops_max: 'operationsMaxMs', rates_max: 'ratesMaxMs',
      broker_query_max: 'queryMaxMs', broker_queue_max: 'queueMaxMs' }
    const parts = read.timing.split(',').map(p => p.trim())
    for (const [phase, key] of Object.entries(phases)) {
      const match = parts.find(p => p.startsWith(phase + ';dur='))
      if (match) metrics[key] = Number(match.split('=')[1])
    }
    if (kind) return
    if (metrics.proxyMs != null && metrics.serverMs != null) {
      metrics.proxyWaitMs = Math.max(0, metrics.proxyMs - metrics.serverMs)
      if (metrics.toHandlerMs != null) metrics.returnWaitMs = Math.max(0, metrics.proxyWaitMs - metrics.toHandlerMs)
    }
    if (metrics.apiWaitMs != null && metrics.proxyMs != null) {
      metrics.edgeWaitMs = Math.max(0, metrics.apiWaitMs - metrics.proxyMs)
    }
  }

  // Retrying is specific to this idempotent upsert. Any newer sample
  // includes all older fields, and supersedes a pending retry.
  function send(payload) {
    const sequence = ++sendNumber
    const failed = transient => {
      if (sequence !== sendNumber) return
      if (transient && !ended && !metrics.beaconRetries && navigator.onLine !== false) {
        setTimeout(safe(() => {
          if (sequence !== sendNumber || ended || document.visibilityState === 'hidden') return
          metrics.beaconRetries = 1
          send(payload)
        }), 400)
      } else warn()
    }
    void fetch(endpoint, { method: 'POST', keepalive: true, cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      .then(response => { if (!response.ok && response.status !== 401) failed([502,503,504].includes(response.status)) })
      .catch(error => failed(error?.name === 'TypeError'))
  }
  function measureCards() {
    const cards = performance.getEntriesByName('a2b:summary-dom', 'mark')[0]
    if (cards) {
      metrics.summaryDomMs = cards.startTime
      if (metrics.documentMs > 0) metrics.cardsBeforeEndMs = Math.max(0, metrics.documentMs - cards.startTime)
    }
    const summary = performance.getEntriesByName('a2b:summary-view', 'mark')[0]
    if (summary) metrics.summaryMs = summary.startTime
  }
  function publish(final, supplement = false) {
    if (hidden || ended || !canReport || (!final && firstSent && !supplement)) return
    if (!outcome && !final) return
    if (supplementTimer != null) {
      clearTimeout(supplementTimer)
      supplementTimer = undefined
    }
    if (!firstSent) timings()
    if (metrics.summaryMs == null) measureCards()
    if (elementObserver) {
      const first = elementObserver.takeRecords().find(e => e.identifier === cardKey && e.renderTime > 0)
      const paint = globalThis.__a2bElementPaint ?? first?.renderTime
      metrics.elementSupported = 1
      if (paint > 0) metrics.summaryPaintMs ??= paint
      if (final || paint > 0) elementObserver.disconnect()
    }
    if (final && !outcome) metrics.leftMs = performance.now()
    if (final) ended = true
    firstSent = true
    const payload = { id, page, viewport, source, revision, cache, final, outcome: outcome ?? 'left', metrics }
    send(payload)
  }
  const finish = safe((status = 'ready') => {
    if (framePending || outcome) return
    framePending = true
    metrics.domMs = performance.now()
    mark(status === 'ready' ? 'data-dom' : 'error-dom')
    // A paint opportunity between these callbacks avoids counting a DOM
    // mutation while synchronous table construction is still blocking the frame.
    requestAnimationFrame(() => requestAnimationFrame(safe(() => {
      outcome = status
      document.body.dataset.firstView = outcome
      metrics[status === 'ready' ? 'firstViewMs' : 'errorMs'] = performance.now()
      mark(status === 'ready' ? 'first-view' : 'first-error')
      publish(false)
    })))
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') queueMicrotask(safe(() => publish(true)))
  })
  addEventListener('pagehide', safe(() => publish(true)), { once: true })
  function fault(key) {
    if (ended) return
    if (key !== 'resizeWarnings') {
      metrics.jsErrors = (metrics.jsErrors ?? 0) + 1
      metrics.firstScriptErrorMs ??= performance.now()
    }
    metrics[key] = (metrics[key] ?? 0) + 1
    if (firstSent && metrics[key] === 1) queueMicrotask(safe(() => publish(false, true)))
  }
  addEventListener('error', event => fault(/^ResizeObserver loop/u.test(/** @type {ErrorEvent} */ (event).message ?? '') ? 'resizeWarnings' : 'runtimeErrors'))
  addEventListener('unhandledrejection', () => fault('rejections'))
  // Keep the first visible success and first error per action. A response
  // replaced between rendering and painting no longer owns this selection.
  function selection(action, current, fromNavigation = false) {
    if (ended || hidden || (!fromNavigation && outcome !== 'ready')) return
    const start = fromNavigation ? 0 : performance.now()
    return safe(data => {
      const key = action + (data ? 'ViewMs' : 'ErrorMs')
      if (ended || metrics[key] != null) return
      const phase = data && rankingReads?.get(data)
      requestAnimationFrame(() => requestAnimationFrame(safe(() => {
        if (ended || metrics[key] != null || !current() || document.visibilityState === 'hidden') return
        metrics[key] = performance.now() - start
        if (data && action === 'auto' && phase) servicePhases(phase, 'auto')
        if (data && action === 'poolSwitch') {
          if (Number.isFinite(data.queryDurationMs)) metrics.poolSwitchQueryMs = data.queryDurationMs
          if (Number.isFinite(data.queueDurationMs)) metrics.poolSwitchQueueMs = data.queueDurationMs
        }
        mark((rankingReads ? 'ranking-' : '') + action + (data ? '-view' : '-error'))
        if (rankingReads) publish(false, true)
        else reportLateMetrics()
      })))
    })
  }
  return {
    finish,
    ranking: (action, current) => {
      if (rankingReads && ['week','month','auto'].includes(action)) return selection(action, current)
    },
    switchView: safe((action, current) => {
      if (page === 'upstream-scheduling-v2' && action === 'scopeSwitch') return selection(action, current)
      if (page === 'oauth-cost' && ['oauthRuntime','poolSwitch','poolRuntime'].includes(action)) {
        return selection(action, current, action === 'oauthRuntime')
      }
    }),
    detail: safe((key, error = false) => {
      if (ended) return
      if (page === 'ranking' && key === 'alternateDaily') {
        if (!framePending && !outcome) metrics.alternateDaily = 1
        return
      }
      if (page === 'upstream-scheduling-v2' && key === 'previousSnapshot') {
        if (!framePending && !outcome) metrics.previousSnapshot = 1
        return
      }
      if (key === 'cardEstimate') {
        if (metrics.summaryMs == null) reportLateMetrics()
        return
      }
      if (key === 'cardPaint') {
        if (elementObserver && firstSent && metrics.summaryPaintMs == null && globalThis.__a2bElementPaint > 0) publish(false, true)
        return
      }
      if (page !== 'observability' || key !== 'probeCosts' || metrics.probeCostsMs != null || metrics.probeErrorMs != null) return
      metrics[error ? 'probeErrorMs' : 'probeCostsMs'] = performance.now()
      mark(error ? 'probe-error' : 'probe-costs')
      if (firstSent) publish(false, true)
    }),
    login: safe(() => { canReport = true; publish(true) }),
    failure: safe((response, error, aborted, url) => {
      if (framePending || outcome || (page === 'observability' && url?.startsWith('/api/observability/probe-costs?'))) return
      // Only a fixed failure family leaves this document. The original error
      // (possibly containing private data) remains local to the page.
      const key = aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'readTimeouts'
        : response && !response.ok ? 'httpErrors'
          : error?.name === 'TypeError' ? 'networkErrors' : 'responseErrors'
      metrics[key] = (metrics[key] ?? 0) + 1
    }),
    read: safe((url, response, data) => {
      if (ended) return
      if (rankingReads && outcome === 'ready' && data?.ok && url.startsWith('/api/ranking?')) {
        rankingReads.set(data, {timing:response.headers.get('server-timing') ?? ''})
      }
      if ((framePending || outcome) && page !== 'observability') return
      const href = new URL(url, location.href)
      if (href.origin !== location.origin || !href.pathname.startsWith('/api/')) return
      if (page === 'observability' && href.pathname === '/api/observability/probe-costs') {
        if (metrics.probeCostsMs == null && metrics.probeErrorMs == null) {
          servicePhases({ timing: response.headers.get('server-timing') ?? '' }, 'probe')
        }
        return
      }
      if (framePending || outcome) return
      const hit = response.headers.get('x-api2business-cache')
      const layer = response.headers.get('x-api2business-cache-layer')
      const cache = hit === 'hit' ? layer || 'hit' : hit || data?.cache?.state || 'live'
      const read = {cache, timing: response.headers.get('server-timing') ?? ''}
      if (response.headers.get('x-api2business-document') === '1') documentRead = read
      else reads.set(href.href, read)
      if (hit === 'miss') metrics.misses = (metrics.misses ?? 0) + 1
    }),
  }
}
try { globalThis.__a2bView = watchFirstView(globalThis.__a2bPerformanceOnly ? 'web-performance' : document.body.dataset.page) }
catch { console.warn('网页性能采集不可用') }
