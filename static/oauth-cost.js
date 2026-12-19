import { runtimeCards } from './cards-oauth-cost.js'
import { boot, $, requestJson, refreshIntervals } from './app.js'
import { time, escapeHtml } from './format.js'
import { number, usd, compact, cny, usdText } from './display-values.js'
import { renderPager } from './pager.js'
import { renderHistoryChart } from './history-chart.js'

let oauthPage = 1
let oauthArchivedPage = 1
let oauthProfile = 'codex'
let oauthRuntimeSnapshot = null
let oauthCurrentRemainingExpected = null
let oauthRefreshTimer = null
let oauthRefreshCountdownTimer = null
let oauthRefreshDueAt = null
let oauthCutoffCountdownTimer = null
let oauthCutoffDueAt = null
let oauthCutoffRunning = false
let oauthRequest = 0
let runtimeRequest = 0

const oauthRefreshIntervalStorageKey = 'api2business.operations.oauth-refresh-interval.v2'

function renderOauthForecast() {
  const speed = oauthRuntimeSnapshot?.apiAmountUsdPerHour == null ? null : Number(oauthRuntimeSnapshot.apiAmountUsdPerHour)
  const remaining = oauthCurrentRemainingExpected == null ? null : Number(oauthCurrentRemainingExpected)
  $('#oauth-runtime-speed').textContent = speed !== null && Number.isFinite(speed) && speed > 0 ? `${usdText(speed, 2)}/小时` : '暂不可计算'
  $('#oauth-runtime-remaining').textContent = remaining !== null && Number.isFinite(remaining) ? usdText(remaining, 2) : '暂不可计算'
  const hours = remaining !== null && Number.isFinite(remaining) && remaining <= 0
    ? 0
    : speed !== null && Number.isFinite(speed) && speed > 0 && remaining !== null && Number.isFinite(remaining)
      ? remaining / speed
      : null
  $('#oauth-runtime-hours').textContent = hours !== null ? (hours >= 24 ? `${number(hours / 24, 1)} 天` : `${number(hours, 1)} 小时`) : '暂不可估算'
  const exhaustionAt = hours === null ? null : new Date(Date.now() + hours * 60 * 60 * 1000)
  $('#oauth-runtime-exhaustion').textContent = exhaustionAt === null ? '暂不可估算' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(exhaustionAt)
}

function renderOauthRuntimeSummary(summary, initialParallelRead) {
  oauthRuntimeSnapshot = summary
  const points = runtimeCards($, summary, initialParallelRead)
  renderHistoryChart($('#oauth-runtime-consumption-chart'), points, {
    series: [
      { key: 'sampleApiAmountUsdPerHour', className: 'chart-sample-speed', label: '当前采样' },
      { key: 'rollingApiAmountUsdPerHour', className: 'chart-rolling-speed', label: '一小时滚动' },
    ],
    valueFormatter: (value) => usdText(value, value < 10 ? 2 : 1), unit: 'API 美元 / 小时', ariaLabel: 'OAuth API 产出速度',
  })
  renderHistoryChart($('#oauth-runtime-remaining-chart'), points, {
    series: [{ key: 'remainingExpectedApiAmountUsd', className: 'chart-schedulable', label: '实时剩余预期' }],
    valueFormatter: (value) => usdText(value, 1), unit: 'API 美元', ariaLabel: 'OAuth 实时剩余预期',
  })
  renderOauthForecast()
}

