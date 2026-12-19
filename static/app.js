import './web-performance.js'
import { decimal, time, escapeHtml, coveragePercent } from './format.js'
import { quotaAccountAvailable, quotaAvailabilityTotals } from './quota-availability.js?v=signed-balance-v1'
import { balanceNumber } from './balance-format.js?v=signed-balance-v1'
import { renderHistoryChart, finiteChartValue, historyChartMarkup } from './history-chart.js?v=signed-balance-v1'
import { quotaGroup as classifyQuota, quotaMemberships as classifyMemberships } from './quota-grouping.js'
import { bindTableSortHeaders, sortTableRows, updateTableSortHeaders } from './table-sort.js?v=table-sort-v1'

const page = document.body.dataset.page
export const $ = (selector) => document.querySelector(selector)

export { time, escapeHtml }

export function number(value, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  return decimal(digits).format(Number(value))
}
export function duration(value) { return Number.isFinite(Number(value)) ? `${number(Number(value) / 1000, 1)}s` : '—' }

export function usd(value, digits = 3) {
  const numeric = Number(value)
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '<span class="usd-value is-empty">—</span>'
  const formatted = decimal(digits).format(numeric)
  const [whole, fraction = ''] = formatted.split('.')
  const point = '.'
  const label = '$' + formatted
  return `<span class="usd-value" aria-label="${escapeHtml(label)}"><span class="usd-symbol" aria-hidden="true">$</span><span class="usd-whole" aria-hidden="true">${escapeHtml(whole)}</span><span class="usd-point" aria-hidden="true">${escapeHtml(point)}</span><span class="usd-fraction" aria-hidden="true">${escapeHtml(fraction)}</span></span>`
}

const compactFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 })
export function compact(value) {
  if (value === null || value === undefined) return '—'
  return compactFormat.format(Number(value))
}

export function percent(value) {
  return value === null || value === undefined ? '—' : `${number(Number(value) * 100, 1)}%`
}

export async function requestJson(url, options = {}, timeoutMs = 20000) {
  const refresh = options.refresh === true
  const redirectOnUnauthorized = options.redirectOnUnauthorized !== false
  const { refresh: _refresh, redirectOnUnauthorized: _redirectOnUnauthorized, ...fetchOptions } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const early = (fetchOptions.method ?? 'GET') === 'GET' && !fetchOptions.headers
      ? globalThis.__a2bFirstRead?.(url, refresh, controller.signal) : null
    const response = await (early ?? fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(refresh ? { 'x-api2business-refresh': '1' } : {}),
        ...(fetchOptions.headers ?? {}),
      },
    }))
    if (response.status === 401 && page !== 'login' && redirectOnUnauthorized) {
      location.assign('/login')
      throw new Error('登录状态已失效')
    }
    let data
    try { data = await response.json() }
    catch (error) {
      if (controller.signal.aborted) throw error
      throw new Error(`HTTP ${response.status}，响应不是有效 JSON`, { cause: error })
    }
    if ((fetchOptions.method ?? 'GET') === 'GET') globalThis.__a2bView?.read(url, response, data)
    if (!refresh && (fetchOptions.method ?? 'GET') === 'GET' && response.headers.get('x-api2business-cache') === 'miss'
        && !url.startsWith('/api/ranking') && response.ok && data?.ok === false) {
      return requestJson(url, { ...options, refresh: true }, timeoutMs)
    }
    if (!response.ok || !data?.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
    return data
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`请求超时（${timeoutMs / 1000} 秒）`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function shell() {
  const mount = $('[data-shell]')
  if (!mount) return
  const links = [
    ['upstream-scheduling-v2', '/upstream-scheduling-v2', '上游调度 V2'],
    ['quota-monitor', '/quota-monitor', '额度监控'],
    ['observability', '/observability', '巡检与 SLO'],
    ['ranking', '/ranking', '用户用量'],
    ['lottery', '/lottery', '额度抽奖'],
    ['operations', '/operations', '经营管理'],
    ['oauth-cost', '/oauth-cost', 'OAuth 实时成本'],
    ['bugteam-cost', '/bugteam-cost', 'BugTeam 实时成本'],
    ['account-import', '/account-import', '账号导入'],
    ['upstreams', '/upstreams', '上游管理'],
  ]
  const navLinks = entries => entries.map(([id, href, label]) =>
    `<a href="${href}"${page === id ? ' aria-current="page"' : ''}>${label}</a>`).join('')
  mount.innerHTML = `<header class="topbar">
    <a class="brand" href="/" aria-label="Api2Business 首页"><span class="brand-mark" aria-hidden="true"></span><b>Api2Business</b></a>
    <nav class="primary-nav" aria-label="主导航">${navLinks(links)}</nav>
    <div class="topbar-actions">
      <button id="open-pages" type="button" aria-haspopup="dialog" aria-controls="page-directory" aria-keyshortcuts="Control+k Meta+k" title="全部页面与本页目录 (Ctrl/⌘ K)">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="1" y="1" width="5" height="5" rx="1"/><rect x="10" y="1" width="5" height="5" rx="1"/><rect x="1" y="10" width="5" height="5" rx="1"/><rect x="10" y="10" width="5" height="5" rx="1"/></svg>目录<kbd aria-hidden="true">${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
      </button>
      <button id="logout" class="text-command" type="button">退出</button>
    </div>
  </header>
  <dialog id="page-directory" aria-labelledby="directory-title">
    <header><h2 id="directory-title">全部页面</h2><form method="dialog"><button class="text-command" aria-label="关闭目录">关闭</button></form></header>
    <input id="directory-search" type="search" autocomplete="off" placeholder="查找页面或本页内容" aria-label="查找页面或本页内容">
    <nav aria-label="全部页面">${navLinks(links)}</nav>
    <p id="directory-empty" hidden role="status">未找到匹配项，请换个关键词</p>
    <section hidden><h3>本页直达</h3><nav aria-label="本页直达"></nav></section>
  </dialog>`
  const directory = $('#page-directory')
  const sections = directory.querySelector('section')
  const top = document.createElement('button')
  top.type = 'button'
  top.textContent = '返回页首'
  top.onclick = () => {
    directory.close()
    const heading = document.querySelector('main h1')
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }) }
    window.scrollTo({ top: 0 })
  }
  const targets = [top]
  for (const section of document.querySelectorAll('main > section, main > details')) {
    const title = section.getAttribute('aria-label') || section.querySelector('h2,summary')?.textContent.trim()
    if (!title) continue
    const button = document.createElement('button')
    button.textContent = title
    button.type = 'button'
    button.onclick = () => {
      directory.close()
      if (section.tagName === 'DETAILS') section.open = true
      section.tabIndex = -1
      section.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start' })
    }
    targets.push(button)
  }
  sections.querySelector('nav').append(...targets)
  const search = $('#directory-search')
  const entries = Array.from(directory.querySelectorAll('nav > *'))
  const filter = () => {
    const term = search.value.trim().toLowerCase().replace(/\s+/gu, '')
    for (const entry of entries) {
      const label = (entry.textContent + ' ' + (entry.getAttribute('href') ?? '')).replace(/\s+/gu, '').toLowerCase()
      entry.hidden = !label.includes(term)
    }
    sections.hidden = !targets.some(target => !target.hidden)
    $('#directory-empty').hidden = entries.some(entry => !entry.hidden)
  }
  search.oninput = filter
  search.onkeydown = event => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return
    const first = entries.find(entry => !entry.hidden)
    if (!first) return
    event.preventDefault()
    if (event.key === 'Enter') first.click()
    else first.focus()
  }
  const openDirectory = (keyboard = false) => {
    search.value = ''
    filter()
    directory.showModal()
    if (keyboard) search.focus()
  }
  $('#open-pages').onclick = () => openDirectory()
  directory.addEventListener('click', event => {
    if (event.target !== directory) return
    const box = directory.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) directory.close()
  })
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return
    if (document.querySelector('dialog[open]:not(#page-directory)')) return
    event.preventDefault()
    if (directory.open) directory.close()
    else openDirectory(true)
  })
  for (const wrap of document.querySelectorAll('main .table-wrap')) {
    wrap.tabIndex = 0
    const section = wrap.closest('section')
    const label = section?.getAttribute('aria-label') || section?.querySelector('h2')?.textContent
    if (label) {
      wrap.setAttribute('role', 'region')
      wrap.setAttribute('aria-label', label)
    }
  }
  const primaryNav = mount.querySelector('.primary-nav')
  const activeLink = primaryNav?.querySelector('a[aria-current="page"]')
  if (primaryNav && activeLink) {
    const revealActive = () => {
      if (primaryNav.scrollWidth <= primaryNav.clientWidth) return
      const box = primaryNav.getBoundingClientRect()
      const tab = activeLink.getBoundingClientRect()
      if (tab.left < box.left || tab.right > box.right) {
        primaryNav.scrollLeft += (tab.left + tab.right - box.left - box.right) / 2
      }
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(revealActive).observe(primaryNav)
    else window.addEventListener('resize', revealActive)
    requestAnimationFrame(revealActive)
    document.fonts?.ready.then(revealActive)
  }
  $('#logout').addEventListener('click', async () => {
    $('#logout').disabled = true
    try {
      await requestJson('/api/logout', { method: 'POST', body: '{}' })
      location.assign('/login')
    } catch (error) {
      $('#logout').disabled = false
      $('#logout').textContent = '退出失败，重试'
      $('#logout').title = error instanceof Error ? error.message : String(error)
      console.error('退出失败', error)
    }
  })
}

