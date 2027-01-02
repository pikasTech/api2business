import { decimal, escapeHtml } from './format.js'
let axisClock
function clockLabel(date) {
  axisClock ??= new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false })
  return axisClock.format(date)
}

function number(value, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  return decimal(digits).format(Number(value))
}

export function finiteChartValue(value) {
  if (value === null || value === undefined) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function historyChartMarkup(points, { series, valueFormatter, rightAxis = null, externalLegend = false, timeFormatter = null, unit = '', ariaLabel = '历史趋势', yMin = null, yMax = null, missingKey = null, plotLeft: requestedPlotLeft = 64, plotRight: requestedPlotRight = 986, chartWidth = 1000, chartHeight = 180, interactiveTrack = false }) {
  if (points.length < 2) return `<text x="${chartWidth / 2}" y="${chartHeight / 2}" text-anchor="middle" class="chart-empty">至少需要两个采样点</text>`
  const chartPoints = points
  if (!series.length) return `<text x="${chartWidth / 2}" y="${chartHeight / 2}" text-anchor="middle" class="chart-empty">点选上方指标显示曲线</text>`
  const values = series.filter(s => s.key !== rightAxis?.key).flatMap(({ key }) => chartPoints
    .filter((point) => point[key] !== null && point[key] !== undefined)
    .map((point) => Number(point[key])).filter(Number.isFinite))
  if (values.length < 2 && !rightAxis) return `<text x="${chartWidth / 2}" y="${chartHeight / 2}" text-anchor="middle" class="chart-empty">当前指标暂无有效曲线</text>`
  if (!values.length) values.push(0)
  const rawMin = values.reduce((a, b) => Math.min(a, b)), rawMax = values.reduce((a, b) => Math.max(a, b))
  const configuredMin = Number(yMin), configuredMax = Number(yMax)
  const lowerBound = yMin !== null && Number.isFinite(configuredMin) ? configuredMin : null
  const upperBound = yMax !== null && Number.isFinite(configuredMax) ? configuredMax : null
  const padding = Math.max((rawMax - rawMin) * 0.08, Math.abs(rawMax) * 0.02, 0.001)
  const min = lowerBound ?? (rawMin < 0 ? rawMin - padding : Math.max(0, rawMin - padding))
  const max = upperBound ?? rawMax + padding
  const span = Math.max(max - min, 0.001)
  const requestedLeft = Number(requestedPlotLeft), requestedRight = Number(requestedPlotRight)
  const plotLeft = Math.max(0, Number.isFinite(requestedLeft) ? requestedLeft : 64), plotRight = Math.min(chartWidth - 2, Math.max(plotLeft + 100, Number.isFinite(requestedRight) ? requestedRight : 986))
  // 坐标区随画框缩放，保留最小文字安全边距，桌面和移动端使用同一比例。
  const narrow = interactiveTrack && chartWidth < 520
  const metaHeight = externalLegend ? 0 : series.length > 3 && chartWidth < 680 ? (chartWidth < 350 ? 76 : 56) : narrow ? 38 : 18
  const plotTop = Math.max(metaHeight + 6, Math.round(chartHeight * 0.08))
  const plotBottom = chartHeight - Math.max(20, Math.round(chartHeight * 0.05))
  const x = (index) => plotLeft + index * (plotRight - plotLeft) / Math.max(1, chartPoints.length - 1)
  const y = (value) => plotBottom - (Math.min(max, Math.max(min, value)) - min) / span * (plotBottom - plotTop)
  const formatValue = typeof valueFormatter === 'function' ? valueFormatter : (value) => number(value, 2)
  const ticks = [max, (max + min) / 2, min]
  const tickLabels = ticks.map(value => String(formatValue(value)))
  const grid = ticks.map((value, i) => {
    const row = y(value)
    const rightTick = rightAxis ? `<text x="${plotRight + 5}" y="${row + 3}" class="chart-axis chart-axis-right">${escapeHtml(rightAxis.format(rightAxis.max - i * (rightAxis.max - rightAxis.min) / 2))}</text>` : ''
    const axisInside = plotLeft < 36
    return `${rightTick}<text x="${axisInside ? 8 : Math.max(4, plotLeft - 4)}" y="${row + 3}" text-anchor="${axisInside ? 'start' : 'end'}" class="chart-axis chart-axis-y">${tickLabels.lastIndexOf(tickLabels[i]) === i ? escapeHtml(tickLabels[i]) : ''}</text><line x1="${plotLeft}" y1="${row}" x2="${plotRight}" y2="${row}" class="chart-grid"/>`
  }).join('')
  const lines = series.map(({ key, className, label }) => {
    const right = rightAxis?.key === key ? rightAxis : null
    const project = right ? value => plotBottom - (value - right.min) / (right.max - right.min) * (plotBottom - plotTop) : y
    const valuesByPoint = chartPoints.map((point, index) => {
      const value = finiteChartValue(point[key])
      return value === null ? null : { index, value }
    })
    const valid = valuesByPoint.filter((value) => value !== null)
    if (valid.length < 2) return ''
    const segments = []
    let segment = []
    for (const value of valuesByPoint) {
      if (value === null) {
        if (segment.length > 1) segments.push(segment)
        segment = []
      } else segment.push(value)
    }
    if (segment.length > 1) segments.push(segment)
    const current = valuesByPoint.at(-1)
    const clippedHigh = right || upperBound === null ? '' : valid.filter(({ value }) => value > upperBound).map(({ index, value }) => `<path class="${className} chart-clipped-point" d="M ${x(index) - 4} ${plotTop + 7} L ${x(index)} ${plotTop + 1} L ${x(index) + 4} ${plotTop + 7} Z"><title>${escapeHtml(label ?? key)}：${escapeHtml(formatValue(value))}${unit ? ` ${escapeHtml(unit)}` : ''}（超出图表上限 ${escapeHtml(formatValue(upperBound))}）</title></path>`).join('')
    const clippedLow = right || lowerBound === null ? '' : valid.filter(({ value }) => value < lowerBound).map(({ index, value }) => `<path class="${className} chart-clipped-point" d="M ${x(index) - 4} ${plotBottom - 7} L ${x(index)} ${plotBottom - 1} L ${x(index) + 4} ${plotBottom - 7} Z"><title>${escapeHtml(label ?? key)}：${escapeHtml(formatValue(value))}${unit ? ` ${escapeHtml(unit)}` : ''}（低于图表下限 ${escapeHtml(formatValue(lowerBound))}）</title></path>`).join('')
    const polylines = missingKey === null
      ? segments.map((values) => `<polyline class="${className}" points="${values.map(({ index, value }) => `${x(index)},${project(value)}`).join(' ')}"/>`).join('')
      : historyPaths(valuesByPoint, chartPoints, missingKey, className, x, project)
    const currentMissing = current && missingKey !== null && Boolean(chartPoints[current.index]?.[missingKey])
    const currentPoint = current === null || current === undefined ? '' : `<circle class="${className} chart-latest-point${currentMissing ? ' chart-missing-point' : ''}" cx="${x(current.index)}" cy="${project(current.value)}" r="3"><title>${escapeHtml(label ?? key)}：${escapeHtml(right ? right.format(current.value) : formatValue(current.value))}${!right && unit ? ` ${escapeHtml(unit)}` : ''}${currentMissing ? '（缺数据，沿用最近值）' : ''}</title></circle>`
    return `${polylines}${currentPoint}${clippedHigh}${clippedLow}`
  }).join('')
  const first = new Date(chartPoints[0].sampledAt), last = new Date(chartPoints.at(-1).sampledAt)
  const label = timeFormatter ?? clockLabel
  const hasMissing = missingKey !== null && chartPoints.some((point) => Boolean(point[missingKey]))
  const legend = externalLegend ? '' : `${series.map(({ className, label: seriesLabel }) => `<span class="history-chart-legend-item ${className}">${escapeHtml(seriesLabel ?? '')}</span>`).join('')}${hasMissing ? '<span class="history-chart-legend-item chart-missing-legend">缺数据沿用</span>' : ''}`
  const hoverWidth = (plotRight - plotLeft) / Math.max(1, chartPoints.length - 1)
  const hoverTargets = interactiveTrack
    ? `<g class="chart-hover-column"><line x1="0" x2="0" y1="${plotTop}" y2="${plotBottom}"/><rect x="${plotLeft}" y="${plotTop}" width="${plotRight - plotLeft}" height="${plotBottom - plotTop}"/></g>`
    : chartPoints.map((point, index) => {
        const left = Math.max(plotLeft, x(index) - hoverWidth / 2)
        const right = Math.min(plotRight, x(index) + hoverWidth / 2)
        return `<g class="chart-hover-column"><line x1="${x(index)}" y1="${plotTop}" x2="${x(index)}" y2="${plotBottom}"/><rect x="${left}" y="${plotTop}" width="${right - left}" height="${plotBottom - plotTop}"/></g>`
      }).join('')
  const capLabels = externalLegend ? '' : `${upperBound === null ? '' : `<text x="${plotRight}" y="${plotTop + 10}" text-anchor="end" class="chart-cap-label">展示上限 ${escapeHtml(formatValue(upperBound))}</text>`}${lowerBound === null ? '' : `<text x="${plotRight}" y="${plotBottom - 5}" text-anchor="end" class="chart-cap-label">展示下限 ${escapeHtml(formatValue(lowerBound))}</text>`}`
  const metaLeft = narrow ? 0 : plotLeft
  return `<title>${escapeHtml(ariaLabel)}</title>${grid}${lines}${hoverTargets}${capLabels}<text x="${plotLeft}" y="${chartHeight - 4}" class="chart-axis">${label(first)}</text><text x="${plotRight}" y="${chartHeight - 4}" text-anchor="end" class="chart-axis">${label(last)}</text>${externalLegend ? '' : `<foreignObject x="${metaLeft}" y="1" width="${chartWidth - metaLeft}" height="${metaHeight}"><div xmlns="http://www.w3.org/1999/xhtml" class="history-chart-meta"><span>${escapeHtml(unit)}</span><span class="history-chart-legend">${legend}</span></div></foreignObject>`}`
}

// Two paths, regardless of sample count. Start a subpath at every gap or
// style change so missing intervals are never connected by a solid stroke.
function historyPaths(values, points, missingKey, className, x, y) {
  const paths = ['', '']
  let previousKind = null
  for (let i = 1; i < values.length; i++) {
    if (!values[i] || !values[i - 1]) { previousKind = null; continue }
    const kind = points[i][missingKey] || points[i - 1][missingKey] ? 1 : 0
    if (kind !== previousKind) paths[kind] += `M${x(i - 1)},${y(values[i - 1].value)}`
    paths[kind] += `L${x(i)},${y(values[i].value)}`
    previousKind = kind
  }
  return paths.map((path, kind) => !path ? '' : `<path class="${className} chart-series-segment${kind ? ' chart-missing-segment' : ''}" d="${path}"/>`).join('')
}

export function historyTooltip(point, { series, valueFormatter, timeFormatter, unit, missingKey, pointDetails }) {
  const format = valueFormatter ?? (value => number(value, 2))
  const lines = [(timeFormatter ?? clockLabel)(new Date(point.sampledAt))]
  for (const { key, label } of series) {
    const value = finiteChartValue(point[key])
    lines.push(`${label ?? key}：${value === null ? '无数据' : format(value) + (unit ? ' ' + unit : '')}`)
  }
  if (pointDetails) lines.push(pointDetails(point))
  if (missingKey && point[missingKey]) lines.push('缺数据，沿用最近值')
  return lines.join('\n')
}

// ResizeObserver reports the actual plot box after CSS layout. Each chart
// keeps only its latest data and reuses the observer across refreshes.
const charts = new WeakMap()
let chartObserver
export function renderHistoryChart(svg, points, options) {
  const previous = charts.get(svg)
  const chart = { points, options, width: previous?.width, height: previous?.height, selectedAt: previous?.selectedAt }
  charts.set(svg, chart)
  if (typeof ResizeObserver === 'function') {
    chartObserver ??= new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        const current = charts.get(target)
        const width = Math.round(contentRect.width), height = Math.round(contentRect.height)
        if (!current || !width || !height || (width === current.width && height === current.height)) continue
        current.width = width
        current.height = height
        drawHistoryChart(target, current)
      }
    })
    if (!previous) chartObserver.observe(svg)
  } else {
    chart.width = svg.clientWidth || 1000
    chart.height = svg.clientHeight || 180
  }
  if (chart.width && chart.height) drawHistoryChart(svg, chart)
}

