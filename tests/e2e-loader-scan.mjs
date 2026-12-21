/**
 * Browser E2E: 3PL Loader → Scan resi. Headless Chrome via DevTools Protocol,
 * no dependencies — Node >= 22.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-loader-scan.mjs   # CHROME_PATH / SCREENSHOT_DIR
 *
 * Scans always land on today (read-only date, set by the server), so the test
 * works in two temporary Master Data wilayah ("ZZ E2E …": W with cabang
 * "ZZ Ciamis" + "ZZ Banjar", W2 with "ZZ Kalijati") and a temporary
 * leader hub account; all of it, plus the processed marks of the test resi,
 * is removed before and after. Scanner input is typed as fast as the DevTools
 * protocol allows, each resi followed by Enter. "Processed" is produced the
 * way Loader Kodepos does it (scan.markProcessed on the template rows).
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const XLSX = require('xlsx')
const { query, pool } = require('../server/db')
const scan = require('../server/loader/scan')
const { config } = require('../server/config')
// Recorded voice of cabang "ZZ Ciamis" (the server reads the same folder on every request);
// "ZZ Banjar" has none → chime. A real, tiny WAV (0.2 s, 440 Hz).
const SOUND_FILE = join(config.scanSounds.dir, 'zz-ciamis.wav')
function wav() {
  const rate = 8000, n = 1600, data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9346
const TODAY = scan.jakartaDate()
const W = 'ZZ E2E Scan'
const W2 = 'ZZ E2E Scan Dua'
const KOR = 'zze2eleaderhub'
const VIEW_ONLY = 'zze2escanview' // role with scan_resi.view only
const NO_SCAN = 'zze2enoscan' // role without any Scan Resi 3PL permission
const ROLE_VIEW = 'zz_e2e_scanview'
const ROLE_NONE = 'zz_e2e_noscan'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-scan-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1100', 'about:blank'], { stdio: 'ignore' })

const TEST_RESI = ['004600000001', '004600000002', '004600000003', '004600000009', '004698000002', '004697000001', '004696000001', '004696000002', '004695000052']
const YESTERDAY = (() => { const d = new Date(`${TODAY}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10) })()
const key = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
async function cleanup() {
  rmSync(SOUND_FILE, { force: true })
  const ws = await query('SELECT id FROM master_wilayah WHERE name IN (?, ?)', [W, W2])
  const ids = ws.map((w) => w.id)
  const list = ids.map(() => '?').join(', ')
  if (ids.length) await query(`DELETE FROM loader_scan_batches WHERE wilayah_id IN (${list})`, ids)
  await query('DELETE FROM users WHERE username IN (?, ?, ?)', [KOR, VIEW_ONLY, NO_SCAN]) // scope + roles cascade
  await query('DELETE FROM roles WHERE name IN (?, ?)', [ROLE_VIEW, ROLE_NONE])
  if (ids.length) {
    await query(`DELETE FROM master_wilayah_kota WHERE wilayah_id IN (${list})`, ids)
    await query(`DELETE FROM master_wilayah WHERE id IN (${list})`, ids)
  }
  await query(`DELETE FROM loader_processed_resi WHERE resi IN (${TEST_RESI.map(() => '?').join(', ')})`, TEST_RESI)
}
async function setup() {
  mkdirSync(config.scanSounds.dir, { recursive: true })
  writeFileSync(SOUND_FILE, wav())
  const mk = async (name) => (await query('INSERT INTO master_wilayah (name, name_key) VALUES (?, ?)', [name, key(name)])).insertId
  const kota = (w, k) => query('INSERT INTO master_wilayah_kota (wilayah_id, kota, kota_key) VALUES (?, ?, ?)', [w, k, key(k)])
  const w = await mk(W)
  const w2 = await mk(W2)
  await kota(w, 'ZZ Ciamis')
  await kota(w, 'ZZ Banjar')
  await kota(w2, 'ZZ Kalijati')
  // Leader Hub with the seed password (admin123) and only the leader hub role; no wilayah yet.
  const [admin] = await query("SELECT password_hash FROM users WHERE username = 'superadmin'")
  const uid = (await query("INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, 'ZZ Leader Hub E2E', ?, 1, 'active')", [KOR, `${KOR}@example.invalid`, admin.password_hash])).insertId
  await query("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'leader_hub'", [uid])
  // Permission check users: view only / no Scan permission at all.
  const viewRole = (await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [ROLE_VIEW])).insertId
  await query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE permission_key = 'scan_resi.view'", [viewRole])
  const noneRole = (await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [ROLE_NONE])).insertId
  for (const [u, r] of [[VIEW_ONLY, viewRole], [NO_SCAN, noneRole]]) {
    const id = (await query("INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, ?, ?, 1, 'active')", [u, `${u}@example.invalid`, `ZZ ${u}`, admin.password_hash])).insertId
    await query('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [id, r])
  }
}

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(100) } throw new Error('timeout: ' + label) }
const type = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const choose = (sel, label) => ev(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); const o = [...s.options].find((x) => x.text.trim() === ${JSON.stringify(label)}); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
const optionsOf = (sel) => ev(`[...document.querySelector(${JSON.stringify(sel)}).options].map((o) => o.text.trim())`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `scan-${n}.png`), Buffer.from(data, 'base64')) }
const text = () => ev('document.body.innerText')
const count = (id) => ev(`Number(document.querySelector('[data-testid="${id}"]')?.innerText.replace(/\\D/g, '') || -1)`)
const exists = (id) => ev(`!!document.querySelector('[data-testid="${id}"]')`)
async function scanner(resi) {
  await ev(`document.querySelector('[data-testid="scan-input"]').focus()`)
  await send('Input.insertText', { text: resi })
  for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
}
async function login(username, landed = `location.pathname.startsWith('/ops/')`) {
  await send('Network.clearBrowserCookies')
  await send('Page.navigate', { url: BASE + '/login' })
  await waitFor(`!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'id'); localStorage.removeItem('oneops.loaderScan.selection')`)
  await send('Page.navigate', { url: BASE + '/login?lang=id' })
  await sleep(500)
  await waitFor(`document.readyState === 'complete' && document.querySelector('#username') instanceof HTMLInputElement`, 'login page (id)')
  await type('#username', username); await type('#password', 'admin123')
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(landed, 'login ' + username)
}

const SOUND_STUB = `(() => {
  window.__sounds = []
  const rec = (x) => window.__sounds.push(x)
  // Headless Chrome has no speakers: Web Audio, <audio> and speech are recorded instead.
  class Aud { constructor(src) { this.src = src; this.currentTime = 0 } play() { rec('element:' + this.src); return Promise.resolve() } pause() {} load() {} }
  Object.defineProperty(window, 'Audio', { value: Aud, configurable: true, writable: true })
  class Utt { constructor(t) { this.text = t; this.lang = '' } }
  Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: Utt, configurable: true, writable: true })
  const voices = [{ lang: 'id-ID', name: 'Robot Lokal', localService: true }, { lang: 'id-ID', name: 'Google Bahasa Indonesia', localService: false }]
  Object.defineProperty(window, 'speechSynthesis', { value: { speak: (u) => rec('speak:' + u.text + ':' + u.lang + ':' + (u.voice ? u.voice.name : '')), cancel: () => {}, getVoices: () => voices, speaking: false, pending: false }, configurable: true })
  const node = (x) => Object.assign({ connect(n) { return n }, disconnect() {} }, x)
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {} })
  class Ctx {
    constructor() { this.currentTime = 0; this.state = 'running'; this.destination = {} }
    createOscillator() { let o; const p = { setValueAtTime: (v) => { if (o.f === undefined) o.f = v }, linearRampToValueAtTime() {} }; o = node({ type: '', frequency: p, start() { rec('tone:' + o.type + ':' + o.f) }, stop() {} }); return o }
    createGain() { return node({ gain: param() }) }
    decodeAudioData(data) { const bytes = data.byteLength; return Promise.resolve({ bytes, numberOfChannels: 1, length: 4, getChannelData: () => new Float32Array([0.1, -0.1, 0.1, -0.1]) }) }
    createBufferSource() { const s = node({ buffer: null, start() { rec('recording:' + s.buffer.bytes) }, stop() {} }); return s }
    createBiquadFilter() { return node({ type: '', frequency: param(), gain: param(), Q: param() }) }
    createDynamicsCompressor() { return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }) }
    resume() { return Promise.resolve() }
  }
  Object.defineProperty(window, 'AudioContext', { value: Ctx, configurable: true, writable: true })
})()`
const sounds = () => ev('window.__sounds.slice()')

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function main() {
  await cleanup()
  await setup()
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable'); await send('Network.enable')
  // Headless Chrome has no speakers: record what the page asks to say / play.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: SOUND_STUB })
  const dl = join(work, 'downloads')
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl })
  console.log(`3PL Loader scan resi browser E2E against ${BASE}\n`)

  await login('superadmin')

  await test('menu → Scan resi 3PL: scan card HIDDEN until wilayah AND cabang; date read-only = today; big wilayah picker', async () => {
    await ev(`[...document.querySelectorAll('aside a')].find((a) => a.innerText.trim() === 'Scan resi 3PL').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-wilayah"] option:nth-child(2)')`, 'scan page with options')
    assert(!(await exists('scan-card')) && !(await exists('scan-input')) && !(await exists('scan-recap')), 'scan card hidden')
    assert((await ev(`document.querySelector('[data-testid="scan-choose-hint"]').innerText`)).includes('Pilih wilayah dulu, lalu cabang'), 'wilayah message')
    assert(await ev(`document.querySelector('[data-testid="scan-cabang"]').disabled`), 'cabang disabled before wilayah')
    const date = await ev(`(() => { const d = document.querySelector('[data-testid="scan-date"]'); return { ro: d.readOnly, type: d.type, iso: d.dataset.date, value: d.value } })()`)
    assert(date.ro && date.type === 'text' && date.iso === TODAY, JSON.stringify(date))
    // Typing into it does nothing.
    await ev(`document.querySelector('[data-testid="scan-date"]').focus()`)
    await send('Input.insertText', { text: '2000-01-01' })
    assert((await ev(`document.querySelector('[data-testid="scan-date"]').value`)) === date.value, 'date unchanged')
    const big = await ev(`(() => { const s = getComputedStyle(document.querySelector('[data-testid="scan-wilayah"]')); return [parseFloat(s.fontSize), Number(s.fontWeight)] })()`)
    assert(big[0] >= 20 && big[1] >= 700, `wilayah font ${big}`)
    await shot('locked')
  })

  await test('cascade: W shows only its cabang; choosing cabang shows the card; switching wilayah hides it again', async () => {
    await choose('[data-testid="scan-wilayah"]', W)
    await waitFor(`!document.querySelector('[data-testid="scan-cabang"]').disabled`, 'cabang enabled')
    const cabang = await optionsOf('[data-testid="scan-cabang"]')
    assert(cabang.includes('ZZ Ciamis') && cabang.includes('ZZ Banjar') && !cabang.includes('ZZ Kalijati'), `cabang: ${cabang}`)
    assert((await text()).includes('Sekarang pilih cabang'), 'cabang message')
    assert(!(await exists('scan-card')), 'still hidden')
    await choose('[data-testid="scan-cabang"]', 'ZZ Ciamis')
    await waitFor(`!!document.querySelector('[data-testid="scan-card"]') && !document.querySelector('[data-testid="scan-input"]').disabled`, 'card shown')
    await choose('[data-testid="scan-wilayah"]', W2)
    // W2 has one cabang: it is picked for you, so the card stays — but for W2's cabang.
    await waitFor(`(document.querySelector('[data-testid="scan-target"]')?.innerText || '').includes('ZZ Kalijati')`, 'single cabang of W2 auto-picked')
    await choose('[data-testid="scan-wilayah"]', W)
    await waitFor(`!document.querySelector('[data-testid="scan-card"]')`, 'hidden again (W has two cabang)')
    await choose('[data-testid="scan-cabang"]', 'ZZ Ciamis')
    await waitFor(`!!document.querySelector('[data-testid="scan-no-batch"]') && !document.querySelector('[data-testid="scan-input"]').disabled`, 'unlocked, empty day')
    const target = await ev(`document.querySelector('[data-testid="scan-target"]').innerText.replace(/\\s+/g, ' ')`)
    assert(target.includes(W) && target.includes('ZZ Ciamis'), target)
  })

  await test('scanner: 4 fast scans (one double) — each saved as BELUM diproses, direct feedback', async () => {
    for (const r of ['004600000001', '004600000002', '004600000001', '004600000003']) await scanner(r)
    await waitFor(`[...document.querySelectorAll('[data-testid="scan-feedback-item"]')].filter((li) => li.dataset.state !== 'pending').length === 4`, 'four answers')
    const states = await ev(`[...document.querySelectorAll('[data-testid="scan-feedback-item"]')].map((li) => li.dataset.state + ' ' + li.innerText.replace(/\\s+/g, ' ')).reverse()`)
    assert(states[0].startsWith('ok 004600000001') && states[0].includes('belum diproses'), states[0])
    assert(states[2].startsWith('duplicate 004600000001') && states[2].includes('Sudah di-scan'), states[2])
    assert(states[3].startsWith('ok 004600000003') && states[3].includes('belum diproses'), states[3])
    assert(await ev(`document.activeElement === document.querySelector('[data-testid="scan-input"]') && document.activeElement.value === ''`), 'input cleared, keeps focus')
    await waitFor(`document.querySelector('[data-testid="count-unprocessed"]')?.innerText.trim() === '3'`, 'unprocessed 3')
    assert((await count('count-total')) === 3 && (await count('count-processed')) === 0, 'total 3, processed 0')
    const [n] = await query(`SELECT COUNT(*) AS n, MIN(DATE_FORMAT(b.op_date, '%Y-%m-%d')) AS d FROM loader_scan_items i JOIN loader_scan_batches b ON b.id = i.batch_id WHERE b.wilayah_name = ?`, [W])
    assert(Number(n.n) === 3 && n.d === TODAY, `in DB: ${n.n} on ${n.d}`)
    // Every success said "ZZ Ciamis" with its real recording (fetched from the server, levelled, played).
    const said = await sounds()
    assert(said.length >= 1 && said.every((x) => x === `recording:${wav().length}`), `success plays the ZZ Ciamis recording: ${said}`)
    assert((await ev(`document.querySelector('[data-testid="scan-sound-source"]').dataset.source`)) === 'file', 'page says: recording')
    const url = await ev(`performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/api/loader-scan/sounds/zz-ciamis.wav')) || ''`)
    assert(url, 'recording fetched from /api/loader-scan/sounds/zz-ciamis.wav')
    const served = await ev(`fetch(${JSON.stringify(url)}).then(async (r) => r.status + ' ' + r.headers.get('content-type') + ' ' + (await r.arrayBuffer()).byteLength)`)
    assert(served === `200 audio/wav ${wav().length}`, `served: ${served}`)
    await shot('scanned')
  })

  await test('12 digits only: short / letters are rejected in the browser with "tet tot" (nothing sent); mute silences it', async () => {
    await ev('window.__sounds.length = 0')
    const before = await query(`SELECT COUNT(*) AS n FROM loader_scan_items i JOIN loader_scan_batches b ON b.id = i.batch_id WHERE b.wilayah_name = ?`, [W])
    await scanner('12345')
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.dataset.state || '') === 'invalid'`, 'rejected')
    let fb = await ev(`document.querySelector('[data-testid="scan-feedback-item"]').innerText`)
    assert(fb.includes('12345') && fb.includes('tepat 12 digit (terbaca 5 digit)'), fb)
    assert((await sounds()).join() === 'tone:square:988,tone:square:440', `tet tot: ${await sounds()}`)
    await ev('window.__sounds.length = 0')
    await scanner('00460000000A')
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.innerText || '').includes('angka saja')`, 'not a number')
    assert((await sounds()).join() === 'tone:square:988,tone:square:440', 'tet tot again')
    await sleep(500)
    const after = await query(`SELECT COUNT(*) AS n FROM loader_scan_items i JOIN loader_scan_batches b ON b.id = i.batch_id WHERE b.wilayah_name = ?`, [W])
    assert(Number(after[0].n) === Number(before[0].n) && (await count('count-total')) === 3, 'nothing stored')
    // Example buttons: tet-tot / the cabang recording, without scanning anything.
    await ev('window.__sounds.length = 0')
    await ev(`document.querySelector('[data-testid="scan-sound-try-fail"]').click()`)
    assert((await sounds()).join() === 'tone:square:988,tone:square:440', `example tet tot: ${await sounds()}`)
    await ev('window.__sounds.length = 0')
    await ev(`document.querySelector('[data-testid="scan-sound-try-ok"]').click()`)
    await waitFor(`window.__sounds.length >= 1`, 'example success')
    assert((await sounds()).join() === `recording:${wav().length}`, `example success = ZZ Ciamis recording: ${await sounds()}`)
    assert((await count('count-total')) === 3, 'examples store nothing')
    // Mute: no sound at all; unmute again.
    await ev(`document.querySelector('[data-testid="scan-sound-toggle"]').click()`)
    await waitFor(`document.querySelector('[data-testid="scan-sound-toggle"]').getAttribute('aria-pressed') === 'true' && localStorage.getItem('oneops.loaderScan.muted') === '1'`, 'muted')
    await ev('window.__sounds.length = 0')
    await scanner('99')
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.innerText || '').includes('terbaca 2 digit')`, 'rejected while muted')
    assert((await sounds()).length === 0, 'muted = silent')
    assert(!(await exists('scan-sound-try-fail')), 'no example buttons while muted')
    await ev(`document.querySelector('[data-testid="scan-sound-toggle"]').click()`)
    await waitFor(`localStorage.getItem('oneops.loaderScan.muted') === '0'`, 'unmuted')
  })

  await test('Loader Kodepos processes a template with 2 of them → page shows Sudah diproses after returning', async () => {
    const rows = scan.templateRows({
      headers: ['Resi', 'Partner', 'No HP Penerima', 'Kota_Tujuan'],
      rows: [['004600000001', 'SICEPAT', '081200000001', 'Kab. Ciamis'], ['004600000002', 'SICEPAT', '081200000002', 'Kab. Ciamis'], ['004600000009', 'SICEPAT', '081200000009', 'Kota Banjar']],
    })
    const r = await scan.markProcessed(rows, { mode: 'file', job: 'e2e', templateName: 'TEMPLATE 3PL.xlsx', wilayah: W, kota: 'ZZ Ciamis' })
    assert(r.marked === 3, JSON.stringify(r))
    await ev(`window.dispatchEvent(new Event('focus'))`)
    await waitFor(`document.querySelector('[data-testid="count-processed"]')?.innerText.trim() === '2'`, 'processed 2')
    assert((await count('count-unprocessed')) === 1, 'unprocessed 1')
    const row = await ev(`document.querySelector('[data-testid="scan-row"][data-resi="004600000001"]').dataset.state`)
    assert(row === 'processed', `row state ${row}`)
  })

  await test('resi processed before it was scanned → feedback says already processed; paste with an invalid line', async () => {
    await scanner('004600000009')
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.innerText || '').includes('sudah diproses di Loader Kodepos')`, 'processed feedback')
    await ev(`document.querySelector('[data-testid="paste-toggle"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="paste-input"]')`, 'paste box')
    await ev(`(() => { const el = document.querySelector('[data-testid="paste-input"]'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '004698000002\\nxx'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await ev(`document.querySelector('[data-testid="paste-submit"]').click()`)
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.dataset.state || '') === 'invalid'`, 'invalid answer for "xx"')
    await waitFor(`document.querySelector('[data-testid="count-total"]')?.innerText.trim() === '5'`, 'total 5')
    assert((await count('count-processed')) === 3 && (await count('count-unprocessed')) === 2, 'processed 3, unprocessed 2')
  })

  await test('filter Belum Diproses; finish → banner + scan locked', async () => {
    await ev(`document.querySelector('[data-filter="unprocessed"]').click()`)
    await waitFor(`[...document.querySelectorAll('[data-testid="scan-row"]')].map((r) => r.dataset.resi).join() === '004600000003,004698000002'`, 'unprocessed list')
    await ev(`document.querySelector('[data-filter="processed"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="scan-row"]').length === 3`, 'processed list')
    assert((await text()).includes('TEMPLATE 3PL.xlsx'), 'processed template shown')
    await ev(`document.querySelector('[data-testid="scan-close"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-close-yes"]')`, 'confirm')
    await ev(`document.querySelector('[data-testid="scan-close-yes"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-closed-banner"]')`, 'banner')
    const banner = await ev(`document.querySelector('[data-testid="scan-closed-banner"]').innerText`)
    assert(banner.includes('Operasional selesai') && banner.includes('3 sudah diproses, 2 BELUM diproses'), banner)
    assert(await ev(`document.querySelector('[data-filter="unprocessed"]').getAttribute('aria-pressed') === 'true'`), 'switched to Belum Diproses')
    assert(await ev(`document.querySelector('[data-testid="scan-input"]').disabled`), 'scan locked')
    await shot('finished')
  })

  const download = async (name) => {
    let file = ''
    for (let i = 0; i < 100 && !file; i++) { file = existsSync(dl) ? readdirSync(dl).find((n) => n === name) || '' : ''; if (!file) await sleep(100) }
    assert(file, `missing download ${name}: ${existsSync(dl) ? readdirSync(dl) : '-'}`)
    const wb = XLSX.read(readFileSync(join(dl, file)))
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1, defval: '' })
    assert(wb.SheetNames.join() === 'Sheet1' && aoa[0].length === 41 && aoa[0][0] === 'Resi' && aoa[0][40] === 'Max X Days (EDD)', 'header')
    return aoa
  }

  await test('export Excel: Belum Diproses (2 resi) and Sudah Diproses (data from the Loader template, no phone)', async () => {
    await ev(`document.querySelector('[data-testid="scan-export"]').click()`)
    const open = await download(`3PL ${W} ZZ Ciamis ${TODAY} - belum diproses.xlsx`)
    assert(open.length === 3 && open[1][0] === '004600000003' && open[2][0] === '004698000002', JSON.stringify(open.map((r) => r[0])))
    await ev(`document.querySelector('[data-filter="processed"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="scan-row"]').length === 3`, 'processed list')
    await ev(`document.querySelector('[data-testid="scan-export"]').click()`)
    const done = await download(`3PL ${W} ZZ Ciamis ${TODAY} - sudah diproses.xlsx`)
    const h = done[0]
    const r1 = done.find((r) => r[0] === '004600000001')
    assert(done.length === 4 && r1 && r1[h.indexOf('Kota_Tujuan')] === 'Kab. Ciamis' && r1[h.indexOf('Partner')] === 'SICEPAT' && r1[h.indexOf('No HP Penerima')] === '', JSON.stringify(r1))
  })

  await test('reopen unlocks scanning', async () => {
    await ev(`document.querySelector('[data-testid="scan-reopen"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="scan-input"]').disabled && !document.querySelector('[data-testid="scan-closed-banner"]')`, 'open again')
  })

  await test('delete processed: trash on every row (admin has both delete keys); one row, then "Hapus yang sudah diproses" — unprocessed stay', async () => {
    await ev(`document.querySelector('[data-filter="all"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="scan-row"]').length === 5`, 'all rows')
    const withTrash = await ev(`[...document.querySelectorAll('[data-testid="scan-row"]')].filter((r) => r.querySelector('[data-testid="scan-row-delete"]')).map((r) => r.dataset.resi).sort().join()`)
    assert(withTrash === '004600000001,004600000002,004600000003,004600000009,004698000002', `trash on: ${withTrash}`)
    await ev(`document.querySelector('[data-testid="scan-row"][data-resi="004600000001"] [data-testid="scan-row-delete"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-row-delete-yes"]')`, 'row confirm')
    await ev(`document.querySelector('[data-testid="scan-row-delete-yes"]').click()`)
    await waitFor(`document.querySelector('[data-testid="count-total"]')?.innerText.trim() === '4' && !document.querySelector('[data-testid="scan-row"][data-resi="004600000001"]')`, 'one deleted')
    assert((await count('count-processed')) === 2, 'processed 2')
    assert((await ev(`document.querySelector('[data-testid="scan-delete-processed"]').innerText`)).includes('Hapus yang sudah diproses (2)'), 'bulk label')
    await ev(`document.querySelector('[data-testid="scan-delete-processed"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-delete-confirm"]')`, 'bulk confirm')
    assert((await ev(`document.querySelector('[data-testid="scan-delete-confirm"]').innerText`)).includes('belum diproses tetap ada'), 'confirm text')
    await shot('delete-confirm')
    await ev(`document.querySelector('[data-testid="scan-delete-yes"]').click()`)
    await waitFor(`document.querySelector('[data-testid="count-total"]')?.innerText.trim() === '2'`, 'all processed deleted')
    assert((await count('count-processed')) === 0 && (await count('count-unprocessed')) === 2, 'only unprocessed left')
    assert(!(await exists('scan-delete-processed')), 'bulk button gone (nothing processed)')
    assert((await ev(`document.querySelector('[data-testid="scan-notice"]').innerText`)).includes('dihapus'), 'notice')
    const left = await ev(`[...document.querySelectorAll('[data-testid="scan-row"]')].map((r) => r.dataset.resi).join()`)
    assert(left === '004600000003,004698000002', left)
  })

  await test('delete not processed: one row, then "Hapus yang belum diproses" — the list ends empty', async () => {
    assert((await ev(`document.querySelector('[data-testid="scan-delete-unprocessed"]').innerText`)).includes('Hapus yang belum diproses (2)'), 'bulk label')
    await ev(`document.querySelector('[data-testid="scan-row"][data-resi="004698000002"] [data-testid="scan-row-delete"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-row-delete-yes"]')`, 'row confirm')
    await ev(`document.querySelector('[data-testid="scan-row-delete-yes"]').click()`)
    await waitFor(`document.querySelector('[data-testid="count-total"]')?.innerText.trim() === '1' && !document.querySelector('[data-testid="scan-row"][data-resi="004698000002"]')`, 'one deleted')
    await ev(`document.querySelector('[data-testid="scan-delete-unprocessed"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-delete-confirm"]')`, 'bulk confirm')
    assert((await ev(`document.querySelector('[data-testid="scan-delete-confirm"]').innerText`)).includes('sudah diproses tetap ada'), 'confirm text')
    await ev(`document.querySelector('[data-testid="scan-delete-yes"]').click()`)
    await waitFor(`document.querySelector('[data-testid="count-total"]')?.innerText.trim() === '0'`, 'all not processed deleted')
    assert(!(await exists('scan-delete-unprocessed')), 'bulk button gone')
    assert((await ev(`document.querySelector('[data-testid="scan-notice"]').innerText`)).includes('belum diproses dihapus'), 'notice')
  })

  await test('Riwayat scan: link on the scan page; Kemarin shows a past day of W with summary; status + resi search; Hari ini empty', async () => {
    // A finished operation of yesterday (scans only ever land on today, so it is written directly).
    const [w] = await query('SELECT id FROM master_wilayah WHERE name = ?', [W])
    const [k] = await query("SELECT id FROM master_wilayah_kota WHERE wilayah_id = ? AND kota = 'ZZ Ciamis'", [w.id])
    const bid = (await query("INSERT INTO loader_scan_batches (wilayah_id, kota_id, wilayah_name, kota_name, op_date, status) VALUES (?, ?, ?, 'ZZ Ciamis', ?, 'closed')", [w.id, k.id, W, YESTERDAY])).insertId
    await query('INSERT INTO loader_scan_items (batch_id, resi, scanned_at, scan_count) VALUES (?, ?, ?, 1), (?, ?, ?, 3)', [bid, '004696000001', `${YESTERDAY} 08:00:00`, bid, '004696000002', `${YESTERDAY} 08:30:00`])
    await ev(`document.querySelector('[data-testid="to-scan-history"]').click()`)
    await waitFor(`location.pathname === '/ops/kodepos-loader/scan/history' && !!document.querySelector('[data-testid="history-wilayah"] option:nth-child(2)')`, 'history page')
    assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Riwayat scan resi')`), 'menu entry')
    await choose('[data-testid="history-wilayah"]', W)
    await ev(`document.querySelector('[data-preset="yesterday"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="history-row"]').length === 2`, 'yesterday rows')
    const rows = await ev(`[...document.querySelectorAll('[data-testid="history-row"]')].map((r) => r.dataset.resi + ':' + r.dataset.date).join()`)
    assert(rows === `004696000002:${YESTERDAY},004696000001:${YESTERDAY}`, rows)
    assert((await count('history-count-total')) === 2 && (await count('history-count-unprocessed')) === 2 && (await count('history-count-rescanned')) === 1, 'summary')
    assert((await ev(`document.querySelector('[data-testid="history-from"]').value`)) === YESTERDAY, 'date filter set')
    await ev(`document.querySelector('[data-status="rescanned"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="history-row"]').length === 1 && document.querySelector('[data-testid="history-row"]').dataset.resi === '004696000002'`, 'scanned again only')
    await ev(`document.querySelector('[data-status="all"]').click()`)
    await type('[data-testid="history-search"]', '6000001')
    await waitFor(`document.querySelectorAll('[data-testid="history-row"]').length === 1 && document.querySelector('[data-testid="history-row"]').dataset.resi === '004696000001'`, 'search')
    assert(await exists('history-export'), 'export offered (super admin)')
    await shot('history')
    await type('[data-testid="history-search"]', '')
    await ev(`document.querySelector('[data-preset="today"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-empty"]') && document.querySelector('[data-testid="history-empty"]').innerText.includes('Tidak ada resi')`, 'today empty (all deleted above)')
  })

  await test('Riwayat scan → hapus: trash on a past row (confirm), then tick all + "Hapus terpilih" — the day ends empty', async () => {
    await ev(`document.querySelector('[data-preset="yesterday"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="history-row"]').length === 2`, 'yesterday rows')
    assert((await ev(`document.querySelectorAll('[data-testid="history-row-delete"]').length`)) === 2, 'trash on both rows (super admin)')
    await ev(`document.querySelector('[data-testid="history-row"][data-resi="004696000002"] [data-testid="history-row-delete"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-row-delete-yes"]')`, 'row confirm')
    await ev(`document.querySelector('[data-testid="history-row-delete-yes"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="history-row"]').length === 1 && !document.querySelector('[data-testid="history-row"][data-resi="004696000002"]')`, 'row deleted')
    assert((await ev(`document.querySelector('[data-testid="history-notice"]').innerText`)).includes('1 resi dihapus'), 'notice')
    assert(!(await exists('history-delete-selected')), 'bulk button only after ticking')
    await ev(`document.querySelector('[data-testid="history-select-all"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-delete-selected"]')`, 'bulk button')
    assert((await ev(`document.querySelector('[data-testid="history-delete-selected"]').innerText`)).includes('Hapus terpilih (1)'), 'bulk label')
    await ev(`document.querySelector('[data-testid="history-delete-selected"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-delete-confirm"]')`, 'bulk confirm')
    await shot('history-delete')
    await ev(`document.querySelector('[data-testid="history-delete-yes"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-empty"]') && document.querySelector('[data-testid="history-count-total"]').innerText.trim() === '0'`, 'day empty')
    const [{ n }] = await query("SELECT COUNT(*) AS n FROM loader_scan_items WHERE resi IN ('004696000001', '004696000002')")
    assert(Number(n) === 0, `DB rows left: ${n}`)
  })

  await test('Riwayat scan → "Hapus semua": 52 resi over two days (2 pages, one processed) gone in one action; audited', async () => {
    const [w] = await query('SELECT id FROM master_wilayah WHERE name = ?', [W])
    const [k] = await query("SELECT id FROM master_wilayah_kota WHERE wilayah_id = ? AND kota = 'ZZ Ciamis'", [w.id])
    const D3 = (() => { const d = new Date(`${TODAY}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 3); return d.toISOString().slice(0, 10) })()
    const mk = async (date) => ((await query('SELECT id FROM loader_scan_batches WHERE kota_id = ? AND op_date = ?', [k.id, date]))[0] || {}).id || (await query("INSERT INTO loader_scan_batches (wilayah_id, kota_id, wilayah_name, kota_name, op_date, status) VALUES (?, ?, ?, 'ZZ Ciamis', ?, 'closed')", [w.id, k.id, W, date])).insertId
    const b1 = await mk(YESTERDAY)
    const b3 = await mk(D3)
    const resi = Array.from({ length: 52 }, (_, i) => `0046950000${String(i + 1).padStart(2, '0')}`)
    for (const [i, r] of resi.entries()) {
      const [bid, date] = i < 50 ? [b1, YESTERDAY] : [b3, D3]
      await query('INSERT INTO loader_scan_items (batch_id, resi, scanned_at, scan_count) VALUES (?, ?, ?, 1)', [bid, r, `${date} 09:${String(i % 60).padStart(2, '0')}:00`])
    }
    await scan.markProcessed(scan.templateRows({ headers: ['Resi', 'Partner'], rows: [['004695000052', 'SICEPAT']] }), { mode: 'file', job: 'e2e', templateName: 'TEMPLATE 3PL.xlsx', wilayah: W, kota: 'ZZ Ciamis' })
    await ev(`document.querySelector('[data-preset="last7"]').click()`)
    await waitFor(`document.querySelector('[data-testid="history-count-total"]')?.innerText.trim() === '52'`, 'summary 52')
    assert((await ev(`document.querySelectorAll('[data-testid="history-row"]').length`)) === 50, 'page 1 holds 50')
    assert((await count('history-count-processed')) === 1, 'one processed')
    assert((await ev(`document.querySelector('[data-testid="history-delete-all"]').innerText`)).includes('Hapus semua (52)'), 'label counts every page')
    await ev(`document.querySelector('[data-testid="history-delete-all"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-delete-all-confirm"]')`, 'confirm')
    assert((await ev(`document.querySelector('[data-testid="history-delete-all-confirm"]').innerText`)).includes('SEMUA 52 resi'), 'confirm text')
    assert(!(await exists('history-delete-all')), 'button hidden while confirming')
    await shot('history-delete-all')
    await ev(`document.querySelector('[data-testid="history-delete-all-yes"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="history-empty"]') && document.querySelector('[data-testid="history-count-total"]').innerText.trim() === '0'`, 'all gone')
    assert((await ev(`document.querySelector('[data-testid="history-notice"]').innerText`)).includes('52 resi dihapus'), 'notice')
    assert(!(await exists('history-delete-all')), 'nothing left → no button')
    const [{ n }] = await query("SELECT COUNT(*) AS n FROM loader_scan_items WHERE resi LIKE '004695%'")
    assert(Number(n) === 0, `DB rows left: ${n}`)
    const [a] = await query("SELECT metadata FROM storage_audit_logs WHERE action = 'loader.scan_history_deleted' ORDER BY id DESC LIMIT 1")
    const m = typeof a.metadata === 'string' ? JSON.parse(a.metadata) : a.metadata
    const d = m.details || m
    assert(d.deleted === 52 && d.processed === 1 && d.unprocessed === 51 && d.wilayah === W, JSON.stringify(d))
  })

  await test('Account Management: leader hub shows "Wilayah belum diatur"; admin sets wilayah W (all cabang)', async () => {
    await send('Page.navigate', { url: BASE + '/ops/access-management/accounts' })
    await waitFor(`!!document.querySelector('input.input.pl-9')`, 'accounts page')
    await type('input.input.pl-9', KOR)
    await waitFor(`document.querySelectorAll('[data-testid="account-scan-scope-edit"]').length === 1`, 'leaderHub row')
    assert((await ev(`document.querySelector('[data-testid="account-scan-scope"]').innerText`)).includes('Wilayah belum diatur'), 'missing chip')
    await ev(`document.querySelector('[data-testid="account-scan-scope-edit"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="scan-scope-wilayah"] option:nth-child(2)')`, 'scope dialog')
    await choose('[data-testid="scan-scope-wilayah"]', W)
    await waitFor(`!!document.querySelector('[data-testid="scan-scope-all"]')`, 'cabang choice')
    await ev(`document.querySelector('[data-testid="scan-scope-save"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="scan-scope-dialog"]') && (document.querySelector('[data-testid="account-scan-scope"]')?.innerText || '').includes('Wilayah: ${W}')`, 'chip updated')
    await shot('account-scope')
  })

  await test('leader hub logs in → Scan resi 3PL with wilayah W fixed; only W cabang; card after choosing cabang; scan saved', async () => {
    await login(KOR)
    await waitFor(`location.pathname === '/ops/kodepos-loader/scan'`, 'lands on the scan page')
    await waitFor(`!!document.querySelector('[data-testid="scan-wilayah-locked"]')`, 'locked wilayah')
    assert(!(await exists('scan-wilayah')), 'no wilayah dropdown')
    assert((await ev(`document.querySelector('[data-testid="scan-wilayah-locked"]').innerText`)).includes(W), 'W shown')
    assert(await exists('scan-leader-hub-badge'), 'leaderHub badge')
    assert(!(await exists('to-scan-history')), 'no history link for the leader hub')
    assert(!(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Riwayat scan resi')`)), 'no history menu for the leader hub')
    const cabang = await optionsOf('[data-testid="scan-cabang"]')
    assert(cabang.slice(1).sort().join() === 'ZZ Banjar,ZZ Ciamis', `cabang: ${cabang}`)
    assert(!(await exists('scan-card')), 'card hidden until cabang')
    await choose('[data-testid="scan-cabang"]', 'ZZ Banjar')
    await waitFor(`!!document.querySelector('[data-testid="scan-card"]') && !document.querySelector('[data-testid="scan-input"]').disabled`, 'card shown')
    assert((await ev(`document.querySelector('[data-testid="scan-sound-source"]').dataset.source`)) === 'speech', 'ZZ Banjar has no recording')
    await ev('window.__sounds.length = 0')
    await scanner('004697000001')
    await waitFor(`(document.querySelector('[data-testid="scan-feedback-item"]')?.dataset.state || '') === 'ok'`, 'saved')
    await waitFor(`window.__sounds.length >= 1`, 'success sound')
    assert((await sounds()).join() === 'speak:ZZ Banjar:id-ID:Google Bahasa Indonesia', `no recording → the name is still said, by the natural voice: ${await sounds()}`)
    const [row] = await query(`SELECT b.wilayah_name, b.kota_name FROM loader_scan_items i JOIN loader_scan_batches b ON b.id = i.batch_id WHERE i.resi = '004697000001'`)
    assert(row && row.wilayah_name === W && row.kota_name === 'ZZ Banjar', JSON.stringify(row))
    await shot('leader_hub')
  })

  await test('no Scan permission: no menu entry, direct URL refused (no-access), no link on Loader Kodepos', async () => {
    await login(NO_SCAN, `location.pathname === '/no-access'`)
    await send('Page.navigate', { url: BASE + '/ops/kodepos-loader/scan' })
    await sleep(800)
    await waitFor(`document.readyState === 'complete' && location.pathname !== '/ops/kodepos-loader/scan'`, 'redirected away')
    assert(!(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Scan resi 3PL')`)), 'menu hidden')
    assert(!(await exists('scan-context')), 'page not rendered')
  })

  await test('scan_resi.view only: menu + recap visible, but scanning, finish, export and delete are not offered', async () => {
    await login(VIEW_ONLY)
    await waitFor(`location.pathname === '/ops/kodepos-loader/scan'`, 'lands on the scan page')
    assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Scan resi 3PL')`), 'menu shown')
    await waitFor(`!!document.querySelector('[data-testid="scan-wilayah"] option:nth-child(2)')`, 'options')
    await choose('[data-testid="scan-wilayah"]', W)
    await choose('[data-testid="scan-cabang"]', 'ZZ Ciamis')
    await waitFor(`!!document.querySelector('[data-testid="scan-counts"]')`, 'recap of the day')
    assert(await ev(`document.querySelector('[data-testid="scan-input"]').disabled`), 'scan input disabled')
    assert((await ev(`document.querySelector('[data-testid="scan-blocked"]').innerText`)).includes('Scan resi'), 'permission message')
    for (const id of ['scan-export', 'scan-close', 'scan-reopen', 'scan-delete-processed', 'scan-delete-unprocessed', 'scan-row-delete', 'to-scan-history']) assert(!(await exists(id)), `${id} hidden`)
    assert(!(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Riwayat scan resi')`)), 'no history menu without scan_resi.history')
    await send('Page.navigate', { url: BASE + '/ops/kodepos-loader/scan/history' })
    await sleep(800)
    await waitFor(`document.readyState === 'complete' && location.pathname !== '/ops/kodepos-loader/scan/history'`, 'history URL refused')
    await shot('view-only')
  })

  await test('Access Management: module "Scan Resi 3PL" with its 7 permissions; super admin grants "Scan resi" → that role can scan', async () => {
    await login('superadmin')
    await send('Page.navigate', { url: BASE + '/ops/access-management/roles' })
    await waitFor(`!!document.querySelector('[data-role="${ROLE_VIEW}"]')`, 'role list')
    await ev(`document.querySelector('[data-role="${ROLE_VIEW}"]').click()`)
    await waitFor(`!!document.querySelector('[data-module="scan_resi"]')`, 'module group')
    const title = await ev(`document.querySelector('[data-module="scan_resi"] button').innerText.trim()`)
    assert(title === 'Scan Resi 3PL', `module title: ${title}`)
    if (!(await ev(`!!document.querySelector('[data-perm="scan_resi.view"]')`))) await ev(`document.querySelector('[data-module="scan_resi"] button').click()`)
    await waitFor(`document.querySelectorAll('[data-module="scan_resi"] [data-perm]').length === 7`, 'seven permissions')
    const state = await ev(`[...document.querySelectorAll('[data-module="scan_resi"] [data-perm]')].map((c) => c.dataset.perm + ':' + c.checked).join()`)
    assert(state === 'scan_resi.view:true,scan_resi.scan:false,scan_resi.export:false,scan_resi.delete:false,scan_resi.delete_unprocessed:false,scan_resi.history:false,scan_resi.history_delete_all:false', state)
    assert((await ev(`document.querySelector('[data-module="scan_resi"]').innerText`)).includes('Hapus resi yang sudah diproses'), 'labels in Indonesian')
    assert(!(await ev(`[...document.querySelectorAll('[data-perm]')].some((c) => c.dataset.perm.startsWith('loader.scan'))`)), 'no old keys under 3PL Loader')
    await ev(`document.querySelector('[data-perm="scan_resi.scan"]').click()`)
    await ev(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Simpan hak akses').click()`)
    await waitFor(`!document.querySelector('[data-perm="scan_resi.scan"]') || document.querySelector('[data-perm="scan_resi.scan"]').checked`, 'saved')
    let granted = []
    for (let i = 0; i < 50; i++) {
      granted = (await query('SELECT p.permission_key AS k FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id WHERE r.name = ? ORDER BY p.permission_key', [ROLE_VIEW])).map((r) => r.k)
      if (granted.length === 2) break
      await sleep(100)
    }
    assert(granted.join() === 'scan_resi.scan,scan_resi.view', `DB: ${granted}`)
    await shot('access-management')
    await login(VIEW_ONLY)
    await waitFor(`location.pathname === '/ops/kodepos-loader/scan'`, 'scan page')
    await waitFor(`!!document.querySelector('[data-testid="scan-wilayah"] option:nth-child(2)')`, 'options')
    await choose('[data-testid="scan-wilayah"]', W)
    await choose('[data-testid="scan-cabang"]', 'ZZ Ciamis')
    await waitFor(`!!document.querySelector('[data-testid="scan-input"]') && !document.querySelector('[data-testid="scan-input"]').disabled`, 'scan input enabled now')
    assert(!(await exists('scan-export')) && !(await exists('scan-delete-processed')), 'export / delete still hidden')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
}

main().catch((e) => { console.error(e); failed++ }).finally(async () => {
  try { await ev(`localStorage.setItem('oneops.locale', 'en'); localStorage.removeItem('oneops.loaderScan.selection')`) } catch {}
  try { await cleanup() } catch (e) { console.error('cleanup:', e.message) }
  try { ws?.close() } catch {}
  chrome.kill(); await sleep(600)
  try { rmSync(work, { recursive: true, force: true }) } catch {}
  await pool.end().catch(() => {})
  process.exit(failed ? 1 : 0)
})
