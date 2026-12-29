import { bindReconciliation } from "./wallet-reconciliation.js"
import { quotaAssets } from './cards-quota-monitor.js'
import { boot, $, requestJson } from './app.js'
import { escapeHtml } from './format.js'
import { number, cny } from './display-values.js'
import { quotaAccountAvailable, quotaAvailabilityTotals } from './quota-availability.js'
import { renderHistoryChart, finiteChartValue } from './history-chart.js'
import { bindTableSortHeaders, sortTableRows, updateTableSortHeaders } from './table-sort.js'
import { upstreamWalletCnyRate, waitUpstreamJob } from './upstream-values.js'
import { quotaGroup as classifyQuota, quotaMemberships as classifyMemberships } from './quota-grouping.js'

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

function quotaRangeLabel(range) {
  return range === '1h' ? '最近 1 小时' : range === 'today' ? '今天（北京时间）' : '最近 24 小时'
}

function refreshQuotaConsumption() {
  for (const row of quotaMonitorRows) {
    row.ultraRequests = 0
    row.consumed24h = 0
    row.consumption = { 'codex-mix': 0, 'no-degrade': 0, ultrafast: 0, claude: 0, 'claude-kiro': 0, grok: 0 }
    for (const point of row.usageByRange[quotaMonitorRange]) {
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
  const state = $('#quota-monitor-state')
  if (state.dataset.state === 'ready') quotaAssets($, quotaMonitorTotalRemaining, `${quotaRangeLabel(quotaMonitorRange)} · 已过滤 ${number(quotaMonitorExcludedWallets.size)} 个自有钱包 · 读取 ${number(quotaMonitorRows.length)} 个上游钱包 · 共 ${totalPages} 页 · ${quotaReadAt.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`)
  const consumptionLabel = $('#quota-monitor-consumption-label'); if (consumptionLabel) consumptionLabel.textContent = `${quotaRangeLabel(quotaMonitorRange)}消耗`
  const pageLabel = $('#quota-monitor-page'); if (pageLabel) pageLabel.textContent = `${quotaMonitorPageNumber} / ${totalPages} · ${number(sorted.length)} 条`
  $('#quota-monitor-prev')?.toggleAttribute('disabled', quotaMonitorPageNumber <= 1); $('#quota-monitor-next')?.toggleAttribute('disabled', quotaMonitorPageNumber >= totalPages)
  updateTableSortHeaders(document, quotaMonitorSort)
  document.querySelectorAll('[data-quota-filter]').forEach(button => {
    const active = button.getAttribute('data-quota-filter') === quotaMonitorFilter
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-pressed', String(active))
  })
}

async function readQuotaUsage() {
  // The unfiltered view returns a compact directory and all groups in one snapshot.
  const data = await requestJson('/api/upstreams/quota-monitor-usage?view=dashboard', {}, 45000)
  if (!Number.isFinite(data.asOf) || !Array.isArray(data.accounts) || !Array.isArray(data.rows)
    || !data.rows.every(row => ['24h','today','1h'].every(key => Array.isArray(row.usageByRange?.[key])))) {
    throw new Error('额度数据不完整，请刷新后重试')
  }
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
  bindReconciliation(requestJson)
  const filterBar = $('#quota-monitor-filters')
  if (filterBar && filterBar.dataset.bound !== '1') {
    filterBar.dataset.bound = '1'
    filterBar.addEventListener('click', (event) => {
      const button = event.target.closest('[data-quota-filter]')
      if (!button) return
      quotaMonitorFilter = button.getAttribute('data-quota-filter') ?? 'all'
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
  const [{ accounts, rows, asOf }, summary] = await Promise.all([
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
  renderQuotaGroupHistory(summary.groupHistory)
  const stateById = new Map(rows.map((row) => [Number(row.accountId), row]))
  const wallets = new Map()
  for (const account of accounts) {
    const wallet = quotaWallet(account.walletKey ?? account.baseUrl)
    if (!wallet) continue
    if (quotaMonitorExcludedWallets.has(wallet)) continue
    const current = wallets.get(wallet) ?? { wallet, accounts: [], usageByRange: { '1h':[], '24h':[], today:[] } }
    current.accounts.push(account)
    const usage = stateById.get(Number(account.id))?.usageByRange
    if (usage) for (const range of ['1h','24h','today']) current.usageByRange[range].push(...usage[range])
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
    return { accountId: Number(representative.id) || index + 1, name: walletRow.wallet, wallet: walletRow.wallet, walletRate: walletRateByWallet.get(walletRow.wallet) ?? 1, usageByRange: walletRow.usageByRange, accountCount: walletRow.accounts.length, platform: representative.platform ?? '—', groups: [...new Set(walletRow.accounts.flatMap((account) => quotaGroupNames(account)))], group, availableRemainingByGroup, remaining, consumed24h: 0, consumption: { 'codex-mix': 0, 'no-degrade': 0, ultrafast: 0, claude: 0, 'claude-kiro': 0, grok: 0 } }
  })
  quotaReadAt = new Date(asOf)
  $('#quota-monitor-state').dataset.state = 'ready'
  refreshQuotaConsumption()
  renderQuotaCards()
  renderQuotaMonitor()
}

boot(quotaMonitorPage)
