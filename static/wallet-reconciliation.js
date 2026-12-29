import { decimal, escapeHtml, time } from './format.js'

function amount(x) {
  if (x == null) return '—'
  if (x !== 0 && Math.abs(x) < 0.0001) return x < 0 ? '−<0.0001' : '<0.0001'
  return decimal(4, 2).format(x)
}
const count = x => x == null ? '—' : decimal(0).format(x)
const label = w => escapeHtml(w.wallet.replace(/^https?:\/\//, ''))
const range = w => time(w.firstAt) + ' 至 ' + time(w.lastAt)
const pair = (a,b) => count(a) + ' / ' + count(b)

function evidence(w, report) {
  const keys = report.today?.filter(k => w.accountIds.includes(k.accountId)) ?? []
  const listed = w.ledgerEntries.map(e => time(e.at) + ' ¥' + amount(e.amountCny))
  return `<div class="reconcile-evidence">
    <strong>${label(w)} · 北京时间 ${range(w)}</strong>
    ${w.partial ? `<p>全期实扣下限 ${amount(w.debit)} · 全期差额未知。表内差额、应扣和实扣仅统计计价完整的 ${w.partial.pricedIntervals}/${w.partial.totalIntervals} 段，充值列为全期。</p>` : ''}
    <p>期初 ${amount(w.opening)} · 期末 ${amount(w.closing)} · ${count(w.samples)} 次有效采样 · 最长间隔 ${w.maxGapMinutes} 分钟 · ${count(w.requests)} 次请求</p>
    <p>账号 ${w.accountIds.map(id => '#' + id).join('、') || '—'} ${w.missingAccountIds.length ? ' · 计价缺失 #' + w.missingAccountIds.join('、#') : ''}</p>
    <p>充值记录 ${w.recharges.map(r => time(r.at) + ' +' + amount(r.amountUsd)).join('，') || '无充值'} · 充值段应扣 ${amount(w.rechargeExpected)}</p>
    <p>人民币充值账本 · ${report.ledgerAvailable ? listed.join('，') || '无同期记录' : '暂不可读'}（仅供核对）</p>
    <strong>今日账号对照 · 每项按本地 / 上游排列</strong>
    <p>本地从北京时间零点算至账号采样时刻，按当前倍率估算。上游按其今日统计，时区可能不同。</p>
    ${keys.map(k => `<p>#${k.accountId} · ${time(k.at)} · 请求 ${pair(k.requests,k.upstreamRequests)} · Token ${pair(k.tokens,k.upstreamTokens)} · 费用 ${amount(k.expected)} / ${amount(k.upstreamCost)}</p>`).join('') || '<p>暂无可对照的当日数据</p>'}
    <strong>差额最大的下降时段 · 最多五段</strong>
    ${w.intervals.map(i => `<p>${time(i.from)} 至 ${time(i.at)} · 余额 ${amount(i.opening)} → ${amount(i.closing)} · 应扣 ${amount(i.expected)} · 差额 +${amount(i.difference)} · ${count(i.requests)} 次请求 ${i.usage.map(a => '#' + a.accountId + ' × ' + amount(a.rate)).join('，')}</p>`).join('') || '<p>无可列出的正差额时段</p>'}
  </div>`
}

const titles = ['钱包', '差额', '实扣下限', '应扣', '充值额 · 次数', '无请求时下降', '有效采样', '覆盖时间（北京）']
export function reconciliationTable(report, filter, expanded) {
  const rows = report.wallets.flatMap((w,index) => {
    const priced = w.partial ?? w
    if (filter === 'positive' && !(priced.difference > 0)) return []
    if (filter === 'missing' && !w.issues.length) return []
    const open = expanded === index
    const values = [
      `<button type="button" data-wallet-index="${index}" aria-expanded="${open}">${open ? '−' : '+'} ${label(w)}</button>`,
      (w.partial ? `<span>仅 ${w.partial.pricedIntervals}/${w.partial.totalIntervals} 段 · </span>` : '') +
        (priced.difference == null ? escapeHtml(w.issues.join('、')) : priced.difference > 0
        ? `<strong class="reconcile-positive">+${amount(priced.difference)}</strong>` : amount(priced.difference)),
      amount(priced.debit), amount(priced.expected), amount(w.rechargeUsd) + ' · ' + w.rechargeCount + ' 次',
      amount(w.idleDebit), count(w.samples), range(w),
    ]
    return [`<tr>${values.map((v,i) => `<td data-label="${titles[i]}">${v}</td>`).join('')}</tr>
      ${open ? `<tr><td colspan="${titles.length}">${evidence(w, report)}</td></tr>` : ''}`]
  })
  if (!rows.length) return '<p>当前范围没有匹配的钱包</p>'
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${titles.map(t => '<th>' + t + '</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
}

export function bindReconciliation(requestJson) {
  const root = document.querySelector('#reconciliation')
  if (!root || root.dataset.bound) return
  root.dataset.bound = '1'
  const state = root.querySelector('#reconcile-state')
  const results = root.querySelector('#reconcile-results')
  const refresh = root.querySelector('#reconcile-refresh')
  const days = root.querySelector('#reconcile-days')
  const filter = root.querySelector('#reconcile-filter')
  let report, expanded
  function render() {
    if (report) results.innerHTML = reconciliationTable(report, filter.value, expanded)
  }
  async function load() {
    if (refresh.disabled) return
    days.disabled = refresh.disabled = true
    expanded = report = null
    results.replaceChildren()
    state.textContent = '正在对齐实测余额与用量…'
    try {
      report = await requestJson('/api/upstreams/wallet-reconciliation?days=' + days.value, { refresh: true }, 60000)
      const rows = report.wallets
      const excess = rows.filter(w => w.difference > 0)
      const partial = rows.filter(w => w.partial?.difference > 0).length
      state.textContent = `截至 ${time(report.end)}（北京） · ${rows.length} 个钱包 · ${excess.length} 个全期正差额，合计 +${amount(excess.reduce((s,w) => s+w.difference,0))} · ${rows.filter(w => w.issues.length).length} 个数据不足，其中 ${partial} 个部分时段为正`
      render()
    } catch (error) {
      state.textContent = '对账未完成，请重新对账。' + (error instanceof Error ? error.message : '')
    } finally { days.disabled = refresh.disabled = false }
  }
  results.addEventListener('click', event => {
    const button = event.target.closest('[data-wallet-index]')
    if (!button) return
    const index = Number(button.dataset.walletIndex)
    expanded = index === expanded ? null : index
    const top = results.firstElementChild.scrollTop
    render()
    results.firstElementChild.scrollTop = top
    results.querySelector('[data-wallet-index="' + index + '"]')?.focus({ preventScroll: true })
  })
  filter.addEventListener('change', () => { expanded = null; render() })
  days.addEventListener('change', load)
  refresh.addEventListener('click', load)
  root.addEventListener('toggle', () => { if (root.open && !report) load() })
  if (location.hash === '#reconciliation') root.open = true
}