async function loginPage() {
  const form = $('#login-form')
  $('#toggle-password').onclick = () => {
    const password = $('#password')
    password.type = password.type === 'password' ? 'text' : 'password'
    $('#toggle-password').textContent = password.type === 'password' ? '显示' : '隐藏'
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const button = form.querySelector('button[type=submit]')
    if (button.disabled) return
    const error = $('#login-error')
    button.disabled = true
    error.textContent = ''
    try {
      await requestJson('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username: $('#username').value, password: $('#password').value }),
      })
      globalThis.__a2bView?.login()
      location.assign('/upstream-scheduling-v2')
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : String(cause)
    } finally {
      button.disabled = false
    }
  })
}

let externalCutoffRows = []
let externalCutoffPage = 1
const externalCutoffPageSize = 10

export function renderExternalCutoffLogs() {
  const body = $('#external-cutoff-log-body')
  if (!body) return
  const rows = externalCutoffRows.slice().reverse()
  const pageCount = Math.max(1, Math.ceil(rows.length / externalCutoffPageSize))
  externalCutoffPage = Math.min(Math.max(1, externalCutoffPage), pageCount)
  const pageRows = rows.slice((externalCutoffPage - 1) * externalCutoffPageSize, externalCutoffPage * externalCutoffPageSize)
  const prev = $('#external-cutoff-prev'); const next = $('#external-cutoff-next'); const page = $('#external-cutoff-page')
  if (page) page.textContent = `${externalCutoffPage} / ${pageCount}`
  if (prev) prev.disabled = externalCutoffPage <= 1
  if (next) next.disabled = externalCutoffPage >= pageCount
  body.innerHTML = pageRows.length ? pageRows.map((row) => `<tr><td>${escapeHtml(time(row.occurredAt))}</td><td>${escapeHtml(row.accountIds?.length ? row.accountIds.map((id) => `#${id}`).join(', ') : '全量')}</td><td>${row.action === 'restore' ? '恢复' : '切断'}</td><td>${escapeHtml(row.mode ?? 'live')}</td><td>${number(row.beforeCount)}</td><td>${number(row.afterCount)}</td><td>${escapeHtml(row.action === 'restore' ? `外部断流 · ${row.restoreReason ?? '自动恢复'}` : `外部断流 · 计划 ${number(row.durationSeconds)} 秒`)}</td><td>${escapeHtml(row.action === 'restore' ? `成功 · 恢复 ${number(row.afterCount)} 个` : '成功')}</td></tr>`).join('') : '<tr><td colspan="8" class="empty">暂无外部切断记录</td></tr>'
  body.dataset.loaded = 'true'
}

export async function loadExternalCutoffHistory() {
  const body = $('#external-cutoff-log-body')
  try {
    const data = await requestJson('/api/oauth/api-key-cutoff/history')
    externalCutoffRows = (data.events ?? []).filter((row) => row.trigger === 'external-error')
    renderExternalCutoffLogs()
  } catch (error) {
    if (body) {
      body.innerHTML = `<tr><td colspan="8" class="empty">外部切断记录读取失败：${escapeHtml(error instanceof Error ? error.message : String(error))}</td></tr>`
      body.dataset.loaded = 'error'
    }
    throw error
  }
}


export function displayAccountName(value, baseUrl = '') {
  const raw = String(value ?? '').trim()
  if (!raw) return '—'
  const normalizedBaseUrl = String(baseUrl ?? '').trim().replace(/\/+$/u, '')
  const rateSuffix = /\s+\d+(?:\.\d{1,6})?$/u
  if (normalizedBaseUrl && raw.startsWith(`${normalizedBaseUrl} `)) {
    const rest = raw.slice(normalizedBaseUrl.length).trim().replace(rateSuffix, '').trim()
    return rest ? `${normalizedBaseUrl} ${rest}` : normalizedBaseUrl
  }
  return /^https?:\/\/\S+\s+\S+\s+\d+(?:\.\d{1,6})?$/u.test(raw) ? raw.replace(rateSuffix, '').trim() : raw
}

export { renderDonut } from './score-visuals.js'

const rankingRefreshIntervals = new Set([0, 30, 60, 120, 300])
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

function marginMoney(value) { return Number.isFinite(value) ? cny(value) : '—' }
function marginPercent(value) { return Number.isFinite(value) ? number(value * 100, 1) + '%' : '—' }
function profitTone(value) { return value < 0 ? 'profit-negative' : value > 0 ? 'profit-positive' : '' }

function marginCells(e) {
  const source = e?.pooledRecords ? '整体估算' : '估算'
  const gap = e?.missingRecords ? `<br><small class="margin-gap">缺 ${number(e.missingRecords)} 笔 · ${e.costCny == null ? '无法估算' : source}</small>` : ''
  const tone = profitTone(e?.profitCny)
  return `<td class="ranking-number">${marginMoney(e?.revenueCny)}</td>
    <td class="ranking-number">${marginMoney(e?.costCny)}${gap}</td>
    <td class="ranking-number ${tone}">${marginMoney(e?.profitCny)}</td>
    <td class="ranking-number ${tone}">${marginPercent(e?.margin)}</td>`
}

function renderMargin(e, error) {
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
  renderMargin(ranking.economics, ranking.costError)
  $('#ranking-range').textContent = ranking.startDate === ranking.endDate ? ranking.startDate : `${ranking.startDate} 至 ${ranking.endDate}`
  $('#ranking-active-users').textContent = number(ranking.activeUsers)
  $('#ranking-cost').innerHTML = usd(ranking.totals.actualCost)
  $('#ranking-balance').innerHTML = usd(ranking.totals.balanceUsd)
  $('#ranking-recharge').textContent = cny(ranking.totals.rechargeCny)
  $('#ranking-requests').textContent = compact(ranking.totals.requests)
  $('#ranking-tokens').textContent = compact(ranking.totals.tokens)
  $('#ranking-state').textContent = `${ranking.queryCompletedAt ? `更新 ${time(ranking.queryCompletedAt)}` : '已更新'} · DB 查询 ${number(ranking.databaseQueries ?? 0)} 次`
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
  if (days === rankingTrendDays && excludeInternal === rankingExcludeInternal) return
  const previous = {
    days: rankingSnapshot?.trend?.days ?? rankingTrendDays,
    excludeInternal: rankingSnapshot?.excludeInternal ?? rankingExcludeInternal,
  }
  rankingTrendDays = days
  rankingExcludeInternal = excludeInternal
  syncRankingFilters()
  const state = $('#ranking-trend-state')
  state.textContent = `正在加载最近 ${days} 天，暂时保留上次曲线…`
  try {
    await loadRanking(false, false, excludeInternal !== previous.excludeInternal)
    syncRankingFilters()
  } catch (error) {
    state.textContent = `切换失败：${error.message}。仍显示 ${previous.days} 天曲线`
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
  if (!rankingRefreshIntervals.has(interval) || interval <= 0) return void (target.textContent = '自动刷新已关闭')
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
  if (!rankingRefreshIntervals.has(interval) || interval <= 0) return renderRankingRefreshCountdown()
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

async function rankingResponse(url, days, refresh, automatic) {
  const today = trend => new Intl.DateTimeFormat('sv-SE', { timeZone: trend.timezone }).format(new Date())
  const valid = (value, count = days) => typeof value?.ranking?.activeUsers === 'number'
    && Array.isArray(value.ranking.rows) && Array.isArray(value.ranking.trend?.points)
    && value.ranking.trend.days === count && value.ranking.trend.points.length === count
    && value.ranking.trend.points.every(point => point?.profitCny !== undefined && point.selfCostCny !== undefined)
  if (!refresh) {
    try {
      const prior = rankingWindows.get(url)
      // A direct visit to the month already has the complete week, including today's totals.
      if (days === 7) {
        const month = rankingWindows.get(url.replace('?days=7&', '?days=30&'))
        if (valid(month, 30) && !month.ranking.costError
            && (!valid(prior) || Date.parse(month.ranking.queryCompletedAt) > Date.parse(prior.ranking.queryCompletedAt))) {
          const { trend } = month.ranking
          if (trend.endDate === today(trend)) {
            const points = trend.points.slice(-days)
            return { ...month, ranking: { ...month.ranking, trend: { ...trend, days, startDate: points[0].date, points } } }
          }
        }
      }
      const cached = prior ?? await requestJson(url, { refresh: false }, 60000)
      if (valid(cached) && cached.ranking.trend.endDate === today(cached.ranking.trend)) return cached
    } catch (error) {
      if (!(error instanceof Error) || error.message !== '缓存尚未刷新') throw error
    }
  }
  const fresh = await requestJson(url, { refresh: true, headers: automatic || !refresh ? { 'x-ranking-incremental': '1' } : {} }, 60000)
  if (!valid(fresh)) throw new Error(`用户用量响应缺少汇总或完整的 ${days} 天毛利曲线`)
  return fresh
}

async function refreshRankingPage(refresh) {
  try { await loadRanking(false, refresh) }
  catch (error) { console.error('用户用量加载失败', error) }
  finally { if (!rankingLoading) scheduleRankingRefresh(!refresh) }
}

async function loadRanking(automatic = false, refresh = false, resetPage = false) {
  if (automatic && rankingLoading) return
  const generation = ++rankingRequest
  rankingLoading = true
  const button = $('#ranking-refresh')
  button.disabled = true; button.classList.add('is-loading'); button.setAttribute('aria-busy', 'true')
  $('#ranking-state').textContent = automatic ? '自动刷新中，正在排队读取…' : refresh ? '正在刷新用户用量…' : '正在读取用户用量缓存…'
  try {
    const url = `/api/ranking?days=${rankingTrendDays}&excludeInternal=${rankingExcludeInternal}`
    const key = url + (refresh ? automatic ? ':auto' : ':manual' : ':cached')
    if (!rankingPending.has(key)) {
      rankingPending.set(key, rankingResponse(url, rankingTrendDays, refresh, automatic)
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
    renderRanking(data)
    globalThis.__a2bView?.finish()
  }
  catch (error) {
    if (generation !== rankingRequest) return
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
  const days = new URLSearchParams(location.search).get('days')
  if (days !== null && !['7', '30'].includes(days)) {
    globalThis.__a2bView?.finish('error')
    $('#ranking-state').textContent = '趋势天数仅支持 7 或 30，请选择有效范围'
  }
  syncRankingFilters()
  const select = $('#ranking-refresh-interval')
  try {
    const stored = localStorage.getItem(rankingRefreshStorageKey)
    if (stored !== null && rankingRefreshIntervals.has(Number(stored))) select.value = stored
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
    if (!document.hidden && !rankingLoading) scheduleRankingRefresh(true)
  })
  if (days === null || ['7', '30'].includes(days)) await refreshRankingPage(false)
}

let quotaMonitorRows = []
let quotaMonitorTotalRemaining = null
let quotaMonitorSummary = { walletDistribution: [], groupHistory: [] }
let quotaMonitorExcludedWallets = new Set()
const quotaGroups = ['codex-mix', 'no-degrade', 'ultrafast', 'claude', 'claude-kiro', 'grok']
let quotaMonitorFilter = 'all'
let quotaReadAt = null
const quotaRangeQuery = new URLSearchParams(location.search).get('range')
let quotaMonitorRange = quotaRangeQuery === 'today' || quotaRangeQuery === '1h' ? quotaRangeQuery : '24h'
let quotaMonitorPageNumber = 1
let quotaMonitorSort = { key: 'remaining', direction: 'desc' }
const quotaMonitorPageSize = 12

const quotaGroup = row => classifyQuota(row, quotaMonitorSummary.ultraGroupNames)
const quotaMemberships = row => classifyMemberships(row, quotaMonitorSummary.ultraGroupNames)

function quotaGroupNames(row) {
  const names = Array.isArray(row.groupNames) ? row.groupNames : Array.isArray(row.groups) ? row.groups : [row.groupName]
  return names.filter(Boolean).map((value) => String(value))
}

function quotaWallet(value) {
  const normalized = String(value ?? '').replace(/\/v1\/?$/u, '').replace(/\/$/u, '')
  return normalized === 'https://direct.rapidapi.cc' ? 'https://rapidapi.cc' : normalized
}

function quotaDisplay(value) { return value == null ? '—' : cny(value) }

function externalUpstreamUrl(value) {
  const text = String(value ?? '').trim()
  const candidate = text.match(/^https?:\/\/[^\s]+/iu)?.[0]
  if (!candidate) return null
  try {
    const url = new URL(candidate)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch { return null }
}

function upstreamWalletMarkup(row) {
  const label = escapeHtml(row.name)
  const url = externalUpstreamUrl(row.wallet)
  return url
    ? `<a class="quota-wallet-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="在新标签页打开上游页面">${label}</a>`
    : `<strong>${label}</strong>`
}

function quotaRangeCutoff(range, now = Date.now()) {
  if (range === '1h') return now - 3_600_000
  if (range === 'today') {
    const beijing = new Date(now + 8 * 3_600_000)
    return Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate()) - 8 * 3_600_000
  }
  return now - 24 * 3_600_000
}

function quotaRangeLabel(range) {
  return range === '1h' ? '最近 1 小时' : range === 'today' ? '今天（北京时间）' : '最近 24 小时'
}

function refreshQuotaConsumption() {
  const cutoff = quotaRangeCutoff(quotaMonitorRange)
  const now = Date.now()
  for (const row of quotaMonitorRows) {
    row.ultraRequests = 0
    row.consumed24h = 0
    row.consumption = { 'codex-mix': 0, 'no-degrade': 0, ultrafast: 0, claude: 0, 'claude-kiro': 0, grok: 0 }
    for (const point of row.usagePoints ?? []) {
      const sampledAt = Date.parse(point.sampledAt)
      if (!Number.isFinite(sampledAt) || sampledAt < cutoff || sampledAt > now) continue
      const amountCny = Number(point.apiAmountUsd) * (row.walletRate ?? 1)
      if (!Number.isFinite(amountCny)) continue
      row.consumed24h += amountCny
      const group = point.groupName ? quotaGroup({ groupName: point.groupName }) : row.group
      if (group === 'ultrafast') row.ultraRequests += Number(point.requestCount ?? 0)
      row.consumption[group] += amountCny
    }
  }
}

function quotaPieMarkup(group, rows) {
  const { total, available, unavailable, ratio } = quotaAvailabilityTotals(rows, group)
  const labels = { 'codex-mix': 'Codex 混池', 'no-degrade': '不降智分组', ultrafast: 'UltraFast', claude: 'Claude', 'claude-kiro': 'Claude Kiro', grok: 'Grok' }
  return `<article class="quota-group-card"><div class="quota-group-card-head"><div><p class="eyebrow">${labels[group]}</p><h3>${quotaDisplay(total)}</h3></div><span>${number(rows.length)} 个上游钱包</span></div><div class="quota-pie" style="--quota-pie:${ratio * 360}deg"><strong>${number(ratio * 100, 0)}%</strong><small title="正余额中可用占比">可用占比</small></div><dl><div><dt>可用额度</dt><dd>${quotaDisplay(available)}</dd></div><div><dt>不可用 / 欠费</dt><dd>${quotaDisplay(unavailable)}</dd></div></dl></article>`
}

function renderQuotaCards() {
  const cards = $('#quota-group-cards')
  const grouped = Object.fromEntries(quotaGroups.map(key => [key, []]))
  for (const row of quotaMonitorRows) {
    row.memberships = quotaMemberships(row)
    for (const key of row.memberships) grouped[key].push(row)
  }
  cards.innerHTML = quotaGroups.map(key => quotaPieMarkup(key, grouped[key])).join('')
}

function renderQuotaMonitor() {
  if (!quotaReadAt) return
  const filteredRows = quotaMonitorFilter === 'all' ? quotaMonitorRows : quotaMonitorRows.filter(row => row.memberships.has(quotaMonitorFilter))
  const sorted = sortTableRows(filteredRows, quotaMonitorSort, (row, key) => key.startsWith('consumption.') ? row.consumption[key.slice('consumption.'.length)] : row[key], (a, b) => Number(a.accountId) - Number(b.accountId))
  const totalPages = Math.max(1, Math.ceil(sorted.length / quotaMonitorPageSize)); quotaMonitorPageNumber = Math.min(quotaMonitorPageNumber, totalPages)
  const pageRows = sorted.slice((quotaMonitorPageNumber - 1) * quotaMonitorPageSize, quotaMonitorPageNumber * quotaMonitorPageSize)
  const body = $('#quota-monitor-body'); if (body) body.innerHTML = pageRows.length ? pageRows.map((row) => `<tr><td>${upstreamWalletMarkup(row)}<small>${number(row.accountCount)} 个账号 · ${escapeHtml(row.wallet)}</small></td><td>${quotaDisplay(row.remaining)}</td><td>${quotaDisplay(row.consumed24h)}</td><td>${quotaDisplay(row.consumption['codex-mix'])}</td><td>${quotaDisplay(row.consumption['no-degrade'])}</td><td>${quotaDisplay(row.consumption.ultrafast)}<small>${number(row.ultraRequests)} 次</small></td><td>${quotaDisplay(row.consumption.claude)}</td><td>${quotaDisplay(row.consumption['claude-kiro'])}</td><td>${quotaDisplay(row.consumption.grok)}</td><td>${escapeHtml(row.groups.join('、') || '—')}</td></tr>`).join('') : '<tr><td colspan="10" class="empty">暂无额度缓存数据</td></tr>'
  const state = $('#quota-monitor-state'); if (state.dataset.state === 'ready') state.textContent = `上游总资产 ${quotaDisplay(quotaMonitorTotalRemaining)} · ${quotaRangeLabel(quotaMonitorRange)} · 已过滤 ${number(quotaMonitorExcludedWallets.size)} 个自有钱包 · 读取 ${number(quotaMonitorRows.length)} 个上游钱包 · 共 ${totalPages} 页 · ${quotaReadAt.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`
  const consumptionLabel = $('#quota-monitor-consumption-label'); if (consumptionLabel) consumptionLabel.textContent = `${quotaRangeLabel(quotaMonitorRange)}消耗`
  const pageLabel = $('#quota-monitor-page'); if (pageLabel) pageLabel.textContent = `${quotaMonitorPageNumber} / ${totalPages} · ${number(sorted.length)} 条`
  $('#quota-monitor-prev')?.toggleAttribute('disabled', quotaMonitorPageNumber <= 1); $('#quota-monitor-next')?.toggleAttribute('disabled', quotaMonitorPageNumber >= totalPages)
  updateTableSortHeaders(document, quotaMonitorSort)
  document.querySelectorAll('[data-quota-filter]').forEach(button => {
    const active = button.dataset.quotaFilter === quotaMonitorFilter
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-pressed', String(active))
  })
}

async function readQuotaUsage() {
  // The unfiltered view returns a compact directory and all groups in one snapshot.
  const data = await requestJson('/api/upstreams/quota-monitor-usage', {}, 45000)
  if (!Array.isArray(data.accounts) || !Array.isArray(data.rows)) throw new Error('额度数据不完整，请刷新后重试')
  return data
}

function renderQuotaGroupHistory(points) {
  const chart = $('#quota-group-history-chart')
  if (!chart) return
  const quotaGroupHistoryPoints = Array.isArray(points) ? points : []
  renderHistoryChart(chart, quotaGroupHistoryPoints, {
    series: [
      { key: 'codexMix', className: 'chart-quota-codex', label: 'Codex 混池' },
      { key: 'noDegrade', className: 'chart-quota-no-degrade', label: '不降智' },
      { key: 'ultrafast', className: 'chart-quota-ultrafast', label: 'UltraFast' },
      { key: 'claude', className: 'chart-quota-claude', label: 'Claude' },
      { key: 'claudeKiro', className: 'chart-quota-claude-kiro', label: 'Claude Kiro' },
      { key: 'grok', className: 'chart-quota-grok', label: 'Grok' },
    ],
    valueFormatter: (value) => cny(value),
    unit: '人民币余额',
    ariaLabel: '六个额度分组人民币余额趋势',
  })
}

let quotaMonitorLoading = false
let quotaMonitorAutoTimer = null

async function quotaMonitorPage() {
  const filterBar = $('#quota-monitor-filters')
  if (filterBar && filterBar.dataset.bound !== '1') {
    filterBar.dataset.bound = '1'
    filterBar.addEventListener('click', (event) => {
      const button = event.target.closest('[data-quota-filter]')
      if (!button) return
      quotaMonitorFilter = button.dataset.quotaFilter ?? 'all'
      quotaMonitorPageNumber = 1
      renderQuotaMonitor()
    })
  }
  const rangeSelect = $('#quota-monitor-range')
  if (rangeSelect && rangeSelect.dataset.bound !== '1') {
    rangeSelect.dataset.bound = '1'
    rangeSelect.value = quotaMonitorRange
    rangeSelect.addEventListener('change', (event) => {
      quotaMonitorRange = event.target.value === 'today' || event.target.value === '1h' ? event.target.value : '24h'
      const url = new URL(location.href)
      if (quotaMonitorRange === '24h') url.searchParams.delete('range')
      else url.searchParams.set('range', quotaMonitorRange)
      history.replaceState({}, '', url)
      refreshQuotaConsumption()
      quotaMonitorPageNumber = 1
      renderQuotaMonitor()
    })
  }
  if (!$('#quota-monitor-refresh')?.dataset.bound) {
    $('#quota-monitor-refresh').dataset.bound = '1'
    bindTableSortHeaders(document, () => quotaMonitorSort, (next) => { quotaMonitorSort = next; renderQuotaMonitor() })
    $('#quota-monitor-prev')?.addEventListener('click', () => { quotaMonitorPageNumber = Math.max(1, quotaMonitorPageNumber - 1); renderQuotaMonitor() })
    $('#quota-monitor-next')?.addEventListener('click', () => { quotaMonitorPageNumber += 1; renderQuotaMonitor() })
    const setQuotaBusy = (busy, mode = '') => {
      quotaMonitorLoading = busy
      const refreshButton = $('#quota-monitor-refresh'); const sampleButton = $('#quota-monitor-sample')
      if (refreshButton) { refreshButton.disabled = busy; refreshButton.classList.toggle('is-loading', busy && mode === 'refresh'); refreshButton.setAttribute('aria-busy', busy && mode === 'refresh' ? 'true' : 'false') }
      if (sampleButton) { sampleButton.disabled = busy; sampleButton.classList.toggle('is-loading', busy && mode === 'sample'); sampleButton.setAttribute('aria-busy', busy && mode === 'sample' ? 'true' : 'false') }
    }
    const runQuotaRefresh = async () => {
      if (quotaMonitorLoading) return
      setQuotaBusy(true, 'refresh')
      const state = $('#quota-monitor-state')
      state.textContent = quotaReadAt ? '正在刷新额度，保留上次数据…' : '正在读取额度…'
      state.dataset.state = 'loading'
      try { await readQuotaMonitor(); globalThis.__a2bView?.finish() }
      catch (error) {
        globalThis.__a2bView?.finish('error')
        state.dataset.state = 'error'
        state.textContent = `${quotaReadAt ? '保留上次数据 · ' : ''}读取失败：${error.message}，可点击刷新重试`
        if (!quotaReadAt) $('#quota-group-cards').textContent = '额度数据暂不可用'
      }
      finally { setQuotaBusy(false) }
    }
    const runQuotaSample = async () => {
      if (quotaMonitorLoading) return
      setQuotaBusy(true, 'sample')
      try {
        if ($('#quota-monitor-state')) $('#quota-monitor-state').textContent = '正在手动采样，完成后写入曲线并读取最新缓存…'
        const submitted = await requestJson('/api/upstreams/quota-monitor/sample', { method: 'POST', redirectOnUnauthorized: false }, 30000)
        if (submitted.workflowId) await waitUpstreamJob(submitted.workflowId, () => {}, 300000)
        await readQuotaMonitor()
      } catch (error) { $('#quota-monitor-state').dataset.state = 'error'; $('#quota-monitor-state').textContent = `采样或回读失败：${error instanceof Error ? error.message : String(error)}` }
      finally { setQuotaBusy(false) }
    }
    $('#quota-monitor-refresh')?.addEventListener('click', runQuotaRefresh)
    $('#quota-monitor-sample')?.addEventListener('click', runQuotaSample)
    const interval = $('#quota-monitor-refresh-interval')
    const scheduleAutoRefresh = () => { if (quotaMonitorAutoTimer) clearTimeout(quotaMonitorAutoTimer); const seconds = Math.max(10, Number(interval?.value ?? 30)); quotaMonitorAutoTimer = setTimeout(async () => { if (!document.hidden) await runQuotaRefresh(); scheduleAutoRefresh() }, seconds * 1000) }
    interval?.addEventListener('change', scheduleAutoRefresh)
    await runQuotaRefresh()
    scheduleAutoRefresh()
  }
}

async function readQuotaMonitor() {
  const [{ accounts, rows }, summary] = await Promise.all([
    readQuotaUsage(),
    requestJson('/api/upstreams/quota-summary', { redirectOnUnauthorized: true }),
  ])
  quotaMonitorSummary = summary
  quotaMonitorExcludedWallets = new Set((summary.excludedWalletKeys ?? []).map((wallet) => quotaWallet(wallet)).filter(Boolean))
  const sourceTotal = finiteChartValue(summary.totalRemainingCny)
  quotaMonitorTotalRemaining = Number.isFinite(sourceTotal) ? sourceTotal : null
  const remainingByWallet = new Map((summary.walletDistribution ?? []).map((row) => [String(row.wallet), finiteChartValue(row.remainingCny)]))
  const walletRateByWallet = new Map((summary.walletDistribution ?? []).map((row) => {
    const usd = Number(row.remainingUsd), cny = Number(row.remainingCny)
    return [String(row.wallet), Number.isFinite(usd) && usd !== 0 && Number.isFinite(cny) && cny / usd > 0 ? cny / usd : upstreamWalletCnyRate(row.wallet)]
  }))
  const usageById = new Map()
  renderQuotaGroupHistory(summary.groupHistory)
  for (const item of rows) {
    const id = Number(item.accountId); const current = usageById.get(id) ?? []
    current.push(item); usageById.set(id, current)
  }
  const stateById = new Map(rows.map((row) => [Number(row.accountId), row]))
  const wallets = new Map()
  for (const account of accounts) {
    const wallet = quotaWallet(account.walletKey ?? account.baseUrl)
    if (!wallet) continue
    if (quotaMonitorExcludedWallets.has(wallet)) continue
    const current = wallets.get(wallet) ?? { wallet, accounts: [], usagePoints: [] }
    current.accounts.push(account)
    for (const usage of usageById.get(Number(account.id)) ?? []) {
      for (const point of usage.usageBuckets ?? []) current.usagePoints.push(point)
    }
    wallets.set(wallet, current)
  }
  quotaMonitorRows = [...wallets.values()].map((walletRow, index) => {
    const representative = walletRow.accounts[0] ?? {}
    const group = quotaGroup({ ...representative, groupNames: walletRow.accounts.flatMap((account) => quotaGroupNames(account)) })
    const remaining = remainingByWallet.get(walletRow.wallet) ?? null
    const counts = new Map()
    for (const account of walletRow.accounts) {
      const available = quotaAccountAvailable(stateById.get(Number(account.id)))
      for (const key of quotaMemberships(account)) {
        const count = counts.get(key) ?? { total: 0, available: 0 }
        count.total++
        if (available) count.available++
        counts.set(key, count)
      }
    }
    const availableRemainingByGroup = Object.fromEntries(quotaGroups.map(key => {
      const count = counts.get(key)
      return [key, !count || remaining === null ? 0 : remaining * count.available / count.total]
    }))
    return { accountId: Number(representative.id) || index + 1, name: walletRow.wallet, wallet: walletRow.wallet, walletRate: walletRateByWallet.get(walletRow.wallet) ?? 1, usagePoints: walletRow.usagePoints, accountCount: walletRow.accounts.length, platform: representative.platform ?? '—', groups: [...new Set(walletRow.accounts.flatMap((account) => quotaGroupNames(account)))], group, availableRemainingByGroup, remaining, consumed24h: 0, consumption: { 'codex-mix': 0, 'no-degrade': 0, ultrafast: 0, claude: 0, 'claude-kiro': 0, grok: 0 } }
  })
  quotaReadAt = new Date()
  $('#quota-monitor-state').dataset.state = 'ready'
  refreshQuotaConsumption()
  renderQuotaCards()
  renderQuotaMonitor()
}

function creditLabel(status) {
  return ({ succeeded: '已充值', dry_run: '模拟充值', disabled: '充值未开启', pending: '充值待确认', failed: '充值失败' })[status] ?? status
}

function renderLottery(data) {
  $('#lottery-prize').textContent = number(data.prizeAmountUsd, 0)
  $('#lottery-remaining').textContent = number(data.remainingDraws)
  $('#lottery-eligible').textContent = number(data.eligibleUserCount)
  $('#lottery-next').textContent = time(data.nextGrantAt)
  $('#lottery-mode').textContent = data.automaticCredit?.enabled ? creditLabel(data.automaticCredit.mode) : '自动充值关闭'
  $('#draw-button').disabled = Number(data.remainingDraws) < 1 || Number(data.eligibleUserCount) < 1
  $('#draw-status').textContent = Number(data.remainingDraws) < 1 ? '今天的机会已用完' : `${data.eligibleUserCount} 名候选用户已就绪`
  $('#record-list').innerHTML = data.records?.length ? data.records.map((record) => `<li><time>${time(record.drawnAt)}</time><b>${escapeHtml(record.winnerDisplayName)}</b><span>$${number(record.prizeAmountUsd, 0)} · ${escapeHtml(creditLabel(record.creditStatus))}</span></li>`).join('') : '<li class="empty">暂无开奖记录</li>'
}

async function lotteryPage() {
  const refresh = $('#lottery-refresh')
  const button = $('#draw-button')
  const update = async (result = '') => {
    refresh.disabled = button.disabled = true
    try {
      renderLottery(await requestJson('/api/lottery', { refresh: true }))
      $('#lottery-mode').dataset.ready = 'true'
      globalThis.__a2bView?.finish()
    } catch (error) {
      globalThis.__a2bView?.finish('error')
      $('#lottery-mode').textContent = '待刷新'
      $('#lottery-mode').dataset.ready = 'false'
      $('#draw-status').textContent = `${result}状态读取失败：${error.message}，请刷新记录`
    } finally { refresh.disabled = false }
  }
  refresh.onclick = () => update()
  $('#draw-button').addEventListener('click', async () => {
    refresh.disabled = button.disabled = true
    $('#draw-status').textContent = '正在抽取活跃用户...'
    try {
      const data = await requestJson('/api/lottery/draw', { method: 'POST', body: '{}' })
      $('#winner-name').textContent = data.record.winnerDisplayName
      $('#winner-prize').textContent = number(data.record.prizeAmountUsd, 0)
      $('#winner-meta').textContent = `${data.record.eligibleCount} 人等概率 · ${creditLabel(data.record.creditStatus)}`
      $('#winner-dialog').showModal()
      await update('已抽奖，')
    } catch (error) {
      $('#draw-status').textContent = `抽奖结果待核对：${error.message}。请先刷新记录`
      refresh.disabled = false
    }
  })
  $('#winner-close').addEventListener('click', () => $('#winner-dialog').close())
  await update()
}

export function cny(value) {
  return `¥${balanceNumber(value, 2)}`
}

export function operatingDay() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

let cashPage = 1
let auditPage = 1
let procurementPage = 1
let procurementBudget = null

export function renderPager(prefix, pagination) {
  const page = Number(pagination?.page ?? 1)
  const totalPages = Number(pagination?.totalPages ?? 1)
  $(`#${prefix}-page`).textContent = `${page} / ${totalPages} · ${number(pagination?.total ?? 0)} 条`
  $(`#${prefix}-prev`).disabled = page <= 1
  $(`#${prefix}-next`).disabled = page >= totalPages
}

function signed(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric === 0) return '0'
  return numeric > 0 ? `+${numeric}` : String(numeric)
}

function renderCash(ledger) {
  $('#ops-period').textContent = ledger.period ?? '—'
  $('#ops-income').textContent = cny(ledger.summary.incomeCny)
  $('#ops-expense').textContent = cny(ledger.summary.expenseCny)
  $('#ops-profit').textContent = cny(ledger.summary.grossProfitCny)
  const rows = ledger.records ?? []
  $('#cash-body').innerHTML = rows.length ? rows.map((row) => `<tr>
    <td>${row.source === 'yaml' ? 'YAML（只读）' : row.source === 'alipay' ? '支付宝（只读）' : row.source === 'upstream-recharge' ? '上游充值（本地账本）' : '手工数据库'}</td>
    <td>${escapeHtml(row.occurred_on ?? row.period ?? '—')}</td>
    <td>${row.direction === 'income' ? '收入' : '支出'}</td>
    <td>${escapeHtml(row.category ?? row.kind ?? '—')}</td>
    <td>${cny(row.amount_cny ?? row.amountCny)}</td>
    <td>${escapeHtml(row.description ?? '')}</td>
    <td>${row.voided_at ? '已作废' : '有效'}</td>
    <td>${row.readOnly || row.voided_at ? '—' : `<button class="text-command cash-void" data-id="${escapeHtml(row.id)}" type="button">作废</button>`}</td>
  </tr>`).join('') : '<tr><td colspan="8" class="empty">暂无经营记录</td></tr>'
  renderPager('cash', ledger.pagination)

}

function renderAudits(audits) {
  $('#audit-body').innerHTML = audits.records?.length ? audits.records.map((row) => `<tr>
    <td>${time(row.created_at)}</td><td>${escapeHtml(row.action)}</td><td>${escapeHtml(row.status)}</td>
    <td>${escapeHtml(row.operator)}</td><td><code>${escapeHtml(JSON.stringify(row.input_summary))}</code></td>
    <td><code>${escapeHtml(JSON.stringify(row.result_summary))}</code></td>
  </tr>`).join('') : '<tr><td colspan="6" class="empty">暂无操作记录</td></tr>'
  renderPager('audit', audits.pagination)
}

const operationReads = { cash: 0, audit: 0 }
function operationsStatus(message, failed = false) {
  const state = $('#operations-state')
  state.dataset.state = failed ? 'error' : 'ready'
  state.textContent = message
}

async function readOperationPage(kind, page) {
  const generation = ++operationReads[kind]
  const cash = kind === 'cash'
  const route = cash ? 'ledger' : 'audits'
  const label = $(`#${kind}-page`)
  label.setAttribute('aria-busy', 'true')
  try {
    const data = await requestJson(`/api/operations/${route}?page=${page}`, { refresh: true })
    if (generation !== operationReads[kind]) return
    if (cash) { cashPage = data.pagination?.page ?? page; renderCash(data) }
    else { auditPage = data.pagination?.page ?? page; renderAudits(data) }
    label.dataset.ready = 'true'
    if (cash) globalThis.__a2bView?.finish()
    return data
  } catch (error) {
    if (cash && generation === operationReads[kind]) globalThis.__a2bView?.finish('error')
    if (generation !== operationReads[kind]) return
    label.dataset.ready = 'false'
    label.textContent = `${cash ? '收支' : '操作记录'}读取失败：${error.message}`
    throw error
  } finally {
    if (generation === operationReads[kind]) label.removeAttribute('aria-busy')
  }
}

async function loadOperations(message = '') {
  const [cash, audit] = await Promise.allSettled([readOperationPage('cash', cashPage), readOperationPage('audit', auditPage)])
  if (cash.status === 'rejected' || audit.status === 'rejected') {
    operationsStatus(message + '部分数据未更新，请刷新核对', true)
    return
  }
  operationsStatus(message + '已更新')
}

export function usdText(value, digits = 2) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? `$${decimal(digits).format(numeric)}` : '—'
}

async function operationsPage() {
  const form = $('#cash-form')
  const refresh = $('#operations-refresh')
  // The ledger and its audit records belong to the authenticated session only.
  try { localStorage.removeItem('api2business.operations.snapshot.v1') }
  catch (error) { console.warn('无法清理旧版收支缓存', error) }
  $('#cash-date').value = operatingDay()
  refresh.onclick = async () => {
    refresh.disabled = true
    try { await loadOperations() } finally { refresh.disabled = false }
  }
  for (const kind of ['cash', 'audit']) {
    for (const [button, delta] of [['prev', -1], ['next', 1]]) {
      $('#' + kind + '-' + button).onclick = async () => {
        if ($(`#${kind}-page`).hasAttribute('aria-busy')) return
        const page = (kind === 'cash' ? cashPage : auditPage) + delta
        try { await readOperationPage(kind, page) }
        catch (error) { operationsStatus(error.message, true) }
      }
    }
  }
  let writing = false
  async function saveCash(url, input, success, afterSave) {
    if (writing) return
    writing = true
    const submit = form.querySelector('button')
    refresh.disabled = submit.disabled = true
    operationsStatus('正在保存…')
    try {
      await requestJson(url, { method: 'POST', body: JSON.stringify(input) })
      afterSave?.()
      await loadOperations(success + ' · ')
    } catch (error) {
      operationsStatus(`请先核对收支记录：${error.message}`, true)
    } finally { writing = refresh.disabled = submit.disabled = false }
  }
  $('#cash-body').onclick = event => {
    const button = event.target.closest('.cash-void')
    if (!button || writing) return
    const reason = window.prompt('请输入作废原因')
    if (reason?.trim()) void saveCash(`/api/operations/cash/${encodeURIComponent(button.dataset.id)}/void`, { reason: reason.trim() }, '记录已作废')
  }
  const cashInput = () => ({
    occurredOn: $('#cash-date').value, direction: $('#cash-direction').value,
    category: $('#cash-category').value, amountCny: Number($('#cash-amount').value),
    description: $('#cash-description').value,
  })
  form.onsubmit = event => {
    event.preventDefault()
    const input = cashInput()
    void saveCash('/api/operations/cash', input, '记录已保存', () => {
      // A slow write must not erase the next record already being edited.
      if (JSON.stringify(input) === JSON.stringify(cashInput())) {
        form.reset()
        $('#cash-date').value = operatingDay()
      }
      cashPage = auditPage = 1
    })
  }
  $('#procurement-form').onsubmit = event => {
    event.preventDefault()
    void loadProcurement(1, Number($('#procurement-budget').value))
  }
  $('#procurement-prev').onclick = () => loadProcurement(procurementPage - 1)
  $('#procurement-next').onclick = () => loadProcurement(procurementPage + 1)
  await refresh.onclick()
}

function renderProcurement(result) {
  const rows = result.allocations ?? []
  $('#procurement-body').innerHTML = rows.length ? rows.map((row) => `<tr>
    <td>${escapeHtml(row.billingSite)}</td><td>${cny(row.amountCny)}</td><td>${cny(row.denominationCny)}</td>
  </tr>`).join('') : `<tr><td colspan="3" class="empty">未分配 ${cny(result.unallocatedCny)}</td></tr>`
  renderPager('procurement', result.pagination)
}

async function loadProcurement(page, budgetCny = procurementBudget) {
  const button = $('#procurement-form button')
  if (budgetCny == null || button.disabled) return
  button.disabled = true
  try {
    const result = await requestJson('/api/operations/procurement', {
      method: 'POST', body: JSON.stringify({ budgetCny, page }),
    }, 90000)
    procurementBudget = budgetCny
    procurementPage = page
    renderProcurement(result)
    await readOperationPage('audit', auditPage)
  } catch (error) { operationsStatus(error.message, true) }
  finally { button.disabled = false }
}

let upstreamValuationPolicy = { defaultCnyPerApiUsd: 1, walletCnyPerApiUsd: {} }

export function applyUpstreamValuationPolicy(value) {
  if (!value) return
  upstreamValuationPolicy = {
    defaultCnyPerApiUsd: Number(value.defaultCnyPerApiUsd) > 0 ? Number(value.defaultCnyPerApiUsd) : 1,
    walletCnyPerApiUsd: value.walletCnyPerApiUsd ?? {},
  }
}

export function normalizedUpstreamWallet(value) {
  return String(value ?? '').trim().split(/\s+/u)[0].replace(/\/v1\/?$/u, '').replace(/\/$/u, '')
}

function upstreamWalletCnyRate(baseUrl) {
  const wallet = normalizedUpstreamWallet(baseUrl)
  const configuredRate = Number(upstreamValuationPolicy.walletCnyPerApiUsd?.[wallet])
  const defaultRate = Number(upstreamValuationPolicy.defaultCnyPerApiUsd)
  return Number.isFinite(configuredRate) && configuredRate > 0 ? configuredRate : defaultRate
}

export function upstreamBalancePresentation(result) {
  if (!result) return { primary: '未查询', secondary: '—', known: false }
  if (result.ok !== true) return { primary: '查询失败', secondary: result.error ?? '—', known: false }
  const quota = result.quota ?? {}
  const remaining = Number(quota.remaining)
  if (quota.unit !== 'USD' || quota.remaining == null || !Number.isFinite(remaining)) {
    return { primary: '账号余额未知', secondary: '未取得账号级 USD 余额', known: false }
  }
  const rate = upstreamWalletCnyRate(result.walletKey ?? result.baseUrl)
  return {
    primary: cny(remaining * rate),
    secondary: `$${balanceNumber(remaining, 2)} · ${number(rate, 2)} 元/$${remaining < 0 ? ' · 欠费' : ''}`,
    known: true,
  }
}

export function upstreamStatus(row) {
  if (row.status === 'active' && row.schedulable) return { label: '可调度', className: 'is-available' }
  if (row.status === 'active') return { label: '已停调度', className: 'is-limited' }
  return { label: row.status || '异常', className: 'is-error' }
}

export function upstreamGroupMarkup(row) {
  const ids = Array.isArray(row.groupIds) ? row.groupIds : []
  const names = Array.isArray(row.groupNames) ? row.groupNames : []
  if (!ids.length && !names.length) return '<span>未分组</span>'
  const compactNames = (names.length ? names : ['分组']).map((name) => {
    const value = String(name)
    return value.length > 3 ? `${value.slice(0, 3)}…` : value
  })
  return `<span title="${escapeHtml(names.join('、') || '分组')} · ${escapeHtml(ids.map((id) => `#${id}`).join('、'))}">${escapeHtml(compactNames.join('、'))} · ${escapeHtml(ids.map((id) => `#${id}`).join('、'))}</span>`
}

export function upstreamOperationId(prefix) {
  return `${prefix}-${typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
}

export function upstreamUsageMarkup(result, manualRate = null) {
  const quota = result.quota ?? {}
  const usage = result.usage ?? {}
  const balance = upstreamBalancePresentation(result)
  const multiplier = upstreamMultiplierPresentation(result, manualRate)
  const warning = result.warning ? `<p>${escapeHtml(result.warning)}</p>` : ''
  const error = result.error ? `<p>${escapeHtml(result.error)}</p>` : ''
  const displayName = displayAccountName(result.accountName, result.baseUrl) || `账号 #${result.accountId}`
  return `<article class="upstream-usage-result" data-ok="${result.ok === true}">
    <header><div><b>${escapeHtml(displayName)}</b><small>#${escapeHtml(result.accountId)} · ${escapeHtml(result.provider ?? 'unknown')}</small></div><small>${number(result.durationMs)} ms</small></header>
    <dl><dt>账号余额</dt><dd><b>${escapeHtml(balance.primary)}</b><small>${escapeHtml(balance.secondary)}</small></dd><dt>探测成本</dt><dd><b>${escapeHtml(multiplier.primary)}</b><small>${escapeHtml(multiplier.secondary)}</small><small>${escapeHtml(multiplier.comparison)}</small></dd><dt>已用额度</dt><dd>${quota.used == null ? '—' : `${escapeHtml(number(quota.used, 2))} USD`}</dd><dt>Token</dt><dd>${usage.totalTokens == null ? '—' : compact(usage.totalTokens)}</dd><dt>请求</dt><dd>${usage.requestCount == null ? '—' : number(usage.requestCount)}</dd><dt>API 费用</dt><dd>${usage.actualCostUsd == null ? usage.costUsd == null ? '—' : usd(usage.costUsd) : usd(usage.actualCostUsd)}</dd><dt>查询时间</dt><dd>${time(result.queriedAt)}</dd></dl>${warning}${error}
  </article>`
}

export function upstreamMultiplierPresentation(result, manualRate = null) {
  const probe = result?.billingMultiplier ?? {}
  if (probe.value == null || !Number.isFinite(Number(probe.value)) || Number(probe.value) <= 0) {
    const retained = probe.syncStatus === 'retained-manual' ? ' · 已保留手工费率' : ''
    return { primary: '未知', secondary: `暂无可信正倍率证据${retained}`, comparison: probe.syncMessage ?? '—', mismatch: false }
  }
  const rawMultiplier = Number(probe.value)
  const walletRate = upstreamWalletCnyRate(result?.baseUrl)
  const detectedCost = rawMultiplier * walletRate
  const source = probe.source === 'sub2api-live' ? 'Sub2API 实时有效' : 'New API 最近消费'
  const safeManualRate = Number(manualRate)
  const hasManualRate = manualRate != null && Number.isFinite(safeManualRate) && safeManualRate > 0
  const difference = hasManualRate ? (detectedCost - safeManualRate) / safeManualRate : null
  const mismatch = difference !== null && Math.abs(difference) > 0.005
  const comparison = difference === null
    ? '未登记结构化手工费率'
    : mismatch
      ? `较手工 ${difference > 0 ? '+' : ''}${number(difference * 100, 1)}%`
      : '与手工一致'
  const syncLabels = {
    synchronized: '已按探测同步',
    'already-synchronized': '手工费率已一致',
    'retained-manual': '已保留手工费率',
    failed: '费率同步失败',
  }
  const syncLabel = syncLabels[probe.syncStatus]
  return {
    primary: `¥${number(detectedCost, 4)}/刀`,
    secondary: `${number(rawMultiplier, 4)}× × ${number(walletRate, 2)} 元/$ · ${source}`,
    comparison: syncLabel ? `${comparison} · ${syncLabel}` : comparison,
    mismatch,
  }
}

export async function waitUpstreamJob(workflowId, onStatus = () => {}, timeoutMs = 600000) {
  const deadline = Date.now() + timeoutMs
  let previousState = ''
  for (;;) {
    const status = await requestJson(`/api/upstreams/jobs/${encodeURIComponent(workflowId)}`, { redirectOnUnauthorized: false }, 20000)
    const state = String(status.state ?? 'unknown')
    if (state !== previousState) {
      previousState = state
      onStatus(status)
    }
    if (status.terminal) {
      if (status.state !== 'completed') throw new Error(status.error ?? `上游作业${status.state ?? '失败'}`)
      if (!status.result?.ok) throw new Error(status.result?.error ?? '上游作业未成功完成')
      return status.result
    }
    if (Date.now() >= deadline) throw new Error('上游作业等待超时，请到上游列表核对作业结果')
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

async function waitWorkflow(workflowId, timeoutMs = 600000, redirectOnUnauthorized = true) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await requestJson(`/api/admin/workflows/${encodeURIComponent(workflowId)}`, { redirectOnUnauthorized }, 20000)
    if (status.terminal) {
      if (status.state !== 'completed') throw new Error(status.error ?? `作业${status.state ?? '失败'}`)
      if (!status.result?.ok) throw new Error(status.result?.error ?? '作业未成功完成')
      return status.result
    }
    if (Date.now() >= deadline) throw new Error('作业等待超时，请使用 workflow status 查询结果')
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}


async function boot() {
  if (page === 'login') return await loginPage()
  await shell()
  if (page === 'upstream-scheduling-v2') {
    const v2 = await import('./upstream-scheduling-v2.js?v=probe-cache-ui-3')
    return await v2.upstreamSchedulingV2Page()
  }
  if (page === 'quota-monitor') return await quotaMonitorPage()
  if (page === 'ranking') return await rankingPage()
  if (page === 'lottery') return await lotteryPage()
  if (page === 'operations') return await operationsPage()
  if (page === 'oauth-cost' || page === 'account-import' || page === 'upstreams') {
    const pages = await import('./ledger-pages.js?v=signed-balance-v1')
    if (page === 'oauth-cost') return await pages.oauthCostPage()
    if (page === 'account-import') return await pages.accountImportPage()
    return await pages.upstreamsPage()
  }
}

boot().then(() => {
  document.body.dataset.boot = 'ready'
  if (page === 'account-import' || page === 'login') globalThis.__a2bView?.finish()
}).catch((error) => {
  globalThis.__a2bView?.finish('error')
  document.body.dataset.boot = 'failed'
  const target = $('.workspace') ?? $('main')
  if (target) target.insertAdjacentHTML('afterbegin', `<div class="fatal-state" role="alert">${escapeHtml(error instanceof Error ? error.message : String(error))} <a href="${escapeHtml(location.href)}">重新加载</a></div>`)
})
