import { usageWindow } from './usage-window.js'
import { time, coveragePercent } from './format.js'
import { number, usd, compact, cny, markSummary } from './display-values.js'

export function marginMoney(value) { return Number.isFinite(value) ? cny(value) : '—' }
export function marginPercent(value) { return Number.isFinite(value) ? number(value * 100, 1) + '%' : '—' }
export function profitTone(value) { return value < 0 ? 'profit-negative' : value > 0 ? 'profit-positive' : '' }

export function costEvidence(e) {
  if (!e) return ''
  const parts = []
  if (e.detectedRecords) parts.push(`实测倍率 ${number(e.detectedRecords)} 笔 ${marginMoney(e.detectedCostCny)}`)
  if (e.contractRecords) parts.push(`约定价 ${number(e.contractRecords)} 笔 ${marginMoney(e.contractCostCny)}`)
  if (e.fallbackRecords) parts.push(`备用价 ${number(e.fallbackRecords)} 笔 ${marginMoney(e.fallbackCostCny)}`)
  if (e.walletRateRecords) parts.push(`钱包估值 ${number(e.walletRateRecords)} 笔 ${marginMoney(e.walletRateCostCny)}`)
  if (e.sameDayRecords) parts.push(`同日估算 ${number(e.sameDayRecords)} 笔 ${marginMoney(e.sameDayCostCny)}`)
  const remaining = e.missingRecords - (e.sameDayRecords || 0)
  if (remaining > 0) parts.push(e.costCny == null ? `缺少 ${number(remaining)} 笔成本，无法估算` :
    `扣费比例估算 ${number(remaining)} 笔 ${marginMoney(e.estimatedCostCny - (e.sameDayCostCny || 0))}`)
  if (e.priceAdjustmentCny) parts.push(`已含核查调差 ${marginMoney(e.priceAdjustmentCny)}`)
  return parts.join(' · ')
}

export function resetEvidence(e) {
  if (!Number.isFinite(e?.resetRecords)) return ''
  if (!e.resetRecords) return '重置卡 0 笔'
  const fallback = e.resetFallbackRecords ? `，其中 ${number(e.resetFallbackRecords)} 笔按基准价估算` : ''
  const amount = Number.isFinite(e.resetCny) ? `收入已冲减 ${marginMoney(e.resetCny)}` : '冲减额待核'
  return `重置卡 ${number(e.resetRecords)} 笔，返还 $${number(e.resetUnits, 3)}，${amount}${fallback}`
}

export function probeEvidence(e) {
  if (!e || e.probeRecords == null) return ''
  const wallet = e.probeWalletRateRecords ? `，钱包估值 ${number(e.probeWalletRateRecords)} 笔` : ''
  const gap = e.probeMissingRecords ? `，${e.probeCostCny == null ? '缺价' : '估算'} ${number(e.probeMissingRecords)} 笔` : ''
  return `探活 ${number(e.probeRecords)} 笔${wallet}${gap} · 其中 IQ Test（鹈鹕绘图与指纹）${marginMoney(e.iqTestCostCny)}，${number(e.iqTestRecords)} 笔`
}

function renderMargin($, e, error) {
  const coverage = e?.records ? (e.records - e.missingRecords) / e.records : 1
  $('#profit-title').textContent = coverage < 0.99 ? '用量毛利 · 成本覆盖不足 99%' : '用量毛利'
  $('#profit-revenue').textContent = marginMoney(e?.revenueCny)
  $('#profit-cost').textContent = marginMoney(e?.costCny)
  $('#profit-probe').textContent = marginMoney(e?.probeCostCny)
  $('#profit-probe-detail').textContent = probeEvidence(e)
  $('#profit-value').textContent = marginMoney(e?.profitCny)
  $('#profit-rate').textContent = marginPercent(e?.margin)
  for (const id of ['#profit-value', '#profit-rate']) $(id).setAttribute('class', profitTone(e?.profitCny))
  const matched = e?.walletRateRecords || e?.contractRecords || e?.fallbackRecords ? '供应商成本匹配（含估值）' : '供应商成本已匹配'
  $('#profit-coverage').textContent = e ? `${matched} ${number(e.records - e.missingRecords)} / ${number(e.records)} 笔 · ${e.records ? coveragePercent(coverage * 100, e.missingRecords) : '暂无用量'}` : '等待成本数据'
  $('#profit-warning').textContent = error || (!e ? '等待成本数据' : !e.balanceUnitCny ? '折算价不可用' :
    e.costCny == null ? '供应商成本不完整' : e.probeCostCny == null ? '探活成本不完整' : '')
  const note = [e?.balanceUnitCny ? `按用户充值金额和含赠到账额度折算，未核实部分按每美元 ¥${e.balanceUnitCny} 估算。未扣支付手续费和运维费用。` : '']
  if (Number.isFinite(e?.salesAdjustmentCny)) note.unshift(`相对基准价，收入调整 ${marginMoney(e.salesAdjustmentCny)}。`)
  note.unshift('毛利 = 折算收入 − 供应商成本 − 探活成本。个人自用单列。', resetEvidence(e), costEvidence(e))
  $('#profit-note').textContent = note.filter(Boolean).join('\n')
}

