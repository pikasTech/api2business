import { boot, $, requestJson, refreshIntervals } from './app.js'
import { escapeHtml } from './format.js'
import { number, usd, compact, cny } from './display-values.js'
import { marginMoney, marginPercent, profitTone, renderRankingSummary, rankingToday, validRanking } from './ranking-summary.js'
import { renderPager } from './pager.js'
import { historyChartMarkup } from './history-chart.js'

const rankingRefreshStorageKey = 'api2business.rankingRefreshIntervalSeconds.v1'
let rankingRefreshTimer = null
let rankingRefreshCountdownTimer = null
let rankingRefreshDueAt = null
let rankingRequest = 0
let rankingLoading = false
const rankingPending = new Map()
let rankingSnapshot = null
let rankingTrendDays = new URLSearchParams(location.search).get('days') === '30' ? 30 : 7
let rankingExcludeInternal = new URLSearchParams(location.search).get('excludeInternal') !== 'false'
let rankingPageNumber = Math.max(1, Math.trunc(Number(new URLSearchParams(location.search).get('page')) || 1))

function marginCells(e) {
  const source = e?.pooledRecords ? '整体估算' : '估算'
  const gap = e?.missingRecords ? `<br><small class="margin-gap">缺 ${number(e.missingRecords)} 笔 · ${e.costCny == null ? '无法估算' : source}</small>` : ''
  const tone = profitTone(e?.profitCny)
  return `<td class="ranking-number">${marginMoney(e?.revenueCny)}</td>
    <td class="ranking-number">${marginMoney(e?.costCny)}${gap}</td>
    <td class="ranking-number ${tone}">${marginMoney(e?.profitCny)}</td>
    <td class="ranking-number ${tone}">${marginPercent(e?.margin)}</td>`
}

function renderRankingRows() {
  if (!rankingSnapshot) return
  const pageSize = Math.max(1, Math.trunc(Number(rankingSnapshot.pageSize) || 20))
  const total = rankingSnapshot.rows.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  rankingPageNumber = Math.min(totalPages, Math.max(1, rankingPageNumber))
  const rows = rankingSnapshot.rows.slice((rankingPageNumber - 1) * pageSize, rankingPageNumber * pageSize)
  renderPager('ranking', { page: rankingPageNumber, totalPages, total })
  $('#ranking-list-state').textContent = total ? `第 ${(rankingPageNumber - 1) * pageSize + 1}–${Math.min(rankingPageNumber * pageSize, total)} 名 · 每页 ${pageSize} 人` : '当前窗口暂无活跃用户'
  $('#ranking-body').innerHTML = rows.length ? rows.map((row) => `<tr><td class="ranking-rank">${String(row.rank).padStart(2, '0')}</td><td class="account-cell ranking-user"><b title="${escapeHtml(row.displayName)}">${escapeHtml(row.displayName)}</b>${row.selfUse ? ' · 自用' : ''}</td><td class="usd-cell">${usd(row.actualCost)}</td><td class="usd-cell">${usd(row.balanceUsd)}</td>${marginCells(row.economics)}<td class="ranking-recharge usd-cell">${cny(row.rechargeCny)}</td><td class="ranking-number">${compact(row.requests)}</td><td class="ranking-number">${compact(row.tokens)}</td></tr>`).join('') : '<tr><td colspan="11" class="empty">当前窗口暂无用量</td></tr>'
  const url = new URL(location.href)
  if (rankingSnapshot.trend?.days === 30) url.searchParams.set('days', '30')
  else url.searchParams.delete('days')
  if (rankingSnapshot.excludeInternal === false) url.searchParams.set('excludeInternal', 'false')
  else url.searchParams.delete('excludeInternal')
  if (rankingPageNumber > 1) url.searchParams.set('page', String(rankingPageNumber))
  else url.searchParams.delete('page')
  history.replaceState(null, '', url)
}

function changeRankingPage(delta) {
  rankingPageNumber += delta
  renderRankingRows()
}

function renderRanking(data) {
  const ranking = data.ranking
  if (rankingSnapshot && (rankingSnapshot.startDate !== ranking.startDate || rankingSnapshot.endDate !== ranking.endDate)) rankingPageNumber = 1
  rankingSnapshot = ranking
  renderRankingSummary($, ranking)
  if (ranking.trend) renderRankingTrend(ranking)
  renderRankingRows()
  if (ranking.trend) $('#ranking-trend-chart').setAttribute('data-days', String(ranking.trend.days))
}

