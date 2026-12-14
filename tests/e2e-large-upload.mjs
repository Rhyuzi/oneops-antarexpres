/**
 * Browser E2E: Data Warrior large uploads — no hard 50 MB limit any more.
 *   - a 51 MB file dropped into a folder: the REAL server answers upload-url
 *     with largeFile (threshold R2_MAX_FILE_SIZE = 50 MB), the page shows a
 *     yellow warning toast and a "large" badge in the progress list, and the
 *     upload is NOT refused (it goes on and finishes)
 *   - a small file: no warning
 * Only the transfer is intercepted (CDP Fetch: the presigned PUT to R2 and
 * complete-upload), so nothing is written to the bucket. The test folder is
 * created for real and removed at the end. Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-large-upload.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9356
const ROOT_NAME = `e2e-large-${Date.now().toString(36)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-large-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `large-upload-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)

// ---- transfer interception: the presigned PUT (R2) and complete-upload; upload-url hits the real server
const puts = []
const completes = []
const b64 = (s) => Buffer.from(s).toString('base64')
async function onPaused(p) {
  const { requestId, request } = p
  try {
    if (request.method === 'PUT' && request.url.includes('X-Amz-Signature')) {
      puts.push(request.url.split('?')[0])
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: '*' }], body: '' })
    }
    if (request.method === 'OPTIONS' && request.url.includes('X-Amz-Signature')) {
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Methods', value: 'PUT' }, { name: 'Access-Control-Allow-Headers', value: '*' }], body: '' })
    }
    if (request.url.includes('/api/storage/files/complete-upload')) {
      completes.push(JSON.parse(request.postData || '{}'))
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 201, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: b64(JSON.stringify({ ok: true, file: { id: 0, file_name: 'x' } })) })
    }
    await send('Fetch.continueRequest', { requestId })
  } catch (e) { console.log('intercept error', e.message) }
}

const DROP = `
  const fileEntry = (file) => ({ isFile: true, isDirectory: false, name: file.name, file: (ok) => ok(file) })
  const drop = (files) => {
    const zone = document.querySelector('[data-testid="drop-zone"]')
    const dt = { items: files.map((f) => ({ kind: 'file', webkitGetAsEntry: () => fileEntry(f) })), files: [] }
    for (const t of ['dragover', 'drop']) {
      const evt = new Event(t, { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'dataTransfer', { value: dt })
      zone.dispatchEvent(evt)
    }
  };`

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.method === 'Fetch.requestPaused') return void onPaused(d.params)
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) }
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*X-Amz-Signature*' }, { urlPattern: '*/api/storage/files/complete-upload*' }] })
  console.log(`Data Warrior large upload browser E2E against ${BASE}\n`)

  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await type('#username', 'superadmin'); await type('#password', 'admin123')
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, 'login')
  const created = await api('POST', '/api/storage/folders', { name: ROOT_NAME })
  const rootId = created.json.folder.id
  await api('POST', '/api/storage/folders', { name: 'jam-wib', parentId: rootId })

  try {
    await go('/ops/data-warrior', `[...document.querySelectorAll('p')].some((p) => p.innerText.trim() === ${JSON.stringify(ROOT_NAME)})`, 'data warrior')
    await ev(`[...document.querySelectorAll('[data-item-key]')].find((el) => el.querySelector('p')?.innerText.trim() === ${JSON.stringify(ROOT_NAME)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(`!!document.querySelector('[data-testid="drop-zone"]') && document.body.innerText.includes(${JSON.stringify(ROOT_NAME)})`, 'inside the test folder')
    await sleep(400)

    await test('times in WIB: a sub-folder created now shows the current WIB time (not 7 hours late)', async () => {
      await ev(`document.querySelector('button[aria-label="List view"]').click()`) // the list shows dates
      await waitFor(`[...document.querySelectorAll('[data-item-key]')].some((el) => el.querySelector('p')?.innerText.trim() === 'jam-wib')`, 'sub-folder card')
      const shown = await ev(`[...document.querySelectorAll('[data-item-key]')].find((el) => el.querySelector('p')?.innerText.trim() === 'jam-wib').innerText`)
      const wib = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' })
      const now = Date.now()
      const ok = [-1, 0, 1, 2, 3].some((m) => shown.includes(wib.format(new Date(now - m * 60000))))
      assert(ok, `sub-folder should show about ${wib.format(new Date(now))} WIB: ${shown.replace(/\s+/g, ' ')}`)
      await shot('folder-time')
    })

    await test('51 MB file: warning toast + "large" badge, the upload is NOT refused and finishes', async () => {
      await ev(`(() => { ${DROP} drop([new File([new Uint8Array(51 * 1024 * 1024)], 'arsip-besar.zip', { type: 'application/zip' })]) })()`)
      await waitFor(`!!document.querySelector('[data-testid="toast-warning"]')`, 'warning toast')
      const toast = await ev(`document.querySelector('[data-testid="toast-warning"]').innerText`)
      assert(toast.includes('"arsip-besar.zip" is 51') && toast.includes('larger than 50 MB') && toast.includes('It is still uploaded'), `toast: ${toast}`)
      await waitFor(`!!document.querySelector('[data-testid="upload-large-badge"]')`, 'large badge')
      await shot('warning')
      await waitFor(`document.body.innerText.includes('Upload finished: 1 file(s) uploaded')`, 'upload finished', 60000)
      assert(puts.length === 1 && puts[0].includes(`documents/${rootId}/`), `PUT to R2 for the folder (${puts})`)
      assert(completes.length === 1, 'completed')
      assert(!(await ev(`!!document.querySelector('[data-testid="toast-error"]')`)), 'no error toast')
    })

    await test('small file: no warning', async () => {
      await ev(`[...document.querySelectorAll('[data-testid="toast-warning"]')].forEach((t) => t.remove())`)
      const n = completes.length
      await ev(`(() => { ${DROP} drop([new File(['hello'], 'kecil.txt', { type: 'text/plain' })]) })()`)
      const t0 = Date.now()
      while (completes.length === n && Date.now() - t0 < 15000) await sleep(100)
      assert(completes.length === n + 1, 'small upload completed')
      await sleep(300)
      assert(!(await ev(`!!document.querySelector('[data-testid="toast-warning"]')`)), 'no warning for a small file')
    })
  } finally {
    try { await api('DELETE', `/api/storage/folders/${rootId}`) } catch (e) { console.log('  cleanup failed:', e.message) }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
