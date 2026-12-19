import { boot, $, requestJson } from './app.js'
import { time, escapeHtml } from './format.js'
import { cny } from './display-values.js'
import { renderPager } from './pager.js'

export function operatingDay() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

let cashPage = 1
let auditPage = 1
let procurementPage = 1
let procurementBudget = null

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
    for (const [button, delta] of /** @type {const} */ ([['prev', -1], ['next', 1]])) {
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

boot(operationsPage)
