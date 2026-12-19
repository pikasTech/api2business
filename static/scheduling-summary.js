// One formatter for the authenticated document and every subsequent refresh.
import { decimal, fullTime, escapeHtml } from './format.js'

function number(value, digits = 0) { const parsed = Number(value); return Number.isFinite(parsed) ? decimal(digits).format(parsed) : '—' }
function percent(value, digits = 1) { const parsed = Number(value); return Number.isFinite(parsed) ? `${(parsed * 100).toFixed(digits)}%` : '—' }
function time(value) { if (!value) return '—'; const date = new Date(value); return Number.isFinite(date.getTime()) ? fullTime(date) : '—' }
export function scopeLabel(scope) {
  return ({ultrafast:'UltraFast',claude:'Claude',codex:'Codex',grok:'Grok',deepseek:'DeepSeek',
    opencode:'OpenCode','opencode-free':'OpenCode Free',commandcode:'Command Code',gemini:'Gemini'})[scope] ?? String(scope ?? '')
}

export function scopeButtons(scopes, activeScope) {
  return scopes.length ? scopes.map((scope) => `<button class="profile-tab${scope.name === activeScope ? ' is-active' : ''}" type="button" role="tab" aria-selected="${scope.name === activeScope}" data-v2-scope="${escapeHtml(scope.name)}"${scope.enabled ? '' : ' disabled'}>${escapeHtml(scopeLabel(scope.name))}${scope.enabled ? '' : '（待启用）'}</button>`).join('') : '<span class="section-state">没有启用的作用域</span>'
}

export function renderQualitySummary($, quality, scope) {
  const score = quality?.score == null ? NaN : Number(quality.score)
  const grade = String(quality?.grade ?? 'insufficient')
  const label = scopeLabel(scope)
  $('#v2-quality-title').textContent = `${label} 综合质量`
  $('#v2-quality-state').textContent = `最近 ${number(quality?.recentCallLimit)} 次被动调用 · 评分采样 ${time(quality?.sampledAt)}${quality?.sampleStale ? '（陈旧）' : ''} · 排除语音和内部探活`
  $('#v2-quality-score').textContent = Number.isFinite(score) ? score.toFixed(1) : '—'
  $('#v2-quality-grade').textContent = grade === 'insufficient' ? '证据不足' : `${grade} 级`
  $('#v2-quality-outcomes').textContent = `${number(quality?.rawSuccessRequests ?? quality?.successRequests)} / ${number(quality?.rawFailureRequests ?? quality?.failureRequests)}`
  $('#v2-quality-failure-rate').textContent = `失败率 ${percent(quality?.failureRate)}`
  $('#v2-quality-failover').textContent = `${number(quality?.rawFailoverRecovered ?? quality?.failoverRecovered)} / ${number(quality?.rawFailoverRequests ?? quality?.failoverRequests)}`
  $('#v2-quality-ttft').textContent = quality?.ttftP95Ms == null ? '暂无样本' : `${number(Math.round(Number(quality.ttftP95Ms)))} ms`
  $('#v2-quality-ttft-samples').textContent = `首 token 样本 ${number(quality?.rawFirstTokenSamples ?? quality?.firstTokenSamples)}`
  return grade
}

function probeTokenSummary(value, knownCount) {
  return value == null ? '未知' : `${number(value)}（${number(knownCount)} 条）`
}

export function renderProbeCacheSummary(summary = {}, $ = selector => document.querySelector(selector)) {
  for (const [key, prefix] of [['automatic', 'auto'], ['manual', 'manual']]) {
    const card = summary?.[key] ?? {}
    const known = Number(card.knownCount ?? 0)
    const requestCount = Number(card.requestCount ?? 0)
    const noRequests = requestCount === 0
    const allUnknown = !noRequests && known === 0
    $(`#v2-probe-${prefix}-rate`).textContent = noRequests ? '无请求' : known > 0 ? percent(card.hitRate, 0) : '未知'
    const compact = Number(card.compactPrefixCount ?? 0)
    $(`#v2-probe-${prefix}-denom`).textContent = noRequests
      ? '本页无探活请求'
      : `已知 ${number(known)} 条 · 分母 ${number(known)}${allUnknown ? ` · 全部未知 ${number(card.unknownCount)} 条` : ''}${compact > 0 ? ` · 紧凑前缀 ${number(compact)} 条` : ''}`
    $(`#v2-probe-${prefix}-hit`).textContent = noRequests ? '—' : number(card.hitCount)
    $(`#v2-probe-${prefix}-miss`).textContent = noRequests ? '—' : number(card.missCount)
    $(`#v2-probe-${prefix}-unknown`).textContent = noRequests ? '—' : number(card.unknownCount)
    $(`#v2-probe-${prefix}-tokens`).textContent = noRequests
      ? '本页无探活请求'
      : `缓存读取 ${probeTokenSummary(card.cacheReadTokens, card.cacheReadKnownCount)} · 重新计费 ${probeTokenSummary(card.rebilledInputTokens, card.rebilledKnownCount)}`
  }
}
