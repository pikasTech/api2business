import { markRankingSummary, renderRankingSummary, rankingToday, validRanking } from './ranking-summary.js'

// Cards can paint before the chart and table code arrives. No second request,
// no previous user's data and no mislabelling yesterday's snapshot as today.
if (globalThis.__a2bFilled) markRankingSummary()
else globalThis.__a2bOnSummary?.((ranking, days, exclude) => {
  if (ranking?.excludeInternal !== exclude || !ranking.totals || !validRanking({ ranking }, days)) return
  const { trend } = ranking
  if (trend.endDate !== rankingToday(trend) || ranking.endDate !== trend.endDate) return
  renderRankingSummary(selector => document.querySelector(selector), ranking, true)
}).catch(() => console.warn('用量摘要提前渲染失败，页面将继续校验完整响应'))
