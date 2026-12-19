import { decimal, escapeHtml } from './format.js'
import { balanceNumber } from './balance-format.js'

export function number(value, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  return decimal(digits).format(Number(value))
}

export function usd(value, digits = 3) {
  const numeric = Number(value)
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '<span class="usd-value is-empty">—</span>'
  const formatted = decimal(digits).format(numeric)
  const [whole, fraction = ''] = formatted.split('.')
  const point = '.'
  const label = '$' + formatted
  return `<span class="usd-value" aria-label="${escapeHtml(label)}"><span class="usd-symbol" aria-hidden="true">$</span><span class="usd-whole" aria-hidden="true">${escapeHtml(whole)}</span><span class="usd-point" aria-hidden="true">${escapeHtml(point)}</span><span class="usd-fraction" aria-hidden="true">${escapeHtml(fraction)}</span></span>`
}

let compactFormat
export function compact(value) {
  if (value === null || value === undefined) return '—'
  compactFormat ??= new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 })
  return compactFormat.format(Number(value))
}

export function cny(value) {
  return `¥${balanceNumber(value, 2)}`
}

export function duration(value) { return Number.isFinite(Number(value)) ? `${number(Number(value) / 1000, 1)}s` : '—' }

export function percent(value) {
  return value === null || value === undefined ? '—' : `${number(Number(value) * 100, 1)}%`
}

export function usdText(value, digits = 2) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? `$${decimal(digits).format(numeric)}` : '—'
}


// Only the inline build runs with a currentScript. The actual entry also
// imports these renderers, but owns the request by the time it runs.
export function previewCards(render) {
  if (!globalThis.document?.currentScript?.hasAttribute('data-cards')) return
  const onCards = globalThis.__a2bOnCards
  delete globalThis.__a2bOnCards
  onCards?.(data => render(selector => document.querySelector(selector), data))
    .catch(() => console.warn('未能提前展示摘要，将通过页面主程序加载'))
}

export function markSummary() {
  if (typeof requestAnimationFrame === 'function' && globalThis.performance?.mark && !globalThis.__a2bSummaryPending) {
    globalThis.__a2bSummaryPending = true
    performance.mark('a2b:summary-dom')
    requestAnimationFrame(() => requestAnimationFrame(() => {
      globalThis.__a2bSummaryPainted = true
      performance.mark('a2b:summary-view')
      globalThis.__a2bView?.detail?.('cardEstimate')
    }))
  }
}

// A placeholder may already have painted. Chromium observes the first paint
// of the text block, so insert a fresh block only when a real value arrives.
export function cardNumber(node, raw, text, initialParallelRead = false, identifier = 'primary-total') {
  const prior = node.firstElementChild
  if (prior?.getAttribute('elementtiming') === identifier) {
    if (prior.textContent !== text) prior.textContent = text
    return
  }
  if (raw != null && Number.isFinite(Number(raw)) && !globalThis.__a2bCard && globalThis.document?.body &&
      (!document.body.dataset.firstView || (initialParallelRead && document.body.dataset.firstView === 'ready'))) {
    globalThis.__a2bCard = true
    const value = document.createElement('span')
    value.style.cssText = 'display:block;font:inherit;color:inherit'
    value.setAttribute('elementtiming', identifier)
    value.textContent = text
    node.replaceChildren(value)
    markSummary()
  } else if (node.textContent !== text) node.textContent = text
}
