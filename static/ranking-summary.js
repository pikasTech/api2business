import { decimal, time, escapeHtml, coveragePercent } from './format.js'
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

export function marginMoney(value) { return Number.isFinite(value) ? cny(value) : '—' }
export function marginPercent(value) { return Number.isFinite(value) ? number(value * 100, 1) + '%' : '—' }
export function profitTone(value) { return value < 0 ? 'profit-negative' : value > 0 ? 'profit-positive' : '' }

function renderMargin($, e, error) {
  const coverage = e?.records ? (e.records - e.missingRecords) / e.records : 1
  $('#profit-title').textContent = coverage < 0.99 ? '用量毛利 · 成本覆盖不足 99%' : '用量毛利'
  $('#profit-revenue').textContent = marginMoney(e?.revenueCny)
  $('#profit-cost').textContent = marginMoney(e?.costCny)
  $('#profit-value').textContent = marginMoney(e?.profitCny)
  $('#profit-rate').textContent = marginPercent(e?.margin)
  for (const id of ['#profit-value', '#profit-rate']) $(id).setAttribute('class', profitTone(e?.profitCny))
  $('#profit-coverage').textContent = e ? `成本已匹配 ${number(e.records - e.missingRecords)} / ${number(e.records)} 笔 · ${e.records ? coveragePercent(coverage * 100, e.missingRecords) : '暂无用量'}` : '等待成本数据'
  const note = [error, e?.balanceUnitCny ? `按每 1 美元扣费余额折合 ¥${e.balanceUnitCny} 计算，未扣支付手续费和运维费用。` : '折算价不可用。']
  if (e?.missingRecords) note.unshift(`缺少 ${number(e.missingRecords)} 笔成本，${e.costCny == null ? '无法估算。' : '已按扣费比例估算并计入毛利。'}`)
  $('#profit-note').textContent = note.filter(Boolean).join(' ')
}

export function renderRankingSummary($, ranking, preparing = false) {
  renderMargin($, ranking.economics, ranking.costError)
  $('#ranking-range').textContent = ranking.startDate === ranking.endDate ? ranking.startDate : `${ranking.startDate} 至 ${ranking.endDate}`
  $('#ranking-active-users').textContent = number(ranking.activeUsers)
  $('#ranking-cost').innerHTML = usd(ranking.totals.actualCost)
  $('#ranking-balance').innerHTML = usd(ranking.totals.balanceUsd)
  $('#ranking-recharge').textContent = cny(ranking.totals.rechargeCny)
  $('#ranking-requests').textContent = compact(ranking.totals.requests)
  $('#ranking-tokens').textContent = compact(ranking.totals.tokens)
  $('#ranking-state').textContent = `${ranking.queryCompletedAt ? `更新 ${time(ranking.queryCompletedAt)}` : '已更新'} · DB 查询 ${number(ranking.databaseQueries ?? 0)} 次`
  if (preparing) $('#ranking-state').textContent += ' · 正在准备曲线'
  markRankingSummary()
}

export function markRankingSummary() {
  if (typeof requestAnimationFrame === 'function' && globalThis.performance?.mark && !globalThis.__a2bSummaryPending) {
    globalThis.__a2bSummaryPending = true
    performance.mark('a2b:summary-dom')
    requestAnimationFrame(() => requestAnimationFrame(() => {
      globalThis.__a2bSummaryPainted = true
      performance.mark('a2b:summary-view')
    }))
  }
}

export const rankingToday = trend => new Intl.DateTimeFormat('sv-SE', { timeZone: trend.timezone }).format(new Date())
export const validRanking = (value, count) => typeof value?.ranking?.activeUsers === 'number'
    && Array.isArray(value.ranking.rows) && Array.isArray(value.ranking.trend?.points)
    && value.ranking.trend.days === count && value.ranking.trend.points.length === count
    && value.ranking.trend.points.every(point => point?.profitCny !== undefined && point.selfCostCny !== undefined)