let rankingTrendResizeObserver = null
let rankingWidth = 0
let selectedDate = null
const rankingWindows = new Map()

function renderRankingTrend(ranking) {
  const { trend } = ranking
  const points = trend.points.map((point) => ({ ...point, sampledAt: `${point.date}T12:00:00Z` }))
  const chart = $('#ranking-trend-chart')
  const chartWidth = Math.max(220, chart.parentElement.clientWidth)
  rankingWidth = chartWidth
  const mobile = chartWidth < 540
  const chartHeight = mobile ? 196 : 244
  const plotLeft = mobile ? 46 : 72
  const plotRight = chartWidth - 12
  chart.setAttribute('viewBox', `0 0 ${chartWidth} ${chartHeight}`)
  if (!rankingTrendResizeObserver) {
    rankingTrendResizeObserver = new ResizeObserver(() => {
      if (rankingSnapshot?.trend && Math.max(220, chart.parentElement.clientWidth) !== rankingWidth) renderRankingTrend(rankingSnapshot)
    })
    rankingTrendResizeObserver.observe(chart.parentElement)
  }
  chart.innerHTML = historyChartMarkup(points, {
    series: [
      { key: 'revenueCny', className: 'chart-total', label: '折算收入' },
      { key: 'profitCny', className: 'chart-profit', label: '毛利' },
      { key: 'selfCostCny', className: 'chart-cost', label: '自用成本' },
    ],
    unit: '元', yMin: points.some(p => p.profitCny < 0) ? null : 0,
    chartHeight, chartWidth, plotLeft, plotRight,
    ariaLabel: `最近 ${trend.days} 天每日扣费折算收入、毛利和自用成本（元）`,
    valueFormatter: value => mobile && Math.abs(value) >= 10000 ? number(value / 10000, 1) + '万' : number(value),
    timeFormatter: date => date.toISOString().slice(5, 10),
  })
  if (!points.length) return
  const last = points.length - 1
  const intervals = Math.min(last, mobile ? 3 : 6)
  const x = i => plotLeft + i * (plotRight - plotLeft) / Math.max(1, last)
  for (let n = 1; n < intervals; n++) {
    const i = Math.round(last * n / intervals)
    chart.insertAdjacentHTML('beforeend', `<text class="chart-axis" x="${x(i)}" y="${chartHeight - 4}" text-anchor="middle">${escapeHtml(points[i].date.slice(5))}</text>`)
  }
  const columns = chart.querySelectorAll?.('.chart-hover-column')
  let selected = -1
  const show = (i, explicit = true) => {
    if (explicit) selectedDate = points[i].date
    if (selected === i) return
    columns?.[selected]?.classList.remove('selected')
    selected = i
    columns?.[i]?.classList.add('selected')
    const p = points[i]
    const note = p.missingRecords ? (p.profitCny == null ? ' · 成本不足' : ` · 估算 ${number(p.missingRecords)} 笔`) : ''
    $('#trend-date').textContent = p.date.slice(5)
    $('#trend-revenue').textContent = marginMoney(p.revenueCny)
    $('#trend-profit').textContent = marginMoney(p.profitCny)
    $('#trend-self').textContent = marginMoney(p.selfCostCny)
    const selfNote = p.selfMissingRecords ? (p.selfCostCny == null ? ' · 自用成本依据不足' : ` · 自用估算 ${number(p.selfMissingRecords)} 笔`) : ''
    $('#trend-rate').textContent = marginPercent(p.margin)
    $('#trend-detail').textContent = `扣费 $${number(p.actualCost, 3)} · ${compact(p.requests)} 请求 · ${compact(p.tokens)} Token${note} · 自用 ${number(p.selfRecords ?? 0)} 笔${selfNote}`
    chart.setAttribute('aria-valuenow', String(i))
    chart.setAttribute('aria-valuetext', `${p.date} 收入 ${marginMoney(p.revenueCny)} 毛利 ${marginMoney(p.profitCny)} 自用成本 ${marginMoney(p.selfCostCny)}`)
  }
  chart.setAttribute('aria-valuemax', String(last))
  const pick = event => {
    const bounds = chart.getBoundingClientRect()
    const px = (event.clientX - bounds.left) * chartWidth / bounds.width
    show(Math.max(0, Math.min(last, Math.round((px - plotLeft) * last / (plotRight - plotLeft)))))
  }
  chart.onpointerdown = event => {
    if (event.isPrimary === false) return
    chart.setPointerCapture?.(event.pointerId)
    pick(event)
  }
  chart.onpointermove = event => {
    if (event.buttons === 1 && chart.hasPointerCapture?.(event.pointerId)) pick(event)
  }
  chart.onkeydown = event => {
    const index = { ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: last }[event.key]
    if (index === undefined) return
    event.preventDefault()
    show(Math.max(0, Math.min(last, index)))
  }
  const index = points.findIndex(point => point.date === selectedDate)
  if (index < 0) selectedDate = null
  show(index < 0 ? last : index, false)
  $('#ranking-trend-state').textContent = `最近 ${trend.days} 天 · ${trend.startDate} 至 ${trend.endDate} · ${trend.timezone} · 今日尚未结束 · 自用不计入收入和毛利 · 列表${ranking.excludeInternal ? '已排除内部测试账号' : '包含内部测试账号'}`
}