function renderOauthCost(data) {
  const profileLabel = data.profile === 'grok' ? 'Grok' : 'Codex'
  const pool = data.pool ?? { total: data.total ?? {}, groups: data.groups ?? [] }
  const total = pool.total ?? {}
  oauthCurrentRemainingExpected = total.remainingExpectedApiAmountUsd ?? total.remainingIdealApiAmountUsd ?? null
  renderOauthForecast()
  const health = data.health ?? {}
  const statusCount = (value) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  }
  const statusCounts = (source) => ({
    normal: statusCount(source.normalCount),
    rateLimited: statusCount(source.rateLimitedCount),
    error: statusCount(source.errorCount),
  })
  const statusDonutMarkup = (source, extraClass = '') => {
    const counts = statusCounts(source)
    const statusTotal = counts.normal + counts.rateLimited + counts.error
    if (statusTotal === 0) return `<div class="oauth-status-donut ${extraClass} is-empty" role="img" aria-label="状态未探测"></div>`
    const normalEnd = (counts.normal / statusTotal * 100).toFixed(2)
    const rateEnd = ((counts.normal + counts.rateLimited) / statusTotal * 100).toFixed(2)
    return `<div class="oauth-status-donut ${extraClass}" style="--oauth-normal-end:${normalEnd}%;--oauth-rate-end:${rateEnd}%" role="img" aria-label="正常 ${counts.normal}，限流 ${counts.rateLimited}，错误 ${counts.error}"></div>`
  }
  const expectedAmount = (row) => row.expectedApiAmountUsd ?? row.idealApiAmountUsd
  const configuredExpectedAmount = (row) => row.configuredExpectedApiAmountUsd ?? expectedAmount(row)
  const expectedRemaining = (row) => row.remainingExpectedApiAmountUsd ?? row.remainingIdealApiAmountUsd
  const expectedUnitCost = (row) => row.expectedCnyPerApiUsd ?? row.idealCnyPerApiUsd
  const configuredExpectedUnitCost = (row) => row.configuredExpectedCnyPerApiUsd
  const outputProgress = (row) => {
    const actual = Number(row.apiAmountUsd)
    const expected = Number(expectedAmount(row))
    const configuredExpected = Number(configuredExpectedAmount(row))
    if (!Number.isFinite(actual) || !Number.isFinite(expected) || !Number.isFinite(configuredExpected) || configuredExpected <= 0) {
      return { percent: '—', width: '0', invalidStart: '100', className: 'is-empty', value: null }
    }
    const ratio = actual / configuredExpected
    const invalidStart = Math.min(100, Math.max(0, expected / configuredExpected * 100))
    const invalidated = invalidStart < 99.995
    return {
      percent: `${number(ratio * 100, 1)}%`,
      width: Math.min(100, Math.max(0, ratio * 100)).toFixed(2),
      invalidStart: invalidStart.toFixed(2),
      className: `${ratio > 1 ? 'is-over' : ''}${invalidated ? ' has-invalidated' : ''}`.trim(),
      value: Math.min(100, Math.max(0, ratio * 100)),
    }
  }
  const totalOutputProgress = outputProgress(total)
  $('#oauth-cost-accounts').textContent = number(total.accountCount)
  $('#oauth-cost-active').textContent = `${number(total.usageAccountCount)} 个已有产出`
  $('#oauth-cost-net').textContent = cny(total.netAcquisitionCostCny)
  $('#oauth-cost-gross').textContent = `毛成本 ${cny(total.grossAcquisitionCostCny)} · 退款 ${cny(total.procurementRefundCny)}`
  $('#oauth-cost-output').innerHTML = usd(total.apiAmountUsd, 2)
  const outputProgressBar = $('#oauth-cost-output-progress')
  outputProgressBar.className = `oauth-output-progress oauth-output-total-progress ${totalOutputProgress.className}`
  outputProgressBar.querySelector('span').style.width = `${totalOutputProgress.width}%`
  outputProgressBar.style.setProperty('--invalid-start', `${totalOutputProgress.invalidStart}%`)
  outputProgressBar.setAttribute('aria-valuetext', totalOutputProgress.value === null ? '缺少预期产出配置' : `已产出占预期产出 ${totalOutputProgress.percent}`)
  if (totalOutputProgress.value === null) outputProgressBar.removeAttribute('aria-valuenow')
  else outputProgressBar.setAttribute('aria-valuenow', totalOutputProgress.value.toFixed(1))
  const totalExpectedAmount = expectedAmount(total)
  const totalConfiguredExpectedAmount = configuredExpectedAmount(total)
  const totalExpectedRemaining = expectedRemaining(total)
  $('#oauth-cost-output-progress-label').textContent = totalExpectedAmount == null
    ? '已产出 / 预期 —'
    : `当前产出 ${usdText(total.apiAmountUsd, 2)} / 实时预期 ${usdText(totalExpectedAmount, 2)} / 初始预期 ${usdText(totalConfiguredExpectedAmount, 2)}（100%）· 当前 / 初始 ${totalOutputProgress.percent}`
  $('#oauth-cost-requests').textContent = `${number(total.requestCount)} 次请求 · ${compact(total.tokenCount)} Token`
  $('#oauth-cost-unit').textContent = total.cnyPerApiUsd == null ? '—' : `¥${number(total.cnyPerApiUsd, 5)}`
  const totalExpectedUnitCost = expectedUnitCost(total)
  $('#oauth-cost-ideal-unit').textContent = totalExpectedUnitCost == null ? '—' : `¥${number(totalExpectedUnitCost, 5)}`
  $('#oauth-cost-ideal-output').textContent = `已产出 API 额度 ${usdText(total.apiAmountUsd, 2)}`
  $('#oauth-cost-ideal-remaining').textContent = totalExpectedRemaining == null
    ? '预计还能产出 —（缺少预期配置）'
    : `预计还能产出 ${usdText(totalExpectedRemaining, 2)}`
  $('#oauth-cost-health').textContent = `${number(health.normalCount)} 正常`
  $('#oauth-cost-health-detail').textContent = `限流 ${number(health.rateLimitedCount)} · 错误 ${number(health.errorCount)} · 未探测`
  $('#oauth-cost-health-chart').innerHTML = statusDonutMarkup(health, 'oauth-status-donut-large')
  const exclusions = data.exclusions ?? {}
  const excludedIds = Array.isArray(exclusions.accountIds) ? exclusions.accountIds : []
  const exclusionLabel = excludedIds.length ? ` · 已排除账号 #${excludedIds.join(', #')}` : ''
  const currentWarningLabels = []
  if (number(total.missingCostAccountCount) > 0) currentWarningLabels.push(`缺少采购成本 ${number(total.missingCostAccountCount)} 个`)
  const missingExpectedPlanTypes = total.missingExpectedPlanTypes ?? total.missingIdealPlanTypes
  if (Array.isArray(missingExpectedPlanTypes) && missingExpectedPlanTypes.length > 0) {
    currentWarningLabels.push(`缺少预期产出配置：${missingExpectedPlanTypes.join(', ')}`)
  }
  const warningLabel = currentWarningLabels.length ? ` · ${currentWarningLabels.join('；')}` : ''
  const calibrationLabel = data.expectedCalibration === 'current-api-output-per-used-free-account'
    ? ' · Free 初始预期按当前产出/有产出账号动态估算'
    : ''
  $('#oauth-cost-state').textContent = `${profileLabel} 当前号池核算 · 全历史用量${calibrationLabel}${exclusionLabel}${warningLabel} · ${data.complete ? '数据完整' : '有数据缺口'} · ${number(data.databaseQueries)} 次数据库查询`
  const labels = { k12: 'K12', plus: 'Plus', free: 'Free', team: 'Team' }
  const archived = data.archived ?? { groups: [] }
  const statusDistributionCell = (row) => {
    if (row.scope === 'archived') return '<td class="oauth-status-distribution"><span class="oauth-status-unavailable">—</span></td>'
    const counts = statusCounts(row)
    const total = counts.normal + counts.rateLimited + counts.error
    if (total === 0) return '<td class="oauth-status-distribution"><span class="oauth-status-unavailable">—</span></td>'
    return `<td class="oauth-status-distribution">
      <div class="oauth-status-visual" role="group" aria-label="账号状态分布">${statusDonutMarkup(row)}<div class="oauth-status-legend"><span class="oauth-status-normal">正常 ${counts.normal}</span><span class="oauth-status-rate-limited">限流 ${counts.rateLimited}</span><span class="oauth-status-error">错误 ${counts.error}</span></div></div>
    </td>`
  }
  const outputCell = (row) => {
    const progress = outputProgress(row)
    const rowExpectedAmount = expectedAmount(row)
    const rowConfiguredExpectedAmount = configuredExpectedAmount(row)
    const configuredExpectedLabel = `正常号按 ${usd(row.expectedApiUsdPerAccount ?? row.idealApiUsdPerAccount, 2)} / 号`
    const expectedLabel = rowExpectedAmount == null
      ? '预期产出缺少类型配置'
      : row.expectedOutputBasis === 'status-adjusted'
        ? `${configuredExpectedLabel}，限流/错误按当前产出`
        : `预期 ${usd(row.expectedApiUsdPerAccount ?? row.idealApiUsdPerAccount, 2)} / 号`
    const progressAttributes = progress.value === null
      ? 'aria-valuetext="缺少预期产出配置"'
      : `aria-valuenow="${progress.value.toFixed(1)}"`
    return `<td class="oauth-output-cell">
      <div class="oauth-output-values"><span class="oauth-output-actual">${usd(row.apiAmountUsd, 2)}</span><span class="oauth-output-separator">/</span><span class="oauth-output-ideal">${usd(rowExpectedAmount, 2)}</span><span class="oauth-output-separator">/</span><span class="oauth-output-initial">${usd(rowConfiguredExpectedAmount, 2)}</span><b class="oauth-output-percent ${progress.className}">(初始 ${progress.percent})</b></div>
      <div class="oauth-output-progress ${progress.className}" style="--invalid-start:${progress.invalidStart}%" role="progressbar" aria-label="当前产出占初始预期产出" aria-valuemin="0" aria-valuemax="100" ${progressAttributes}><span style="width:${progress.width}%"></span></div>
      <small class="cost-breakdown">当前产出 / 实时预期 / 初始预期（100%）</small>
      <small class="cost-breakdown">${expectedLabel}</small>
    </td>`
  }
  const renderRow = (row, scopeLabel) => {
    return `<tr>
      <td><b>${scopeLabel}</b></td><td><b>${escapeHtml(labels[row.planType] ?? row.planType)}</b></td><td>${number(row.accountCount)}</td>
      <td>${number(row.usageAccountCount)}</td>${statusDistributionCell(row)}
      <td>${cny(row.netAcquisitionCostCny)}<small class="cost-breakdown">毛 ${cny(row.grossAcquisitionCostCny)} · 退款 ${cny(row.procurementRefundCny)}</small></td>
      <td>${row.averageUnitCostCny == null ? '—' : cny(row.averageUnitCostCny)}<small class="cost-breakdown">净采购成本 / 号</small></td>
      ${outputCell(row)}
      <td class="oauth-cost-calculation"><div><b>${row.cnyPerApiUsd == null ? '—' : `¥${number(row.cnyPerApiUsd, 5)}`}</b><span>/</span><b>${expectedUnitCost(row) == null ? '—' : `¥${number(expectedUnitCost(row), 5)}`}</b><span>/</span><b>${configuredExpectedUnitCost(row) == null ? '—' : `¥${number(configuredExpectedUnitCost(row), 5)}`}</b></div><small class="cost-breakdown">实时成本 / 实时预期成本 / 初始预期成本</small></td>
      <td>${number(row.requestCount)}</td><td>${number(row.tokenCount)}</td>
    </tr>`
  }
  const renderRows = (rows, target, emptyText, scopeLabel) => {
    const rowMarkup = rows.map((row) => renderRow(row, scopeLabel)).join('')
    $(target).innerHTML = rows.length ? rowMarkup : `<tr><td colspan="11" class="empty">${emptyText}</td></tr>`
  }
  renderRows(pool.groups ?? [], '#oauth-cost-body', '当前号池没有 OAuth 账号或采购记录', '当前号池')
  const archivedTotal = archived.total ?? {}
  const archivedWarningLabels = []
  if (number(archivedTotal.missingCostAccountCount) > 0) archivedWarningLabels.push(`缺少采购成本 ${number(archivedTotal.missingCostAccountCount)} 个`)
  const archivedMissingExpectedPlanTypes = archivedTotal.missingExpectedPlanTypes ?? archivedTotal.missingIdealPlanTypes
  if (Array.isArray(archivedMissingExpectedPlanTypes) && archivedMissingExpectedPlanTypes.length > 0) {
    archivedWarningLabels.push(`缺少预期产出配置：${archivedMissingExpectedPlanTypes.join(', ')}`)
  }
  const archivedWarningLabel = archivedWarningLabels.length ? ` · ${archivedWarningLabels.join('；')}` : ''
  const archivedExpectedUnitCost = expectedUnitCost(archivedTotal)
  $('#oauth-archived-state').textContent = `已归档账号全历史用量 · ${number(archivedTotal.accountCount)} 个账号 · 净成本 ${cny(archivedTotal.netAcquisitionCostCny)} · 预期成本 ${archivedExpectedUnitCost == null ? '—' : `¥${number(archivedExpectedUnitCost, 5)}`}${archivedWarningLabel}`
  renderRows(archived.groups ?? [], '#oauth-archived-body', '当前没有已归档 OAuth 采购记录', '已归档')
  renderPager('oauth', data.pagination)
  renderPager('oauth-archived', archived.pagination)
}

