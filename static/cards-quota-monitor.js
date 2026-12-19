import { cardNumber, previewCards, cny } from './display-values.js'

export function quotaAssets($, total, status) {
  const valid = total != null && Number.isFinite(Number(total))
  cardNumber($('#quota-monitor-state'), valid ? total : null, `上游总资产 ${valid ? cny(total) : '—'} · ${status}`)
}

previewCards(($, summary) => quotaAssets($, summary.totalRemainingCny, '正在整理钱包用量…'))
