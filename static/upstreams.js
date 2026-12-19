import { boot, $, requestJson, refreshIntervals } from './app.js'
import { time, escapeHtml } from './format.js'
import { number, usd, compact, cny, percent, usdText } from './display-values.js'
import { renderPager } from './pager.js'
import { balanceNumber } from './balance-format.js'
import { renderHistoryChart, finiteChartValue } from './history-chart.js'
import { renderDonut } from './score-visuals.js'
import { displayAccountName, applyUpstreamValuationPolicy, upstreamBalancePresentation, upstreamStatus, upstreamGroupMarkup, upstreamOperationId, upstreamUsageMarkup, upstreamMultiplierPresentation, waitUpstreamJob } from './upstream-values.js'

let upstreamPage = 1
let upstreamSearch = ''
let activeUpstream = null

async function upstreamsPage() {
  const createDialog = $('#upstream-create-dialog')
  const editDialog = $('#upstream-edit-dialog')
  for (const dialog of [createDialog, editDialog]) {
    dialog.querySelectorAll('[data-dialog-close]').forEach((button) => {
      button.addEventListener('click', () => dialog.close())
    })
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close()
    })
  }
  const setState = (message, state = '') => {
    $('#upstream-state').textContent = message
    $('#upstream-state').dataset.state = state
  }
  let lastUpstreamRows = []
  let lastUpstreamData = null
  const upstreamUsageById = new Map()
  let createOperationId = null
  let editView = null
  let createChanges = 0
  const editing = new Set()
  $('#upstream-create-form').addEventListener('input', () => { createChanges++ })
  let upstreamGroupOptions = []
  let quotaRefreshTimer = null
  let quotaRefreshCountdownTimer = null
  let quotaRefreshDueAt = null
  const quotaRefreshStorageKey = 'api2business.operations.upstream-quota-refresh-interval.v1'
  const renderQuotaRefreshCountdown = () => {
    const target = $('#upstream-quota-refresh-countdown')
    const interval = Number($('#upstream-quota-refresh-interval')?.value)
    if (!target) return
    if (!refreshIntervals.has(interval) || interval <= 0) {
      target.textContent = '自动刷新已关闭'
      return
    }
    if (quotaRefreshDueAt === null) {
      target.textContent = '下次刷新 --:--'
      return
    }
    const remainingSeconds = Math.max(0, Math.ceil((quotaRefreshDueAt - Date.now()) / 1000))
    target.textContent = remainingSeconds > 0
      ? `下次刷新 ${String(Math.floor(remainingSeconds / 60)).padStart(2, '0')}:${String(remainingSeconds % 60).padStart(2, '0')}`
      : '自动刷新中…'
  }
  const clearQuotaRefresh = () => {
    if (quotaRefreshTimer !== null) clearTimeout(quotaRefreshTimer)
    if (quotaRefreshCountdownTimer !== null) clearInterval(quotaRefreshCountdownTimer)
    quotaRefreshTimer = null
    quotaRefreshCountdownTimer = null
    quotaRefreshDueAt = null
  }
  const scheduleQuotaRefresh = () => {
    clearQuotaRefresh()
    const interval = Number($('#upstream-quota-refresh-interval')?.value)
    if (!refreshIntervals.has(interval) || interval <= 0) {
      renderQuotaRefreshCountdown()
      return
    }
    quotaRefreshDueAt = Date.now() + interval * 1000
    renderQuotaRefreshCountdown()
    quotaRefreshCountdownTimer = setInterval(renderQuotaRefreshCountdown, 1000)
    quotaRefreshTimer = setTimeout(async () => {
      quotaRefreshDueAt = null
      renderQuotaRefreshCountdown()
      if (!document.hidden) await loadQuotaSummary()
      scheduleQuotaRefresh()
    }, interval * 1000)
  }
  const renderQuotaCharts = (history) => {
    const points = Array.isArray(history) ? history : []
    renderHistoryChart($('#quota-balance-chart'), points, {
      series: [
        { key: 'sampleApiAmountUsdPerHour', className: 'chart-sample-speed', label: '当前采样' },
        { key: 'rollingApiAmountUsdPerHour', className: 'chart-rolling-speed', label: '一小时滚动' },
      ],
      valueFormatter: (value) => usdText(value, value < 10 ? 2 : 1), unit: 'API 美元 / 小时', ariaLabel: '上游 API 消耗速率',
    })
    renderHistoryChart($('#quota-cost-chart'), points, {
      series: [
        { key: 'sampleRealtimeCostCnyPerApiUsd', className: 'chart-cost', label: '当前采样' },
        { key: 'realtimeCostCnyPerApiUsd', className: 'chart-rolling-cost', label: '一小时滚动' },
      ],
      valueFormatter: (value) => `¥${number(value, 4)}`, unit: '人民币 / API 美元', ariaLabel: '上游当前采样与一小时滚动实时成本',
    })
  }
  let summaryGeneration = 0
  const loadQuotaSummary = async () => {
    const generation = ++summaryGeneration
    try {
      const summary = await requestJson('/api/upstreams/quota-summary')
      if (generation !== summaryGeneration) return
      const points = Array.isArray(summary.history) ? summary.history : []
      const total = Number(summary.totalRemainingCny), schedulable = Number(summary.schedulableRemainingCny)
      const known = summary.totalRemainingCny != null && Number.isFinite(total)
      $('#quota-total').textContent = known ? cny(total) : '—'
      $('#quota-schedulable').textContent = summary.schedulableRemainingCny == null ? '—' : cny(schedulable)
      $('#quota-consumed').textContent = summary.consumedCny == null ? '暂不可计算' : cny(summary.consumedCny)
      $('#quota-output').textContent = summary.apiAmountUsd == null ? '暂不可计算' : usdText(summary.apiAmountUsd, 3)
      const rollingCost = finiteChartValue(summary.realtimeCostCnyPerApiUsd)
      $('#quota-realtime-cost').textContent = rollingCost === null ? '暂不可计算' : `¥${number(rollingCost, 4)}/API 美元`
      const hours = summary.estimatedAvailableHours == null ? null : Number(summary.estimatedAvailableHours)
      $('#quota-estimated-hours').textContent = hours !== null && Number.isFinite(hours) ? (hours >= 24 ? `${number(hours / 24, 1)} 天` : `${number(hours, 1)} 小时`) : '暂不可估算'
      const latestPoint = points.at(-1) ?? {}
      const sampleSpeed = finiteChartValue(latestPoint.sampleApiAmountUsdPerHour)
      const rollingSpeed = finiteChartValue(latestPoint.rollingApiAmountUsdPerHour)
      const sampleCost = finiteChartValue(summary.sampleRealtimeCostCnyPerApiUsd)
      $('#quota-sample-speed').textContent = sampleSpeed === null ? '暂不可计算' : usdText(sampleSpeed, 2)
      $('#quota-rolling-speed').textContent = rollingSpeed === null ? '暂不可计算' : usdText(rollingSpeed, 2)
      $('#quota-sample-cost').textContent = sampleCost === null ? '暂不可计算' : `¥${number(sampleCost, 4)}/API 美元`
      const walletDistribution = Array.isArray(summary.walletDistribution) ? summary.walletDistribution : []
      renderDonut({
        ring: $('#quota-ring'), detail: $('#quota-ring-detail'), items: walletDistribution,
        center: known ? cny(total) : '—', centerLabel: '总余额', emptyDetail: '暂无可用余额明细',
        itemLabel: (item) => item.wallet,
        itemDetail: (item) => `${percent(item.ratio)} · ${cny(item.remainingCny)}${item.remainingUsd == null ? '' : ` · $${balanceNumber(item.remainingUsd, 2)}`}${item.schedulable ? '' : ' · 不可调度'}`,
      })
      $('#quota-monitor-state').textContent = `${summary.sampledAt ? time(summary.sampledAt) : '尚无采样'} · ${number(summary.knownWallets)} 个钱包余额已知${summary.warning ? ` · ${String(summary.warning).replaceAll('个 wallet ', '个钱包')}` : ''}`
      renderQuotaCharts(points)
      globalThis.__a2bView?.finish()
    } catch (error) {
      if (generation === summaryGeneration) globalThis.__a2bView?.finish('error')
      if (generation === summaryGeneration) $('#quota-monitor-state').textContent = `额度摘要读取失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  const queryUsage = async (accountIds, onStatus = (_status) => {}) => {
    const submitted = await requestJson('/api/upstreams/usage', {
      method: 'POST',
      headers: { 'Idempotency-Key': upstreamOperationId('upstream-usage') },
      body: JSON.stringify({ accountIds }),
    }, 20000)
    onStatus({ state: 'submitted', workflowId: submitted.workflowId, terminal: false })
    return await waitUpstreamJob(submitted.workflowId, onStatus)
  }
  const resetJobLog = (scope) => {
    $(`#upstream-${scope}-job`).textContent = 'JOB —'
    $(`#upstream-${scope}-logs`).innerHTML = '<li class="empty">等待提交</li>'
  }
  const appendJobLog = (scope, stage, message, state = 'running') => {
    const logs = $(`#upstream-${scope}-logs`)
    if (logs.querySelector('.empty')) logs.innerHTML = ''
    const item = document.createElement('li')
    item.dataset.state = state
    item.innerHTML = `<time>${escapeHtml(new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}</time><b>${escapeHtml(stage)}</b><span>${escapeHtml(message)}</span>`
    logs.append(item)
    logs.scrollTop = logs.scrollHeight
  }
  const jobStatusLogger = (scope) => (status) => {
    const state = String(status.state ?? 'unknown')
    const labels = { running: 'worker 正在执行运行面操作', completed: '作业完成，正在校验终态', failed: '作业执行失败', cancelled: '作业已取消', terminated: '作业已终止', timed_out: '作业执行超时' }
    appendJobLog(scope, 'workflow', labels[state] ?? `状态更新：${state}`, state === 'completed' ? 'done' : state === 'running' ? 'running' : 'failed')
  }
  const loadOptions = async () => {
    try {
      const options = await requestJson('/api/upstreams/options')
      upstreamGroupOptions = Array.isArray(options.groups) ? options.groups : []
      applyUpstreamValuationPolicy(options.valuation)
      const defaults = options.defaults ?? {}
      $('#upstream-create-priority').value = String(defaults.priority ?? 1)
      $('#upstream-create-capacity').value = String(defaults.capacity ?? 16)
      const defaultGroupIds = Array.isArray(defaults.groupIds) ? defaults.groupIds.map(Number) : [2, 3]
      $('#upstream-create-groups').innerHTML = upstreamGroupOptions.map((group) => `<label><input type="checkbox" value="${escapeHtml(group.id)}" ${defaultGroupIds.includes(Number(group.id)) ? 'checked' : ''}/><span>${escapeHtml(group.name)} <b>#${escapeHtml(group.id)}</b></span></label>`).join('')
    } catch (error) {
      $('#upstream-create-groups').innerHTML = `<span class="upstream-group-loading">号池选项读取失败：${escapeHtml(error instanceof Error ? error.message : String(error))}</span>`
    }
  }
  const initialSummary = loadQuotaSummary()
  const initialOptions = loadOptions()
  const render = (data) => {
    const rows = Array.isArray(data.accounts) ? data.accounts : []
    lastUpstreamRows = rows
    lastUpstreamData = data
    $('#upstream-total').textContent = number(data.total)
    $('#upstream-available').textContent = `${number(data.availableTotal)} / ${number(data.total)}`
    $('#upstream-recharged').textContent = cny(data.rechargeTotalCny)
    $('#upstream-page-metric').textContent = `${number(data.page)} / ${number(data.totalPages)}`
    $('#upstream-query-state').textContent = data.search ? `筛选：${data.search} · 当前页 ${number(rows.length)} 条` : `当前页 ${number(rows.length)} 条 · 点击行编辑`
    $('#upstream-body').innerHTML = rows.length ? rows.map((row) => {
      const status = upstreamStatus(row)
      const usageResult = upstreamUsageById.get(Number(row.id))
      const usage = usageResult?.usage ?? {}
      const balance = upstreamBalancePresentation(usageResult)
      const multiplier = upstreamMultiplierPresentation(usageResult, row.rateCnyPerApiUsd)
      const displayName = displayAccountName(row.name, row.baseUrl)
      const manualRate = row.rateCnyPerApiUsd == null ? '—' : `¥${number(row.rateCnyPerApiUsd, 6)}`
      const detectedRate = multiplier.primary === '未知' ? '探测 —' : `探测 ${multiplier.primary}`
      return `<tr class="upstream-row" data-id="${escapeHtml(row.id)}" tabindex="0" role="button" aria-label="编辑 ${escapeHtml(displayName)}">
        <td class="upstream-id-cell"><b><a class="upstream-url-link" href="${escapeHtml(row.baseUrl)}" target="_blank" rel="noreferrer">${escapeHtml(displayName)}</a></b><small>#${escapeHtml(row.id)} · ${escapeHtml(row.baseUrl)}</small></td>
        <td class="upstream-muted">${escapeHtml(row.keyPrefix ?? '—')}</td>
        <td>${escapeHtml(row.suffix ?? '—')}</td>
        <td class="upstream-rate upstream-cost-cell" data-mismatch="${multiplier.mismatch}"><strong>${manualRate}</strong><small>${escapeHtml(detectedRate)}</small><small>${escapeHtml(multiplier.comparison)}</small></td>
        <td><span class="upstream-status ${status.className}">${status.label}</span><small class="upstream-muted">${escapeHtml(row.status || '—')}</small></td>
        <td class="upstream-balance" data-ok="${usageResult?.ok === true}" data-known="${balance.known}"><strong>${escapeHtml(balance.primary)}</strong><small>${escapeHtml(balance.secondary)}</small><small>${usageResult?.queriedAt ? time(usageResult.queriedAt) : '—'}</small></td>
        <td>${usage.totalTokens == null ? '—' : compact(usage.totalTokens)}<small class="upstream-muted">${usage.requestCount == null ? '—' : `${number(usage.requestCount)} 次`}</small></td>
        <td>${usage.actualCostUsd == null ? usage.costUsd == null ? '—' : usd(usage.costUsd) : usd(usage.actualCostUsd)}</td>
        <td><div class="upstream-groups">${upstreamGroupMarkup(row)}</div><small class="upstream-muted">Proxy #${escapeHtml(row.proxyId ?? '—')}</small></td>
        <td>${cny(row.rechargeCny)}<small class="upstream-muted">${number(row.rechargeCount)} 笔</small></td>
        <td class="upstream-muted">${time(row.updatedAt ?? row.createdAt)}</td>
      </tr>`
    }).join('') : '<tr><td colspan="11" class="empty">没有符合条件的 API-key 上游</td></tr>'
    renderPager('upstream', data)
  }
  let listGeneration = 0
  const load = async () => {
    const generation = ++listGeneration
    setState('读取中', 'refreshing')
    try {
      const query = new URLSearchParams({ page: String(upstreamPage) })
      if (upstreamSearch) query.set('search', upstreamSearch)
      // Request the directory alongside the options. Apply the valuation policy
      // before rendering any cached balance, even if the directory arrives first.
      const [data] = await Promise.all([requestJson(`/api/upstreams?${query}`), initialOptions])
      if (generation !== listGeneration) return
      upstreamPage = Number(data.page ?? upstreamPage)
      render(data)
      const ids = lastUpstreamRows.map((row) => Number(row.id)).filter(Number.isSafeInteger)
      if (ids.length) {
        try {
          const cachedUsage = await requestJson(`/api/upstreams/usage-cache?accountIds=${ids.join(',')}`)
          if (generation !== listGeneration) return
          for (const result of cachedUsage.results ?? []) upstreamUsageById.set(Number(result.accountId), result)
          render(data)
        } catch (error) {
          if (generation !== listGeneration) return
          setState('余额未更新', 'stale')
          $('#upstream-query-state').textContent = '列表已加载，余额读取失败：' + error.message
          return
        }
      }
      setState('已更新', 'ready')
    } catch (error) {
      if (generation !== listGeneration) return
      setState('读取失败', 'unavailable')
      $('#upstream-query-state').textContent = error instanceof Error ? error.message : String(error)
      $('#upstream-body').innerHTML = `<tr><td colspan="11" class="empty">${escapeHtml(error instanceof Error ? error.message : String(error))}</td></tr>`
    }
  }
  const openEdit = (row) => {
    activeUpstream = row
    editView = { id: Number(row.id), rechargeKey: upstreamOperationId(`upstream-recharge-${row.id}`) }
    $('#upstream-edit-submit').disabled = editing.has(editView.id)
    $('#upstream-edit-id').textContent = `#${row.id}`
    $('#upstream-edit-summary').textContent = `${displayAccountName(row.name, row.baseUrl)} · ${row.status === 'active' && row.schedulable ? '当前可调度' : '当前不可调度'} · 已充值 ${cny(row.rechargeCny)}`
    $('#upstream-edit-base-url').textContent = row.baseUrl
    $('#upstream-edit-key-prefix').textContent = `Key ${row.keyPrefix ?? '—'}`
    $('#upstream-edit-suffix').value = row.suffix ?? ''
    $('#upstream-edit-rate').value = row.rateCnyPerApiUsd ?? ''
    $('#upstream-edit-recharge').value = ''
    $('#upstream-edit-state').textContent = editing.has(editView.id) ? '此账号正在保存，完成后请核对结果。' : ''
    $('#upstream-edit-state').removeAttribute('data-state')
    resetJobLog('edit')
    const usageResult = upstreamUsageById.get(Number(row.id))
    $('#upstream-edit-usage-result').innerHTML = usageResult ? upstreamUsageMarkup(usageResult, row.rateCnyPerApiUsd) : '<p class="empty">尚未查询</p>'
    editDialog.showModal()
  }
  $('#upstream-usage-refresh-all').addEventListener('click', async () => {
    const button = $('#upstream-usage-refresh-all')
    button.disabled = true
    button.classList.add('is-loading')
    button.setAttribute('aria-busy', 'true')
    $('#upstream-usage-state').textContent = '正在提交全量刷新…'
    try {
      const result = await queryUsage([], (status) => {
        const state = String(status.state ?? 'unknown')
        if (state === 'submitted') {
          $('#upstream-usage-state').textContent = `已受理 ${status.workflowId} · 等待 worker`
        } else if (!status.terminal) {
          $('#upstream-usage-state').textContent = `worker ${state} · 后台刷新中…`
        } else {
          $('#upstream-usage-state').textContent = state === 'completed' ? '刷新完成，正在更新结果…' : `刷新${state}`
        }
      })
      for (const item of result.results ?? []) upstreamUsageById.set(Number(item.accountId), item)
      if (lastUpstreamData) render(lastUpstreamData)
      $('#upstream-usage-state').textContent = `全量 ${number(result.succeeded)} 成功 · ${number(result.failed)} 失败 · ${number(result.databaseQueries)} 次排队 DB 查询`
      await loadQuotaSummary()
    } catch (error) {
      $('#upstream-usage-state').textContent = error instanceof Error ? error.message : String(error)
    } finally {
      button.disabled = false
      button.classList.remove('is-loading')
      button.removeAttribute('aria-busy')
    }
  })
  $('#upstream-edit-usage').addEventListener('click', async () => {
    if (!activeUpstream) return
    const button = $('#upstream-edit-usage')
    button.disabled = true
    const requestedAccount = activeUpstream
    $('#upstream-edit-usage-result').innerHTML = '<p class="empty">正在查询…</p>'
    try {
      const result = await queryUsage([Number(requestedAccount.id)])
      for (const item of result.results ?? []) upstreamUsageById.set(Number(item.accountId), item)
      if (lastUpstreamData) render(lastUpstreamData)
      if (activeUpstream !== requestedAccount) return
      $('#upstream-edit-usage-result').innerHTML = result.results?.length ? upstreamUsageMarkup(result.results[0], activeUpstream.rateCnyPerApiUsd) : '<p class="empty">未找到可查询账号</p>'
    } catch (error) {
      if (activeUpstream === requestedAccount) $('#upstream-edit-usage-result').innerHTML = `<p class="empty">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`
    } finally { button.disabled = false }
  })
  const quotaRefreshInterval = $('#upstream-quota-refresh-interval')
  try {
    const stored = Number(localStorage.getItem(quotaRefreshStorageKey))
    if (refreshIntervals.has(stored)) quotaRefreshInterval.value = String(stored)
  } catch {
    // 隐私模式可能禁用存储，当前页面仍按默认间隔刷新。
  }
  quotaRefreshInterval.addEventListener('change', () => {
    try { localStorage.setItem(quotaRefreshStorageKey, quotaRefreshInterval.value) } catch { /* 当前页面继续生效。 */ }
    scheduleQuotaRefresh()
  })
  scheduleQuotaRefresh()
  $('#upstream-search-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    clearTimeout(searchTimer)
    upstreamSearch = $('#upstream-search').value.trim()
    upstreamPage = 1
    await load()
  })
  let searchTimer = null
  $('#upstream-search').addEventListener('input', () => {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      upstreamSearch = $('#upstream-search').value.trim()
      upstreamPage = 1
      void load()
    }, 280)
  })
  $('#upstream-prev').addEventListener('click', async () => { upstreamPage -= 1; await load() })
  $('#upstream-next').addEventListener('click', async () => { upstreamPage += 1; await load() })
  $('#upstream-body').addEventListener('click', (event) => {
    if (event.target.closest('a')) return
    const row = event.target.closest('.upstream-row')
    if (!row) return
    const id = Number(row.dataset.id)
    const dataRow = lastUpstreamRows.find((item) => Number(item.id) === id)
    if (dataRow) openEdit(dataRow)
  })
  $('#upstream-body').addEventListener('keydown', (event) => {
    if (event.target.closest('a')) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    event.target.click()
  })
  $('#upstream-create').addEventListener('click', async () => {
    await initialOptions
    if (createDialog.open) return
    $('#upstream-create-state').textContent = '创建时将自动配置号池、直连（无账号级 Proxy）、切号模板，以及账号专属私有探活分组和 API Key。'
    $('#upstream-create-state').removeAttribute('data-state')
    createOperationId = upstreamOperationId('upstream-create')
    resetJobLog('create')
    createDialog.showModal()
  })
  createDialog.addEventListener('close', () => {
    if (createDialog.open) return
    $('#upstream-create-api-key').value = ''
    createOperationId = null
  })
  // The dialog may have been closed or reused before a workflow replies.
  // Keep the result visible without overwriting the next account or draft.
  const jobView = (scope, isCurrent) => {
    const log = (stage, message, state) => {
      if (isCurrent()) appendJobLog(scope, stage, message, state)
    }
    const progress = jobStatusLogger(scope)
    let outcome = ''
    return {
      log,
      get outcome() { return outcome },
      accepted(workflowId) {
        if (isCurrent()) $(`#upstream-${scope}-job`).textContent = `JOB ${workflowId}`
        log('accepted', `已受理作业 ${workflowId}`)
      },
      report: status => { if (isCurrent()) progress(status) },
      finish(message, failed = false) {
        outcome = message
        const node = isCurrent() ? $(`#upstream-${scope}-state`) : $('#upstream-job-feedback')
        node.textContent = message
        node.dataset.state = failed ? 'error' : 'success'
        log(failed ? 'failed' : 'done', message, failed ? 'failed' : 'done')
      },
    }
  }
  $('#upstream-create-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const button = $('#upstream-create-submit')
    if (button.disabled) return
    const operation = createOperationId ?? (createOperationId = upstreamOperationId('upstream-create'))
    const revision = createChanges
    const owned = () => createDialog.open && createOperationId === operation
    const current = () => owned() && revision === createChanges
    const view = jobView('create', owned)
    button.disabled = true
    $('#upstream-create-state').removeAttribute('data-state')
    $('#upstream-create-state').textContent = '正在提交创建请求，API Key 不会回显…'
    view.log('request', '正在提交创建请求，API Key 不会写入日志')
    try {
      const rechargeValue = $('#upstream-create-recharge').value.trim()
      const groupIds = [...document.querySelectorAll('#upstream-create-groups input:checked')].map((input) => Number(/** @type {HTMLInputElement} */ (input).value))
      if (groupIds.length === 0) throw new Error('至少选择一个号池')
      const submitted = await requestJson('/api/upstreams', {
        method: 'POST',
        headers: { 'Idempotency-Key': operation },
        body: JSON.stringify({
          baseUrl: $('#upstream-create-base-url').value,
          apiKey: $('#upstream-create-api-key').value,
          suffix: $('#upstream-create-suffix').value,
          rateCnyPerApiUsd: Number($('#upstream-create-rate').value),
          priority: Number($('#upstream-create-priority').value),
          capacity: Number($('#upstream-create-capacity').value),
          groupIds,
          rechargeCny: rechargeValue ? Number(rechargeValue) : undefined,
          operationId: operation,
        }),
      }, 20000)
      view.accepted(submitted.workflowId)
      const result = await waitUpstreamJob(submitted.workflowId, view.report)
      view.log('verify', `已核对账号 #${result.account?.id ?? '—'}，费率 ${result.account?.rateCnyPerApiUsd ?? '—'}`, 'done')
      view.finish(`创建成功，账号 #${result.account?.id ?? '—'}${result.accounting?.mutation ? `，已记账 ${cny(result.accounting.amountCny)}` : ''}`)
      if (current()) $('#upstream-create-api-key').value = ''
      await Promise.all([load(), loadQuotaSummary()])
      if (current()) createDialog.close()
      else if (owned()) $('#upstream-create-state').textContent = view.outcome + '。已保留后续修改，尚未提交。'
      if (createOperationId === operation) createOperationId = null
    } catch (error) {
      view.finish('创建上游失败，' + (error instanceof Error ? error.message : String(error)), true)
    } finally { button.disabled = false }
  })
  $('#upstream-edit-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const viewAtSubmit = editView
    if (!viewAtSubmit || editing.has(viewAtSubmit.id)) return
    const { id, rechargeKey } = viewAtSubmit
    const suffix = $('#upstream-edit-suffix').value
    const rate = $('#upstream-edit-rate').value
    const amount = $('#upstream-edit-recharge').value.trim()
    const current = () => editDialog.open && editView === viewAtSubmit
    const unchanged = () => current() && suffix === $('#upstream-edit-suffix').value
      && rate === $('#upstream-edit-rate').value && amount === $('#upstream-edit-recharge').value.trim()
    const view = jobView('edit', current)
    const button = $('#upstream-edit-submit')
    editing.add(id)
    button.disabled = true
    $('#upstream-edit-state').textContent = '正在保存调整…'
    $('#upstream-edit-state').removeAttribute('data-state')
    resetJobLog('edit')
    view.log('request', `正在提交账号 #${id} 调整`)
    let saved = false
    try {
      const submittedUpdate = await requestJson(`/api/upstreams/${id}`, {
        method: 'PATCH',
        headers: { 'Idempotency-Key': upstreamOperationId(`upstream-update-${id}`) },
        body: JSON.stringify({ suffix, rateCnyPerApiUsd: Number(rate) }),
      })
      view.accepted(submittedUpdate.workflowId)
      const updated = await waitUpstreamJob(submittedUpdate.workflowId, view.report)
      saved = true
      view.log('verify', `已核对费率 ${updated.account?.rateCnyPerApiUsd ?? '—'}，后缀 ${updated.account?.suffix ?? '—'}`, 'done')
      let recharge = null
      if (amount) {
        const submittedRecharge = await requestJson(`/api/upstreams/${id}/recharge`, {
          method: 'POST',
          headers: { 'Idempotency-Key': rechargeKey },
          body: JSON.stringify({ amountCny: Number(amount) }),
        }, 20000)
        view.accepted(submittedRecharge.workflowId)
        recharge = await waitUpstreamJob(submittedRecharge.workflowId, view.report)
        view.log('accounting', `追加充值已记账 ${cny(recharge.accounting?.amountCny ?? recharge.amountCny)}`, 'done')
      }
      const result = `账号 #${id} 已保存${amount ? '并完成充值' : ''}${recharge?.recovered ? '，已恢复调度' : ''}`
      view.finish(result)
      await Promise.all([load(), loadQuotaSummary()])
      if (unchanged()) editDialog.close()
      else if (current()) {
        if (amount === $('#upstream-edit-recharge').value.trim()) $('#upstream-edit-recharge').value = ''
        viewAtSubmit.rechargeKey = upstreamOperationId(`upstream-recharge-${id}`)
        $('#upstream-edit-state').textContent = result + '。已保留后续修改，尚未提交。'
      }
    } catch (error) {
      const stage = saved ? '调整已保存，充值结果请核对' : '保存调整未完成'
      view.finish(`账号 #${id} ${stage}，${error instanceof Error ? error.message : String(error)}`, true)
      if (saved) await load()
    } finally {
      editing.delete(id)
      if (editView?.id === id) {
        button.disabled = false
        if (!current() && editDialog.open) $('#upstream-edit-state').textContent = view.outcome
      }
    }
  })
  await Promise.all([load(), initialSummary, initialOptions])
  if (new URLSearchParams(location.search).get('action') === 'create') {
    $('#upstream-create').click()
  }
}

boot(upstreamsPage)