export function renderRankingSummary($, ranking, preparing = false, includeTrend = true) {
  renderMargin($, ranking.economics, ranking.costError)
  $('#ranking-range').textContent = ranking.startDate === ranking.endDate ? ranking.startDate : `${ranking.startDate} 至 ${ranking.endDate}`
  if (Number.isFinite(ranking.activeUsers) && globalThis.document?.body && !document.body.dataset.firstView) {
    $('#ranking-active-users').setAttribute('elementtiming', 'usage-total')
  }
  $('#ranking-active-users').textContent = number(ranking.activeUsers)
  $('#ranking-cost').innerHTML = usd(ranking.totals.actualCost)
  $('#ranking-balance').innerHTML = usd(ranking.totals.balanceUsd)
  $('#ranking-recharge').textContent = cny(ranking.totals.rechargeCny)
  $('#ranking-requests').textContent = compact(ranking.totals.requests)
  $('#ranking-tokens').textContent = compact(ranking.totals.tokens)
  const status = preparing ? '正在准备曲线' : `DB 查询 ${number(ranking.databaseQueries ?? 0)} 次`
  $('#ranking-state').textContent = `${ranking.queryCompletedAt ? `更新 ${time(ranking.queryCompletedAt)}` : '已更新'} · ${status}`
  const trend = ranking.trend
  // Only label the selected period. A provisional daily summary can come
  // from a different cached window while the requested chart is pending.
  if (includeTrend && trend?.startDate && trend.endDate) {
    const window = usageWindow(trend.points)
    const estimate = window.resetFallbackRecords || window.probeMissingRecords || window.probeWalletRateRecords || window.selfMissingRecords || window.missingRecords || window.walletRateRecords || window.contractRecords || window.fallbackRecords
    const basis = estimate && window.costCny != null ? '（含估算）' : ''
    $('#ranking-window-totals').textContent = `${trend.days} 天合计${basis} · 折算收入 ${marginMoney(window.revenueCny)} · 供应商成本 ${marginMoney(window.costCny)} · 探活成本 ${marginMoney(window.probeCostCny)} · 毛利 ${marginMoney(window.profitCny)} · 毛利率 ${marginPercent(window.margin)} · 个人自用 ${marginMoney(window.selfCostCny)}`
    $('#ranking-window-evidence').textContent = [resetEvidence(window), Number.isFinite(window.salesAdjustmentCny) ? `较基准价净调整 ${marginMoney(window.salesAdjustmentCny)}` : null, probeEvidence(window), costEvidence(window),
      `毛利已扣供应商成本和探活成本，个人自用单列。列表${ranking.excludeInternal ? '已排除内部测试账号' : '包含内部测试账号'}。`].filter(Boolean).join('\n')
    $('#ranking-trend-state').textContent = `最近 ${trend.days} 天 · ${trend.startDate} 至 ${trend.endDate} · ${trend.timezone} · 今日尚未结束`
  }
  markSummary()
}

export const rankingToday = trend => new Intl.DateTimeFormat('sv-SE', { timeZone: trend.timezone }).format(new Date())
export const validRanking = (value, count) => typeof value?.ranking?.activeUsers === 'number'
    && Array.isArray(value.ranking.rows) && Array.isArray(value.ranking.trend?.points)
    && value.ranking.trend.days === count && value.ranking.trend.points.length === count
    && value.ranking.trend.points.every(point => point?.profitCny !== undefined && point.selfCostCny !== undefined && point.probeCostCny !== undefined && point.iqTestCostCny !== undefined
      && point.resetCny !== undefined && point.resetRecords !== undefined && point.resetUnits !== undefined && point.resetFallbackRecords !== undefined)
