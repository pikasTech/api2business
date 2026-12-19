import { requestJson } from './app.js'
import { time, escapeHtml } from './format.js'
import { number, usd, compact, cny } from './display-values.js'
import { balanceNumber } from './balance-format.js'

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

export function upstreamWalletCnyRate(baseUrl) {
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
  // The two lists are aggregated separately. Never pair them by index.
  const keyList = ids.length ? '<small>' + ids.map(id => '#' + escapeHtml(id)).join('、<wbr>') + '</small>' : ''
  if (!names.length) return '<span>' + ids.length + ' 个分组' + keyList + '</span>'
  const labels = names.map(name => '<li>' + escapeHtml(name) + '</li>').join('')
  return '<details><summary>' + (ids.length || names.length) + ' 个分组' + keyList + '</summary><ul>' + labels + '</ul></details>'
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

export async function waitUpstreamJob(workflowId, onStatus = (_status) => {}, timeoutMs = 600000) {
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
