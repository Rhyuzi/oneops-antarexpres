/**
 * Browser E2E: ZIP PDF → JPG — upload, progress, result with a failed PDF, reload,
 * real download (the saved ZIP is opened and checked), messages, no permission.
 * Needs migration 026, Node >= 22, Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-pdf-converter.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const JSZip = require('jszip')
const { makePdf, makeZip } = require('./pdf-fixtures.js')

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9363
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-pdf-e2e-'))
const downloads = join(work, 'downloads')
mkdirSync(downloads)
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--disable-save-password-bubble', '--window-size=1300,900', 'about:blank'], { stdio: 'ignore' })

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) })
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (cond, label, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = typeof cond === 'function' ? cond() : await ev(cond).catch(() => false); if (v) return v; await sleep(80) } throw new Error(`timeout: ${label}`) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `pdf-${n}.png`), Buffer.from(data, 'base64')) }
const id = (x) => `document.querySelector('[data-testid="${x}"]')`
const text = (x) => ev(`${id(x)}?.innerText || ''`)
const click = (x) => ev(`${id(x)}.click()`)
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
async function pick(path) {
  const { root } = await send('DOM.getDocument')
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid="pdf-file"]' })
  await send('DOM.setFileInputFiles', { nodeId, files: [path] })
}
async function login(user, locale) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', ${JSON.stringify(locale)})`)
  await go('/login', `document.documentElement.lang === ${JSON.stringify(locale)} && !!document.querySelector('#username')`, 'login page in the language')
  await type('#username', user); await type('#password', 'admin123')
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, `login ${user}`)
}
let passed = 0, failed = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); await shot('fail') } }

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.method === 'Runtime.exceptionThrown') console.log('        [page error]', d.params.exceptionDetails?.exception?.description?.split('\n')[0])
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) }
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('DOM.enable')
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  const zip = join(work, 'Dokumen.zip')
  writeFileSync(zip, await makeZip([['Arsip/ktp.pdf', makePdf(['1 0 0'])], ['Arsip/kontrak.PDF', makePdf(Array(12).fill('0 0 1'))], ['rusak.pdf', Buffer.from('x')], ['baca.txt', Buffer.from('halo')]]))
  const noPdf = join(work, 'kosong.zip')
  writeFileSync(noPdf, await makeZip([['a.txt', Buffer.from('x')]]))
  writeFileSync(join(work, 'a.txt'), 'x')
  console.log(`ZIP PDF → JPG browser E2E against ${BASE}\n`)

  await login('superadmin', 'id')
  await test('the menu opens the page; a file that is not a ZIP is refused at once', async () => {
    await waitFor(`!![...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/ops/pdf-converter')`, 'menu item')
    await ev(`[...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/ops/pdf-converter').click()`)
    await waitFor(`!!${id('pdf-drop')}`, 'page')
    assert(await ev(`${id('pdf-convert')}.disabled`), 'nothing to convert yet')
    await pick(join(work, 'a.txt'))
    await waitFor(`!!${id('pdf-error')}`, 'error')
    assert((await text('pdf-error')) === 'Hanya berkas .zip yang didukung.', await text('pdf-error'))
  })
  await test('a ZIP without PDFs: the server message in Indonesian', async () => {
    await pick(noPdf)
    await waitFor(`!${id('pdf-convert')}.disabled`, 'ready')
    await click('pdf-convert')
    await waitFor(`!!${id('pdf-error')}`, 'error')
    assert((await text('pdf-error')) === 'Tidak ada berkas PDF di dalam ZIP.', await text('pdf-error'))
  })
  await test('convert: progress, found again after a reload, result with the failed PDF', async () => {
    await pick(zip)
    await waitFor(`!${id('pdf-convert')}.disabled`, 'ready')
    await shot('ready')
    await click('pdf-convert')
    await waitFor(`!!${id('pdf-progress')} && ${id('pdf-progress')}.innerText.includes('halaman')`, 'progress')
    await shot('progress')
    await go('/ops/pdf-converter', `!!${id('pdf-progress')} || !!${id('pdf-result')}`, 'job after reload')
    await waitFor(`!!${id('pdf-result')}`, 'result', 60000)
    await shot('result')
    const body = await text('pdf-result')
    assert(body.includes('converted-Dokumen.zip') && body.includes('2 dari 3 PDF dikonversi menjadi 13 JPG'), body)
    assert((await text('pdf-failed-files')).includes('rusak.pdf'), 'failed PDF listed')
  })
  await test('download: the saved ZIP holds the JPGs; the page says that the file was deleted', async () => {
    await click('pdf-download')
    const saved = join(downloads, 'converted-Dokumen.zip')
    await waitFor(() => existsSync(saved), 'saved file')
    const files = Object.keys((await JSZip.loadAsync(readFileSync(saved), { checkCRC32: true })).files).filter((n) => !n.endsWith('/'))
    assert(files.length === 16 && files.includes('Arsip/ktp.jpg') && files.includes('Arsip/kontrak_p12.jpg') && files.includes('baca.txt') && files.includes('catatan-konversi.txt'), files.join())
    await waitFor(`!!${id('pdf-downloaded')} && !!${id('pdf-drop')}`, 'download complete message')
    await shot('downloaded')
  })
  await test('without the permission: no menu item, the route goes elsewhere', async () => {
    await login('finance', 'en')
    const { permissions } = await ev(`fetch('/api/auth/me').then((r) => r.json()).then((j) => ({ permissions: j.user?.permissions || j.permissions || [] }))`)
    assert(!permissions.includes('pdf_converter.view'), 'finance must not hold pdf_converter.view for this test')
    await go('/ops/pdf-converter', `location.pathname !== '/ops/pdf-converter' && document.querySelectorAll('a').length > 0`, 'redirect')
    assert(!(await ev(`!!document.querySelector('a[href="/ops/pdf-converter"]')`)), 'no menu item')
  })
  console.log(`\n${passed} passed, ${failed} failed`)
}
main().catch((e) => { console.error(e); failed++ }).finally(async () => {
  try { ws?.close() } catch {}
  chrome.kill(); await sleep(600)
  try { rmSync(work, { recursive: true, force: true }) } catch {}
  process.exit(failed ? 1 : 0)
})
