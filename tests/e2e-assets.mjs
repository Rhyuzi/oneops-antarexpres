/**
 * Browser E2E: Asset Management (Mobil & Gudang) + lease reminders from "System".
 *   Super Admin: sidebar "Cars & Warehouses", no bell icon anywhere in the
 *   layout, creates a leased car ending in 8 days for role finance (form:
 *   type, No Pol, Sewa, dates, custom recipients) and an owned warehouse
 *   (No Pol disabled), filters / search.
 *   finance (no asset module permission, recipient): reminder card appears
 *   after sign-in, sent by System, Delete-requests look (bold details, unread
 *   dot), click = read, × closes it and it stays closed after reload.
 *   hr (no module at all → /no-access) gets the default-recipient reminder of
 *   a leased warehouse but not the finance-only car.
 * Test assets are deleted at the end. Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-assets.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9351
const SUFFIX = Date.now().toString(36)
const CAR = `PT Armada ${SUFFIX}`
const WH = `CV Gudang ${SUFFIX}`
const WH_LEASED = `CV Sewa ${SUFFIX}`
let originalDefault = null
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const wibDate = (offsetDays = 0) => new Date(Date.now() + 7 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10)
const work = mkdtempSync(join(tmpdir(), 'oneops-assets-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const setValue = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `assets-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)
const row = (vendor) => `[...document.querySelectorAll('[data-testid="asset-row"]')].find((tr) => tr.querySelector('[data-testid="asset-label"]').innerText.startsWith(${JSON.stringify(vendor)}))`
const reminder = (vendor) => `[...document.querySelectorAll('[data-testid="lr-item"]')].find((li) => li.innerText.includes(${JSON.stringify(vendor)}))`
/** Any lucide bell icon rendered in the sidebar / top bar / reminder card. */
const BELLS = `document.querySelectorAll('aside svg[class*="lucide-bell"], header svg[class*="lucide-bell"], [data-testid="lease-reminders"] svg[class*="lucide-bell"]').length`

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function login(user, pass) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await setValue('#username', user); await setValue('#password', pass)
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/') || location.pathname === '/no-access'`, `login ${user}`)
}

