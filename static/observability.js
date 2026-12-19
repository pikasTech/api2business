import { boot, requestJson } from './app.js'
import { decimal, fullTime, coveragePercent } from './format.js'

void boot()

const $ = id => document.getElementById(id)
const selectBox = id => /** @type {HTMLSelectElement} */ ($(id))
const button = id => /** @type {HTMLButtonElement} */ ($(id))
const accountFilter = /** @type {HTMLInputElement} */ ($('ob-account'))
const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const number = (value, digits = 2) => value == null ? '未知' : decimal(digits, 0).format(Number(value))
const timeIn = (value, timeZone) => value ? fullTime(new Date(value), timeZone) : '无证据'
const time = value => timeIn(value, 'Asia/Shanghai')
const status = value => ({ met:'达标', missed:'未达标', insufficient_data:'覆盖不足' })[value] ?? '未知'
const grade = slo => `<span class="${slo.status === 'met' ? 'slo-good' : 'slo-warn'}">${status(slo.status)}</span>`
const money = value => value == null ? '未知' : `¥ ${number(value, 4)}`
const coverageText = (value, missing) => value == null ? '未知' : `${coveragePercent(value, missing)}${missing ? ` · 缺 ${number(missing, 0)} 条` : ''}`
const reasonText = value => ({ provider_rate_missing:'供应商倍率缺失', historical_provider_rate_missing:'请求时点前无历史倍率',
  billing_fields_missing:'账务字段缺失', unknown_missing_cost_evidence:'成本证据不足' })[value] ?? value
