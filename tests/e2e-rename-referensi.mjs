/**
 * Browser E2E: Data Warrior rename with F2 and reference number mode for dropped folders.
 *   - F2 renames the focused folder / file; Enter saves, Esc cancels; ignored in
 *     inputs; name checks; the extension is kept
 *   - Super Admin switches the mode on / off; a folder drop then asks for a referensi
 *     number per folder and sends it with every file of that folder
 *   - mode off, or a role without the permission (finance): normal upload, no dialog
 *
 * The R2 transfer is intercepted, so nothing reaches the bucket (stored names are
 * covered by live-drop-referensi.test.js). Folders and one file row are created for
 * real and removed; the setting is put back. Needs migrations 024 and 025, Node >= 22, Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-rename-referensi.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { query, pool } = require('../server/db.js')

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9361
const SUFFIX = Date.now().toString(36)
const ROOT_NAME = `e2e-rnref-${SUFFIX}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-rnref-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', /* the password bubble takes the keyboard */ '--disable-save-password-bubble', '--disable-features=PasswordLeakDetection,PasswordManagerOnboarding', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `rnref-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const bodyHas = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`

// ---- R2 transfer interception -------------------------------------------------------
const uploads = [] // { folderId, fileName, token }
const completes = [] // { uploadToken, source }
let fakeSeq = 0
const b64 = (s) => Buffer.from(s).toString('base64')
async function onPaused(p) {
  const { requestId, request } = p
  const json = (obj) => send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: b64(JSON.stringify(obj)) })
  try {
    if (request.url.includes('/api/storage/files/upload-url')) {
      const body = JSON.parse(request.postData || '{}')
      const n = ++fakeSeq
      uploads.push({ folderId: body.folderId, fileName: body.fileName, referensi: body.noReferensi, token: `tok.${n}` })
      return await json({ ok: true, uploadUrl: `${BASE}/__e2e_fake_r2/${n}`, objectKey: `fake/${n}`, uploadToken: `tok.${n}`, expiresIn: 600 })
    }
    if (request.url.includes('/__e2e_fake_r2/')) return await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [], body: '' })
    if (request.url.includes('/api/storage/files/complete-upload')) {
      const body = JSON.parse(request.postData || '{}')
      completes.push(body)
      return await json({ ok: true, file: { id: 0, file_name: 'x' } })
    }
    await send('Fetch.continueRequest', { requestId })
  } catch (e) { console.log('intercept error', e.message) }
}

// Fake dropped items (FileSystem entries API) built inside the page.
const ENTRY_HELPERS = `
  const mkFile = (name) => new File(['hello ' + name], name, { type: 'text/plain' })
  const fileEntry = (name) => ({ isFile: true, isDirectory: false, name, file: (ok) => ok(mkFile(name)) })
  const dirEntry = (name, children) => ({ isFile: false, isDirectory: true, name, createReader: () => { let done = false; return { readEntries: (ok) => { const batch = done ? [] : children; done = true; setTimeout(() => ok(batch), 0) } } } })
  const drop = (entries) => {
    const zone = document.querySelector('[data-testid="drop-zone"]')
    const dt = { items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e })), files: [] }
    for (const type of ['dragover', 'drop']) {
      const evt = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'dataTransfer', { value: dt })
      zone.dispatchEvent(evt)
    }
  };`

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }
let rootId = null
let financeRoleId = null
let wasEnabled = false

const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)
const children = async (parentId) => (await api('GET', '/api/storage/folders')).json.folders.filter((f) => f.parent_id === parentId)

