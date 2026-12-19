import { time } from './format.js'
import { cardNumber, previewCards, number, usdText } from './display-values.js'

export function runtimeCards($, summary, initialParallelRead = false) {
  const apiKeyCount = $('#oauth-api-key-schedulable')
  if (apiKeyCount) {
    cardNumber(apiKeyCount, summary.apiKeySchedulableCount, number(summary.apiKeySchedulableCount), initialParallelRead)
    apiKeyCount.dataset.value = String(summary.apiKeySchedulableCount ?? 0)
  }
  $('#oauth-runtime-consumed').textContent = summary.consumedApiAmountUsd == null ? '暂不可计算' : usdText(summary.consumedApiAmountUsd, 3)
  $('#oauth-runtime-state').textContent = `${summary.sampledAt ? time(summary.sampledAt) : '尚无采样'}${summary.warning ? ` · ${summary.warning}` : ''}`
  const points = Array.isArray(summary.history) ? summary.history : []
  const latestSampleSpeed = points.at(-1)?.sampleApiAmountUsdPerHour
  $('#oauth-runtime-sample-speed').textContent = latestSampleSpeed == null || !Number.isFinite(Number(latestSampleSpeed)) ? '暂不可计算' : usdText(latestSampleSpeed, 2)
  return points
}

previewCards(runtimeCards)