function drawHistoryChart(svg, chart) {
  const { points, options, width, height } = chart
  const host = svg.parentElement
  const chartWidth = Math.max(200, width), chartHeight = Math.max(110, height)
  svg.setAttribute('viewBox', `0 0 ${chartWidth} ${chartHeight}`)
  svg.innerHTML = historyChartMarkup(points, {
    ...options, chartWidth, chartHeight, plotRight: chartWidth - 10, interactiveTrack: true,
  })
  let tooltip = host.querySelector('.history-chart-tooltip')
  if (tooltip) tooltip.style.display = 'none'
  const track = svg.querySelector('.chart-hover-column rect')
  if (!track) {
    chart.selectedAt = null
    svg.onkeydown = svg.onfocus = svg.onblur = null
    svg.setAttribute('role', 'img')
    for (const name of ['tabindex','aria-valuemin','aria-valuemax','aria-valuenow','aria-valuetext']) svg.removeAttribute(name)
    return
  }
  const last = points.length - 1
  const marker = track.previousElementSibling
  let selected = -1
  const describe = index => {
    const detail = historyTooltip(points[index], options)
    svg.setAttribute('aria-valuenow', String(index))
    svg.setAttribute('aria-valuetext', detail)
    return detail
  }
  const clear = () => {
    selected = -1
    chart.selectedAt = null
    track.parentElement.classList.remove('selected')
    if (tooltip) tooltip.style.display = 'none'
    describe(last)
  }
  const show = (index, bounds, clientY) => {
    if (index === selected || !bounds.width) return
    selected = index
    chart.selectedAt = points[index].sampledAt
    if (!tooltip) {
      tooltip = document.createElement('div')
      tooltip.className = 'history-chart-tooltip'
      host.append(tooltip)
    }
    const ratio = index / last
    marker.setAttribute('transform', `translate(${track.x.baseVal.value + ratio * track.width.baseVal.value},0)`)
    track.parentElement.classList.add('selected')
    tooltip.textContent = describe(index)
    tooltip.style.display = 'block'
    const box = host.getBoundingClientRect()
    const size = tooltip.getBoundingClientRect()
    const left = bounds.left - box.left + ratio * bounds.width
    const x = left + size.width + 16 > box.width ? left - size.width - 12 : left + 12
    tooltip.style.left = `${Math.max(8, Math.min(x, box.width - size.width - 8))}px`
    tooltip.style.top = `${Math.max(8, Math.min((clientY ?? bounds.top) - box.top + 8, box.height - size.height - 8))}px`
  }
  const move = event => {
    if (!track.isConnected) return
    const bounds = track.getBoundingClientRect()
    if (bounds.width) show(Math.max(0, Math.min(last, Math.round((event.clientX - bounds.left) * last / bounds.width))), bounds, event.clientY)
  }
  track.onpointerdown = track.onpointerenter = track.onpointermove = move
  track.onpointerleave = event => { if (event.pointerType === 'mouse') clear() }
  track.onpointercancel = clear
  svg.setAttribute('role', 'slider')
  svg.setAttribute('tabindex', '0')
  svg.setAttribute('aria-valuemin', '0')
  svg.setAttribute('aria-valuemax', String(last))
  svg.onfocus = () => { if (selected < 0 && svg.matches(':focus-visible')) show(last, track.getBoundingClientRect()) }
  svg.onblur = clear
  svg.onkeydown = event => {
    if (event.key === 'Escape') return clear()
    const current = selected < 0 ? last : selected
    const index = { ArrowLeft: current - 1, ArrowDown: current - 1, ArrowRight: current + 1, ArrowUp: current + 1, Home: 0, End: last }[event.key]
    if (typeof index !== 'number') return
    event.preventDefault()
    show(Math.max(0, Math.min(last, index)), track.getBoundingClientRect())
  }
  const restored = chart.selectedAt == null ? -1 : points.findIndex(point => point.sampledAt === chart.selectedAt)
  if (restored >= 0) show(restored, track.getBoundingClientRect())
  else clear()
}
