/**
 * Browser E2E: Ops SLA Check.
 *   import LPB data → list for Garut → paste resi: checked at once (no extra
 *   step), statuses, Tasikmalaya resi = mismatch; one resi + Enter → its own
 *   result; fast typing loses nothing; mute; phone width.
 *   The result is SPOKEN in Indonesian, also with the English UI: the recording of
 *   each phrase really plays to its end. When a recording cannot play, the
 *   Indonesian voice of the browser takes over (its voice list arrives late, as
 *   in Chrome), then any other voice; a browser blocking sound gets a button.
 * Test resi start with 99000; everything is removed at the end.
 * Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-ops.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { query, pool } = require('../server/db')
const R = require('../server/ops/rules')
const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9357
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-ops-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

const TODAY = R.todayWib()
const us = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${m}/${d}/${y}` }
const line = (resi, sla, code = 'GRT', kota = 'Kab. Garut') => [resi, code, kota, 'Leles', 'ANT', '', sla, us(R.addDays(TODAY, -sla)), 'Garut Sortation'].join(',')
const FILE = join(work, 'zztest e2e lpb.csv')
writeFileSync(FILE, ['No Resi,Perwakilan,Tujuan Kota,Tujuan Kecamatan,Last Status,Final Status Public,Over SLA (External),Tgl. Over SLA (External),Gerai Terakhir',
  line('9900000101', 0), line('9900000102', 2), line('9900000103', -2), line('9900000104', 1, 'TSI', 'Kota Tasikmalaya'), line('9900000105', -1)].join('\r\n'))

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e, userGesture = false) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const $ = (id) => `document.querySelector('[data-testid="${id}"]')`
const text = (id) => ev(`(${$(id)} || {}).innerText || ''`)
const click = (id) => ev(`${$(id)}.click()`, true)
const setValue = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); const p = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p, 'value').set.call(el, ${JSON.stringify(String(v))}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); writeFileSync(join(process.env.SCREENSHOT_DIR, `ops-${n}.png`), Buffer.from(data, 'base64')) }
const said = () => ev('window.__said.join("; ")')
const resetSaid = () => ev('window.__said.length = 0')
const MISMATCH = 'mismatch'
const MUST = 'must_deliver'
const PENDING = 'can_pending'
// __said: recordings that played to the end (by status), or "words|voice language" when spoken by the browser
// sessionStorage.voiceMode: '' (recordings) | 'nofile' | 'nofile-english' | 'blocked'
const FAKE_SPEECH = `(() => {
  window.__said = []
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () {
    if (mode() === 'blocked') return Promise.reject(new DOMException('', 'NotAllowedError'))
    if (mode().startsWith('nofile')) return Promise.reject(new DOMException('', 'NotSupportedError'))
    this.addEventListener('ended', () => window.__said.push(decodeURI(this.src).split('/').pop().split('-')[0]))
    return play.call(this)
  }
  const mode = () => sessionStorage.getItem('voiceMode') || ''
  let voices = []
  setTimeout(() => { voices = [{ name: 'Microsoft Zira', lang: 'en-US', default: true }, ...(mode() === 'nofile-english' ? [] : [{ name: 'Google Bahasa Indonesia', lang: 'id-ID' }])] }, 400)
  window.SpeechSynthesisUtterance = function (text) { this.text = text }
  Object.defineProperty(window, 'speechSynthesis', { value: {
    getVoices: () => voices, cancel: () => {},
    speak: (u) => setTimeout(() => {
      if (mode() === 'blocked') return u.onerror({ error: 'not-allowed' })
      window.__said.push(u.text + '|' + u.voice.lang); u.onstart(); setTimeout(() => u.onend(), 60)
    }, 5),
  } })
})()`

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

let ownList = 0 // only the list made by this test is deleted
async function cleanup() {
  if (ownList) await query('DELETE FROM ops_sessions WHERE id = ?', [ownList])
  await query("DELETE FROM ops_resi WHERE resi_key LIKE '99000%'")
  await query("DELETE FROM ops_imports WHERE file_name LIKE 'zztest%'")
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.method === 'Runtime.exceptionThrown') console.log('        [page error]', d.params.exceptionDetails?.exception?.description?.slice(0, 200)); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('DOM.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_SPEECH })
  console.log(`Ops SLA Check browser E2E against ${BASE}\n`)

  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'id')`)
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await setValue('#username', 'superadmin'); await setValue('#password', 'admin123')
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, 'login')

  try {
    await test('sidebar entry; import LPB data', async () => {
      await go('/ops/ops-check', `!!${$('ops-import')}`, 'ops page')
      assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Cek SLA Ops')`), 'sidebar')
      const { result } = await send('Runtime.evaluate', { expression: $('ops-file') })
      await send('DOM.setFileInputFiles', { objectId: result.objectId, files: [FILE] })
      await waitFor(`(${$('ops-message')} || {}).innerText?.startsWith('5 resi disimpan')`, 'imported')
      await waitFor(`(${$('ops-last-import')} || {}).innerText?.includes('zztest e2e lpb.csv: 5 resi')`, 'last import line')
    })
    await test('list for Garut: pasted resi are checked at once; each result shown and spoken in Indonesian, wrong place first', async () => {
      const garut = await ev(`[...${$('ops-wilayah')}.options].find((o) => o.text.startsWith('Garut')).value`)
      await setValue('[data-testid="ops-wilayah"]', garut)
      await click('ops-create')
      await waitFor(`!!${$('ops-resi')}`, 'list open')
      ownList = Number(await ev(`${$('ops-session')}.value`))
      await resetSaid()
      await setValue('[data-testid="ops-resi"]', '9900000101\n9900000102\n9900000103\n9900000104\n4.68E+11')
      await click('ops-add')
      await waitFor(`!!${$('ops-alert-mismatch')} && !!${$('ops-count-mismatch')}`, 'checked without another click')
      assert((await text('ops-invalid')).includes('4.68E+11'), 'damaged resi reported')
      assert(!(await ev(`!!${$('ops-count-waiting')}`)), 'nothing left unchecked')
      const row = async (r) => (await text(`ops-row-${r}`)).replace(/\s+/g, ' ')
      assert((await row('9900000101')).includes('Wajib delivered 0'), await row('9900000101'))
      assert((await row('9900000102')).includes('Wajib delivered +2'), await row('9900000102'))
      assert((await row('9900000103')).includes('Bisa dipending -2'), await row('9900000103'))
      assert((await row('9900000104')).includes('Tempat tidak cocok Resi untuk Tasikmalaya, Anda di Garut'), await row('9900000104'))
      assert((await text('ops-alert-must_deliver')).includes('Wajib delivered · 2'), 'banner')
      await waitFor(`window.__said.length === 3`, 'three phrases')
      assert((await said()) === [MISMATCH, MUST, PENDING].join('; '), `said: ${await said()}`)
      await shot('bulk')
    })
    const enter = async (resi) => {
      await setValue('[data-testid="ops-resi"]', resi)
      await ev(`${$('ops-resi')}.focus()`)
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    }
    await test('one resi + Enter: checked at once, only its own result is shown and spoken; ready for the next', async () => {
      await resetSaid()
      await enter('9900000105')
      await waitFor(`(${$('ops-alert-can_pending')} || {}).innerText?.includes('9900000105')`, 'single result')
      assert((await text('ops-alert-can_pending')).includes('Nilai SLA -1') && !(await ev(`!!${$('ops-alert-mismatch')}`)), 'only this resi')
      await waitFor(`window.__said.length === 1`, 'spoken')
      assert((await said()) === PENDING, `said: ${await said()}`)
      assert(await ev(`document.activeElement === ${$('ops-resi')} && ${$('ops-resi')}.value === ''`), 'ready for the next resi')
      await resetSaid()
      await enter('9900000104') // already on the list: checked again all the same
      await waitFor(`(${$('ops-alert-mismatch')} || {}).innerText?.includes('9900000104')`, 'mismatch')
      await waitFor(`window.__said.length === 1`, 'spoken')
      assert((await said()) === MISMATCH, `said: ${await said()}`)
    })
    await test('fast typing: resi entered while the previous one is still being checked are not lost', async () => {
      for (const r of ['9900000201', '9900000202', '9900000203']) await enter(r)
      await waitFor(`!!${$('ops-row-9900000201')} && !!${$('ops-row-9900000202')} && !!${$('ops-row-9900000203')}`, 'all three on the list')
      await waitFor(`(${$('ops-alert-not_found')} || {}).innerText?.includes('Resi tidak ada di data')`, 'not in the data')
      assert(!(await ev(`!!${$('ops-count-waiting')}`)), 'all checked')
    })
    await test('after a reload the list is open again; English UI still speaks Indonesian; mute is silent and remembered', async () => {
      await ev(`localStorage.setItem('oneops.locale', 'en')`)
      await go('/ops/ops-check', `!!${$('ops-table')}`, 'last list opened again')
      await enter('9900000101')
      await waitFor(`window.__said.length === 1`, 'spoken')
      assert((await said()) === MUST, `said: ${await said()}`)
      await ev(`localStorage.setItem('oneops.locale', 'id')`)
      await go('/ops/ops-check', `!!${$('ops-table')}`, 'reload')
      await click('ops-mute')
      await resetSaid()
      await enter('9900000104')
      await waitFor(`(${$('ops-alert-mismatch')} || {}).innerText?.includes('9900000104')`, 'visual alert')
      await sleep(500)
      assert((await said()) === '', `muted: ${await said()}`)
      await go('/ops/ops-check', `!!${$('ops-table')}`, 'reload')
      assert((await text('ops-mute')).includes('Suara mati'), 'still muted')
      await click('ops-mute')
    })
    await test('fallbacks: no recording → Indonesian browser voice, else another voice; blocked browser → a button', async () => {
      for (const [mode, words] of [['nofile', 'Wajib delivered|id-ID'], ['nofile-english', 'Wajib delivered|en-US']]) {
        await ev(`sessionStorage.setItem('voiceMode', '${mode}')`)
        await go('/ops/ops-check', `!!${$('ops-table')}`, 'reload')
        await enter('9900000101')
        await waitFor(`window.__said.length === 1`, mode)
        assert((await said()) === words, `said: ${await said()}`)
      }
      await ev(`sessionStorage.setItem('voiceMode', 'blocked')`)
      await go('/ops/ops-check', `!!${$('ops-table')}`, 'reload')
      await enter('9900000101')
      await waitFor(`!!${$('ops-sound-blocked')} && !!${$('ops-alert-must_deliver')}`, 'blocked notice, result still shown')
      await ev(`sessionStorage.setItem('voiceMode', '')`)
      await ev(`${$('ops-sound-blocked')}.querySelector('button').click()`, true)
      await waitFor(`!${$('ops-sound-blocked')} && window.__said.length === 1`, 'speaks after the click')
    })
    await test('delete LPB data: confirmation can be cancelled; confirmed = data gone, list results stay', async () => {
      await go('/ops/ops-check', `!!${$('ops-table')} && !!${$('ops-delete-data')}`, 'delete button')
      await click('ops-delete-data')
      await waitFor(`!!${$('ops-delete-panel')}`, 'confirmation')
      await shot('delete')
      await click('ops-delete-cancel')
      await waitFor(`!${$('ops-delete-panel')}`, 'cancelled')
      // Confirmed only when the database holds nothing but this test's data.
      const [{ n }] = await query("SELECT COUNT(*) AS n FROM ops_resi WHERE resi_key NOT LIKE '99000%'")
      if (Number(n) > 0) return console.log('        (confirm step skipped: this database holds other imported data)')
      await click('ops-delete-data')
      await waitFor(`!!${$('ops-delete-confirm')}`, 'confirmation again')
      await click('ops-delete-confirm')
      await waitFor(`(${$('ops-message')} || {}).innerText?.startsWith('5 resi dan 0 daftar')`, 'deleted')
      assert(!(await ev(`!!${$('ops-delete-data')}`)) && (await text('ops-row-9900000101')).includes('Wajib delivered'), 'no data left, result kept')
    })
    await test('phone width: no sideways page scroll', async () => {
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await setValue('[data-testid="ops-session"]', ownList)
      await waitFor(`!!${$('ops-table')}`, 'list on the phone')
      assert(await ev(`document.documentElement.scrollWidth <= innerWidth + 1`), `scrollWidth ${await ev('document.documentElement.scrollWidth')}`)
      await shot('phone')
    })
  } finally {
    await cleanup().catch((e) => console.log('  cleanup failed:', e.message))
    await pool.end()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
