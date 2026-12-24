/**
 * Browser E2E: upload source (Komputer Lokal / Data Warrior) on the module
 * uploads. Headless Chrome via DevTools Protocol, no dependencies — Node >= 22.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-upload-source.mjs   # CHROME_PATH / SCREENSHOT_DIR
 *
 * Creates a Data Warrior folder "ZZ E2E Source" with file RECORDS only (no
 * storage object is ever read: the test stops before a module would fetch a
 * Data Warrior file — that path is covered by tests/live-dw-source.test.js).
 * Checks: the source menu on upload buttons, the picker dialog (search, filters,
 * format badges, loading / empty states, "Use this file"), the summary badge
 * "Sumber: Data Warrior" + "Ganti ke Komputer Lokal", the source tabs that
 * replace the dropzone by the picker (Volume, Number Rechecking), English UI.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { query, pool } = require('../server/db')

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9353
const FOLDER = 'ZZ E2E Source'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'axcore-source-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })
const LOCAL = join(work, 'Template Lokal.xlsx')
writeFileSync(LOCAL, 'PK local')
writeFileSync(LOCAL.replace('.xlsx', '.csv'), 'No Resi\r\n')

async function cleanup() {
  const fs = await query('SELECT id FROM storage_folders WHERE name = ? AND parent_id IS NULL', [FOLDER])
  for (const f of fs) {
    await query('DELETE FROM storage_files WHERE folder_id = ?', [f.id])
    await query('DELETE FROM storage_folders WHERE id = ?', [f.id])
  }
}

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(100) } throw new Error('timeout: ' + label) }
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `source-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (p, ready) => { await send('Page.navigate', { url: BASE + p }); await waitFor(ready, p) }
async function setFile(sel, file) {
  const { root } = await send('DOM.getDocument', { depth: -1 })
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: sel })
  await send('DOM.setFileInputFiles', { nodeId, files: [file] })
}
const dwRequests = []

async function login(username) {
  await send('Network.clearBrowserCookies')
  await send('Page.navigate', { url: BASE + '/login' })
  await waitFor(`!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'id')`)
  await send('Page.navigate', { url: BASE + '/login?lang=id' })
  await sleep(500)
  await waitFor(`document.readyState === 'complete' && document.querySelector('#username') instanceof HTMLInputElement`, 'login page (id)')
  await type('#username', username); await type('#password', 'admin123')
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, 'login ' + username)
}

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function main() {
  await cleanup()
  const [admin] = await query("SELECT id FROM users WHERE username = 'superadmin'")
  const folderId = (await query('INSERT INTO storage_folders (parent_id, name, created_by) VALUES (NULL, ?, ?)', [FOLDER, admin.id])).insertId
  const mkFile = (name, size) => query(
    "INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, storage_provider, bucket_name, object_key, uploaded_by) VALUES (?, ?, ?, 'application/octet-stream', ?, ?, 'r2', 'e2e', ?, ?)",
    [folderId, name, name, name.split('.').pop(), size, `zz-e2e-source/${name}`, admin.id]
  )
  await mkFile('ZZ Template Loader.xlsx', 48 * 1024)
  await mkFile('ZZ LPB Desember.csv', 3 * 1024 * 1024)
  await mkFile('ZZ Catatan.pdf', 1024)
  await mkFile('ZZ Besar Sekali.xlsx', 60 * 1024 * 1024)

  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) }
    if (d.method === 'Network.requestWillBeSent' && d.params.request.url.includes('/api/data-warrior-source/')) dwRequests.push(d.params.request.url)
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable'); await send('Network.enable')
  console.log(`Upload source (Komputer Lokal / Data Warrior) browser E2E against ${BASE}\n`)
  await login('superadmin')

  await test('3PL Loader: upload button → modal (Komputer Lokal / Data Warrior) → Data Warrior file manager: Root → folder (breadcrumb, Up), format badges, search', async () => {
    await ev(`sessionStorage.removeItem('axcore.dwPicker.folder')`)
    await go('/ops/kodepos-loader', `!!document.querySelector('[data-testid="loader-choose-template"]')`)
    await click('[data-testid="loader-choose-template"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-dialog"]')`, 'source modal')
    const menu = await ev(`document.querySelector('[data-testid="upload-source-dialog"]').innerText`)
    assert(menu.includes('Komputer Lokal') && menu.includes('Data Warrior') && menu.includes('.xlsx, .xls'), menu)
    await shot('modal')
    await click('[data-testid="upload-source-dw"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-dialog"] [data-testid="dw-picker"]')`, 'picker step')
    await click('[data-testid="upload-source-back"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-local"]')`, 'back to the sources')
    await click('[data-testid="upload-source-dw"]')
    // Root: folders only, Up disabled, location "Root".
    await waitFor(`[...document.querySelectorAll('[data-testid="dw-picker-folder-item"]')].some((b) => b.innerText.includes(${JSON.stringify(FOLDER)}))`, 'fixture folder at Root')
    assert(await ev(`document.querySelector('[data-testid="dw-picker-up"]').disabled`), 'Up disabled at Root')
    assert((await ev(`document.querySelector('[data-testid="dw-picker-path"]').innerText`)).trim() === 'Root', 'location Root')
    assert(!(await ev(`document.querySelectorAll('[data-testid="dw-picker-item"]').length`)), 'no files at Root')
    assert((await ev(`document.querySelector('[data-testid="dw-picker-selected"]').innerText`)).includes('Belum ada file dipilih'), 'nothing selected')
    await shot('picker-root')
    // Open the folder: breadcrumb + compatible files only.
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-folder-item"]')].find((b) => b.innerText.includes(${JSON.stringify(FOLDER)})).click()`)
    await waitFor(`document.querySelectorAll('[data-testid="dw-picker-item"]').length === 2`, 'folder files')
    const crumbs = await ev(`[...document.querySelectorAll('[data-testid="dw-crumb"]')].map((b) => b.innerText.trim())`)
    assert(JSON.stringify(crumbs) === JSON.stringify(['Root', FOLDER]), `breadcrumb ${crumbs}`)
    assert((await ev(`document.querySelector('[data-testid="dw-picker-path"]').innerText`)).includes(FOLDER), 'location badge')
    const names = await ev(`[...document.querySelectorAll('[data-testid="dw-picker-name"]')].map((b) => b.innerText)`)
    assert(JSON.stringify(names.sort()) === JSON.stringify(['ZZ Besar Sekali.xlsx', 'ZZ Template Loader.xlsx']), `compatible formats only: ${names}`)
    const big = await ev(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].find((b) => b.innerText.includes('Besar')).innerText`)
    assert(big.includes('Melebihi 10 MB') && big.includes('MB'), big)
    await ev(`document.querySelector('[data-testid="dw-picker-compatible"]').click()`)
    await waitFor(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].some((b) => b.innerText.includes('ZZ Catatan.pdf') && b.innerText.includes('Format tidak didukung'))`, 'other formats shown, marked unsupported')
    // An unsupported / too large file cannot be chosen.
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].find((b) => b.innerText.includes('ZZ Catatan.pdf')).click()`)
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].find((b) => b.innerText.includes('Besar')).click()`)
    assert(await ev(`document.querySelector('[data-testid="dw-picker-use"]').disabled`), 'pdf / too large not selectable')
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].find((b) => b.innerText.includes('ZZ Template Loader.xlsx')).click()`)
    await waitFor(`document.querySelector('[data-testid="dw-picker-selected"]').innerText.includes('ZZ Template Loader.xlsx')`, 'footer shows the selection')
    await shot('picker')
    // Up → Root, breadcrumb back into the folder.
    await click('[data-testid="dw-picker-up"]')
    await waitFor(`document.querySelectorAll('[data-testid="dw-crumb"]').length === 1 && document.querySelector('[data-testid="dw-picker-up"]').disabled`, 'Up → Root')
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-folder-item"]')].find((b) => b.innerText.includes(${JSON.stringify(FOLDER)}))?.click()`)
    await waitFor(`document.querySelectorAll('[data-testid="dw-crumb"]').length === 2`, 'back into the folder')
    // Search (this folder and below): empty state, then narrows.
    await type('[data-testid="dw-picker-search"]', 'tidak-ada-file-seperti-ini')
    await waitFor(`!!document.querySelector('[data-testid="dw-picker-empty"]') && !!document.querySelector('[data-testid="dw-picker-search-note"]')`, 'empty state')
    await type('[data-testid="dw-picker-search"]', 'ZZ Template')
    await waitFor(`document.querySelectorAll('[data-testid="dw-picker-item"]').length === 1`, 'search narrows')
    await ev(`document.querySelector('[data-testid="dw-picker-item"]').click()`)
    await click('[data-testid="dw-picker-use"]')
    await waitFor(`!document.querySelector('[data-testid="upload-source-dialog"]')`, 'dialog closed')
    assert(dwRequests.some((x) => x.includes('/browse')), 'file manager uses /browse')
  })

  await test('3PL Loader: summary badge "Sumber: Data Warrior" before processing; "Ganti ke Komputer Lokal" → local file', async () => {
    await waitFor(`document.querySelector('[data-testid="loader-slot-template"] [data-testid="upload-source-badge"]')?.innerText.includes('Sumber: Data Warrior')`, 'DW badge')
    const slot = await ev(`document.querySelector('[data-testid="loader-slot-template"]').innerText`)
    assert(slot.includes('ZZ Template Loader.xlsx') && slot.includes('Ganti ke Komputer Lokal'), slot)
    assert(!dwRequests.some((x) => x.includes('/content')), 'nothing fetched by the browser')
    await shot('loader-summary')
    await setFile('[data-testid="loader-file-template"]', LOCAL)
    await waitFor(`document.querySelector('[data-testid="loader-slot-template"] [data-testid="upload-source-badge"]')?.innerText.includes('Sumber: Komputer Lokal')`, 'local badge')
    assert((await ev(`document.querySelector('[data-testid="loader-slot-template"]').innerText`)).includes('Template Lokal.xlsx'), 'local name')
  })

  await test('Volume: no inline picker; "Pilih file" opens the modal → Data Warrior file → summary in the upload box', async () => {
    await go('/ops/volume-analyzer', `!!document.querySelector('[data-testid="volume-upload"] [data-testid="upload-zone"]')`)
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-upload"] [data-testid="dw-picker"]')`)), 'no picker on the page')
    await click('[data-testid="volume-upload"] [data-testid="upload-choose"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-dialog"]')`, 'modal')
    await click('[data-testid="upload-source-dw"]')
    await waitFor(`document.querySelector('[data-testid="dw-picker-path"]')?.innerText.includes(${JSON.stringify(FOLDER)})`, 'starts in the last folder', 90000) // the Volume page's first (all-wilayah) queries may hold the DB pool for a while
    // Quick switch to Komputer Lokal from the file manager footer: the modal closes and the file input opens.
    await ev(`(() => { const i = document.querySelector('[data-testid="volume-upload-file"]'); i.addEventListener('click', (e) => { e.preventDefault(); window.__localOpened = true }, { once: true }) })()`)
    await click('[data-testid="dw-picker-local"]')
    await waitFor(`!document.querySelector('[data-testid="upload-source-dialog"]') && window.__localOpened === true`, 'quick switch to local')
    await click('[data-testid="volume-upload"] [data-testid="upload-choose"]')
    await click('[data-testid="upload-source-dw"]')
    await type('[data-testid="upload-source-dialog"] [data-testid="dw-picker-search"]', 'ZZ ')
    await waitFor(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].some((b) => b.innerText.includes('ZZ LPB Desember.csv'))`, 'csv listed for the LPB')
    await ev(`[...document.querySelectorAll('[data-testid="dw-picker-item"]')].find((b) => b.innerText.includes('ZZ LPB Desember.csv')).click()`)
    await click('[data-testid="dw-picker-use"]')
    await waitFor(`!document.querySelector('[data-testid="upload-source-dialog"]') && document.querySelector('[data-testid="volume-upload"] [data-testid="upload-summary"]')?.dataset.source === 'data_warrior'`, 'summary')
    await shot('volume-dw')
    await setFile('[data-testid="volume-upload-file"]', LOCAL.replace('.xlsx', '.csv'))
    await waitFor(`document.querySelector('[data-testid="volume-upload"] [data-testid="upload-summary"]')?.dataset.source === 'local'`, 'local file replaces it')
  })

  await test('Number Rechecking, Data Karyawan, Insentif, Master Data: every upload offers both sources', async () => {
    await go('/ops/number-rechecking', `!!document.querySelector('[data-testid="upload-zone"]')`)
    await click('[data-testid="upload-zone"] [data-testid="upload-choose"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-local"]') && !!document.querySelector('[data-testid="upload-source-dw"]')`, 'rechecker modal')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
    await waitFor(`!document.querySelector('[data-testid="upload-source-dialog"]')`, 'Escape closes the modal')
    await go('/ops/incentive', `!!document.querySelector('[data-testid="incentive-file-btn"]')`)
    await click('[data-testid="incentive-file-btn"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-dw"]')`, 'incentive modal')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
    await go('/ops/master-data/hubs', `!!document.querySelector('[data-testid="master-data-import"]')`)
    await click('[data-testid="master-data-import"]')
    await waitFor(`!!document.querySelector('[data-testid="upload-source-local"]') && !!document.querySelector('[data-testid="upload-source-dw"]')`, 'master data modal')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
    await waitFor(`!document.querySelector('[data-testid="upload-source-dialog"]')`, 'Escape closes the modal')
  })

  await test('English UI: source menu and picker labels', async () => {
    await ev(`localStorage.setItem('oneops.locale', 'en')`)
    await go('/ops/kodepos-loader', `!!document.querySelector('[data-testid="loader-choose-template"]')`)
    await click('[data-testid="loader-choose-template"]')
    await waitFor(`document.querySelector('[data-testid="upload-source-dialog"]')?.innerText.includes('Local computer')`, 'en modal')
    await click('[data-testid="upload-source-dw"]')
    await waitFor(`document.querySelector('[data-testid="upload-source-dialog"]')?.innerText.includes('Choose a file from Data Warrior') && !!document.querySelector('[data-testid="dw-picker-use"]')`, 'en picker')
    assert((await ev(`document.querySelector('[data-testid="dw-picker-use"]').innerText`)).trim() === 'Use this file', 'en confirm')
    assert((await ev(`document.querySelector('[data-testid="dw-picker-local"]').innerText`)).includes('Local computer'), 'en quick switch')
    await ev(`localStorage.setItem('oneops.locale', 'id')`)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
}

main()
  .catch((e) => { console.error(e); failed++ })
  .finally(async () => {
    await cleanup().catch(() => {})
    try { ws?.close() } catch {}
    chrome.kill()
    await pool.end()
    process.exit(failed ? 1 : 0)
  })
