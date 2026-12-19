import './web-performance.js'
import { navigation } from './navigation.js'
import { escapeHtml } from './format.js'

const page = document.body.dataset.page
export const refreshIntervals = new Set([0, 30, 60, 120, 300])
export const $ = (selector) => document.querySelector(selector)

/**
 * @param {string} url
 * @param {RequestInit & {refresh?:boolean, redirectOnUnauthorized?:boolean}} [options]
 */
export async function requestJson(url, options = {}, timeoutMs = 20000) {
  const refresh = options.refresh === true
  const redirectOnUnauthorized = options.redirectOnUnauthorized !== false
  const { refresh: _refresh, redirectOnUnauthorized: _redirectOnUnauthorized, ...fetchOptions } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    const early = (fetchOptions.method ?? 'GET') === 'GET' && !fetchOptions.headers
      ? globalThis.__a2bFirstRead?.(url, refresh, controller.signal) : null
    response = await (early ?? fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(refresh ? { 'x-api2business-refresh': '1' } : {}),
        ...(fetchOptions.headers ?? {}),
      },
    }))
    if (response.status === 401 && page !== 'login' && redirectOnUnauthorized) {
      location.assign('/login')
      throw new Error('登录状态已失效')
    }
    let data
    try {
      const first = await globalThis.__a2bFirstJson?.get(response)
      if (first?.error) throw first.error
      data = first ? first.data : await response.json()
    }
    catch (error) {
      if (controller.signal.aborted) throw error
      throw new Error(`HTTP ${response.status}，响应不是有效 JSON`, { cause: error })
    }
    if ((fetchOptions.method ?? 'GET') === 'GET') globalThis.__a2bView?.read(url, response, data)
    if (!refresh && (fetchOptions.method ?? 'GET') === 'GET' && response.headers.get('x-api2business-cache') === 'miss'
        && !url.startsWith('/api/ranking') && response.ok && data?.ok === false) {
      return requestJson(url, { ...options, refresh: true }, timeoutMs)
    }
    if (!response.ok || !data?.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
    return data
  } catch (error) {
    if ((fetchOptions.method ?? 'GET') === 'GET') globalThis.__a2bView?.failure?.(response, error, controller.signal.aborted, url)
    if (controller.signal.aborted) throw new Error(`请求超时（${timeoutMs / 1000} 秒）`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function shell() {
  const mount = $('[data-shell]')
  if (!mount) return
  if (!mount.firstElementChild) mount.innerHTML = navigation(page)
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('#open-pages kbd').textContent = '⌘ K'
  const directory = $('#page-directory')
  const sections = directory.querySelector('section')
  const top = document.createElement('button')
  top.type = 'button'
  top.textContent = '返回页首'
  top.onclick = () => {
    directory.close()
    const heading = document.querySelector('main h1')
    if (heading instanceof HTMLElement) { heading.tabIndex = -1; heading.focus({ preventScroll: true }) }
    window.scrollTo({ top: 0 })
  }
  const targets = [top]
  for (const section of document.querySelectorAll('main > section, main > details')) {
    if (!(section instanceof HTMLElement)) continue
    if (globalThis.__a2bPerformanceOnly && section.id !== 'web-performance') continue
    const title = section.getAttribute('aria-label') || section.querySelector('h2,summary')?.textContent.trim()
    if (!title) continue
    const button = document.createElement('button')
    button.textContent = title
    button.type = 'button'
    button.onclick = () => {
      directory.close()
      if (section instanceof HTMLDetailsElement) section.open = true
      section.tabIndex = -1
      section.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start' })
    }
    targets.push(button)
  }
  sections.querySelector('nav').append(...targets)
  const search = $('#directory-search')
  const entries = Array.from(directory.querySelectorAll('nav > *'))
  const filter = () => {
    const term = search.value.trim().toLowerCase().replace(/\s+/gu, '')
    for (const entry of entries) {
      const label = (entry.textContent + ' ' + (entry.getAttribute('href') ?? '')).replace(/\s+/gu, '').toLowerCase()
      entry.hidden = !label.includes(term)
    }
    sections.hidden = !targets.some(target => !target.hidden)
    $('#directory-empty').hidden = entries.some(entry => !entry.hidden)
  }
  search.oninput = filter
  search.onkeydown = event => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return
    const first = entries.find(entry => !entry.hidden)
    if (!first) return
    event.preventDefault()
    if (event.key === 'Enter') first.click()
    else first.focus()
  }
  const openDirectory = (keyboard = false) => {
    search.value = ''
    filter()
    directory.showModal()
    if (keyboard) search.focus()
  }
  $('#open-pages').onclick = () => openDirectory()
  directory.addEventListener('click', event => {
    if (event.target !== directory) return
    const box = directory.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) directory.close()
  })
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return
    if (document.querySelector('dialog[open]:not(#page-directory)')) return
    event.preventDefault()
    if (directory.open) directory.close()
    else openDirectory(true)
  })
  for (const wrap of document.querySelectorAll('main .table-wrap')) {
    if (!(wrap instanceof HTMLElement)) continue
    wrap.tabIndex = 0
    const section = wrap.closest('section')
    const label = section?.getAttribute('aria-label') || section?.querySelector('h2')?.textContent
    if (label) {
      wrap.setAttribute('role', 'region')
      wrap.setAttribute('aria-label', label)
    }
  }
  const primaryNav = mount.querySelector('.primary-nav')
  const activeLink = primaryNav?.querySelector('a[aria-current="page"]')
  if (primaryNav && activeLink) {
    const revealActive = () => {
      if (primaryNav.scrollWidth <= primaryNav.clientWidth) return
      const box = primaryNav.getBoundingClientRect()
      const tab = activeLink.getBoundingClientRect()
      if (tab.left < box.left || tab.right > box.right) {
        primaryNav.scrollLeft += (tab.left + tab.right - box.left - box.right) / 2
      }
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(revealActive).observe(primaryNav)
    else window.addEventListener('resize', revealActive)
    requestAnimationFrame(revealActive)
    document.fonts?.ready.then(revealActive)
  }
  $('#logout').addEventListener('click', async () => {
    $('#logout').disabled = true
    try {
      await requestJson('/api/logout', { method: 'POST', body: '{}' })
      location.assign('/login')
    } catch (error) {
      $('#logout').disabled = false
      $('#logout').textContent = '退出失败，重试'
      $('#logout').title = error instanceof Error ? error.message : String(error)
      console.error('退出失败', error)
    }
  })
}

// A real page entry provides the initializer. The browser loads shared
// imports and the active page in parallel without dispatching from a bundle.
export async function boot(initialize) {
  try {
    await shell()
    if (initialize) await initialize()
    document.body.dataset.boot = 'ready'
    if (page === 'account-import' || page === 'login') globalThis.__a2bView?.finish()
  } catch (error) {
    globalThis.__a2bView?.finish('error')
    document.body.dataset.boot = 'failed'
    const target = $('.workspace') ?? $('main')
    if (target) target.insertAdjacentHTML('afterbegin', `<div class="fatal-state" role="alert">${escapeHtml(error instanceof Error ? error.message : String(error))} <a href="${escapeHtml(location.href)}">重新加载</a></div>`)
  }
}
