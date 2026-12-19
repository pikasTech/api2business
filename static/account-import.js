import { boot, $, requestJson } from './app.js'
import { time, escapeHtml } from './format.js'
import { number, cny, usdText } from './display-values.js'

async function accountImportPage() {
  const options = await requestJson('/api/account-import/options')
  const defaults = options.defaults
  const confirmDialog = $('#import-plan-confirm-dialog')
  const confirmForm = $('#import-plan-confirm-form')
  const confirmButton = $('#import-confirm-submit')
  $('#import-priority').value = defaults.priority
  $('#import-capacity').value = defaults.capacity
  $('#import-rate-multiplier').value = defaults.rateMultiplier
  $('#import-proxy').value = defaults.sourceProxyId
  $('#import-per-account-proxy').checked = defaults.perAccountProxy === true
  const planType = $('#import-plan-type')
  planType.innerHTML = options.planTypes.map((item) => `<option value="${item.id}">${escapeHtml(item.name)}</option>`).join('')
  planType.value = defaults.planType
  let planTypeManuallySelected = false
  const inferPlanType = () => {
    if (planTypeManuallySelected) return
    const cost = Number($('#import-unit-cost').value)
    planType.value = Number.isFinite(cost) && cost > 0
      ? (cost < defaults.freeCostThresholdCny ? 'free' : cost > defaults.plusCostThresholdCny ? 'plus' : 'k12')
      : defaults.planType
  }
  planType.addEventListener('change', () => { planTypeManuallySelected = true })
  $('#import-unit-cost').addEventListener('input', inferPlanType)
  $('#import-groups').innerHTML = options.groups.map((group) => `<label><input type="checkbox" value="${group.id}" ${defaults.groupIds.includes(group.id) ? 'checked' : ''}/><span>${escapeHtml(group.name)} <b>#${group.id}</b></span></label>`).join('')
  const fileInput = $('#import-file')
  const zone = $('#drop-zone')
  let importInputFormat = 'json'
  let importContent = ''
  let importPreview = null
  let previewSequence = 0
  const platformSelect = $('#import-platform')
  let parsedContent
  let parsedSummary
  function inputSummary() {
    if (parsedContent === importContent) return parsedSummary
    parsedContent = importContent
    parsedSummary = { accountCount: 0, platform: null }
    if (importInputFormat !== 'json') return parsedSummary
    try {
      const accounts = JSON.parse(importContent)?.accounts
      if (Array.isArray(accounts)) {
        const first = String(accounts[0]?.platform ?? '').toLowerCase()
        parsedSummary.accountCount = accounts.length
        if (['openai', 'grok'].includes(first) && accounts.every(item => String(item?.platform ?? '').toLowerCase() === first)) parsedSummary.platform = first
      }
    } catch { /* Pasted JSON may still be incomplete. The server validates on preview. */ }
    return parsedSummary
  }
  const detectedImportPlatform = () => importPreview?.platform ?? inputSummary().platform
  const applyDetectedPlatform = () => {
    const detected = detectedImportPlatform()
    const platform = platformSelect.value === 'auto' ? detected : platformSelect.value
    if (!platform) {
      $('#import-platform-state').textContent = importInputFormat === 'zip' ? '正在解析 ZIP 并识别账号' : '等待识别 Codex 或 Grok'
      return
    }
    if (platform === 'grok') {
      planType.value = 'free'
      planTypeManuallySelected = false
    }
    document.querySelectorAll('#import-groups input').forEach((input) => {
      if (!(input instanceof HTMLInputElement)) return
      input.checked = platform === 'grok' ? Number(input.value) === 6 : defaults.groupIds.includes(Number(input.value))
    })
    $('#file-state').dataset.platform = platform
    const source = platformSelect.value === 'auto' ? '自动识别' : '手动选择'
    const preview = importPreview
      ? `${importPreview.source.jsonFileCount} 个 JSON · 去重 ${importPreview.source.duplicateAccountCount} · ${importPreview.accountCount} 个账号 · `
      : ''
    $('#import-platform-state').textContent = platform === 'grok'
      ? `${preview}${source} Grok · 当前固定 Free · 默认导入 Grok #6`
      : `${preview}${source} Codex · 类型继续按单价自动选择或手动调整`
  }
  platformSelect.addEventListener('change', applyDetectedPlatform)
  const importedAccountCount = () => importPreview?.accountCount ?? inputSummary().accountCount
  const planTypeLabel = (value) => ({ free: 'Free', k12: 'K12', plus: 'Plus / Pro', team: 'Team' })[value] ?? String(value).toUpperCase()
  const planTypeDescription = (value) => ({
    free: '免费额度账号',
    k12: 'K12 OAuth 账号',
    plus: 'Plus 或 Pro OAuth 账号',
    team: 'Team OAuth 账号',
  })[value] ?? 'OAuth 账号'
  const openPlanTypeConfirmation = () => {
    const detected = detectedImportPlatform()
    const selectedPlatform = platformSelect.value === 'auto' ? detected : platformSelect.value
    const currentPlanType = selectedPlatform === 'grok' ? 'free' : planType.value
    const accountCount = importedAccountCount()
    const unitCost = Number($('#import-unit-cost').value)
    $('#import-confirm-account-count').textContent = `${number(accountCount)} 个`
    $('#import-confirm-platform').textContent = selectedPlatform === 'grok' ? 'Grok' : 'Codex'
    $('#import-confirm-unit-cost').textContent = Number.isFinite(unitCost) && unitCost > 0 ? `${cny(unitCost)} / 个` : '—'
    $('#import-confirm-types').innerHTML = options.planTypes.map((item) => {
      const disabled = selectedPlatform === 'grok' && item.id !== 'free'
      const current = item.id === currentPlanType
      return `<label class="import-confirm-type${current ? ' is-current' : ''}${disabled ? ' is-disabled' : ''}">
        <input type="radio" name="import-confirm-plan-type" value="${escapeHtml(item.id)}" ${disabled ? 'disabled' : ''} />
        <span><strong>${escapeHtml(planTypeLabel(item.id))}</strong><small>${escapeHtml(planTypeDescription(item.id))}</small></span>
        ${current ? '<em>当前建议</em>' : ''}
      </label>`
    }).join('')
    confirmButton.disabled = true
    $('#import-confirm-state').textContent = selectedPlatform === 'grok' ? 'Grok 当前仅支持 Free，请明确选择后提交。' : '请选择本批 OAuth 账号的实际类型。'
    $('#import-confirm-state').removeAttribute('data-state')
    if (!confirmDialog.open) confirmDialog.showModal()
  }
  const updateUnitCostFromTotal = () => {
    const total = Number($('#import-total-cost').value)
    const count = importedAccountCount()
    if (!Number.isFinite(total) || total <= 0 || count < 1) return
    $('#import-unit-cost').value = (Math.round((total / count) * 100) / 100).toFixed(2)
    inferPlanType()
  }
  $('#import-total-cost').addEventListener('input', updateUnitCostFromTotal)
  const bytesToBase64 = (bytes) => {
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
    }
    return btoa(binary)
  }
  const loadFile = async (file) => {
    if (!file) return
    const sequence = ++previewSequence
    const zip = file.name.toLowerCase().endsWith('.zip') || file.type === 'application/zip'
    $('#import-submit').disabled = true
    $('#file-state').textContent = `正在读取 ${file.name}…`
    importPreview = null
    importContent = ''
    $('#import-json').value = ''
    $('#import-json').readOnly = zip
    try {
      const content = zip ? bytesToBase64(new Uint8Array(await file.arrayBuffer())) : await file.text()
      if (sequence !== previewSequence) return
      importInputFormat = zip ? 'zip' : 'json'
      importContent = content
      $('#import-json').value = zip ? '正在解析 ZIP…' : content
      $('#import-json').placeholder = zip ? 'ZIP 解析后将在这里展示合并 JSON' : '粘贴 Sub2API 导出的 JSON'
      $('#file-state').textContent = `${file.name} · ${number(file.size)} bytes`
      $('#import-platform-state').textContent = '正在识别账号数量与平台…'
      const preview = await requestJson('/api/account-import/preview', {
        method: 'POST', body: JSON.stringify({ content: importContent, inputFormat: importInputFormat }),
      }, 30000)
      if (sequence !== previewSequence) return
      importPreview = preview
      if (!zip) importContent = preview.content
      $('#import-json').value = JSON.stringify(JSON.parse(preview.content), null, 2)
      $('#file-state').textContent = `${file.name} · ${number(file.size)} bytes · ${preview.accountCount} 个账号`
      applyDetectedPlatform()
      updateUnitCostFromTotal()
    } catch (error) {
      if (sequence !== previewSequence) return
      importPreview = null
      if (zip) {
        $('#import-json').value = ''
        $('#import-json').readOnly = false
        importContent = ''
        importInputFormat = 'json'
      }
      $('#file-state').textContent = `${file.name} · ${zip ? 'ZIP' : 'JSON'} 解析失败`
      $('#import-platform-state').textContent = error instanceof Error ? error.message : String(error)
    } finally {
      if (sequence === previewSequence) $('#import-submit').disabled = false
    }
  }
  $('#import-json').addEventListener('input', () => {
    if ($('#import-json').readOnly) return
    ++previewSequence
    $('#import-submit').disabled = importSubmitting
    $('#file-state').textContent = '手动编辑 JSON'
    importInputFormat = 'json'
    importContent = $('#import-json').value
    importPreview = null
    applyDetectedPlatform()
    updateUnitCostFromTotal()
  })
  zone.addEventListener('click', (event) => {
    event.preventDefault()
    if (event.target === fileInput) return
    fileInput.click()
  })
  fileInput.addEventListener('click', (event) => event.stopPropagation())
  zone.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    fileInput.click()
  })
  fileInput.addEventListener('change', () => {
    void loadFile(fileInput.files?.[0])
    fileInput.value = ''
  })
  for (const eventName of ['dragenter', 'dragover']) zone.addEventListener(eventName, (event) => { event.preventDefault(); zone.classList.add('is-dragging') })
  for (const eventName of ['dragleave', 'drop']) zone.addEventListener(eventName, (event) => { event.preventDefault(); zone.classList.remove('is-dragging') })
  zone.addEventListener('drop', (event) => loadFile(event.dataTransfer?.files?.[0]))
  const renderJob = (job) => {
    $('#import-state').textContent = ({ queued: '排队中', running: '导入中', succeeded: '已完成', failed: '失败' })[job.state]
    $('#import-state').dataset.state = job.state === 'succeeded' ? 'ready' : job.state === 'failed' ? 'unavailable' : 'refreshing'
    $('#import-job-id').textContent = `JOB ${job.id}`
    const labels = options.groups.filter((group) => job.settings.groupIds.includes(group.id)).map((group) => `${group.name} #${group.id}`).join('、')
    const result = job.result?.result
    const runtimeSettings = job.result?.settings ?? {}
    const perAccountProxy = runtimeSettings.assignmentMode === 'per-account-random' || job.settings.perAccountProxy === true
    const assignments = result?.proxyAssignments ?? []
    const usedProxies = new Set(assignments.filter((item) => item?.bound).map((item) => item.proxyId)).size
    const sharedProxyId = runtimeSettings.sharedProxyId ?? result?.sharedProxyId
    const proxyOutcome = perAccountProxy
      ? (assignments.length ? ` · 已分配 ${assignments.filter((item) => item?.bound).length} 个账号 / 使用 ${usedProxies} 个 Proxy` : '')
      : (sharedProxyId ? ` · 整批共用 Proxy #${sharedProxyId}` : ' · 直连（无账号级 Proxy）')
    const outcome = result ? ` · 新建 ${result.createdIds?.length ?? 0} · 更新 ${result.updatedIds?.length ?? 0} · 跳过 ${result.skippedIds?.length ?? result.skipped ?? 0} · 失败 ${result.failed ?? 0}${proxyOutcome}` : ''
    const accounting = job.accounting ? ` · 已记账 ${job.accounting.recordedCount} 个 / ${cny(job.accounting.totalCostCny)}` : ''
    const source = job.source?.format === 'zip' ? `ZIP ${job.source.jsonFileCount} 个 JSON · 包内去重 ${job.source.duplicateAccountCount}` : 'JSON'
    const platform = job.source?.platform === 'grok' ? 'Grok' : 'GPT'
    const proxyPolicy = Number(job.settings.sourceProxyId) === 0 ? '直连（无账号级 Proxy）' : `代理池基准 #${job.settings.sourceProxyId}`
    $('#import-summary').textContent = `${source} · ${platform} · ${job.accountCount} 个账号 · SHA256 ${job.fingerprint} · 类型 ${job.settings.planType.toUpperCase()} · 单价 ${cny(job.settings.unitCostCny)} / 个 · 优先级 ${job.settings.priority} · 容量 ${job.settings.capacity} · 负载因子 ${job.settings.rateMultiplier} · ${labels} · ${proxyPolicy}${outcome}${accounting}`
    const recordedCount = Number(job.accounting?.recordedCount)
    const acquisitionCost = Number(job.accounting?.totalCostCny)
    const expectedPerAccount = Number(options.initialExpectedApiUsdPerAccount?.[job.settings.planType])
    const economicsReady = job.state === 'succeeded' && Number.isFinite(recordedCount) && recordedCount >= 0
      && Number.isFinite(acquisitionCost) && acquisitionCost >= 0 && Number.isFinite(expectedPerAccount) && expectedPerAccount > 0
    const expectedOutput = economicsReady ? recordedCount * expectedPerAccount : null
    const initialExpectedCost = expectedOutput > 0 ? acquisitionCost / expectedOutput : null
    $('#import-economics').classList.toggle('is-pending', !economicsReady)
    $('#import-economics').classList.toggle('is-ready', economicsReady)
    $('#import-acquisition-cost').textContent = economicsReady ? cny(acquisitionCost) : '—'
    $('#import-accounted-count').textContent = economicsReady ? `新增并记账 ${recordedCount} 个账号` : '作业完成后按新增账号核算'
    $('#import-expected-output').textContent = economicsReady ? usdText(expectedOutput, 2) : '—'
    $('#import-expected-basis').textContent = economicsReady ? `${job.settings.planType.toUpperCase()} · ${usdText(expectedPerAccount, 1)} / 号` : '复用 OAuth 初始预期口径'
    $('#import-expected-cost').textContent = initialExpectedCost === null ? (economicsReady ? '无新增成本' : '—') : `¥${number(initialExpectedCost, 4)}`
    $('#import-logs').innerHTML = job.logs.length ? job.logs.map((log) => `<li data-state="${escapeHtml(log.state)}"><time>${time(log.timestamp)}</time><b>${escapeHtml(log.stage)}</b><span>${escapeHtml(log.message)}</span></li>`).join('') : '<li class="empty">等待作业启动</li>'
    $('#import-logs').scrollTop = $('#import-logs').scrollHeight
  }
  let importSubmitting = false
  const submitImport = async (confirmedPlanType) => {
    if (importSubmitting) return
    importSubmitting = true
    planType.value = confirmedPlanType
    planTypeManuallySelected = true
    const button = $('#import-submit')
    button.disabled = true
    confirmButton.disabled = true
    if (confirmDialog.open) confirmDialog.close()
    try {
      const groupIds = [...document.querySelectorAll('#import-groups input:checked')].map((input) => Number(/** @type {HTMLInputElement} */ (input).value))
      const rateMultiplier = Number($('#import-rate-multiplier').value)
      if (!Number.isInteger(rateMultiplier) || rateMultiplier < 1 || rateMultiplier > 1000000) throw new Error('负载因子必须为 1 至 1000000 的整数')
      const response = await requestJson('/api/account-import/jobs', { method: 'POST', body: JSON.stringify({
        content: importInputFormat === 'zip' ? importContent : $('#import-json').value, inputFormat: importInputFormat,
        priority: Number($('#import-priority').value), capacity: Number($('#import-capacity').value),
        rateMultiplier,
        groupIds, sourceProxyId: Number($('#import-proxy').value),
        perAccountProxy: $('#import-per-account-proxy').checked,
        unitCostCny: Number($('#import-unit-cost').value), planType: confirmedPlanType,
        platform: platformSelect.value === 'auto' ? undefined : platformSelect.value, confirm: true,
      }) }, 30000)
      let job = response.job; renderJob(job)
      while (job.state === 'queued' || job.state === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        job = (await requestJson(`/api/account-import/jobs/${encodeURIComponent(job.id)}`)).job; renderJob(job)
      }
    } finally {
      importSubmitting = false
      button.disabled = false
    }
  }
  $('#import-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    if ($('#import-submit').disabled) return
    if (!importPreview) {
      const sequence = ++previewSequence
      $('#import-submit').disabled = true
      try {
        const content = importInputFormat === 'zip' ? importContent : $('#import-json').value
        const preview = await requestJson('/api/account-import/preview', {
          method: 'POST', body: JSON.stringify({ content, inputFormat: importInputFormat }),
        }, 30000)
        if (sequence !== previewSequence) return
        importPreview = preview
        if (importInputFormat !== 'zip') importContent = preview.content
        $('#import-json').value = JSON.stringify(JSON.parse(preview.content), null, 2)
        applyDetectedPlatform()
        updateUnitCostFromTotal()
      } catch (error) {
        if (sequence === previewSequence) $('#import-platform-state').textContent = error.message
        return
      } finally {
        if (sequence === previewSequence) $('#import-submit').disabled = false
      }
    }
    openPlanTypeConfirmation()
  })
  $('#import-confirm-types').addEventListener('change', (event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.name !== 'import-confirm-plan-type') return
    confirmButton.disabled = false
    $('#import-confirm-state').textContent = `将按 ${planTypeLabel(event.target.value)} 类型导入并记账。`
    $('#import-confirm-state').dataset.state = 'success'
  })
  confirmForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const selected = confirmForm.querySelector('input[name="import-confirm-plan-type"]:checked')
    if (!selected) {
      $('#import-confirm-state').textContent = '必须明确选择账号类型。'
      $('#import-confirm-state').dataset.state = 'error'
      return
    }
    void submitImport(selected.value)
  })
  const closeConfirmation = () => { if (confirmDialog.open && !importSubmitting) confirmDialog.close() }
  $('#import-confirm-cancel').addEventListener('click', closeConfirmation)
  $('#import-confirm-close-icon').addEventListener('click', closeConfirmation)
  confirmDialog.addEventListener('click', (event) => { if (event.target === confirmDialog) closeConfirmation() })
}

boot(accountImportPage)
