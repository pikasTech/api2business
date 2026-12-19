// The fragment selects an independent view of this document. Open it before
// the first layout so the browser does not jump from the report to the panel.
if (globalThis.__a2bPerformanceOnly) {
  document.title = '网页首屏性能 | Api2Business'
  document.querySelector('main h1').textContent = '网页首屏性能'
  document.querySelector('main .eyebrow').textContent = 'WEB PERFORMANCE'
  document.getElementById('observability-state').textContent = '近 24 小时 · 按页面和构建版本统计'
  document.getElementById('ob-refresh').textContent = '查看巡检报告'
  document.getElementById('web-performance').setAttribute('open', '')
}
