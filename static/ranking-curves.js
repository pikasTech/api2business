import { number } from './display-values.js'

const curves = [
  { id: 'revenue', key: 'revenueCny', className: 'chart-total', label: '折算收入' },
  { id: 'cost', key: 'costCny', className: 'chart-supplier', label: '供应商成本' },
  { id: 'probe', key: 'probeCostCny', className: 'chart-probe', label: '探活成本' },
  { id: 'profit', key: 'profitCny', className: 'chart-profit', label: '毛利' },
  { id: 'rate', key: 'margin', className: 'chart-rate', label: '毛利率' },
  { id: 'self', key: 'selfCostCny', className: 'chart-cost', label: '个人自用' },
]
const initial = 'revenue,probe,profit,self'

export function selectedCurves(search) {
  const value = new URLSearchParams(search).get('curves')
  if (value === 'none') return []
  const ids = new Set(value?.split(','))
  const selected = curves.filter(c => ids.has(c.id))
  return selected.length ? selected : curves.filter(c => initial.split(',').includes(c.id))
}

export function bindCurves($, selected, redraw) {
  const change = next => {
    const value = next.map(c => c.id).join(',')
    redraw(next, value === initial ? null : value || 'none')
  }
  for (const curve of curves) {
    const button = $('#curve-' + curve.id)
    const active = selected.includes(curve)
    button.setAttribute('aria-pressed', String(active))
    button.onclick = () => change(curves.filter(c => c === curve ? !active : selected.includes(c)))
  }
  $('#curves-probe').onclick = () => change(curves.filter(c => c.id === 'probe'))
  $('#curves-all').onclick = () => change(curves)
}

export function curveOptions(series, points, mobile) {
  const mixed = series.length > 1 && series.some(c => c.key === 'margin')
  const percent = series.length === 1 && series[0].key === 'margin'
  const money = series.filter(c => c.key !== 'margin')
  const negative = money.some(c => points.some(p => p[c.key] < 0))
  const rates = points.map(p => p.margin).filter(Number.isFinite)
  const rateLabel = value => number(value * 100, 1).replace(/\.0$/, '') + '%'
  const amountLabel = value => mobile && Math.abs(value) >= 10000 ? number(value / 10000, 1) + '万' :
    number(value, value && Math.abs(value) < 10 ? 2 : 0)
  return {
    series, unit: percent ? '' : '元', valueFormatter: percent ? rateLabel : amountLabel,
    yMin: percent || negative ? null : 0,
    rightAxis: mixed && rates.length ? { key: 'margin', min: Math.min(0, ...rates),
      max: Math.max(1, ...rates), format: rateLabel } : null,
  }
}