let report, page = 1
accountFilter.value=new URL(location.href).searchParams.get('account') ?? ''
function wallets() {
  if (!report) return
  const filter = selectBox('ob-filter').value
  const account = accountFilter.value.trim()
  const matching = account ? report.wallets.wallets.filter(row => row.accountIds.some(id => String(id) === account)) : report.wallets.wallets
  const rows = matching.filter(row => filter === 'all' || filter === 'unknown' && row.state === 'unknown' || filter === 'stale' && row.freshness === 'stale' || filter === 'shared' && row.accountIds.length > 1)
  const pages = Math.max(1, Math.ceil(rows.length / 10)); page = Math.max(1, Math.min(page, pages))
  $('ob-page').textContent = `${page} / ${pages} · ${rows.length} 个钱包`
  button('ob-prev').disabled = page <= 1; button('ob-next').disabled = page >= pages
  $('ob-wallets').innerHTML = rows.slice((page-1)*10,page*10).map(row => `<tr><td>${escape(row.walletKey)}<small>${escape(row.accountIds.join('、'))} · ${escape(row.platforms.join('、'))}</small></td><td>${row.state === 'unlimited' ? '无限额' : number(row.remainingUsd, row.remainingUsd != null && Math.abs(row.remainingUsd) < 0.01 ? 6 : 2)}</td><td>${escape(({unknown:'未知',known:'有余额',zero:'真实零',debt:'欠额',unlimited:'无限额'})[row.state])} · ${escape(({fresh:'新鲜',stale:'陈旧',unknown:'新鲜度未知'})[row.freshness])}${row.conflictingBalances ? '<small>账号证据不一致，按钱包规则选择</small>' : ''}</td><td>${row.sourceAccountId ? `账号 ${escape(row.sourceAccountId)}` : '—'}<small>${escape(time(row.sourceAt))}</small></td><td>${row.lastAttemptOk == null ? '未采样' : row.lastAttemptOk ? '成功' : '失败，保留历史余额'}<small>${escape(time(row.lastAttemptAt))}</small></td></tr>`).join('') || '<tr><td colspan="5">暂无匹配的钱包</td></tr>'
}
function probeDistribution(title, rows) {
  const values = Array.isArray(rows) ? rows : []
  return `<article class="probe-card"><h3>${escape(title)}</h3><ol>${values.map(row =>
    `<li><strong>${escape(row.label ?? row.key)}</strong><br>${money(row.costCny)} · 成本覆盖 ${escape(coverageText(row.coveragePercent, row.missingRecords))} · 占比 ${row.costSharePercent == null ? '未知' : `${number(row.costSharePercent, 1)}%`}<br><span class="probe-meta">${number(row.requests, 0)} 次请求 · ${number(row.activeAccountCount, 0)} 个账号</span></li>`
  ).join('') || '<li>暂无探活记录</li>'}</ol></article>`
}
function renderProbe(data) {
  const tz = data.timezone || 'Asia/Shanghai'
  const current = data.days?.at(-1)
  const budget = data.budget || {}
  const budgetLabel = budget.status === 'exceeded' ? '超出阈值' : budget.status === 'within' ? '阈值内' : '覆盖不足'
  $('ob-probe-state').textContent = `${timeIn(data.asOf, tz)}（${tz}） · 近 ${number(data.days?.length ?? 0, 0)} 个自然日 · 探活身份口径`
  $('ob-probe-summary').innerHTML = `<article><span>今日探活成本</span><strong>${money(current?.costCny ?? current?.knownCostCny)}</strong><small class="probe-meta">${current?.dayComplete ? '完整日' : `截至 ${escape(timeIn(data.asOf, tz))}`}${current?.costCny == null ? ` · 已知部分，覆盖 ${escape(coverageText(current?.coveragePercent, current?.missingRecords))}` : ''}</small></article><article><span>窗口已知成本</span><strong>${money(data.summary?.knownCostCny)}</strong><small class="probe-meta">${data.summary?.costCny == null ? '完整成本未知' : '窗口成本已对账'}</small></article><article><span>成本记录覆盖率</span><strong>${coverageText(data.coverage?.coveragePercent, data.coverage?.missingRecords)}</strong><small class="probe-meta">${Object.entries(data.coverage?.missingReasons ?? {}).map(([reason,count]) => `${escape(reasonText(reason))} ${number(count,0)}`).join(' · ') || '无缺失原因'}</small></article><article><span>预算 / 趋势</span><strong class="${budget.status === 'exceeded' ? 'slo-warn' : 'slo-good'}">${escape(budgetLabel)}</strong><small class="probe-meta">评估日 ${escape(budget.evaluationDay ?? '未知')} · 预算 ${budget.dailyBudgetCny == null ? '未配置' : money(budget.dailyBudgetCny)} · 趋势倍数 ${number(budget.trendFactor)}</small></article>`
  $('ob-probe-days').innerHTML = (data.days ?? []).map(day => `<tr><td>${escape(day.day)}</td><td>${number(day.requests, 0)}</td><td>${number(day.inputTokens, 0)} / ${number(day.outputTokens, 0)}</td><td>${day.costCny == null ? `未知 <span class="probe-meta">(已知 ${money(day.knownCostCny)})</span>` : money(day.costCny)}</td><td>${number(day.activeAccountCount, 0)}</td><td>${escape(coverageText(day.coveragePercent, day.missingRecords))}</td><td>${day.dayComplete ? '完整日' : `部分日<br><span class="probe-meta">${escape(timeIn(data.asOf, tz))}</span>`}</td></tr>`).join('') || '<tr><td colspan="7">暂无探活记录；未知不等于零成本。</td></tr>'
  const recommendationList = budget.status === 'exceeded' && Array.isArray(budget.recommendations)
    ? `<ol class="probe-recommendations">${budget.recommendations.map(item => `<li><strong>${escape(item.title)}</strong>：${escape(item.action)} 预计节省 ${item.estimatedSavingCny == null ? '未知' : money(item.estimatedSavingCny)}（${number(item.expectedSavingPercent, 0)}%）。</li>`).join('')}</ol>` : ''
  const basisText = ({ exact:'全量成本已对账', estimated:'按记录覆盖率折算', known_only:'仅已知成本下限' })[budget.evaluationBasis] ?? '仅已知成本下限'
  $('ob-probe-budget').innerHTML = `<strong>预算与趋势判断</strong><br>评估日 ${escape(budget.evaluationDay ?? '未知')}${budget.evaluationDayComplete === false ? '（部分日）' : ''}：已知成本 ${money(budget.evaluationKnownCostCny ?? budget.evaluationCostCny)}，记录覆盖 ${escape(coverageText(budget.evaluationCoveragePercent ?? null, null))}，按覆盖折算 ${money(budget.evaluationEstimatedCostCny)}（${escape(basisText)}）；近 7 个完整基准日中位数 ${money(budget.baseline7dMedianCny)}（${number(budget.baseline7dDays, 0)} 天）；趋势阈值 ${money(budget.trendThresholdCny)}。<br>${escape(budget.policy ?? '')}${budget.recommendationsAdditive === false ? ` ${escape(budget.recommendationBasis ?? '')}` : ''}${recommendationList}`
  const distribution = data.distribution ?? {}
  $('ob-probe-distribution').innerHTML = probeDistribution('按账号', distribution.byAccount)
    + probeDistribution('按账号分组', distribution.byGroup) + probeDistribution('按平台', distribution.byPlatform)
    + probeDistribution('按模型', distribution.byModel) + probeDistribution('按上游', distribution.byUpstream)
}
// The frozen report already carries the aggregate and the bounded failure
// samples. Opening these details must never issue a live request.
function httpEvidence(api) {
  const ms = value => value == null ? '未知' : number(value, 1) + ' ms'
  const routes = api.pathBreakdown ?? []
  const errors = api.httpFailures ?? []
  const missing = api.httpFailureSummary?.omitted ?? Math.max(0, (api.failed ?? 0) - errors.length)
  const lost = api.coverage
  const gap = lost?.coveredSeconds != null && lost.windowSeconds != null
    ? Math.max(0, lost.windowSeconds - lost.coveredSeconds) : null
  const info = '本窗口观测缺口 ' + (gap == null ? '未知' : number(gap, 2) + ' 秒')
    + ' · 观测写入失败 ' + number(lost?.failedWrites, 0) + ' 次'
    + (lost?.unlocatedFailedWrites ? ' · 另有 ' + number(lost.unlocatedFailedWrites, 0) + ' 次未确定时间' : '')
  const reminder = missing ? '<p class="slo-warn">另有 ' + number(missing, 0) + ' 条 5xx 未列出</p>' : ''
  const failureRows = errors.map(row =>
    '<li><b class="slo-warn">HTTP ' + number(row.status, 0) + '</b><code>' + escape(row.path) +
    '</code><span>' + escape(time(row.completed_at)) + ' · ' + ms(row.duration_ms) + '</span></li>').join('')
  const failureList = failureRows ? '<h3>5xx 记录 · 北京时间</h3><ul>' + failureRows + '</ul>' : ''
  const rows = routes.map(row =>
    '<li><code>' + escape(row.path) + '</code><span>' + number(row.requests, 0) + ' 次请求' +
    (row.failed ? ' · <b class="slo-warn">' + number(row.failed, 0) + ' 次 5xx</b>' : '') + '</span>' +
    '<span>P50 ' + ms(row.latency_p50_ms) + '</span><b>P95 ' + ms(row.latency_p95_ms) + '</b>' +
    '<span>最大 ' + ms(row.latency_max_ms) + '</span></li>').join('')
  return '<p>' + info + '</p>' + failureList + reminder + (rows
    ? '<h3>各接口耗时 · 按 P95 从高到低</h3><ul class="http-paths">' + rows +
      '</ul><p>仅统计服务端处理时间。含 :operation 的条目合并了多项操作。</p>'
    : '<p>这份报告没有分接口耗时数据。</p>')
}
function renderHttpEvidence() {
  const rows = $('ob-http-rows')
  if (!report || !$('ob-http').hasAttribute('open') || rows.dataset.ready === 'true') return
  rows.innerHTML = httpEvidence(report.api2business)
  rows.dataset.ready = 'true'
}
$('ob-http').addEventListener('toggle', renderHttpEvidence)
function render(data) {
  report=data
  const s=data.sub2api,a=data.api2business,c=data.cost,b=data.broker
  $('ob-report-id').textContent=data.id
  $('ob-http-count').textContent = '· ' + number(a.requests, 0) + ' 次请求 · ' + number(a.failed, 0) + ' 次 5xx'
  $('ob-http-count').classList.toggle('slo-warn', a.failed > 0)
  $('ob-http-rows').replaceChildren()
  delete $('ob-http-rows').dataset.ready
  renderHttpEvidence()
  $('observability-state').textContent=`${time(data.window.start)} — ${time(data.window.end)}（北京时间）`
  const percent = value => value == null ? '未知' : number(value) + '%'
  const card = (title, value, meta, lines, note) =>
    `<article class="slo-card"><h2>${title}</h2><div class="slo-value">${value}</div>
      <p class="slo-meta">${meta}</p>${lines.map(([label, amount]) =>
        `<div class="slo-line"><span>${label}</span><strong>${amount}</strong></div>`).join('')}
      <details class="slo-evidence"><summary>查看依据</summary><p class="slo-meta">${note}</p></details>
    </article>`
  $('ob-cards').innerHTML = card('Sub2API · 用户请求', `${percent(s.successSlo.value)} ${grade(s.successSlo)}`,
    `成功率目标 ${s.successSlo.comparison === 'gt' ? '&gt;' : '≥'} ${percent(s.successSlo.target)} · ${number(s.requests,0)} 个唯一请求`,
    [['失败 / 成功', `${number(s.failed,0)} / ${number(s.succeeded,0)}`],
      ['TTFT P95', `${s.ttftP95Ms == null ? '未知' : number(s.ttftP95Ms/1000) + ' 秒'} ${grade(s.ttftSlo)}`]],
    `TTFT 目标 ≤ ${number(s.ttftSlo.target/1000)} 秒<br>有效流式样本 ${number(s.ttftKnown,0)} / ${number(s.streaming,0)}
      <br>排除语音 ${number(s.excludedAudioRecords ?? 0,0)} 条 · 探活 ${number(s.excludedProbeRecords ?? 0,0)} 条<br>缺少 ID ${number(s.missingRequestIdRecords,0)} 条`)
    + card('Api2Business · 管理接口', `${percent(a.non5xxSlo.value)} ${grade(a.non5xxSlo)}`,
      `非 5xx 目标 ≥ ${percent(a.non5xxSlo.target)} · ${number(a.requests,0)} 个请求`,
      [['接口 P95', `${a.latency_p95_ms == null ? '未知' : number(a.latency_p95_ms) + ' ms'} ${grade(a.latencySlo)}`],
        ['历史观测覆盖', `${number(a.coverage.coveredSeconds/60,1)} / ${number(a.coverage.windowSeconds/60,1)} 分钟`]],
      `公网连通性需单独检查。<br>查询服务已运行 ${number(b.uptimeSeconds,0)} 秒<br>最近完成 ${escape(time(b.lastCompletedAt))}
        <br>最近失败 ${escape(time(b.lastErrorAt))}<br>状态采集 ${escape(time(b.observedAt))}`)
    + card('实际成本 · 证据覆盖', c.complete ? '¥ ' + number(c.totalCostCny) : '总成本未知',
      c.complete ? `同窗已对账成本 ¥ ${number(c.knownCostCny)}` : `已知部分 ¥ ${number(c.knownCostCny)}，缺少 ${number(c.missingRecords,0)} 条`,
      [['记录覆盖率', coveragePercent(c.coveragePercent, c.missingRecords)],['已知 / 总记录', `${number(c.knownRecords,0)} / ${number(c.records,0)}`]],
      `缺失 ${number(c.missingRecords,0)} 条。<br>分别保留 OAuth 未对账、缺失账务字段和缺少历史倍率的原因。<br>历史成本仅使用当时的计价记录。`)
  $('ob-wallet-summary').textContent=`${data.wallets.walletCount} 个钱包 · ${data.wallets.accountCount} 个账号 · ${data.wallets.sharedWallets} 个共享钱包 · ${data.wallets.unknownWallets} 个未知 · ${data.wallets.staleWallets} 个陈旧 · 余额采集 ${time(data.wallets.observedAt)}`
  wallets()
  $('ob-details').textContent = ''
  renderDetails()
  $('observability-state').dataset.ready = 'true'
  if (s.successSlo.value != null && !document.body.dataset.firstView) $('ob-cards').querySelector('.slo-value')?.setAttribute('elementtiming', 'primary-total')
  globalThis.__a2bView?.finish()
}
function renderDetails() {
  if (!report || !$('ob-details').closest('details').open || $('ob-details').textContent) return
  const data = report, s = data.sub2api, c = data.cost, b = data.broker
  $('ob-details').textContent=JSON.stringify({businessLimitBreakdown:s.businessLimitBreakdown,ttftBreakdown:s.ttftBreakdown,errorFamilies:s.errorFamilies,unknownExamples:s.unknownExamples,platforms:s.platforms,costAccounts:c.accounts,sources:data.sources,broker:b},null,2)
}
$('ob-details').closest('details').addEventListener('toggle', renderDetails)
async function loadReport(fresh=false) {
  const id=fresh ? null : new URL(location.href).searchParams.get('report')
  const data = await requestJson(id ? `/api/observability/reports/${encodeURIComponent(id)}` : '/api/observability/report', { cache: 'no-store' }, 90000)
  render(data); const url=new URL(location.href); url.searchParams.set('report',data.id); history.replaceState(null,'',url)
}
async function loadProbe(fresh=false) {
  const url=new URL(location.href)
  const days=Math.max(1,Math.min(90,Number(url.searchParams.get('probeDays')??7)||7))
  const query=new URLSearchParams({days:String(days)})
  const end=url.searchParams.get('end')
  if (end) query.set('end',end)
  if (fresh) query.set('refresh','1')
  const data = await requestJson(`/api/observability/probe-costs?${query}`, { cache: 'no-store' }, 90000)
  renderProbe(data)
  globalThis.__a2bView?.detail('probeCosts')
}
let activeSections = 0
async function loadSection(target, read, fresh) {
  if (target.dataset.loading === 'true') return
  const main = target === $('observability-state')
  const hasData = target.dataset.ready === 'true'
  const previous = target.textContent
  ++activeSections
  button('ob-refresh').disabled = true
  target.dataset.loading = 'true'
  target.setAttribute('aria-busy', 'true')
  target.textContent = hasData ? '正在刷新 · ' + previous : '正在读取…'
  try {
    await read(fresh)
    target.dataset.ready = 'true'
  } catch (error) {
    if (main) {
      globalThis.__a2bView?.finish('error')
      if (!hasData) $('ob-cards').replaceChildren()
    } else {
      globalThis.__a2bView?.detail('probeCosts', true)
      if (!hasData) $('ob-probe-summary').replaceChildren()
    }
    const reason = error?.name === 'TypeError' && /fetch|network|load failed/iu.test(error.message)
      ? '网络连接中断' : error.message
    target.textContent = '读取失败：' + reason + (hasData ? ' · 保留原数据' : '')
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'text-command ob-retry'
    const frozen = !fresh && new URL(location.href).searchParams.has('report')
    retry.textContent = main ? (frozen ? '重读原报告' : '重新生成报告') : '重读探活成本'
    // Only the operator can repeat a request that creates a frozen report.
    // Retry just this section, even while the other one is still loading.
    retry.onclick = () => { if (retry.isConnected) void loadSection(target,read,fresh) }
    target.append(retry)
  } finally {
    delete target.dataset.loading
    target.removeAttribute('aria-busy')
    button('ob-refresh').disabled = --activeSections > 0
  }
}
async function load(fresh=false) {
  await Promise.all([loadSection($('observability-state'), loadReport, fresh),
    loadSection($('ob-probe-state'), loadProbe, fresh)])
}
const performanceOnly = Boolean(globalThis.__a2bPerformanceOnly)
button('ob-refresh').addEventListener('click',()=>{
  if (performanceOnly) { location.assign('/observability'); return }
  void load(true)
})
$('ob-account').addEventListener('input',()=>{page=1;wallets()})
selectBox('ob-filter').addEventListener('change',()=>{page=1;wallets()})
button('ob-prev').addEventListener('click',()=>{page--;wallets()})
button('ob-next').addEventListener('click',()=>{page++;wallets()})
if (!performanceOnly) void load()