async function cleanup() {
  try {
    await login('superadmin', 'admin123')
    if (originalDefault) await api('PUT', '/api/assets/recipients/default', { roles: originalDefault.roles.map((r) => r.name), users: originalDefault.users.map((x) => x.id) })
    const list = await api('GET', `/api/assets?search=${SUFFIX}&pageSize=100`)
    for (const a of list.json?.rows || []) await api('DELETE', `/api/assets/${a.id}`)
  } catch (e) { console.log('  cleanup failed:', e.message) }
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  console.log(`Asset Management + lease reminders browser E2E against ${BASE}\n`)

  try {
    await test('Super Admin: sidebar entry, no bell icon, add a leased car (custom recipients: finance)', async () => {
      await login('superadmin', 'admin123')
      await go('/ops/assets', `!!document.querySelector('[data-testid="asset-add"]')`, 'assets page')
      assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Cars & Warehouses')`), 'sidebar item')
      assert((await ev(BELLS)) === 0, 'no bell icon in the layout')
      await click('[data-testid="asset-add"]')
      await waitFor(`!!document.querySelector('[data-testid="asset-form"]')`, 'form')
      await setValue('[data-testid="asset-vendor"]', CAR)
      await click('[data-testid="asset-type-mobil"]')
      await setValue('[data-testid="asset-plate"]', 'b 4455 e2e')
      await setValue('[data-testid="asset-location"]', 'Jakarta Utara')
      await click('[data-testid="asset-own-sewa"]')
      await setValue('[data-testid="asset-start"]', wibDate(-200))
      await setValue('[data-testid="asset-end"]', wibDate(8))
      await waitFor(`document.querySelector('[data-testid="asset-label-preview"]')?.innerText === ${JSON.stringify(`${CAR} - Car`)}`, 'label preview "Vendor - Car"')
      await click('[data-testid="asset-rcp-custom"]')
      await waitFor(`!!document.querySelector('[data-testid="asset-rcp-role-finance"]')`, 'recipient picker')
      assert(!(await ev(`!!document.querySelector('[data-testid="asset-rcp-role-super_admin"]')`)), 'super_admin not offered')
      await ev(`document.querySelector('[data-testid="asset-rcp-role-finance"] input').click()`)
      await shot('form')
      await click('[data-testid="asset-save"]')
      await waitFor(`!document.querySelector('[data-testid="asset-form"]') && !!${row(CAR)}`, 'saved row')
      const r = await ev(`(() => { const tr = ${row(CAR)}; return { label: tr.querySelector('[data-testid="asset-label"]').innerText, due: tr.dataset.due, text: tr.innerText } })()`)
      assert(r.label === `${CAR} - Car`, r.label)
      assert(r.due === 'reminder' && r.text.includes('H-8') && r.text.includes('B 4455 E2E'), JSON.stringify(r))
    })

    await test('owned warehouse: No Pol disabled, shown as "—"; filters + search', async () => {
      await click('[data-testid="asset-add"]')
      await waitFor(`!!document.querySelector('[data-testid="asset-form"]')`, 'form')
      await setValue('[data-testid="asset-vendor"]', WH)
      await click('[data-testid="asset-type-gudang"]')
      await waitFor(`document.querySelector('#asset-plate')?.disabled === true`, 'plate disabled for Gudang')
      await setValue('[data-testid="asset-location"]', 'Bekasi')
      await click('[data-testid="asset-own-milik"]')
      await click('[data-testid="asset-save"]')
      await waitFor(`!!${row(WH)}`, 'warehouse row')
      assert((await ev(`${row(WH)}.dataset.due`)) === 'owned', 'owned status')
      assert((await ev(`${row(WH)}.querySelector('[data-testid="asset-plate-cell"]').innerText.trim()`)) === '—', 'No Pol "—"')
      await setValue('[data-testid="asset-search"]', SUFFIX)
      await waitFor(`document.querySelectorAll('[data-testid="asset-row"]').length === 2`, 'search → 2')
      await setValue('[data-testid="asset-filter-type"]', 'gudang')
      await waitFor(`document.querySelectorAll('[data-testid="asset-row"]').length === 1 && !!${row(WH)}`, 'type filter')
      await setValue('[data-testid="asset-filter-type"]', '')
      await click('[data-testid="asset-due-reminder"]')
      await waitFor(`document.querySelectorAll('[data-testid="asset-row"]').length === 1 && !!${row(CAR)}`, 'due filter: reminder')
      await shot('list')
      const fit = await ev(`(() => { const box = document.querySelector('table').parentElement; const del = ${row(CAR)}.querySelector('[data-testid="asset-delete"]').getBoundingClientRect(); return { overflow: box.scrollWidth - box.clientWidth, delRight: del.right, boxRight: box.getBoundingClientRect().right } })()`)
      assert(fit.overflow <= 1 && fit.delRight <= fit.boxRight, `table fits, actions visible ${JSON.stringify(fit)}`)
    })

    await test('finance (recipient, no asset module): System reminder after sign-in, Delete-requests look, no bell', async () => {
      await login('finance', 'admin123')
      await waitFor(`!!${reminder(CAR)}`, 'reminder card')
      assert(!(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Cars & Warehouses')`)), 'no asset menu for finance')
      assert((await ev(BELLS)) === 0, 'no bell icon')
      const info = await ev(`(() => {
        const li = ${reminder(CAR)}
        const bold = Object.fromEntries([...li.querySelectorAll('strong[data-role]')].map((s) => [s.dataset.role, s.innerText]))
        return { bold, header: document.querySelector('[data-testid="lease-reminders"]').innerText, unread: li.dataset.unread, dot: !!li.querySelector('[data-testid="lr-unread-dot"]'),
                 avatar: li.querySelector('[data-testid="lr-avatar"]').title, icon: li.querySelector('[data-testid="lr-type-icon"]').dataset.icon, time: li.querySelector('[data-testid="lr-time"]').innerText,
                 close: li.querySelector('[data-testid="lr-close"]').getAttribute('aria-label') }
      })()`)
      assert(info.bold.system === 'System' && info.avatar === 'System', `sent by System ${JSON.stringify(info)}`)
      assert(info.bold.asset === `${CAR} - Car` && info.bold.plate === 'B 4455 E2E' && info.bold.location === 'Jakarta Utara' && info.bold.days === 'H-8', JSON.stringify(info.bold))
      assert(info.header.includes('Sent automatically by System'), info.header)
      assert(info.unread === 'true' && info.dot && info.icon === 'mobil', JSON.stringify(info))
      assert(/Sign-in reminder|WIB reminder/.test(info.time), info.time)
      assert(info.close === 'Close reminder', info.close)
      // Card sits in the corner, inside the viewport.
      const box = await ev(`(() => { const r = document.querySelector('[data-testid="lease-reminders"]').getBoundingClientRect(); return { right: innerWidth - r.right, bottom: innerHeight - r.bottom, width: r.width } })()`)
      assert(box.right >= 0 && box.right < 40 && box.bottom >= 0 && box.bottom < 40 && box.width <= 420, JSON.stringify(box))
      await shot('finance-reminder')
    })

    await test('click = read; × closes it (asset unchanged) and it stays closed after reload', async () => {
      await ev(`${reminder(CAR)}.click()`)
      await waitFor(`!${reminder(CAR)}.dataset.unread && !${reminder(CAR)}.querySelector('[data-testid="lr-unread-dot"]')`, 'read')
      await ev(`${reminder(CAR)}.querySelector('[data-testid="lr-close"]').click()`)
      await waitFor(`!${reminder(CAR)}`, 'closed')
      await sleep(400)
      await send('Page.reload')
      await waitFor(`document.readyState === 'complete' && location.pathname.startsWith('/ops/')`, 'reloaded')
      await sleep(1500)
      assert(!(await ev(`!!${reminder(CAR)}`)), 'still closed after reload')
      const list = await api('GET', '/api/lease-reminders')
      assert(!list.json.reminders.some((r) => r.vendor_name === CAR), 'API: dismissed')
    })

    await test('hr (no module → /no-access, default recipient): sees the warehouse reminder only; Super Admin still sees the car', async () => {
      await login('superadmin', 'admin123')
      originalDefault = (await api('GET', '/api/assets/meta')).json.defaultRecipients
      const hr = (await api('GET', '/api/assets/meta')).json.options.users.find((x) => x.username === 'hr')
      assert((await api('PUT', '/api/assets/recipients/default', { roles: [], users: [hr.id] })).status === 200, 'default recipients')
      const wh = await api('POST', '/api/assets', { vendor_name: WH_LEASED, asset_type: 'gudang', plate_no: '', location: 'Cikarang', ownership: 'sewa', start_date: wibDate(-100), end_date: wibDate(10), notes: '', recipient_mode: 'default', recipients: { roles: [], users: [] } })
      assert(wh.status === 201, JSON.stringify(wh.json))
      await login('hr', 'admin123')
      assert((await ev('location.pathname')) === '/no-access', 'hr has no module')
      await waitFor(`!!${reminder(WH_LEASED)}`, 'warehouse reminder on /no-access')
      const info = await ev(`(() => { const li = ${reminder(WH_LEASED)}; return { icon: li.querySelector('[data-testid="lr-type-icon"]').dataset.icon, plate: !!li.querySelector('strong[data-role="plate"]'), days: li.querySelector('strong[data-role="days"]').innerText } })()`)
      assert(info.icon === 'gudang' && !info.plate && info.days === 'H-10', JSON.stringify(info))
      assert(!(await ev(`!!${reminder(CAR)}`)), 'hr does not get the finance-only car')
      await shot('hr-no-access')
      await login('superadmin', 'admin123')
      await waitFor(`!!${reminder(CAR)}`, 'super admin reminder')
      const a = await api('GET', `/api/assets?search=${encodeURIComponent(CAR)}`)
      assert(a.json.rows[0].end_date === wibDate(8) && a.json.rows[0].ownership === 'sewa', 'asset master data unchanged')
      await shot('superadmin')
    })

    await test('Super Admin deletes the car from the list (confirm dialog) → its reminder disappears', async () => {
      await go('/ops/assets', `!!document.querySelector('[data-testid="asset-add"]')`, 'assets page')
      await setValue('[data-testid="asset-search"]', SUFFIX)
      await waitFor(`!!${row(CAR)}`, 'car row')
      await ev(`${row(CAR)}.querySelector('[data-testid="asset-delete"]').click()`)
      await waitFor(`!!document.querySelector('[data-testid="asset-delete-dialog"]')`, 'confirm dialog')
      await click('[data-testid="asset-delete-confirm"]')
      await waitFor(`!${row(CAR)}`, 'deleted')
      const list = await api('GET', '/api/lease-reminders')
      assert(!list.json.reminders.some((r) => r.vendor_name === CAR), 'reminder gone with the asset')
    })
  } finally {
    await cleanup()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