function clearOauthRefreshTimer() {
  if (oauthRefreshTimer !== null) clearTimeout(oauthRefreshTimer)
  if (oauthRefreshCountdownTimer !== null) clearInterval(oauthRefreshCountdownTimer)
  oauthRefreshTimer = null
  oauthRefreshCountdownTimer = null
  oauthRefreshDueAt = null
  renderOauthRefreshCountdown()
}

function renderOauthRefreshCountdown() {
  const target = $('#oauth-cost-refresh-countdown')
  if (!target) return
  const interval = Number($('#oauth-cost-refresh-interval')?.value)
  if (!refreshIntervals.has(interval) || interval <= 0) {
    target.textContent = '自动刷新已关闭'
    return
  }
  if (oauthRefreshDueAt === null) {
    target.textContent = '下次刷新 --:--'
    return
  }
  const remainingSeconds = Math.max(0, Math.ceil((oauthRefreshDueAt - Date.now()) / 1000))
  const minutes = Math.floor(remainingSeconds / 60)
  const seconds = remainingSeconds % 60
  target.textContent = remainingSeconds > 0
    ? `下次刷新 ${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : '自动刷新中…'
}

function readOauthRefreshInterval() {
  try {
    const value = Number(localStorage.getItem(oauthRefreshIntervalStorageKey))
    return refreshIntervals.has(value) ? value : null
  } catch {
    return null
  }
}

function writeOauthRefreshInterval(value) {
  try {
    localStorage.setItem(oauthRefreshIntervalStorageKey, String(value))
  } catch {
    // 隐私模式可能禁用存储，当前页面仍按选择继续刷新。
  }
}

function scheduleOauthCostRefresh() {
  clearOauthRefreshTimer()
  const interval = Number($('#oauth-cost-refresh-interval')?.value)
  if (!refreshIntervals.has(interval) || interval <= 0) return
  oauthRefreshDueAt = Date.now() + interval * 1000
  renderOauthRefreshCountdown()
  oauthRefreshCountdownTimer = setInterval(renderOauthRefreshCountdown, 1000)
  oauthRefreshTimer = setTimeout(async () => {
    oauthRefreshDueAt = null
    renderOauthRefreshCountdown()
    if (!document.hidden) await loadOauthCost({ automatic: true, refresh: true })
    else scheduleOauthCostRefresh()
  }, interval * 1000)
}

async function loadRuntime(profile, switching = false) {
  const request = ++runtimeRequest
  const mark = switching || request === 1 ? globalThis.__a2bView?.switchView?.(
    switching ? 'poolRuntime' : 'oauthRuntime', () => request === runtimeRequest && profile === oauthProfile) : null
  const label = $('#oauth-runtime-state')
  label.dataset.state = 'loading'
  try {
    const data = await requestJson(`/api/oauth/runtime-summary?profile=${profile}`, {}, 60000)
    if (request !== runtimeRequest) return
    // The first runtime read may finish after the cost table has painted.
    // Later profiles and refreshes must not create an initial paint sample.
    renderOauthRuntimeSummary(data, request === 1)
    label.dataset.state = 'ready'
    mark?.(data)
  } catch (error) {
    if (request !== runtimeRequest) return
    mark?.(null)
    label.dataset.state = 'error'
    label.textContent = '采样读取失败：' + error.message
  }
}

async function loadOauthCost({ automatic = false, refresh = false, page = oauthPage, archivedPage = oauthArchivedPage, paging = false, switching = false } = {}) {
  const request = ++oauthRequest
  const profile = oauthProfile
  const button = $('#oauth-cost-refresh')
  const state = $('#oauth-cost-state')
  clearOauthRefreshTimer()
  button.disabled = true
  button.classList.add('is-loading')
  button.setAttribute('aria-busy', 'true')
  state.dataset.state = 'loading'
  state.textContent = automatic ? '正在自动刷新…' : '正在读取号池成本…'
  const mark = switching ? globalThis.__a2bView?.switchView?.(
    'poolSwitch', () => request === oauthRequest && profile === oauthProfile) : null
  if (!paging) void loadRuntime(profile, switching)
  try {
    const data = await requestJson(`/api/operations/oauth-cost?profile=${profile}&page=${page}&archivedPage=${archivedPage}`, { refresh }, 60000)
    if (request !== oauthRequest) return
    renderOauthCost(data)
    oauthPage = Number(data.pagination?.page ?? page)
    oauthArchivedPage = Number(data.archived?.pagination?.page ?? archivedPage)
    state.dataset.state = 'ready'
    delete document.body.dataset.oauthPending
    mark?.(data)
    globalThis.__a2bView?.finish()
  } catch (error) {
    if (request !== oauthRequest) return
    mark?.(null)
    globalThis.__a2bView?.finish('error')
    state.dataset.state = 'error'
    state.textContent = `核算失败：${error.message}，请刷新重试`
  } finally {
    if (request === oauthRequest) {
      button.disabled = false
      button.classList.remove('is-loading')
      button.removeAttribute('aria-busy')
      scheduleOauthCostRefresh()
    }
  }
}

function renderOauthApiKeyCutoffCountdown() {
  const state = $('#oauth-api-key-cutoff-state')
  if (!state) return
  if (oauthCutoffDueAt === null) {
    state.textContent = '默认 2 分钟，完成后自动恢复'
    return
  }
  const seconds = Math.max(0, Math.ceil((oauthCutoffDueAt - Date.now()) / 1000))
  if (seconds === 0) {
    state.textContent = '正在恢复 API Key 调度…'
    return
  }
  const minutes = Math.floor(seconds / 60)
  state.textContent = `API Key 已切断，${minutes}分${String(seconds % 60).padStart(2, '0')}秒后自动恢复`
}

let oauthCutoffLogs = []
let oauthCutoffHistoryLoading = false
let oauthCutoffHistoryTimer = null
function readOauthCutoffLogs() { return oauthCutoffLogs }
function saveOauthCutoffLogs(rows) { oauthCutoffLogs = rows.slice(-100) }
function cutoffTriggerLabel(row) {
  const source = row.trigger === 'bugteam-import' ? 'BugTeam 导入' : row.trigger === 'account-import' ? '账号导入' : row.trigger === 'external-error' ? '外部断流' : '手动'
  if (row.action === 'restore') return `${source} · ${row.restoreReason ?? '自动恢复'}`
  return `${source} · 计划 ${number(row.durationSeconds)} 秒`
}
async function loadOauthCutoffHistory() {
  if (oauthCutoffHistoryLoading) return
  oauthCutoffHistoryLoading = true
  try {
    const data = await requestJson('/api/oauth/api-key-cutoff/history', { refresh: true })
    if (!Array.isArray(data?.events)) throw new Error('响应缺少调度记录列表')
    const lines = data.invalidLines?.map(item => item.line).join('、')
    const warning = data.partial
      ? `有 ${data.invalidCount} 条记录无法解析${lines ? '（行号 ' + lines + (data.invalidCount > data.invalidLines.length ? ' 等' : '') + '）' : ''}，仅展示有效记录`
      : ''
    const rows = data.events.filter((row) => row.trigger !== 'external-error').map((row) => ({
      ...row,
      trigger: cutoffTriggerLabel(row),
      resultLabel: row.action === 'restore' ? `成功 · 恢复 ${number(row.afterCount)} 个` : '成功',
    }))
    if (data.partial && !data.events.length) throw new Error('未读到有效记录。' + warning)
    oauthCutoffLogs = rows
    renderOauthCutoffLogs()
    $('#oauth-log-state').textContent = warning
  } catch (error) {
    $('#oauth-log-state').textContent = '记录读取失败，' + error.message + (oauthCutoffLogs.length ? '。仍显示上次结果' : '')
  } finally {
    oauthCutoffHistoryLoading = false
  }
}

async function runExternalCutoff() {
  const accountId = Number($('#external-cutoff-account')?.value)
  const state = $('#external-cutoff-state')
  const button = $('#external-cutoff-run')
  if (!Number.isSafeInteger(accountId) || accountId < 1) { if (state) state.textContent = '请输入有效账号 ID'; return }
  const mode = $('#external-cutoff-live')?.checked ? 'live' : 'dryrun'
  button.disabled = true; button.classList.add('is-loading')
  try {
    const result = await requestJson('/api/admin/external-cutoff', { method: 'POST', body: JSON.stringify({ accountId, mode, statusCode: 502, phase: 'upstream', text: 'stream_read_error upstream stream disconnected' }) })
    if (state) state.textContent = result.matched ? `${mode} 已提交，等待 1 分钟恢复` : '未命中外部断流规则'
    await loadOauthCutoffHistory()
  } catch (error) { if (state) state.textContent = error instanceof Error ? error.message : String(error) }
  finally { button.disabled = false; button.classList.remove('is-loading') }
}
let cutoffHistoryVisible = false
function startOauthCutoffHistoryRefresh() {
  const history = $('.oauth-cutoff-log-section')
  new IntersectionObserver(([entry]) => {
    cutoffHistoryVisible = entry.isIntersecting
    if (cutoffHistoryVisible && !document.hidden) void loadOauthCutoffHistory()
  }, { rootMargin: '250px' }).observe(history)
  if (oauthCutoffHistoryTimer !== null) clearInterval(oauthCutoffHistoryTimer)
  oauthCutoffHistoryTimer = setInterval(() => {
    if (!document.hidden && cutoffHistoryVisible) void loadOauthCutoffHistory()
  }, 5000)
}
function renderOauthCutoffLogs() {
  const body = $('#oauth-cutoff-log-body'); if (!body) return
  const rows = readOauthCutoffLogs().slice().reverse()
  body.innerHTML = rows.length ? rows.map((row) => `<tr data-result="${escapeHtml(row.result ?? 'pending')}"><td>${escapeHtml(time(row.occurredAt))}</td><td>${row.action === 'restore' ? '恢复' : '切断'}</td><td>${number(row.beforeCount)}</td><td>${number(row.afterCount)}</td><td>${escapeHtml(row.trigger ?? '—')}</td><td>${escapeHtml(row.resultLabel ?? '进行中')}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">暂无 API Key 调度记录</td></tr>'
  body.dataset.loaded = 'true'
}

