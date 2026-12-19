// This script only runs on authenticated, filled documents. It is the only
// owner of the previously verified response until the page entry takes over.
;(() => {
  if (document.currentScript.dataset.filled !== '1') return
  const page = document.currentScript.dataset.page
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
    if (!available || refresh) return
    const node = document.getElementById('page-initial')
    if (!node) return
    try {
      const seed = JSON.parse(node.textContent)
      if (seed.path !== path || !seed.payload?.ok) return
      available = false
      const headers = { 'x-api2business-document': '1', 'server-timing': seed.timing }
      if (page === 'ranking') headers['x-api2business-cache'] = 'hit'
      if (seed.layer) headers['x-api2business-cache-layer'] = seed.layer
      const response = new Response(null, {headers})
      globalThis.__a2bFirstJson = new WeakMap([[response, Promise.resolve({ data: seed.payload })]])
      return Promise.resolve(response)
    } catch {
      console.warn('无法接续首屏数据，将重新读取')
      available = false
    } finally { if (!available) node.remove() }
  }
})()
