/**
 * Browser E2E: Data Warrior delete approval.
 *   Super Admin sets "approval required" on two folders (⋮ → Delete approval),
 *   finance (non-Super Admin) deletes them → requests are queued (notice in the
 *   confirm dialog, info toast, folders stay, no ACC buttons for finance),
 *   Super Admin sees the badge + pending list, rejects one with a note and
 *   approves (ACC) the other → deleted; finance sees both decisions as
 *   notifications.
 * Folders only (no files) → R2 is not used. Test rows are removed at the end.
 * Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-delete-approval.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9349
const SUFFIX = Date.now().toString(36)
const ROOT_NAME = `e2e-dapr-${SUFFIX}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-dapr-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `dapr-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const bodyHas = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`
const item = (name) => `[...document.querySelectorAll('[data-item-key]')].find((el) => el.querySelector('p')?.innerText.trim() === ${JSON.stringify(name)})`
const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)
const drItem = (name) => `[...document.querySelectorAll('[data-testid="dr-item"]')].find((li) => li.querySelector('[data-testid="dr-name"]').innerText.trim() === ${JSON.stringify(name)})`

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }
let rootId = null
let financeRoleId = null

async function login(user, pass) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await type('#username', user); await type('#password', pass)
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, `login ${user}`)
}
async function openRoot() {
  await go('/ops/data-warrior', `!!${item(ROOT_NAME)}`, 'data warrior')
  await ev(`${item(ROOT_NAME)}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(`!!${item('Protected')} && !!${item('Keep')}`, 'inside the test folder')
}
async function openMenu(name) {
  await ev(`${item(name)}.querySelector('[data-testid="item-menu"]').click()`)
  await waitFor(`!!document.querySelector('[data-testid="menu-select"]')`, `menu of ${name}`)
}
async function requestDelete(name) {
  await openMenu(name)
  await ev(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Delete' && b.closest('[class*="shadow-lg"]')).click()`)
  await waitFor(`!!document.querySelector('[data-testid="delete-needs-approval"]')`, 'approval notice in the confirm dialog')
  await ev(`[...document.querySelectorAll('.btn-danger')].find((b) => b.innerText.trim() === 'Delete').click()`)
  await waitFor(bodyHas(`Deleting "${name}" needs Super Admin approval`), `pending toast for ${name}`)
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  console.log(`Data Warrior delete approval browser E2E against ${BASE}\n`)

  await login('superadmin', 'admin123')
  rootId = await ev(`(async () => {
    const post = async (body) => (await (await fetch('/api/storage/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()).folder.id
    const root = await post({ name: ${JSON.stringify(ROOT_NAME)} })
    await post({ name: 'Protected', parentId: root })
    await post({ name: 'Keep', parentId: root })
    return root
  })()`)
  const roles = (await api('GET', `/api/storage/folders/${rootId}/permissions`)).json.roles
  financeRoleId = roles.find((r) => r.name === 'finance').id
  await api('PUT', `/api/storage/folders/${rootId}/permissions`, { permissions: [{ role_id: financeRoleId, can_view: true, can_delete: true }] })
  await openRoot()

  await test('Super Admin: ⋮ → Delete approval → Required; the folder gets the protected badge', async () => {
    for (const name of ['Protected', 'Keep']) {
      await openMenu(name)
      await ev(`document.querySelector('[data-testid="menu-delete-rule"]').click()`)
      await waitFor(`!!document.querySelector('[data-testid="delete-rule-dialog"]')`, 'rule dialog')
      assert(await ev(`document.querySelector('[data-testid="delete-rule-inherit"]').checked`), 'default: inherit')
      await ev(`document.querySelector('[data-testid="delete-rule-required"]').click()`)
      await ev(`document.querySelector('[data-testid="delete-rule-save"]').click()`)
      await waitFor(`!!${item(name)}?.querySelector('[data-testid="protected-badge"]')`, `badge on ${name}`)
    }
    await shot('rule')
  })

  await test('finance (non-Super Admin): delete → notice + "needs approval" toast; folders stay; list shows pending, no ACC buttons', async () => {
    await login('finance', 'admin123')
    await openRoot()
    assert(!(await ev(`!!document.querySelector('[data-testid="menu-delete-rule"]')`)), 'no rule setting for finance')
    await requestDelete('Protected')
    await requestDelete('Keep')
    await sleep(300)
    assert(await ev(`!!${item('Protected')} && !!${item('Keep')}`), 'folders still listed')
    await ev(`document.querySelector('[data-testid="delete-requests-btn"]').click()`)
    await waitFor(`!!${drItem('Protected')} && !!${drItem('Keep')}`, 'own pending requests')
    assert((await ev(`${drItem('Protected')}.dataset.status`)) === 'pending', 'pending')
    assert(!(await ev(`!!document.querySelector('[data-testid="dr-approve"]')`)), 'no ACC for finance')
    assert(await ev(bodyHas('Only a Super Admin can approve (ACC) or reject')), 'info text')
    await shot('finance-list')
  })

  await test('Super Admin: badge counts pending; Reject "Keep" with a note → rejected, folder kept', async () => {
    await login('superadmin', 'admin123')
    await openRoot()
    await waitFor(`Number(document.querySelector('[data-testid="delete-requests-badge"]')?.innerText) >= 2`, 'badge ≥ 2')
    await ev(`document.querySelector('[data-testid="delete-requests-btn"]').click()`)
    await waitFor(`!!${drItem('Keep')}`, 'pending list')
    // Status badge sits at the RIGHT edge of the card, apart from the name.
    const geo = await ev(`(() => {
      const card = ${drItem('Keep')}.getBoundingClientRect()
      const badge = ${drItem('Keep')}.querySelector('[data-testid="dr-status"]').getBoundingClientRect()
      const name = ${drItem('Keep')}.querySelector('[data-testid="dr-name"]').getBoundingClientRect()
      return { cardRight: card.right, badgeRight: badge.right, badgeLeft: badge.left, nameRight: name.right, top: Math.abs(badge.top - name.top) }
    })()`)
    assert(geo.cardRight - geo.badgeRight <= 24, `badge at the right edge (${JSON.stringify(geo)})`)
    assert(geo.badgeLeft - geo.nameRight > 100, `badge not glued to the name (${JSON.stringify(geo)})`)
    assert(geo.top < 12, 'badge on the title row')
    // Super Admin feed: "asked to delete" items, unread, avatar + action icon.
    await waitFor(`!!document.querySelector('[data-testid="dr-notification"][data-type="delete_requested"][data-unread="true"]')`, 'unread request notification')
    assert(await ev(`document.querySelector('[data-testid="dr-notification"] [data-testid="dr-action-icon"]').dataset.icon === 'request'`), 'request icon')
    assert(await ev(`[...document.querySelectorAll('[data-testid="dr-notification-text"] strong')].some((s) => s.innerText === 'E2E' || s.innerText.length > 0)`), 'bold parts')
    await shot('super-feed')
    await ev(`${drItem('Keep')}.querySelector('[data-testid="dr-reject"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="dr-reject-note"]')`, 'reject dialog')
    await ev(`(() => { const el = document.querySelector('[data-testid="dr-reject-note"]'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'Masih dipakai'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await ev(`document.querySelector('[data-testid="dr-reject-confirm"]').click()`)
    await waitFor(bodyHas('Request rejected — "Keep" was not deleted.'), 'reject toast')
    await ev(`document.querySelector('[data-testid="dr-filter-rejected"]').click()`)
    await waitFor(`${drItem('Keep')}?.dataset.status === 'rejected'`, 'rejected filter')
    assert(await ev(`${drItem('Keep')}.innerText.includes('Note: Masih dipakai')`), 'note shown')
  })

  await test('Super Admin: ACC "Protected" → confirm → deleted from the list, request approved', async () => {
    await ev(`document.querySelector('[data-testid="dr-filter-pending"]').click()`)
    await waitFor(`!!${drItem('Protected')}`, 'pending Protected')
    await ev(`${drItem('Protected')}.querySelector('[data-testid="dr-approve"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="dr-approve-dialog"]')`, 'ACC confirm')
    await ev(`document.querySelector('[data-testid="dr-approve-confirm"]').click()`)
    await waitFor(bodyHas('Deletion approved — "Protected" was deleted.'), 'ACC toast')
    await ev(`document.querySelector('[data-testid="dr-filter-approved"]').click()`)
    await waitFor(`${drItem('Protected')}?.dataset.status === 'approved'`, 'approved filter')
    await ev(`document.querySelector('[data-testid="delete-requests-panel"] [aria-label="Close"]').click()`)
    await waitFor(`!${item('Protected')} && !!${item('Keep')}`, 'Protected gone, Keep stays')
    await shot('after-acc')
  })

  await test('finance: notifications show the approval and the rejection', async () => {
    await login('finance', 'admin123')
    await go('/ops/data-warrior', `!!document.querySelector('[data-testid="delete-requests-btn"]')`, 'data warrior')
    await waitFor(`Number(document.querySelector('[data-testid="delete-requests-badge"]')?.innerText) >= 2`, 'unread badge')
    await ev(`document.querySelector('[data-testid="delete-requests-btn"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="dr-notification"]')`, 'notifications')
    const types = await ev(`[...document.querySelectorAll('[data-testid="dr-notification"]')].map((li) => li.dataset.type)`)
    assert(types.includes('delete_approved') && types.includes('delete_rejected'), `types ${types}`)
    assert(await ev(bodyHas('approved deleting Protected')) && await ev(bodyHas('rejected deleting Keep')), 'texts')
    // Social feed: avatar, bold target, unread dots; "Mark all as read" clears them and the badge.
    assert(await ev(`[...document.querySelectorAll('[data-testid="dr-notification-text"] strong[data-role="target"]')].map((s) => s.innerText).includes('Protected')`), 'bold target')
    assert((await ev(`document.querySelectorAll('[data-testid="dr-unread-dot"]').length`)) >= 2, 'unread dots')
    assert((await ev(`document.querySelector('[data-testid="dr-notification"] [data-testid="dr-notification-time"]').innerText.trim()`)) === 'just now', 'relative time')
    await ev(`document.querySelector('[data-testid="dr-mark-all"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="dr-unread-dot"]').length === 0`, 'all read')
    await shot('finance-feed')
    await ev(`document.querySelector('[data-testid="delete-requests-panel"] [aria-label="Close"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="delete-requests-badge"]')`, 'badge cleared')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
}

main().catch((e) => { console.error(e); failed++ }).finally(async () => {
  try {
    if (rootId) {
      await send('Network.clearBrowserCookies')
      await ev(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: 'superadmin', password: 'admin123' }) })`)
      if (financeRoleId) await api('PUT', `/api/storage/folders/${rootId}/permissions`, { permissions: [{ role_id: financeRoleId }] })
      await api('DELETE', `/api/storage/folders/${rootId}`)
    }
    // Requests / notifications of this run (by path) — direct DB cleanup.
    const { query, pool } = require('../server/db')
    const reqs = await query('SELECT id FROM storage_delete_requests WHERE target_path LIKE ?', [`%${ROOT_NAME}%`])
    if (reqs.length) {
      const ids = reqs.map((r) => r.id)
      await query(`DELETE FROM storage_notifications WHERE request_id IN (${ids.map(() => '?').join(',')})`, ids)
      await query(`DELETE FROM storage_delete_requests WHERE id IN (${ids.map(() => '?').join(',')})`, ids)
    }
    await pool.end()
  } catch (e) { console.log('cleanup', e.message) }
  try { ws?.close() } catch {}
  chrome.kill(); await sleep(600)
  try { rmSync(work, { recursive: true, force: true }) } catch {}
  process.exit(failed ? 1 : 0)
})
