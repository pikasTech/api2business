import { boot, $, requestJson } from './app.js'
import { time, escapeHtml } from './format.js'
import { number } from './display-values.js'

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
      renderLottery(await requestJson('/api/lottery?view=summary', { refresh: true }))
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

boot(lotteryPage)