function syncRankingFilters() {
  $('#ranking-exclude-internal').checked = rankingExcludeInternal
  for (const days of [7, 30]) $('#ranking-days-' + days).setAttribute('aria-pressed', String(days === rankingTrendDays))
}

async function changeRankingFilters(days, excludeInternal) {
  if ((rankingSnapshot || rankingLoading) && days === rankingTrendDays && excludeInternal === rankingExcludeInternal) return
  const previous = {
    days: rankingSnapshot?.trend?.days ?? rankingTrendDays,
    excludeInternal: rankingSnapshot?.excludeInternal ?? rankingExcludeInternal,
  }
  rankingTrendDays = days
  rankingExcludeInternal = excludeInternal
  syncRankingFilters()
  const state = $('#ranking-trend-state')
  state.textContent = `正在加载最近 ${days} 天${rankingSnapshot ? '，暂时保留上次曲线' : ''}…`
  try {
    await loadRanking(false, false, excludeInternal !== previous.excludeInternal)
    syncRankingFilters()
  } catch (error) {
    state.textContent = '切换失败：' + error.message + (rankingSnapshot ? `。仍显示 ${previous.days} 天曲线` : '')
    rankingTrendDays = previous.days
    rankingExcludeInternal = previous.excludeInternal
    syncRankingFilters()
  }
  if (!rankingLoading) scheduleRankingRefresh(true)
}

function renderRankingRefreshCountdown() {
  const target = $('#ranking-refresh-countdown')
  const interval = Number($('#ranking-refresh-interval')?.value)
  if (!target) return
  if (!refreshIntervals.has(interval) || interval <= 0) return void (target.textContent = '自动刷新已关闭')
  if (rankingRefreshDueAt === null) return void (target.textContent = '下次刷新 --:--')
  const remaining = Math.max(0, Math.ceil((rankingRefreshDueAt - Date.now()) / 1000))
  target.textContent = remaining > 0
    ? `下次刷新 ${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`
    : '自动刷新中…'
}

function clearRankingRefresh() {
  if (rankingRefreshTimer !== null) clearTimeout(rankingRefreshTimer)
  if (rankingRefreshCountdownTimer !== null) clearInterval(rankingRefreshCountdownTimer)
  rankingRefreshTimer = null; rankingRefreshCountdownTimer = null; rankingRefreshDueAt = null
}

function scheduleRankingRefresh(checkAge = false) {
  clearRankingRefresh()
  const interval = Number($('#ranking-refresh-interval')?.value)
  if (!refreshIntervals.has(interval) || interval <= 0) return renderRankingRefreshCountdown()
  const age = Date.now() - Date.parse(rankingSnapshot?.queryCompletedAt)
  const delay = checkAge && age > interval * 1000 ? 1000 : interval * 1000
  rankingRefreshDueAt = Date.now() + delay
  renderRankingRefreshCountdown()
  rankingRefreshCountdownTimer = setInterval(renderRankingRefreshCountdown, 1000)
  rankingRefreshTimer = setTimeout(async () => {
    if (document.hidden) return scheduleRankingRefresh()
    try { await loadRanking(true, true) } catch (error) { console.error('用量自动刷新失败', error) }
    scheduleRankingRefresh()
  }, delay)
}