async function login(user, pass) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await type('#username', user); await type('#password', pass)
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, `login ${user}`)
}
const item = (name) => `[...document.querySelectorAll('[data-item-key]')].find((el) => el.innerText.includes(${JSON.stringify(name)}))`
const exists = (sel) => `!!document.querySelector(${JSON.stringify(sel)})`
const gone = (sel) => `!document.querySelector(${JSON.stringify(sel)})`
const press = async (key, code) => { for (const t of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: t, key, code: key, windowsVirtualKeyCode: code }) }
const F2 = () => press('F2', 113)
const ENTER = () => press('Enter', 13)
const ESC = () => press('Escape', 27)
const replaceText = (text) => send('Input.insertText', { text }) // real typing: replaces the selected text
const focusRow = async (name) => { await ev(`${item(name)}.click()`); await waitFor(`document.activeElement === ${item(name)}`, `focus ${name}`) }
const errorText = (sel) => ev(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`)
const dropTree = () => ev(`(() => { ${ENTRY_HELPERS}
  drop([dirEntry('Box A', [fileEntry('a.txt'), dirEntry('2026', [fileEntry('b.txt')])]), dirEntry('Box B', [fileEntry('c.txt')]), dirEntry('Kosong', []), fileEntry('loose.txt')]) })()`)
async function openRoot() {
  await go('/ops/data-warrior', `!!${item(ROOT_NAME)}`, 'data warrior')
  await ev(`${item(ROOT_NAME)}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(`!!${item('Zeta')} && !!${item('.txt')}`, 'inside the test folder')
}
async function setMode(on) {
  await ev(`document.querySelector('[data-testid="referensi-settings-btn"]').click()`)
  await waitFor(exists('[data-testid="referensi-toggle"]'), 'settings dialog')
  assert((await ev(`document.querySelector('[data-testid="referensi-toggle"]').checked`)) === !on, 'shows the current state')
  await ev(`document.querySelector('[data-testid="referensi-toggle"]').click()`)
  if (on) await shot('settings')
  await ev(`document.querySelector('[data-testid="referensi-settings-save"]').click()`)
  await waitFor(gone('[data-testid="referensi-settings-dialog"]'), 'saved')
  assert((await api('GET', '/api/storage/settings')).json.dropReferensi.enabled === on, `setting ${on}`)
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.method === 'Fetch.requestPaused') return void onPaused(d.params)
    if (d.method === 'Runtime.exceptionThrown') console.log('        [page error]', d.params.exceptionDetails?.exception?.description?.split(String.fromCharCode(10))[0])
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) }
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/files/upload-url*' }, { urlPattern: '*/__e2e_fake_r2/*' }, { urlPattern: '*/api/storage/files/complete-upload*' }] })
  console.log(`Data Warrior F2 rename & reference number mode browser E2E against ${BASE}\n`)
  await login('superadmin', 'admin123')
  const before = (await api('GET', '/api/storage/settings')).json.dropReferensi
  wasEnabled = before.enabled
  await api('PUT', '/api/storage/settings', { dropReferensiEnabled: false })
  rootId = (await api('POST', '/api/storage/folders', { name: ROOT_NAME })).json.folder.id
  for (const name of ['Arsip', 'Zeta']) await api('POST', '/api/storage/folders', { name, parentId: rootId })
  const [admin] = await query("SELECT id FROM users WHERE username = 'superadmin'")
  const fileId = Number((await query(
    `INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, storage_provider, bucket_name, object_key, uploaded_by)
     VALUES (?, 'catatan.txt', 'catatan.txt', 'text/plain', 'txt', 5, 'r2', 'e2e', ?, ?)`, [rootId, `e2e/${SUFFIX}`, admin.id])).insertId)
  await openRoot()

  await test('F2 with nothing focused → a hint, no dialog', async () => {
    await ev(`document.activeElement?.blur()`)
    await F2()
    await waitFor(bodyHas('Select a file or folder first, then press F2.'), 'hint')
    assert(await ev(gone('[data-testid="rename-dialog"]')), 'no dialog')
  })
  await test('F2 on a focused folder: text selected, Enter saves, focus stays on the renamed folder', async () => {
    await focusRow('Arsip')
    await F2()
    await waitFor(`document.activeElement?.dataset.testid === 'rename-input'`, 'input focused')
    await shot('rename')
    await replaceText('Zulu arsip') // sorts after "Zeta": the focus must follow the item
    await ENTER()
    await waitFor(`!!${item('Zulu arsip')} && ${gone('[data-testid="rename-dialog"]')}`, 'renamed')
    await waitFor(`document.activeElement === ${item('Zulu arsip')}`, 'focus on the renamed folder')
    assert((await children(rootId)).some((f) => f.name === 'Zulu arsip'), 'stored')
  })
  await test('Esc cancels: nothing saved, focus returns to the item', async () => {
    await F2()
    await waitFor(exists('[data-testid="rename-input"]'), 'dialog')
    await replaceText('Batal')
    await ESC()
    await waitFor(gone('[data-testid="rename-dialog"]'), 'closed')
    await waitFor(`document.activeElement === ${item('Zulu arsip')}`, 'focus back')
    assert(!(await children(rootId)).some((f) => f.name === 'Batal'), 'not stored')
  })
  await test('clash and unsafe characters are shown and not saved', async () => {
    await F2()
    await waitFor(exists('[data-testid="rename-input"]'), 'dialog')
    await replaceText('zeta')
    await waitFor(exists('[data-testid="rename-error"]'), 'error')
    assert((await errorText('[data-testid="rename-error"]')) === 'That name is already used in this folder.', 'clash')
    await ENTER(); await sleep(200)
    assert(await ev(exists('[data-testid="rename-dialog"]')), 'stays open')
    await type('[data-testid="rename-input"]', 'a/b')
    await waitFor(`document.querySelector('[data-testid="rename-error"]')?.innerText.includes('may not contain')`, 'characters')
    await ESC()
    await waitFor(gone('[data-testid="rename-dialog"]'), 'closed')
  })
  await test('F2 on a file: only the name is selected, the extension is kept', async () => {
    await focusRow('catatan.txt')
    await F2()
    await waitFor(exists('[data-testid="rename-input"]'), 'dialog')
    assert((await ev(`(() => { const i = document.querySelector('[data-testid="rename-input"]'); return i.value.slice(i.selectionStart, i.selectionEnd) })()`)) === 'catatan', 'selection')
    await type('[data-testid="rename-input"]', 'laporan')
    await ENTER()
    await waitFor(`!!${item('laporan.txt')}`, 'renamed')
    assert((await query('SELECT file_name FROM storage_files WHERE id = ?', [fileId]))[0].file_name === 'laporan.txt', 'stored')
  })
  await test('the first click marks the item F2 acts on: one at a time, in grid and list view', async () => {
    const marked = () => ev(`[...document.querySelectorAll('[data-marked]')].map((el) => el.innerText.split('\\n')[0].trim()).join()`)
    const bg = (name) => ev(`getComputedStyle(${item(name)}).backgroundColor`)
    for (const view of ['List view', 'Grid view']) {
      await ev(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '${view}').click()`)
      await focusRow('Zeta'); await sleep(250)
      assert((await marked()).startsWith('Zeta') && !(await marked()).includes(','), `${view}: ${await marked()}`)
      await focusRow('laporan.txt'); await sleep(250)
      assert((await marked()).startsWith('laporan.txt') && !(await marked()).includes(','), `${view}: ${await marked()}`)
      assert((await bg('laporan.txt')) !== (await bg('Zeta')), `${view}: visible difference`)
      await ev(`document.activeElement.blur()`)
      assert((await marked()).startsWith('laporan.txt'), 'the mark does not need the keyboard focus')
      await shot(view === 'List view' ? 'marked-list' : 'marked-grid')
    }
    await ev(`${item('Zeta')}.querySelector('[data-testid="item-menu"]').click()`); await sleep(150)
    assert((await marked()).startsWith('Zeta'), 'opening the ⋮ menu marks its item')
    await focusRow('Zeta')
  })
  await test('F2 while typing in the search box is ignored', async () => {
    await ev(`document.querySelector('[data-testid="drop-zone"] input[type="text"]').focus()`)
    await F2(); await sleep(250)
    assert(await ev(gone('[data-testid="rename-dialog"]')), 'no dialog')
  })
  await test('several items selected → asks for one', async () => {
    await focusRow('Zeta')
    for (const n of ['Zeta', 'Zulu arsip']) await ev(`${item(n)}.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))`)
    await F2()
    await waitFor(bodyHas('Select only one item to rename.'), 'hint')
    assert(await ev(gone('[data-testid="rename-dialog"]')), 'no dialog')
    await ESC()
  })

  await test('mode off: a folder drop uploads right away, without a reference number', async () => {
    await dropTree()
    await waitFor(bodyHas('Upload finished: 4 file(s) uploaded'), 'uploaded')
    assert(await ev(gone('[data-testid="referensi-dialog"]')), 'no dialog')
    assert(uploads.length === 4 && uploads.every((x) => x.referensi === undefined), JSON.stringify(uploads))
  })
  await test('mode on: one field per folder; nothing is uploaded before they are filled; cancel uploads nothing', async () => {
    await openRoot()
    uploads.length = 0
    await setMode(true)
    await dropTree()
    await waitFor(exists('[data-testid="referensi-dialog"]'), 'dialog')
    assert((await ev(`document.querySelectorAll('[data-testid="referensi-input"]').length`)) === 2, 'Box A and Box B (the empty folder needs none)')
    await ev(`document.querySelector('[data-testid="referensi-confirm"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="referensi-error"]').length === 2`, 'required')
    await ESC()
    await waitFor(gone('[data-testid="referensi-dialog"]'), 'cancelled')
    await sleep(300)
    assert(uploads.length === 0, 'nothing uploaded')
  })
  await test('reference numbers are sent per top folder; folders keep their structure; loose files have none', async () => {
    await dropTree()
    await waitFor(`document.activeElement?.dataset.testid === 'referensi-input'`, 'first field focused')
    const words = await ev(`document.querySelector('[data-testid="referensi-dialog"]').innerText + document.activeElement.placeholder`)
    assert(/reference number/i.test(words) && !/serial/i.test(words), words)
    await replaceText('REF111')
    await waitFor(`document.querySelector('[data-testid="referensi-preview"]').innerText.includes('REF111_a_REVISI.txt')`, 'preview')
    await ENTER() // next empty field
    await waitFor(`document.activeElement?.id === 'referensi-1'`, 'second field')
    await replaceText('REF222')
    await shot('referensi')
    await ENTER()
    await waitFor(bodyHas('Upload finished: 4 file(s) uploaded'), 'uploaded')
    const by = Object.fromEntries(uploads.map((x) => [x.fileName, x]))
    assert(by['a.txt'].referensi === 'REF111' && by['b.txt'].referensi === 'REF111' && by['c.txt'].referensi === 'REF222', JSON.stringify(uploads))
    assert(by['loose.txt'].referensi === undefined && by['loose.txt'].folderId === rootId, 'loose file')
    const kids = await children(rootId)
    const boxA = kids.find((f) => f.name === 'Box A').id
    assert(by['a.txt'].folderId === boxA && by['b.txt'].folderId === (await children(boxA)).find((f) => f.name === '2026').id, 'structure')
  })
  await test('finance without the permission: no settings button, normal drop although the mode is on', async () => {
    const roles = (await api('GET', `/api/storage/folders/${rootId}/permissions`)).json.roles
    financeRoleId = roles.find((r) => r.name === 'finance').id
    const granted = (await api('GET', `/api/access-management/roles/${financeRoleId}/permissions`)).json.permissions
    assert(!granted.includes('data_warrior.drop_referensi'), 'finance must not hold data_warrior.drop_referensi for this test')
    await api('PUT', `/api/storage/folders/${rootId}/permissions`, { permissions: [{ role_id: financeRoleId, can_view: true, can_upload: true, can_create_folder: true }] })
    await login('finance', 'admin123')
    await go('/ops/data-warrior', `!!${item(ROOT_NAME)}`, 'data warrior')
    assert(await ev(gone('[data-testid="referensi-settings-btn"]')), 'no settings button')
    await openRoot()
    await focusRow('Zeta')
    await F2()
    await waitFor(bodyHas('You are not allowed to rename this item.'), 'rename refused')
    uploads.length = 0
    await dropTree()
    await waitFor(bodyHas('Upload finished: 4 file(s) uploaded'), 'uploaded')
    assert(uploads.length === 4 && uploads.every((x) => x.referensi === undefined), 'no reference number')
    assert((await api('PUT', '/api/storage/settings', { dropReferensiEnabled: false })).status === 403, 'cannot switch it off')
  })
  await test('Super Admin switches the mode off again', async () => {
    await login('superadmin', 'admin123')
    await openRoot()
    await setMode(false)
  })
  console.log(`\n${passed} passed, ${failed} failed`)
}

main().catch((e) => { console.error(e); failed++ }).finally(async () => {
  try {
    await send('Network.clearBrowserCookies')
    await ev(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: 'superadmin', password: 'admin123' }) })`)
    await api('PUT', '/api/storage/settings', { dropReferensiEnabled: wasEnabled })
    if (rootId) {
      if (financeRoleId) await api('PUT', `/api/storage/folders/${rootId}/permissions`, { permissions: [{ role_id: financeRoleId }] })
      await query('DELETE FROM storage_files WHERE folder_id = ?', [rootId]) // no R2 object behind it
      await api('DELETE', `/api/storage/folders/${rootId}`)
    }
  } catch (e) { console.log('cleanup', e.message) }
  try { ws?.close() } catch {}
  await pool.end()
  chrome.kill(); await sleep(600)
  try { rmSync(work, { recursive: true, force: true }) } catch {}
  process.exit(failed ? 1 : 0)
})
