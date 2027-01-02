import { decimal, escapeHtml, time } from './format.js'

function amount(x) {
  if (x == null) return '—'
  if (x !== 0 && Math.abs(x) < 0.000001) return x < 0 ? '−&lt;0.000001' : '&lt;0.000001'
  return decimal(Math.abs(x) < 0.01 ? 6 : 4, 2).format(x)
}
const count = x => x == null ? '—' : decimal(0).format(x)
const signed = (x, format) => (x > 0 ? '+' : '') + format(x)
const label = w => escapeHtml(w.wallet.replace(/^https?:\/\//, ''))
const range = (first,last) => first && last ? time(first) + ' 至 ' + time(last) : '—'
const accounts = ids => ids.map(id => '#' + id).join('、') || '—'

function counters(k, name) {
  const values = [
    ['请求', k.requests, k.upstreamRequests, k.requestDifference, count],
    ['输入', k.inputTokens, k.upstreamInputTokens, k.inputDifference, count],
    ['输出', k.outputTokens, k.upstreamOutputTokens, k.outputDifference, count],
    ['总 Token', k.tokens, k.upstreamTokens, k.tokenDifference, count],
    ['基础费用', k.basis, k.upstreamBasis, k.basisDifference, amount],
    ['扣费', k.expected, k.upstreamCost, k.costDifference, amount],
  ]
  return `<table class="reconcile-counts" aria-label="${name} 的今日用量与费用">
      <thead><tr><th>项目</th><th>本地</th><th>上游</th><th>上游减本地</th></tr></thead>
      <tbody>${values.map(([name,local,upstream,diff,format]) =>
        `<tr><th scope="row">${name}</th><td>${format(local)}</td><td>${format(upstream)}</td><td>${signed(diff, format)}</td></tr>`).join('')}</tbody>
    </table>`
}

function repeatedUsage(k) {
  const name = '同钱包相同统计 · ' + accounts(k.accountIds)
  return `<div class="reconcile-joint">
    <strong>${name}</strong>
    <p>这些账号收到相同的上游数据。下表用本地合计对照一份上游统计，请勿累加单账号差额。</p>
    <p>各账号采样时间 ${range(k.firstAt,k.lastAt)}</p>
    ${counters(k, name)}
  </div>`
}

function historicRates(history) {
  if (!history) return ''
  const bands = history.bands.map(b => `倍率 ${amount(b.rate)} · ${count(b.requests)} 次 · 应扣 ${amount(b.expected)}`)
  return `<div class="reconcile-history"><strong>按历史倍率复核</strong>
    <p>${bands.join('，')}</p>
    <p>${history.expected == null
      ? `覆盖 ${count(history.coveredRequests)}/${count(history.requests)} 次。完整区间的请求数或基础费用与当日记录不一致，暂不算全日差额。`
      : `按分段倍率应扣 ${amount(history.expected)} 美元，上游减应扣 ${signed(history.costDifference, amount)} 美元。`}</p>
  </div>`
}

function dailyAccount(k, open, repeated, history) {
  const raw = k.rawCostDifference === undefined ? k.costDifference : k.rawCostDifference
  const cost = repeated ? '扣费见联合对照' : history && k.historical
    ? '历史倍率差 ' + signed(k.costDifference, amount)
    : (history ? '当前倍率扣费差 ' + signed(raw, amount) + ' · 历史倍率差 ' + signed(history.costDifference, amount)
    : (k.priceAdjustment || k.extraUsage ? '剩余差额 ' : '扣费 ') + signed(k.costDifference, amount))
  const changes = [
    k.priceAdjustment && !k.historical ? '计价调整 ' + signed(k.priceAdjustment,amount) : '',
    k.extraUsage ? (k.extraUsage > 0 ? '上游多报用量估算 ' : '上游少报用量调整 ') + amount(k.extraUsage) : '',
    k.historical ? '已按分段倍率计算' : '',
  ].filter(Boolean)
  return `<details data-reconcile-account="${k.accountId}" class="reconcile-key" ${open ? 'open' : ''}>
    <summary>#${k.accountId}${repeated ? '（相同统计）' : ''} · 请求 ${signed(k.requestDifference, count)} · Token ${signed(k.tokenDifference, count)} · ${cost}</summary>
    ${changes.length || repeated ? `<p>原始扣费差 ${signed(raw,amount)} · ${repeated ? '仅计联合结果' : changes.join(' · ')}</p>` : ''}
    <p>截至 ${time(k.at)} · 当前倍率 ${amount(k.rate)}${k.reportedToday ? '' : ' · 旧缓存未标明统计来源'}</p>
    ${historicRates(history)}
    ${counters(k, '账号 ' + k.accountId)}
    <p>本地总量含缓存读写 ${count(k.cacheTokens)} Token。</p>
    ${k.basisImpact != null && k.rateResidual != null
      ? `<p>原始差额拆分 · 基础费用差对应 ${signed(k.basisImpact, amount)} 美元。上游实扣与折算值相差 ${signed(k.rateResidual, amount)} 美元。</p>` : ''}
  </details>`
}

function adjusted(w) {
  return !!(w.review?.prices.length || w.review?.extras.length || w.review?.history?.length)
}

function priceLabel(p) {
  if (p.kind === 'unbilled') return '客户零扣费，上游有成本'
  if (p.kind === 'longInput') return p.amountUsd < 0 ? '长输入成本下调' : '长输入附加费'
  return '输入、输出与缓存重计'
}

function historyLabel(h) {
  const direction = h.tokenDifference > 0 ? '多' : '少'
  const tokens = count(Math.abs(h.tokenDifference))
  if (h.requestDifference === 0) return `请求数相同，上游${direction}记 ${tokens} Token`
  return `上游比本地${direction} ${count(Math.abs(h.requestDifference))} 次请求、${tokens} Token`
}

function reviewBreakdown(w) {
  const r = w.review
  if (!r || !(adjusted(w) || r.rechargeExcluded)) return ''
  const net = (w.partial ?? w).difference
  return `<div class="reconcile-history">
    <strong>${w.partial ? '可比区间' : '钱包'}原差额 ${signed(r.rawDifference,amount)} → 剩余 ${signed(net,amount)}</strong>
    ${r.rechargeExcluded ? `<p>加回充值段原应扣 ${amount(r.rechargeExcluded)}，该段消费单列。</p>` : ''}
    ${r.prices.map(p=>`<p>#${p.accountId} · ${priceLabel(p)} · 应扣调整 ${signed(p.amountUsd,amount)}</p>`).join('')}
    ${(r.history || []).map(h=>`<p>#${h.accountId} · ${h.requestDifference === 0 ? '用量差异' : h.beforeImport ? '接入前上游用量，授权待核' : h.amountUsd < 0 ? '上游少报，客户扣费待核' : '上游额外用量'} · 应扣调整 ${signed(h.amountUsd,amount)} · ${range(h.from,h.at)}。${historyLabel(h)}。按整段计一次。</p>`).join('')}
    ${r.extras.map(e=>`<p>#${e.accountId} · 上游多报用量估算 ${amount(e.amountUsd)} · ${range(e.from,e.at)}，逐笔归属待确认。</p>`).join('')}
  </div>`
}

function evidence(w, report) {
  const keys = report.today?.filter(k => w.accountIds.includes(k.accountId)) ?? []
  const groups = report.repeatedToday?.filter(g => g.wallet === w.wallet) ?? []
  const repeatedIds = new Set(groups.flatMap(g => g.accountIds))
  const history = new Map(report.rateHistory?.map(h => [h.accountId,h]))
  const firstHistory = keys.findIndex(k => k.priceAdjustment || k.extraUsage || history.has(k.accountId))
  const listed = w.ledgerEntries.map(e => time(e.at) + ' ¥' + amount(e.amountCny))
  const priced = w.partial
  const gap = w.unpriced
  const unavailable = report.today === null ? '今日对照暂不可用，可重新对账。' : '暂无可对照的当日数据。'
  return `<div class="reconcile-evidence">
    <section>
      <strong>余额与充值 · ${label(w)}</strong>
      ${reviewBreakdown(w)}
      <p>期初 ${amount(w.opening)} · 期末 ${amount(w.closing)} · 实扣下限 ${amount(w.debit)} · ${count(w.samples >= 2 ? w.requests : null)} 次请求</p>
      <p>最长采样间隔 ${w.samples >= 2 ? w.maxGapMinutes + ' 分钟' : '—'} · 窗口内账号 ${accounts(w.accountIds)}</p>
      ${priced ? `<p>全期差额未知。表内实扣、应扣和差额仅统计计价完整的 ${priced.pricedIntervals}/${priced.totalIntervals} 段。充值列为全期。</p>` : ''}
      ${gap ? `<p>排除 ${gap.intervals} 段，共 ${count(gap.requests)} 次请求，余额下降 ${amount(gap.debit)}。缺价账号 ${accounts(w.missingAccountIds)} · ${escapeHtml(gap.reasons.join('、'))}</p>` : ''}
      <strong>充值记录 · 同段应扣 ${amount(w.rechargeExpected)}</strong>
      ${w.recharges.map(r => `<p>${range(r.from,r.at)} · +${amount(r.amountUsd)} · ${count(r.requests)} 次请求 · 应扣 ${amount(r.expected)}${r.expected == null ? '' : ` · 估算到账 ${amount(r.amountUsd + r.expected)}`}</p>`).join('') || `<p>${w.samples >= 2 ? '未观测到余额上涨' : '采样不足'}</p>`}
      <p>人民币充值账本 · ${report.ledgerAvailable ? listed.join('，') || '无同期记录' : '暂不可读'}（仅供核对）</p>
      ${w.idleIntervals ? `<strong>无本地用量时下降 · ${w.idleIntervals} 段合计 ${amount(w.idleDebit)}</strong>
        <p>最多列五段。段末采样账号只表示核对范围。</p>
        ${w.idleDrops.map(d => `<p>${range(d.from,d.at)} · 下降 ${amount(d.amountUsd)} · ${accounts(d.sampleAccountIds)}</p>`).join('')}` : ''}
      <strong>正差额最大的下降时段 · 最多五段</strong>
      ${w.review?.history?.length ? '<p>以下分段保留原始线索，整段调整已计入钱包，未分摊到各次采样。</p>' : ''}
      ${w.intervals.map(i => `<p>${range(i.from,i.at)} · 余额 ${amount(i.opening)} → ${amount(i.closing)} · 应扣 ${amount(i.expected)} · 差额 +${amount(i.difference)} · ${count(i.requests)} 次请求 ${i.usage.map(a => '#' + a.accountId + ' × ' + amount(a.rate)).join('，')}</p>`).join('') || '<p>无可列出的正差额时段</p>'}
    </section>
    <section>
      <strong>今日账号对照 · 上游减本地</strong>
      <p>本地从北京时间零点算至账号采样时刻。上游时区可能不同。缺失项显示为 —。</p>
      ${groups.map(repeatedUsage).join('')}
      ${keys.map((k,i) => dailyAccount(k, !groups.length && i === Math.max(0, firstHistory), repeatedIds.has(k.accountId), history.get(k.accountId))).join('') || `<p>${unavailable}</p>`}
    </section>
  </div>`
}

const titles = ['钱包', '剩余差额', '原差额', '实扣下限', '可比应扣', '充值额 · 次数', '无用量时下降', '有效采样', '覆盖时间（北京）']
function matchesEvidence(w, report, filter) {
  if (filter === 'adjusted') return adjusted(w)
  if (filter === 'repeated') return report.repeatedToday?.some(g => g.wallet === w.wallet)
  if (filter === 'history') return report.rateHistory?.some(h => w.accountIds.includes(h.accountId))
  return true
}

export function reconciliationTable(report, filter, expanded, search = '') {
  const query = search.trim().toLowerCase()
  const account = query.replace(/^#/, '')
  const rows = report.wallets.flatMap((w,index) => {
    const priced = w.partial ?? w
    if (filter === 'positive' && !(priced.difference > 0)) return []
    if (filter === 'missing' && !w.issues.length) return []
    if (!matchesEvidence(w,report,filter)) return []
    if (filter === 'idle' && !(w.idleDebit > 0)) return []
    if (filter === 'unpriced' && !w.unpriced) return []
    if (query && !w.wallet.toLowerCase().includes(query) && !w.accountIds.some(id => String(id) === account)) return []
    const open = expanded === index
    const values = [
      `<button type="button" data-wallet-index="${index}" aria-expanded="${open}" data-wallet-name="${label(w)}">${open ? '−' : '+'} ${label(w)}</button>`,
      (w.partial ? `<span>仅 ${w.partial.pricedIntervals}/${w.partial.totalIntervals} 段 · </span>` : '') +
        (priced.difference == null ? escapeHtml(w.issues.join('、')) : priced.difference > 0
        ? `<strong class="reconcile-positive">+${amount(priced.difference)}</strong>` : amount(priced.difference)),
      signed(w.review?.rawDifference, amount), amount(priced.debit), amount(priced.expected), w.samples < 2 ? '—' : amount(w.rechargeUsd) + ' · ' + w.rechargeCount + ' 次',
      amount(w.idleDebit), count(w.samples), range(w.firstAt,w.lastAt),
    ]
    return [`<tr>${values.map((v,i) => `<td data-label="${titles[i]}">${v}</td>`).join('')}</tr>
      ${open ? `<tr><td colspan="${titles.length}">${evidence(w, report)}</td></tr>` : ''}`]
  })
  if (!rows.length) return '<p>当前范围没有匹配的钱包</p>'
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${titles.map(t => '<th>' + t + '</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
}

export function reconciliationSummary(report) {
  const t = report.walletTotals
  const latency = report.timing ? ` · 耗时 ${count(report.timing.totalMs)} 毫秒，其中排队 ${count(report.timing.queueMs)} 毫秒` : ''
  const gross = t.estimatedGross == null ? '' : '，估算到账 ' + amount(t.estimatedGross)
  const partial = t.partialPositive == null ? '' : ' · 部分可比另计 ' + amount(t.partialPositive)
  const warnings = report.warnings?.length ? " · " + report.warnings.join(" · ") : ""
  return `截至 ${time(report.end)}（北京） · ${t.comparable}/${report.wallets.length} 个钱包全期可比 · 正差额 ${amount(t.rawPositive)} → ${amount(t.positive)} 美元${partial} · 充值 ${count(t.rechargeCount)} 次，净增 ${amount(t.rechargeUsd)}${gross}${latency}`.replaceAll('&lt;', '<') + warnings
}

export function bindReconciliation(requestJson) {
  const root = document.querySelector('#reconciliation')
  if (!root) return
  if (!(root instanceof HTMLDetailsElement)) throw new Error('钱包对账需要 details#reconciliation')
  if (root.dataset.bound) return
  const state = root.querySelector('#reconcile-state')
  const results = root.querySelector('#reconcile-results')
  const refresh = root.querySelector('#reconcile-refresh')
  const shortcuts = [...root.querySelectorAll('button')].filter(button => button.hasAttribute('data-reconcile-filter'))
  const periods = root.querySelector('#reconcile-days')
  const filter = root.querySelector('#reconcile-filter')
  const search = root.querySelector('#reconcile-search')
  if (!(refresh instanceof HTMLButtonElement) || !(filter instanceof HTMLSelectElement)
    || !(search instanceof HTMLInputElement) || !state || !periods || !results) {
    throw new Error('钱包对账控件缺失或类型错误，请核对刷新、范围、搜索、周期、状态和结果区')
  }
  root.dataset.bound = '1'
  let report, expanded, current, days = '1'
  const render = () => {
    if (report) results.innerHTML = reconciliationTable(report, filter.value, expanded, search.value)
  }
  const load = async () => {
    const request = current = Symbol()
    refresh.disabled = true
    for (const button of shortcuts) button.hidden = true
    expanded = report = null
    results.replaceChildren()
    state.textContent = '正在对齐实测余额与用量…'
    try {
      const data = await requestJson('/api/upstreams/wallet-reconciliation?days=' + days, { refresh: true }, 60000)
      if (request !== current) return
      report = data
      for (const button of shortcuts) {
        if (button.dataset.reconcileFilter === 'adjusted') {
          const n = report.wallets.filter(adjusted).length
          button.hidden = !n
          button.textContent = '查看 ' + n + ' 个计价调整钱包'
          continue
        }
        const joint = button.dataset.reconcileFilter === 'repeated'
        const n = (joint ? report.repeatedToday : report.rateHistory)?.length
        button.hidden = !n
        button.textContent = joint ? `查看 ${n} 组相同统计` : `查看 ${n} 个历史倍率账号`
      }
      state.textContent = reconciliationSummary(report)
      render()
    } catch (error) {
      if (request !== current) return
      state.textContent = '对账未完成，请重新对账。' + (error instanceof Error ? error.message : String(error))
    } finally { if (request === current) refresh.disabled = false }
  }
  results.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest('[data-wallet-index]')
    if (!(button instanceof HTMLButtonElement)) return
    const index = Number(button.dataset.walletIndex)
    expanded = index === expanded ? null : index
    const top = results.firstElementChild.scrollTop
    render()
    results.firstElementChild.scrollTop = top
    const restored = results.querySelector('[data-wallet-index="' + index + '"]')
    if (restored instanceof HTMLElement) restored.focus({ preventScroll: true })
  })
  for (const button of shortcuts) button.addEventListener('click', () => {
    filter.value = button.dataset.reconcileFilter
    search.value = ''
    expanded = report.wallets.findIndex(w => matchesEvidence(w,report,filter.value))
    render()
  })
  filter.addEventListener('change', () => { expanded = null; render() })
  search.addEventListener('input', () => { expanded = null; render() })
  periods.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest('[data-days]')
    if (!(button instanceof HTMLButtonElement) || days === button.dataset.days) return
    days = button.dataset.days
    for (const b of periods.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button))
    load()
  })
  refresh.addEventListener('click', load)
  root.addEventListener('toggle', () => { if (root.open && !report && !refresh.disabled) load() })
  if (location.hash === '#reconciliation' || root.open) {
    root.open = true
    load()
  }
}