async function rankingResponse(url, days, refresh, automatic, onCold = undefined) {
  const valid = (value, count = days) => validRanking(value, count)
  if (!refresh) {
    try {
      const prior = rankingWindows.get(url)
      // A direct visit to the month already has the complete week, including today's totals.
      if (days === 7) {
        const month = rankingWindows.get(url.replace('?days=7&', '?days=30&'))
        if (valid(month, 30) && !month.ranking.costError
            && (!valid(prior) || Date.parse(month.ranking.queryCompletedAt) > Date.parse(prior.ranking.queryCompletedAt))) {
          const { trend } = month.ranking
          if (trend.endDate === rankingToday(trend)) {
            const points = trend.points.slice(-days)
            return { ...month, ranking: { ...month.ranking, trend: { ...trend, days, startDate: points[0].date, points } } }
          }
        }
      }
      const cached = prior ?? await cachedRankingRead(url)
      if (valid(cached) && cached.ranking.trend.endDate === rankingToday(cached.ranking.trend)) return cached
    } catch (error) {
      if (!(error instanceof Error) || error.message !== '缓存尚未刷新') throw error
    }
  }
  if (!refresh) onCold?.()
  const fresh = await requestJson(url, { refresh: true, headers: automatic || !refresh ? { 'x-ranking-incremental': '1' } : {} }, 60000)
  if (!valid(fresh)) throw new Error(`用户用量响应缺少汇总或完整的 ${days} 天毛利曲线`)
  return fresh
}

// When the requested window needs a rebuild, its other same-filter window
// may already hold today's cards. A second click shares this cache-only GET.
const rankingCacheReads = new Map()
function cachedRankingRead(url) {
  if (!rankingCacheReads.has(url)) {
    const read = requestJson(url, { refresh: false }, 60000)
    rankingCacheReads.set(url, read.finally(() => rankingCacheReads.delete(url)))
  }
  return rankingCacheReads.get(url)
}

async function previewRankingDay(days, exclude, generation) {
  if (rankingSnapshot || globalThis.__a2bSummaryPending || generation !== rankingRequest) return
  const alternate = days === 30 ? 7 : 30
  try {
    const data = await cachedRankingRead(`/api/ranking?days=${alternate}&excludeInternal=${exclude}`)
    const rank = data?.ranking
    if (generation !== rankingRequest || !rankingLoading || rankingSnapshot || globalThis.__a2bSummaryPending ||
        !validRanking(data,alternate) || rank.excludeInternal !== exclude || rank.costError || !rank.totals ||
        rank.endDate !== rank.trend.endDate || rank.endDate !== rankingToday(rank.trend)) return
    renderRankingSummary($, rank, true)
    $('#ranking-trend-state').textContent = `已显示当日汇总 · 正在计算最近 ${days} 天曲线…`
    globalThis.__a2bView?.detail?.('alternateDaily')
  } catch (error) {
    if (error?.message !== '缓存尚未刷新') console.warn('未能提前读取当日汇总，继续计算所选窗口')
  }
}

async function refreshRankingPage(refresh) {
  try { await loadRanking(false, refresh) }
  catch (error) { console.error('用户用量加载失败', error) }
  finally { if (!rankingLoading) scheduleRankingRefresh(!refresh) }
}