// This panel is live and independent of the frozen business report.
const perfPanel = /** @type {HTMLDetailsElement} */ ($('web-performance'))
let perfData, perfSource = 'browser'
const pageNames = {
  'upstream-scheduling-v2': '上游调度 V2', 'quota-monitor': '额度监控', observability: '巡检与 SLO', ranking: '用户用量',
  'web-performance': '网页首屏性能', lottery: '额度抽奖', operations: '经营管理', 'oauth-cost': 'OAuth 实时成本', 'bugteam-cost': 'BugTeam 实时成本',
  'account-import': '账号导入', upstreams: '上游管理', login: '登录',
}
const viewNames = { desktop: '桌面', compact: '窄窗口', mobile: '手机' }
const perfFields = {
  headerMs: '导航至文档首字节', documentDownloadMs: '文档下载', documentMs: '文档接收完成',
  cardsBeforeEndMs: '数字早于文档结束', leftMs: '离开时间', assetRetryMs: '入口加载失败', assetRecoveryMs: '备用脚本恢复耗时',
  htmlReadMs: '文档内读取数据', htmlRenderMs: '服务端生成摘要', afterDocumentMs: '文档接收后至可见',
  htmlSkipMs: '未命中当日摘要', htmlTimeoutMs: '摘要等候超时', htmlErrorMs: '摘要生成失败',
  documentTransferBytes: '文档传输量', documentDecodedBytes: '文档解压后大小', scriptCount: '主模块启动前脚本数',
  scriptTransferBytes: '首批脚本传输量', scriptDecodedBytes: '首批脚本解压后大小',
  firstScriptStartMs: '首个网络脚本开始加载', scriptQueueMaxMs: '脚本发出前等待 · 最长',
  scriptWaitMaxMs: '脚本等待首字节 · 最长', scriptDownloadMaxMs: '脚本接收 · 最长',
  scriptDuplicateTransfers: '首批脚本重复传输次数',
  lastScriptEndMs: '首批脚本接收完成', moduleStartWaitMs: '脚本收齐至主模块执行',
  oauthRuntimeViewMs: '首轮运行状态就绪', oauthRuntimeErrorMs: '首轮运行状态报错',
  poolSwitchViewMs: '切换号池成本就绪', poolSwitchErrorMs: '切换号池成本报错',
  poolRuntimeViewMs: '切换号池运行状态就绪', poolRuntimeErrorMs: '切换号池运行状态报错',
  poolSwitchQueueMs: '切换号池成本排队', poolSwitchQueryMs: '切换号池成本查询',
  scopeSwitchViewMs: '切换调度平台就绪', scopeSwitchErrorMs: '切换调度平台报错',
  weekViewMs: '切到 7 天', monthViewMs: '切到 30 天', weekErrorMs: '切换 7 天报错', monthErrorMs: '切换 30 天报错',
  autoViewMs: '用量自动刷新', autoErrorMs: '用量自动刷新报错', autoServerMs: '自动刷新服务端处理',
  autoRatesMaxMs: '刷新费率最长读取', autoQueryMaxMs: '刷新用量最长查询', autoQueueMaxMs: '刷新用量最长排队',
  ratesMaxMs: '历史费率最长读取', probeRatesMaxMs: '探活历史费率最长读取',
  probeServerMs: '探活成本服务端处理', probeOperationsMaxMs: '探活成本经营库最长读取',
  probeQueryMaxMs: '探活成本最长查询', probeQueueMaxMs: '探活成本排队最长等待',
  probeCostsMs: '探活成本就绪', probeErrorMs: '探活成本报错',
  summaryPaintMs: '首屏关键数字实际绘制', summaryDomMs: '关键数字写入', summaryMs: '关键数字可见（估算）', firstViewMs: '首屏数据', ttfbMs: '文档等待', fcpMs: '首次内容绘制', lcpMs: '最大内容绘制', inpMs: '交互延迟', cls: '布局偏移',
  moduleMs: '脚本开始执行', apiStartMs: '开始读取数据', apiMs: '最后完成的请求', apiWaitMs: '请求等待', downloadMs: '响应下载',
  transferBytes: '首屏接口传输量', apiDispatchMs: '浏览器发出前等待', apiEndMs: '接收完成', edgeWaitMs: '浏览器至代理往返（估算）',
  proxySendMs: '代理至发出请求', toHandlerMs: '代理至应用开始处理', returnWaitMs: '处理后至代理收到响应头',
  loopMaxMs: '应用近期最大事件循环延迟', proxyMs: '代理至应用往返', proxyWaitMs: '代理往返扣除应用处理', serverMs: '服务端处理', cacheReadMs: '读缓存', cacheWriteMs: '写缓存', computeMs: '刷新计算',
  operationsMaxMs: '经营库最长读取', queueMaxMs: '用量排队最长等待', queryMaxMs: '用量最长查询', afterApiMs: '接收后至可见',
  beforeModuleBlockingMs: '主模块启动前阻塞', afterModuleBlockingMs: '主模块启动至首屏阻塞',
  longestTaskMs: '最长任务', bodyInterruptions: '读取正文中断次数',
  blockingMs: '主线程阻塞', errorMs: '错误显示', firstScriptErrorMs: '首次脚本错误', shiftStartMs: '首次布局偏移',
  styleReadyMs: '完整样式可用', largeShiftMs: 'CLS 首次超过 0.1 · 主要偏移时刻', largeShiftValue: '该次偏移分值',
}
const metricValue = (value, key) => value == null ? '—' : (key === 'cls' || key === 'largeShiftValue') ? number(value,3)
    : (key === 'scriptCount' || key === 'scriptDuplicateTransfers' || key === 'bodyInterruptions') ? number(value, 1)
    : key?.endsWith('Bytes') ? number(value / 1024, 1) + ' KiB'
    : value < 1000 ? number(value, 0) + ' ms' : number(value/1000,2) + ' 秒'
