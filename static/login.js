import { boot, $, requestJson } from './app.js'

async function loginPage() {
  const form = $('#login-form')
  $('#toggle-password').onclick = () => {
    const password = $('#password')
    password.type = password.type === 'password' ? 'text' : 'password'
    $('#toggle-password').textContent = password.type === 'password' ? '显示' : '隐藏'
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const button = form.querySelector('button[type=submit]')
    if (button.disabled) return
    const error = $('#login-error')
    button.disabled = true
    error.textContent = ''
    try {
      await requestJson('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username: $('#username').value, password: $('#password').value }),
      })
      globalThis.__a2bView?.login()
      location.assign('/upstream-scheduling-v2')
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : String(cause)
    } finally {
      button.disabled = false
    }
  })
}

boot(loginPage)