async function loadRanking(automatic = false, refresh = false, resetPage = false) {
  if (automatic && rankingLoading) return
  const generation = ++rankingRequest
  const switching = !refresh && !resetPage && rankingSnapshot && rankingSnapshot.trend?.days !== rankingTrendDays
  const action = automatic ? 'auto' : switching ? (rankingTrendDays === 7 ? 'week' : 'month') : null
  const measured = action && globalThis.__a2bView?.ranking?.(action, () => generation === rankingRequest)
  rankingLoading = true
  const button = $('#ranking-refresh')
  button.disabled = true; button.classList.add('is-loading'); button.setAttribute('aria-busy', 'true')
  if (generation !== 1 || !globalThis.__a2bSummaryPending) $('#ranking-state').textContent = automatic ? '自动刷新中，正在排队读取…' : refresh ? '正在刷新用户用量…' : '正在读取用户用量缓存…'
  try {
    const url = `/api/ranking?days=${rankingTrendDays}&excludeInternal=${rankingExcludeInternal}`
    const key = url + (refresh ? automatic ? ':auto' : ':manual' : ':cached')
    if (!rankingPending.has(key)) {
      const days = rankingTrendDays, exclude = rankingExcludeInternal
      const onCold = generation === 1 ? () => { void previewRankingDay(days, exclude, generation) } : undefined
      rankingPending.set(key, rankingResponse(url, days, refresh, automatic, onCold)
        .finally(() => rankingPending.delete(key)))
    }
    const data = await rankingPending.get(key)
    if (generation !== rankingRequest) return
    // A cached window can predate a newer sample on the other tab.
    const current = rankingSnapshot
    const next = data.ranking
    if (!refresh && current?.trend && current.excludeInternal === next.excludeInternal
        && current.trend.endDate === next.trend.endDate && !current.costError && !next.costError
        && Date.parse(current.queryCompletedAt) > Date.parse(next.queryCompletedAt)) {
      const trend = { ...next.trend, points: [...next.trend.points.slice(0, -1), current.trend.points.at(-1)] }
      data.ranking = { ...current, trend }
    }
    if (refresh && !automatic) rankingWindows.clear()
    if (!data.ranking.costError) rankingWindows.set(url, data)
    if (resetPage) rankingPageNumber = 1
    // On a direct mobile visit let the actual numbers paint before measuring
    // chart width and laying out the user table below the fold.
    if (!current && generation === 1 && globalThis.innerWidth <= 600 && !document.hidden) {
      if (!globalThis.__a2bSummaryPending) renderRankingSummary($, data.ranking, true)
      if (!globalThis.__a2bSummaryPainted) {
        await new Promise(resolve => {
          const done = () => { document.removeEventListener('visibilitychange', done); resolve() }
          document.addEventListener('visibilitychange', done, { once: true })
          requestAnimationFrame(() => setTimeout(done, 0))
        })
        if (generation !== rankingRequest) return
      }
    }
    renderRanking(data)
    measured?.(data)
    globalThis.__a2bView?.finish()
  }
  catch (error) {
    if (generation !== rankingRequest) return
    measured?.(null)
    globalThis.__a2bView?.finish('error')
    $('#ranking-state').textContent = '刷新失败：' + error.message
    throw error
  }
  finally {
    if (generation !== rankingRequest) return
    rankingLoading = false; button.disabled = false; button.classList.remove('is-loading'); button.removeAttribute('aria-busy')
  }
}

async function rankingPage() {
  const params = new URLSearchParams(location.search)
  const invalidDays = !['7', '30'].includes(params.get('days') ?? '7')
  const invalidFilter = !['true', 'false'].includes(params.get('excludeInternal') ?? 'true')
  if (invalidDays || invalidFilter) {
    globalThis.__a2bView?.finish('error')
    $('#ranking-state').textContent = invalidDays ? '趋势天数仅支持 7 或 30，请选择有效范围' : '内部账号筛选无效，请重新选择或手动刷新'
    $('#ranking-trend-state').textContent = '选择 7 天或 30 天后重新加载'
    $('#ranking-range').textContent = '待选择'
    $('#ranking-list-state').textContent = '等待有效筛选'
    $('#ranking-body').replaceChildren()
  }
  syncRankingFilters()
  const select = $('#ranking-refresh-interval')
  try {
    const stored = localStorage.getItem(rankingRefreshStorageKey)
    if (stored !== null && refreshIntervals.has(Number(stored))) select.value = stored
  } catch (error) { console.warn('无法读取自动刷新偏好，使用页面默认值', error) }
  select.addEventListener('change', () => {
    try { localStorage.setItem(rankingRefreshStorageKey, select.value) } catch (error) { console.warn('自动刷新偏好仅本页生效', error) }
    scheduleRankingRefresh()
  })
  $('#ranking-refresh').addEventListener('click', () => refreshRankingPage(true))
  for (const days of [7, 30]) $('#ranking-days-' + days).addEventListener('click', () => changeRankingFilters(days, rankingExcludeInternal))
  $('#ranking-exclude-internal').addEventListener('change', (event) => changeRankingFilters(rankingTrendDays, event.target.checked))
  $('#ranking-prev').addEventListener('click', () => changeRankingPage(-1))
  $('#ranking-next').addEventListener('click', () => changeRankingPage(1))
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !rankingLoading && rankingSnapshot) scheduleRankingRefresh(true)
  })
  if (!invalidDays && !invalidFilter) await refreshRankingPage(false)
}

boot(rankingPage)