function timingTable(timings, heading) {
  const values = Object.entries(perfFields).filter(([key]) => timings?.[key]).map(([key,title]) => {
    const field = timings[key]
    return '<tr><th scope="row">' + title + '</th><td>' + field.count + '</td><td>' + metricValue(field.p50,key) + '</td><td>' + (field.count > 1 ? metricValue(field.p95,key) : '—') + '</td></tr>'
  }).join('')
  if (!values) return ''
  return `<table><caption>${heading}</caption><thead><tr><th>指标</th><th>样本</th><th>本次 / P50</th><th>P95</th></tr></thead><tbody>${values}</tbody></table>`
}
function perfDetails(row) {
  const success = { ...row.timings }
  delete success.errorMs
  const regions = prefix => [['Header','页头'],['Cards','指标卡'],['Chart','图表'],['Table','表格'],
    ['Form','表单'],['Other','其他']].filter(([key]) => success[prefix + key]?.count)
    .map(([key,title]) => title+' '+success[prefix + key].count).join(' · ')
  const shifts = regions('shift'), large = regions('largeShift')
  return `
    <p class="section-state">版本 ${escape(row.revision)} · ${time(row.latest)} · 成功 ${row.ready} · 失败 ${row.errors} · 提前离开 ${row.abandoned} · 脚本错误 ${row.scriptErrors}</p>
    <p class="section-state">首屏读取异常访问数 · 网络 ${row.networkErrors ?? 0} · 超时 ${row.readTimeouts ?? 0} · HTTP ${row.httpErrors ?? 0} · 响应异常 ${row.responseErrors ?? 0}</p>
    <p class="section-state">随文档返回 ${row.prefilled ?? 0} · 内存命中 ${row.memory} · 持久缓存或快照命中 ${row.hits} · 缓存缺失 ${row.misses} · 网络重试 ${row.retried ?? 0} 次访问</p>
    <p class="section-state">入口脚本重试 ${row.assetRetries ?? 0} · 成功恢复 ${row.assetsRecovered ?? 0} · 样式重试 ${row.styleRetries ?? 0} · 样式失败 ${row.styleErrors ?? 0}${row.page === 'upstream-scheduling-v2' ? ' · 沿用上次快照 ' + (row.previousSnapshots ?? 0) : row.page === 'ranking' ? ' · 沿用当日汇总 ' + (row.alternateDaily ?? 0) : ''}</p>
    <p class="section-state">脚本运行失败 ${row.runtimeErrors ?? 0} · 异步异常 ${row.rejections ?? 0} · 脚本下载失败 ${row.assetErrors ?? 0} · 尺寸观察警告 ${row.resizeWarnings ?? 0} · 指标库加载失败 ${row.vitalsErrors ?? 0} · 遥测重试 ${row.beaconRetries ?? 0}</p>
    ${shifts ? '<p class="section-state">首次偏移涉及的区域 · '+shifts+'</p>' : ''}
    ${large ? '<p class="section-state">CLS 首次超过 0.1 时，主要受影响区域 · '+large+'</p>' : ''}
    ${timingTable(success,'首屏成功')}
    ${timingTable(row.failureTimings,'首屏失败')}
    ${timingTable(row.exitTimings,'提前离开')}
  `
}

