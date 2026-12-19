import { time } from './format.js'
import { cardNumber, previewCards, number, cny, usdText } from './display-values.js'
import { finiteChartValue } from './history-chart.js'

export function upstreamCards($, summary) {
  const points = Array.isArray(summary.history) ? summary.history : []
  const total = Number(summary.totalRemainingCny), schedulable = Number(summary.schedulableRemainingCny)
  const known = summary.totalRemainingCny != null && Number.isFinite(total)
  const totalText = known ? cny(total) : '—'
  cardNumber($('#quota-ring-ratio'), summary.totalRemainingCny, totalText)
  $('#quota-total').textContent = totalText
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
  $('#quota-monitor-state').textContent = `${summary.sampledAt ? time(summary.sampledAt) : '尚无采样'} · ${number(summary.knownWallets)} 个钱包余额已知${summary.warning ? ` · ${String(summary.warning).replaceAll('个 wallet ', '个钱包')}` : ''}`
  return { points, known, total }
}

previewCards(upstreamCards)