async function cutoffOauthApiKeys() {
  if (oauthCutoffRunning) return
  const button = $('#oauth-api-key-cutoff')
  const buttonLabel = button.querySelector('span:last-child')
  const durationSeconds = Number($('#oauth-api-key-cutoff-duration').value)
  if (!Number.isInteger(durationSeconds) || durationSeconds < 30 || durationSeconds > 3600) {
    $('#oauth-api-key-cutoff-state').textContent = '时长必须为 30–3600 秒'
    return
  }
  oauthCutoffRunning = true
  button.disabled = true
  button.classList.add('is-loading')
  try {
    const submitted = await requestJson('/api/oauth/api-key-cutoff', { method: 'POST', body: JSON.stringify({ durationSeconds }) })
    const cutoffLog = {
      id: `${submitted.workflowId}:cutoff`, workflowId: submitted.workflowId,
      occurredAt: submitted.startedAt, action: 'cutoff',
      beforeCount: Number($('#oauth-api-key-schedulable')?.dataset.value ?? 0), afterCount: 0,
      trigger: `手动 · 计划 ${number(durationSeconds)} 秒`, result: 'pending', resultLabel: '切断已提交',
    }
    const logs = readOauthCutoffLogs(); logs.push(cutoffLog); saveOauthCutoffLogs(logs); renderOauthCutoffLogs()
    const apiKeyCount = $('#oauth-api-key-schedulable'); if (apiKeyCount) { apiKeyCount.textContent = '0'; apiKeyCount.dataset.value = '0' }
    oauthCutoffDueAt = Date.parse(submitted.startedAt) + durationSeconds * 1000
    $('#oauth-api-key-restore').disabled = false
    renderOauthApiKeyCutoffCountdown()
    button.classList.remove('is-loading')
    if (buttonLabel) buttonLabel.textContent = 'API Key 已切断'
    void loadOauthCost({ refresh: true }).catch(() => null)
    if (oauthCutoffCountdownTimer !== null) clearInterval(oauthCutoffCountdownTimer)
    oauthCutoffCountdownTimer = setInterval(renderOauthApiKeyCutoffCountdown, 1000)
    for (;;) {
      const status = await requestJson(`/api/oauth/api-key-cutoff/${encodeURIComponent(submitted.workflowId)}`)
      if (status.terminal) {
        if (status.state !== 'completed') throw new Error(status.error ?? `切断作业${status.state ?? '失败'}`)
        if (status.result?.ok === false) throw new Error(status.result.error ?? 'API Key 恢复失败')
        $('#oauth-api-key-cutoff-state').textContent = `已恢复 API Key 调度 · 恢复 ${status.result?.restoredCount ?? 0} 个`
        oauthCutoffDueAt = null
        clearInterval(oauthCutoffCountdownTimer)
        oauthCutoffCountdownTimer = null
        await loadOauthCost({ refresh: true })
        await loadOauthCutoffHistory()
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  } catch (error) {
    $('#oauth-api-key-cutoff-state').textContent = error instanceof Error ? error.message : String(error)
    oauthCutoffDueAt = null
    if (oauthCutoffCountdownTimer !== null) clearInterval(oauthCutoffCountdownTimer)
    oauthCutoffCountdownTimer = null
    const failedLabel = error instanceof Error ? error.message : String(error)
    const failed = readOauthCutoffLogs().map((item) => item.result === 'pending' ? { ...item, result: 'failed', resultLabel: failedLabel } : item)
    saveOauthCutoffLogs(failed); renderOauthCutoffLogs()
    await loadOauthCost({ refresh: true })
  } finally {
    oauthCutoffRunning = false
    $('#oauth-api-key-restore').disabled = false
    button.disabled = false
    button.classList.remove('is-loading')
    if (buttonLabel) buttonLabel.textContent = '临时切断 API Key'
  }
}

async function restoreOauthApiKeysNow() {
  const button = $('#oauth-api-key-restore')
  button.disabled = true
  button.classList.add('is-loading')
  try {
    const result = await requestJson('/api/oauth/api-key-cutoff/restore', { method: 'POST' })
    $('#oauth-api-key-cutoff-state').textContent = result.signaledCount > 0
      ? `已向 ${result.signaledCount} 个切断作业发送立即恢复请求…`
      : '当前没有运行中的 API Key 切断作业'
  } catch (error) {
    button.disabled = false
    $('#oauth-api-key-cutoff-state').textContent = error instanceof Error ? error.message : String(error)
  } finally {
    button.classList.remove('is-loading')
    if (!oauthCutoffRunning) button.disabled = false
  }
}

async function oauthCostPage() {
  const cutoffControls = document.querySelector('.oauth-cutoff-controls')
  if (cutoffControls && !$('#external-cutoff-run')) cutoffControls.insertAdjacentHTML('beforeend', '<label><span>外部断流测试账号</span><input id="external-cutoff-account" type="number" min="1" step="1" placeholder="账号 ID" /></label><label class="toggle-field"><input id="external-cutoff-live" type="checkbox" /><span>允许真实切断</span></label><button id="external-cutoff-run" class="query-command" type="button"><span class="query-spinner" aria-hidden="true"></span><span>执行断流匹配</span></button><small id="external-cutoff-state" class="oauth-cutoff-state" aria-live="polite">默认模拟，仅记录切断和恢复</small>')
  renderOauthCutoffLogs()
  $('#external-cutoff-run')?.addEventListener('click', () => void runExternalCutoff())
  document.querySelectorAll('[data-oauth-profile]').forEach((button) => {
    button.addEventListener('click', async () => {
      const selected = button.getAttribute('data-oauth-profile')
      if (selected !== 'codex' && selected !== 'grok' || selected === oauthProfile) return
      oauthProfile = selected
      document.body.dataset.oauthPending = 'true'
      $('#oauth-runtime-state').textContent = '正在读取' + (selected === 'grok' ? ' Grok' : ' Codex') + ' 采样…'
      for (const id of ['sample-speed', 'consumed']) $('#oauth-runtime-' + id).textContent = '—'
      for (const id of ['consumption', 'remaining']) $('#oauth-runtime-' + id + '-chart').replaceChildren()
      const schedulable = $('#oauth-api-key-schedulable')
      if (schedulable) { schedulable.textContent = '—'; delete schedulable.dataset.value }
      oauthRuntimeSnapshot = null
      oauthCurrentRemainingExpected = null
      renderOauthForecast()
      oauthPage = 1
      oauthArchivedPage = 1
      document.querySelectorAll('[data-oauth-profile]').forEach((candidate) => {
        const active = candidate.getAttribute('data-oauth-profile') === oauthProfile
        candidate.classList.toggle('is-active', active)
        candidate.setAttribute('aria-selected', String(active))
        candidate.setAttribute('tabindex', active ? '0' : '-1')
      })
      await loadOauthCost({ refresh: true, switching: true })
    })
  })
  const refreshInterval = $('#oauth-cost-refresh-interval')
  const storedRefreshInterval = readOauthRefreshInterval()
  if (storedRefreshInterval !== null) refreshInterval.value = String(storedRefreshInterval)
  refreshInterval.addEventListener('change', () => {
    writeOauthRefreshInterval(refreshInterval.value)
    scheduleOauthCostRefresh()
  })
  $('#oauth-cost-form').addEventListener('submit', async (event) => {
    event.preventDefault(); oauthPage = 1; oauthArchivedPage = 1; await loadOauthCost({ refresh: true })
  })
  for (const [prefix, archived] of [['oauth', false], ['oauth-archived', true]]) {
    for (const [move, delta] of /** @type {const} */ ([['prev', -1], ['next', 1]])) {
      $('#'+prefix+'-'+move).onclick = () => loadOauthCost({
        refresh: true, paging: true,
        [archived ? 'archivedPage' : 'page']: (archived ? oauthArchivedPage : oauthPage) + delta,
      })
    }
  }
  $('#oauth-api-key-cutoff').addEventListener('click', () => void cutoffOauthApiKeys())
  $('#oauth-api-key-restore').addEventListener('click', () => void restoreOauthApiKeysNow())
  $('#oauth-runtime-sample').addEventListener('click', async () => {
    const button = $('#oauth-runtime-sample'); button.disabled = true; button.classList.add('is-loading')
    try {
      const submitted = await requestJson('/api/oauth/runtime-sample', { method: 'POST' })
      for (;;) {
        const status = await requestJson(`/api/oauth/runtime-sample/${encodeURIComponent(submitted.workflowId)}`)
        if (status.terminal) { if (status.state !== 'completed') throw new Error(status.error ?? '采样失败'); await loadOauthCost({ refresh: true }); break }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    } catch (error) { $('#oauth-cost-state').textContent = error instanceof Error ? error.message : String(error) }
    finally { button.disabled = false; button.classList.remove('is-loading') }
  })
  startOauthCutoffHistoryRefresh()
  await loadOauthCost()
}

boot(oauthCostPage)