function renderPerformance(showAll = false) {
  if (!perfData) return
  const screen = selectBox('perf-width').value
  const page = selectBox('perf-page').value
  const revision = selectBox('perf-revision').value
  const metric = selectBox('perf-metric').value
  const rows = perfData.rows.filter(row => row.source === perfSource && (!screen || row.viewport === screen) && (!page || row.page === page)
    && (!revision || row.revision === revision) && (metric === 'firstViewMs' || row.timings[metric]))
    .sort((a,b) => (b.timings[metric]?.p95 ?? 0) - (a.timings[metric]?.p95 ?? 0))
  const sum = key => rows.reduce((total,row) => total + row[key],0)
  const samples = rows.reduce((total,row) => total + (row.timings[metric]?.count ?? 0),0)
  const label = perfFields[metric]
  $('perf-state').textContent = rows.length
    ? '截至 ' + time(perfData.window.end) + ' · ' + sum('visits') + ' 次访问 · 成功 ' + sum('ready') + ' · 失败 ' + sum('errors') +
      ' · 提前离开 ' + sum('abandoned') + ' · ' + label + ' ' + samples + ' 个样本'
    : (perfSource === 'browser' ? '实际访问' : '验收探测') + '暂无符合筛选条件的' + label + '样本。'
  const build = globalThis.document?.body.dataset.build
  if (rows.length && !revision && build && !rows.some(row => row.revision === build)) {
    $('perf-state').textContent += ' · 均为历史版本'
  }
  if (!perfData.rows.length && perfSource === 'browser') {
    $('perf-state').textContent = '近 24 小时暂无实际访问样本，可切换至验收探测。'
  }
  const max = rows[0]?.timings[metric]?.p95 || 1
  const list = $('perf-rows')
  const active = new Set(Array.from(list.querySelectorAll('details[open]'), item => item.getAttribute('data-row')))
  const more = $('perf-more')
  const visible = showAll === true ? rows : rows.slice(0,30)
  more.hidden = visible.length === rows.length
  if (!more.hidden) more.textContent = '显示其余 ' + (rows.length-visible.length) + ' 组 · 共 ' + rows.length + ' 组'
  list.innerHTML = visible.map(row => {
    const view = row.timings[metric]
    const key = [row.page,row.source,row.revision,row.viewport].join('.')
    const value = view?.count === 1 ? '<span>本次 <b>'+metricValue(view.p50,metric)+'</b></span><span>单次样本</span>'
      : view ? '<span>P50 <b>'+metricValue(view.p50,metric)+'</b></span><span>P95 <b>'+metricValue(view.p95,metric)+'</b></span>'
      : '<span>无成功样本</span><span>失败 '+row.errors+' 次</span>'
    return `<details class="perf-row" data-row="${escape(key)}"${active.has(key) ? ' open' : ''}><summary>
      <span>${escape(pageNames[row.page] || row.page)} <small>${escape(viewNames[row.viewport])} · ${view?.count ?? 0} 个样本${revision ? "" : " · " + (row.revision === build ? "本页" : escape(row.revision))}</small></span>
      <span class="perf-bar" aria-hidden="true"><i style="width:${100 * (view?.p95 || 0) / max}%"></i></span>
      ${value}
    </summary></details>`
  }).join('')
  // Most rows stay collapsed. Avoid constructing thousands of hidden table
  // cells on navigation, filter changes or refresh.
  list.querySelectorAll('details').forEach((panel,index) => {
    const fill = () => {
      if (panel.open && panel.childElementCount === 1) panel.insertAdjacentHTML('beforeend',perfDetails(rows[index]))
    }
    panel.addEventListener('toggle',fill)
    if (panel.open) fill()
  })
}
// Pin both sources to the same server-selected window. The second read
// is only made on demand. A late response never switches the active tab.
function performanceReads() {
  const reads = new Map()
  let window
  return source => {
    if (reads.has(source)) return reads.get(source)
    const previous = reads.values().next().value
    const read = async () => {
      if (!window && previous) await previous.catch(() => undefined)
      const query = new URLSearchParams({ source })
      if (window) {
        query.set('start',window.start)
        query.set('end',window.end)
      }
      const result = await requestJson('/api/observability/web-performance?' + query)
      window = result.window
      return result
    }
    const pending = read().catch(error => { reads.delete(source); throw error })
    reads.set(source,pending)
    return pending
  }
}
let perfRead = performanceReads()
let perfRequest = 0
async function loadPerformance(fresh = false) {
  const source = perfSource
  const serial = ++perfRequest
  const state = $('perf-state')
  const reader = fresh ? performanceReads() : perfRead
  button('perf-reload').disabled = true
  state.setAttribute('aria-busy','true')
  state.textContent = '正在读取' + (source === 'browser' ? '实际访问' : '验收探测') + '统计…'
  try {
    const data = await reader(source)
    if (serial !== perfRequest) return
    perfRead = reader
    perfData = data
    const select = selectBox('perf-revision')
    const previous = select.value
    // Keep the open build selectable even before its first sample arrives.
    const build = document.body.dataset.build
    const revisions = [...new Set([build, ...data.rows.map(row => row.revision)].filter(Boolean))]
    select.replaceChildren(new Option('全部版本',''), ...revisions.map(value =>
      new Option(value === build ? '当前 · ' + value : value,value)))
    if (revisions.includes(previous)) select.value = previous
    const guide = perfPanel.querySelector('.perf-guide summary')
    if (guide && build) guide.textContent = '本页版本 ' + build + ' · 统计口径'
    renderPerformance()
    state.dataset.ready = 'true'
    state.dataset.source = source
    if (performanceOnly) globalThis.__a2bView?.finish()
  } catch (error) {
    if (serial !== perfRequest) return
    if (performanceOnly) globalThis.__a2bView?.finish('error')
    state.textContent = '性能统计未更新，' + error.message + (perfData ? ' · 保留截至 ' + time(perfData.window.end) + ' 的数据' : '')
  } finally {
    if (serial === perfRequest) {
      state.removeAttribute('aria-busy')
      button('perf-reload').disabled = false
    }
  }
}
function selectSource(source) {
  if (source === perfSource && (perfData || button('perf-reload').disabled)) return
  perfSource = source
  perfData = undefined
  $('perf-rows').replaceChildren()
  $('perf-more').hidden = true
  delete $('perf-state').dataset.ready
  delete $('perf-state').dataset.source
  for (const id of ['browser','probe']) {
    $('perf-' + id).setAttribute('aria-pressed', String(source === id))
    $('perf-' + id).classList.toggle('is-active', source === id)
  }
  void loadPerformance()
}
perfPanel.addEventListener('toggle', () => {
  if (perfPanel.open && !perfData && !button('perf-reload').disabled) void loadPerformance()
})
$('perf-browser').onclick = () => selectSource('browser')
$('perf-probe').onclick = () => selectSource('probe')
selectBox('perf-page').replaceChildren(new Option('全部页面',''),
  ...Object.entries(pageNames).map(([key,title])=>new Option(title,key)))
for (const id of ['perf-width','perf-page','perf-metric','perf-revision']) {
  selectBox(id).onchange = () => renderPerformance()
}
button('perf-more').onclick = () => {
  const next = $('perf-rows').childElementCount
  renderPerformance(true)
  $('perf-rows').children[next]?.querySelector('summary')?.focus({preventScroll:true})
}
button('perf-reload').onclick = () => { void loadPerformance(true) }
if (location.hash === '#web-performance') {
  if (perfPanel.open) void loadPerformance()
  else perfPanel.open = true
}
for (const link of [$('perf-direct'), $('directory-performance')]) link?.addEventListener('click', e => {
  // A fragment change alone would not load the independent view.
  if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0 && !location.search) {
    e.preventDefault()
    if (performanceOnly) {
      /** @type {HTMLDialogElement} */ ($('page-directory'))?.close()
      perfPanel.open = true
      $('perf-browser').focus()
      return
    }
    history.replaceState(null, '', '/observability#web-performance')
    location.reload()
  }
})
