/**
 * Browser E2E: Volume, Tier & Custom Data Analyzer. Headless Chrome via
 * DevTools Protocol, no dependencies — Node >= 22.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-volume.mjs   # CHROME_PATH / SCREENSHOT_DIR
 *
 * Uses a temporary Master Data wilayah ("ZZ E2E Volume", dest code ZZEV) and
 * a small generated LPB .csv; everything is removed before and after, and the
 * tier setting is restored. Checks: menu entry, upload → queue → done without
 * blocking the page, the dynamic tier editor (live validation, gaps, save →
 * every month recalculated), line / bar / pie charts with hover text, pivot +
 * preset + field picker, .xlsx (pivot + chart images) and .pdf exports, and
 * that no raw row (resi, sender, recipient) ever reaches the browser.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { query, pool } = require('../server/db')

const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9351
const W = 'ZZ E2E Volume'
const CODE = 'ZZEV'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'axcore-volume-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1100', 'about:blank'], { stdio: 'ignore' })

// "Berat Asli" is in the file (as in the real LPB) and must be ignored.
const HEAD = ['No Resi', 'Tgl. Transaksi', 'Tgl. Manifest', 'Pengirim', 'Nama Penerima Barang', 'Perwakilan', 'Asal Kota', 'Tujuan Kota', 'Zona Tujuan', 'Berat', 'Berat Asli', 'Berat Volume', 'Ket. Volume', 'Gerai Manifest']
const rows = [
  ['E2EV0001', '11/3/2026 08:00', '11/3/2026 08:00', 'Pengirim Rahasia', 'Penerima Rahasia', CODE, 'Kab. Bogor', 'Kota Tasikmalaya', 'C', 1, 1, 0, '0x0x0', 'GERAI A'],
  ['E2EV0002', '11/4/2026 08:00', '11/4/2026 08:00', 'Pengirim Rahasia', 'Penerima Rahasia', CODE, 'Kab. Bogor', 'Kab. Ciamis', 'C', 8, 3, 10, '40x30x30', 'GERAI A'],
  ['E2EV0003', '11/5/2026 08:00', '11/5/2026 08:00', 'Pengirim Rahasia', 'Penerima Rahasia', CODE, 'Kota Bandung', 'Kab. Ciamis', 'D', 25, 25, 0, '0x0x0', 'GERAI B'],
  ['E2EV0004', '11/6/2026 08:00', '11/6/2026 08:00', 'Pengirim Rahasia', 'Penerima Rahasia', CODE, 'Kota Bandung', 'Kab. Ciamis', 'D', 0, 0, 0, '', 'GERAI B'],
  ['E2EV0005', '11/7/2026 08:00', '11/7/2026 08:00', 'Pengirim Rahasia', 'Penerima Rahasia', CODE, 'Kota Bandung', 'Kab. Ciamis', 'D', 5, 5, 0, '', 'GERAI B'],
]
const CSV = join(work, 'LPB E2E NOV.csv')
writeFileSync(CSV, [HEAD, ...rows].map((r) => r.join(',')).join('\r\n'))

let savedTiers = null
async function cleanup() {
  const ws = await query('SELECT id FROM master_wilayah WHERE name = ? OR dest_code = ?', [W, CODE])
  for (const w of ws) {
    await query('DELETE FROM volume_snapshots WHERE wilayah_id = ?', [w.id])
    await query('DELETE FROM volume_jobs WHERE wilayah_id = ?', [w.id])
    await query('DELETE FROM master_wilayah WHERE id = ?', [w.id])
  }
  await query("DELETE FROM volume_presets WHERE name = 'ZZ E2E preset'")
}
async function restoreTiers() {
  await query("DELETE FROM volume_settings WHERE setting_key = 'tiers'")
  if (savedTiers) await query("INSERT INTO volume_settings (setting_key, value, updated_by) VALUES ('tiers', ?, ?)", [savedTiers.value, savedTiers.updated_by])
}

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(100) } throw new Error('timeout: ' + label) }
const typeEl = (expr, v) => ev(`(() => { const el = ${expr}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const type = (sel, v) => typeEl(`document.querySelector(${JSON.stringify(sel)})`, v)
const tierInput = (i) => `document.querySelectorAll('[data-testid="volume-tier-input"]')[${i}]`
const choose = (sel, label) => ev(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); const o = [...s.options].find((x) => x.text.trim() === ${JSON.stringify(label)}); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); writeFileSync(join(process.env.SCREENSHOT_DIR, `volume-${n}.png`), Buffer.from(data, 'base64')) }
const text = () => ev('document.body.innerText')
// Pivot + chart idle (no "please wait" overlay): the triggers are disabled while they recalculate.
const idle = () => waitFor(`!document.querySelector('[data-testid="volume-chart-loading"],[data-testid="volume-pivot-loading"]')`, 'idle')
// Every pivot / chart request (the analysis is only calculated on "Terapkan & Hitung").
const calcRequests = []
const noCalcSince = async (n, why) => { await sleep(700); assert(calcRequests.length === n, `${why}: no request before Terapkan (${calcRequests.slice(n).join(', ')})`) }
const dirty = () => ev(`!!document.querySelector('[data-testid="volume-dirty-badge"]')`)
/** Terapkan & Hitung, then wait until pivot + chart are back. */
const apply = async () => {
  await waitFor(`!document.querySelector('[data-testid="volume-apply"]').disabled`, 'Terapkan enabled')
  const n = calcRequests.length
  await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
  await waitFor(`!document.querySelector('[data-testid="volume-dirty-badge"]')`, 'applied')
  await idle()
  assert(calcRequests.length >= n + 2, 'Terapkan sends the pivot + chart requests')
}
const responses = []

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

async function download(dl, ext) {
  for (let i = 0; i < 200; i++) {
    const f = readdirSync(dl).find((x) => x.endsWith(ext) && !x.endsWith('.crdownload'))
    if (f) { await sleep(200); return f }
    await sleep(100)
  }
  return ''
}

async function main() {
  await cleanup()
  ;[savedTiers] = await query("SELECT value, updated_by FROM volume_settings WHERE setting_key = 'tiers'")
  await query("DELETE FROM volume_settings WHERE setting_key = 'tiers'") // start from the default tiers
  await query('INSERT INTO master_wilayah (name, name_key, dest_code) VALUES (?, ?, ?)', [W, 'zze2evolume', CODE])
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) }
    if (d.method === 'Network.responseReceived' && d.params.response.url.includes('/api/volume/')) responses.push(d.params.requestId)
    if (d.method === 'Network.requestWillBeSent' && /\/api\/volume\/(summary|chart)\b/.test(d.params.request.url)) calcRequests.push(d.params.request.url.replace(/^.*\/api\/volume\//, '').split('?')[0])
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable'); await send('Network.enable')
  const dl = join(work, 'downloads'); mkdirSync(dl)
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl })
  console.log(`Volume & Tier Analyzer browser E2E against ${BASE}\n`)

  await login('superadmin')

  await test('menu → Analisis Volume & Tier: upload, tier editor + the start gate (wilayah + months); nothing calculated yet; no baseline import', async () => {
    await ev(`sessionStorage.removeItem('axcore.volume.gate')`)
    await ev(`[...document.querySelectorAll('aside a')].find((a) => a.innerText.trim() === 'Analisis Volume & Tier').click()`)
    await waitFor(`!!document.querySelector('[data-testid="volume-upload"]') && !!document.querySelector('[data-testid="volume-gate"]')`, 'volume page with the gate')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-pivot"], [data-testid="volume-charts"], [data-testid="volume-snapshots"], [data-testid="volume-picker"]')`)), 'no breakdown / pivot / charts before the gate')
    assert(await ev(`document.querySelector('[data-testid="volume-gate-start"]').disabled`), 'start disabled without a wilayah')
    assert((await ev(`document.querySelector('[data-testid="volume-gate-problem"]').innerText`)).includes('Pilih wilayah dulu'), 'wilayah required')
    await choose('[data-testid="volume-gate-wilayah"]', W)
    await type('[data-testid="volume-gate-from"]', '2026-12'); await type('[data-testid="volume-gate-to"]', '2026-11')
    await waitFor(`document.querySelector('[data-testid="volume-gate-start"]').disabled && document.querySelector('[data-testid="volume-gate-problem"]').innerText.length > 0`, 'from > to refused')
    await sleep(500)
    assert(calcRequests.length === 0, `no pivot / chart request before the gate: ${calcRequests}`)
    await waitFor(`document.querySelectorAll('[data-testid="volume-tier-input"]').length === 5`, 'default tiers in the editor')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-baseline"]')`)), 'baseline card is gone')
    const t = await text()
    assert(t.includes('Analisis Volume & Tier') && t.includes('Tier berat (KG)') && !/Berat asli|baseline/i.test(t), 'title, tiers, no Berat Asli / baseline')
    await shot('page')
  })

  await test('upload a LPB .csv → queued → done (page stays usable); monthly breakdown per tier + invalid + outside', async () => {
    await choose('[data-testid="volume-upload-wilayah"]', W)
    const { root } = await send('DOM.getDocument', { depth: -1 })
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid="volume-upload-file"]' })
    await send('DOM.setFileInputFiles', { nodeId, files: [CSV] })
    await waitFor(`!document.querySelector('[data-testid="volume-upload-submit"]').disabled`, 'submit enabled')
    await ev(`document.querySelector('[data-testid="volume-upload-submit"]').click()`)
    await waitFor(`document.querySelector('[data-testid="volume-upload-notice"]')?.innerText.includes('antrean')`, 'queued notice')
    await waitFor(`[...document.querySelectorAll('[data-testid="volume-job"]')].some((j) => j.dataset.jobStatus === 'done' && j.innerText.includes('LPB E2E NOV.csv'))`, 'job done', 60000)
    assert(calcRequests.length === 0, 'the upload calculates nothing before the gate')
    await choose('[data-testid="volume-gate-wilayah"]', W)
    await type('[data-testid="volume-gate-from"]', '2026-11'); await type('[data-testid="volume-gate-to"]', '2026-11')
    await waitFor(`!document.querySelector('[data-testid="volume-gate-start"]').disabled`, 'gate valid')
    await shot('gate')
    await ev(`document.querySelector('[data-testid="volume-gate-start"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-gate"]') && !!document.querySelector('[data-testid="volume-pivot"]')`, 'analysis shown')
    await idle()
    assert(calcRequests.filter((x) => x === 'summary').length === 1 && calcRequests.filter((x) => x === 'chart').length === 1, `one pivot + one chart request: ${calcRequests}`)
    // The draft stays staged after the gate.
    const before = calcRequests.length
    await type('[data-testid="volume-from"]', '2026-10')
    assert(await dirty(), 'badge "Ada perubahan belum diterapkan"')
    await noCalcSince(before, 'period')
    await shot('draft-dirty')
    await ev(`document.querySelector('[data-testid="volume-discard"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-dirty-badge"]') && document.querySelector('[data-testid="volume-from"]').value === '2026-11'`, 'draft discarded')
    await waitFor(`[...document.querySelectorAll('[data-testid="volume-snapshot-row"]')].some((r) => r.innerText.startsWith('2026-11'))`, 'snapshot row')
    const heads = await ev(`[...document.querySelectorAll('[data-testid="volume-snapshots"] th[data-bucket]')].map((th) => th.innerText.trim())`)
    assert(JSON.stringify(heads) === JSON.stringify(['1-4 KG', '5 KG', '6-10 KG', '11-20 KG', '21+ KG', 'BERAT TIDAK VALID (≤ 0 / KOSONG)', 'DI LUAR TIER']), JSON.stringify(heads))
    const cells = await ev(`[...[...document.querySelectorAll('[data-testid="volume-snapshot-row"]')].find((r) => r.innerText.startsWith('2026-11')).cells].map((c) => c.innerText.trim())`)
    assert(cells[1] === 'November' && cells[2].includes('LPB E2E NOV.csv') && JSON.stringify(cells.slice(3)) === JSON.stringify(['1', '1', '1', '0', '1', '1', '0', '5']), `snapshot: ${JSON.stringify(cells)}`)
    // Breakdown pagination: info + page size; the range / wilayah stay.
    await waitFor(`/Halaman 1 dari 1 · 1 bulan/.test(document.querySelector('[data-testid="volume-snap-info"]')?.innerText || '')`, 'pager info')
    const n0 = calcRequests.length
    await choose('[data-testid="volume-snap-size"]', '6')
    await waitFor(`!document.querySelector('[data-testid="volume-snapshots-loading"]') && document.querySelectorAll('[data-testid="volume-snapshot-row"]').length === 1`, 'page size 6')
    assert(calcRequests.length === n0 && (await ev(`document.querySelector('[data-testid="volume-from"]').value`)) === '2026-11', 'page size keeps the range, no recalculation')
    await shot('uploaded')
  })

  await test('tier editor: overlap flagged while typing (save disabled), gap warned, save 1-2 · 3 · 4 · 8+ → months recalculated', async () => {
    await typeEl(tierInput(0), '1-5'); await typeEl(tierInput(1), '4-8')
    await waitFor(`document.querySelector('[data-testid="volume-tier-problems"]')?.innerText.includes('tumpang tindih')`, 'overlap problem')
    assert(await ev(`document.querySelector('[data-testid="volume-tier-save"]').disabled`), 'save disabled while invalid')
    await typeEl(tierInput(0), '1-2'); await typeEl(tierInput(1), '3'); await typeEl(tierInput(2), '4'); await typeEl(tierInput(3), '8+')
    await ev(`document.querySelectorAll('[data-testid="volume-tier-remove"]')[4].click()`)
    await waitFor(`document.querySelectorAll('[data-testid="volume-tier-input"]').length === 4 && !document.querySelector('[data-testid="volume-tier-problems"]')`, 'valid draft')
    assert((await ev(`document.querySelector('[data-testid="volume-tier-gaps"]')?.innerText || ''`)).includes('4–8'), 'gap 4–8 warned')
    assert((await ev(`document.querySelector('[data-testid="volume-tier-preview"]').innerText`)).includes('8+ KG'), 'preview')
    await ev(`document.querySelector('[data-testid="volume-tier-save"]').click()`)
    await waitFor(`document.querySelector('[data-testid="volume-tier-notice"]')?.innerText.includes('Tier disimpan')`, 'saved notice')
    await waitFor(`[...document.querySelectorAll('[data-testid="volume-snapshots"] th[data-bucket]')].map((th) => th.innerText.trim()).join('|') === '1-2 KG|3 KG|4 KG|8+ KG|BERAT TIDAK VALID (≤ 0 / KOSONG)|DI LUAR TIER'`, 'new tier columns')
    // The new columns arrive together with the recalculated numbers (never over the old ones).
    const cells = await ev(`[...[...document.querySelectorAll('[data-testid="volume-snapshot-row"]')].find((r) => r.innerText.startsWith('2026-11')).cells].map((c) => c.innerText.trim())`)
    assert(JSON.stringify(cells.slice(3)) === JSON.stringify(['1', '0', '0', '2', '1', '1', '5']), `recalculated: ${JSON.stringify(cells)}`)
    await waitFor(`!!document.querySelector('[data-metric="tier:8+"]')`, 'metric picker follows the tiers')
    await shot('tiers')
  })

  await test('charts: line (per month, hover text), pie (tier share), bar per tier (no field grouped)', async () => {
    await waitFor(`(document.querySelector('[data-testid="volume-chart"][data-chart="line"] svg circle[data-tip]')?.getAttribute('data-tip') || '').startsWith('1-2 KG')`, 'line chart with the new tiers')
    await ev(`(() => { const c = document.querySelector('[data-testid="volume-chart"] svg circle[data-tip]'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.x + 2, clientY: r.y + 2 })) })()`)
    await waitFor(`/1-2 KG · November 2026 \\(2026-11\\): 1/.test(document.querySelector('[data-testid="volume-chart-tip"]')?.innerText || '')`, 'tooltip')
    await ev(`document.querySelector('[data-chart-tab="pie"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="volume-chart"][data-chart="pie"] svg path[data-tip]').length === 4`, 'pie: 1-2, 8+, invalid, outside')
    assert((await ev(`document.querySelector('[data-testid="volume-chart"] svg').textContent`)).includes('Di luar tier'), 'pie legend names the buckets')
    await ev(`document.querySelector('[data-chart-tab="bar"]').click()`)
    await waitFor(`document.querySelectorAll('[data-testid="volume-chart"][data-chart="bar"] svg rect[data-bar]').length === 6`, 'bar per tier: 1-2, 3, 4, 8+, invalid, outside')
    assert((await ev(`document.querySelectorAll('[data-testid="volume-chart"] svg path[data-tip]').length`)) === 4, 'zero tiers draw no bar')
    assert((await ev(`document.querySelector('[data-testid="volume-chart-title"]').innerText`)) === 'Jumlah resi per tier berat', 'bar title (tiers)')
    assert(await ev(`!!document.querySelector('[data-testid="volume-chart"] svg line[stroke-dasharray]')`), 'dashed grid')
    await shot('charts')
  })

  await test('preset "Tier per kota tujuan" → pivot by Tujuan Kota with the dynamic tiers; bar chart per city', async () => {
    await idle()
    // A preset only fills the draft: highlighted, badge shown, nothing recalculated yet.
    const before = calcRequests.length
    const rowsBefore = await ev(`document.querySelectorAll('[data-testid="volume-pivot-row"]').length`)
    await ev(`document.querySelector('[data-preset="tier_by_tujuan"]').click()`)
    await waitFor(`document.querySelector('[data-preset="tier_by_tujuan"]').getAttribute('aria-pressed') === 'true'`, 'preset chosen into the draft')
    assert(await dirty(), 'dirty after a preset')
    await noCalcSince(before, 'preset')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-pivot"] th[data-col="tujuan_kota"]')`)) && (await ev(`document.querySelectorAll('[data-testid="volume-pivot-row"]').length`)) === rowsBefore, 'pivot unchanged before Terapkan')
    // Terapkan: overlay "Tunggu sebentar", the button shows "Tunggu sebentar…" and is disabled, presets disabled.
    await ev(`(() => { window.__seen = { overlay: false, button: false, discard: false }; const mo = new MutationObserver(() => { if (document.querySelector('[data-testid="volume-chart-loading"]')?.innerText.includes('Tunggu sebentar')) window.__seen.overlay = true; const b = document.querySelector('[data-testid="volume-apply"]'); if (b && b.disabled && b.getAttribute('aria-busy') === 'true' && b.innerText.includes('Tunggu sebentar')) window.__seen.button = true; if (document.querySelector('[data-testid="volume-discard"]')?.disabled) window.__seen.discard = true }); mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true }); window.__mo = mo })()`)
    await ev(`document.querySelector('[data-testid="volume-apply"]').click(); document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="volume-pivot"] th[data-col="tier:8+"]') && document.querySelectorAll('[data-testid="volume-pivot-row"]').length === 2`, 'pivot by tujuan')
    const body = await ev(`document.querySelector('[data-testid="volume-pivot"]').innerText`)
    assert(body.includes('Kab. Ciamis') && body.includes('Kota Tasikmalaya'), body)
    const total = await ev(`document.querySelector('[data-testid="volume-pivot-total"]').innerText`)
    assert(/Grand Total/.test(total) && /\b5\b/.test(total), `footer: ${total}`)
    await waitFor(`document.querySelectorAll('[data-testid="volume-chart"][data-chart="bar"] svg rect[data-bar]').length === 2`, 'bar chart: one bar per city')
    await idle()
    const seen = await ev(`(() => { window.__mo.disconnect(); return window.__seen })()`)
    assert(seen.overlay && seen.button && seen.discard, `loading overlay / busy Terapkan (disabled) / nothing to discard: ${JSON.stringify(seen)}`)
    assert(calcRequests.slice(before).filter((x) => x === 'summary').length === 1 && calcRequests.slice(before).filter((x) => x === 'chart').length === 1, `double click = one request each: ${calcRequests.slice(before)}`)
    await ev(`(() => { const c = document.querySelector('[data-testid="volume-chart"] svg rect[data-bar="0"]'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height - 4 })) })()`)
    await waitFor(`/Jumlah resi: \\d/.test(document.querySelector('[data-testid="volume-chart-tip"]')?.innerText || '')`, 'bar tooltip with the total')
    assert((await ev(`document.querySelector('[data-testid="volume-chart-title"]').innerText`)).includes('Tujuan Kota'), 'bar title names the field')
  })

  await test('field picker: add Zona + volume metric; filter Zona = D narrows the pivot', async () => {
    const before = calcRequests.length
    await ev(`document.querySelector('[data-field="zona"]').click()`)
    await ev(`document.querySelector('[data-metric="sum_berat"]').click()`)
    await noCalcSince(before, 'field + metric')
    assert(!(await ev(`!!document.querySelector('th[data-col="zona"]')`)), 'columns wait for Terapkan')
    await apply()
    await waitFor(`!!document.querySelector('th[data-col="zona"]') && !!document.querySelector('th[data-col="sum_berat"]')`, 'columns added')
    await choose('[data-testid="volume-filter-dim"]', 'Zona Tujuan')
    await waitFor(`[...document.querySelectorAll('[data-testid="volume-filter-values"] button')].length === 2`, 'zona values')
    const n = calcRequests.length
    const rowsBefore = await ev(`document.querySelectorAll('[data-testid="volume-pivot-row"]').length`)
    await ev(`[...document.querySelectorAll('[data-testid="volume-filter-values"] button')].find((b) => b.innerText.startsWith('D')).click()`)
    await waitFor(`!!document.querySelector('[data-testid="volume-active-filters"]')`, 'filter in the draft')
    assert(await dirty(), 'dirty after a filter')
    await noCalcSince(n, 'filter')
    assert(rowsBefore > 1 && (await ev(`document.querySelectorAll('[data-testid="volume-pivot-row"]').length`)) === rowsBefore, 'pivot not filtered yet')
    // Batalkan perubahan: the draft goes back to what is on screen.
    await ev(`document.querySelector('[data-testid="volume-discard"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-active-filters"]') && !document.querySelector('[data-testid="volume-dirty-badge"]')`, 'draft discarded')
    await noCalcSince(n, 'discard')
    await ev(`[...document.querySelectorAll('[data-testid="volume-filter-values"] button')].find((b) => b.innerText.startsWith('D')).click()`)
    await apply()
    await waitFor(`document.querySelectorAll('[data-testid="volume-pivot-row"]').length === 1 && !!document.querySelector('[data-testid="volume-active-filters"]')`, 'filtered pivot')
    await shot('pivot')
  })

  await test('save the selection as a preset, then export .xlsx: pivot (chosen columns) + Diagram sheet with the 3 chart images', async () => {
    await type('[data-testid="volume-preset-name"]', 'ZZ E2E preset')
    await ev(`document.querySelector('[data-testid="volume-preset-save"]').click()`)
    await waitFor(`[...document.querySelectorAll('[data-testid="volume-saved-preset"]')].some((p) => p.innerText.includes('ZZ E2E preset'))`, 'saved preset chip')
    await waitFor(`!!document.querySelector('[data-testid="volume-chart"]')`, 'chart ready')
    await idle()
    await ev(`document.querySelector('[data-testid="volume-export-xlsx"]').click()`)
    const file = await download(dl, '.xlsx')
    assert(/^AXCore-Volume-ZZE2EVolume-2026-11\.xlsx$/.test(file), `download: ${file}`)
    const ExcelJS = require('exceljs')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(readFileSync(join(dl, file)))
    assert(JSON.stringify(wb.worksheets.map((w) => w.name)) === JSON.stringify(['Pivot', 'Breakdown Tier', 'Diagram', 'Info']), wb.worksheets.map((w) => w.name).join(','))
    const head = wb.getWorksheet('Pivot').getRow(1).values.slice(1)
    assert(JSON.stringify(head) === JSON.stringify(['Tujuan Kota', 'Zona Tujuan', '1-2 KG', '3 KG', '4 KG', '8+ KG', 'Berat tidak valid (<=0 / kosong)', 'Di luar tier', 'Jumlah Resi', 'Total Berat (kg)']), JSON.stringify(head))
    const row = wb.getWorksheet('Pivot').getRow(2).values.slice(1)
    assert(JSON.stringify(row) === JSON.stringify(['Kab. Ciamis', 'D', 0, 0, 0, 1, 1, 1, 3, 30]), JSON.stringify(row))
    const images = wb.getWorksheet('Diagram').getImages()
    assert(images.length === 3, `chart images: ${images.length}`)
    const media = wb.model.media.filter((m) => m.extension === 'png')
    assert(media.length === 3 && media.every((m) => m.buffer.readUInt32BE(16) === 1920), 'PNG at 2× (1920 px wide)')
  })

  await test('export .pdf: report with the chart images (JPEG) and the table', async () => {
    await idle()
    await ev(`document.querySelector('[data-testid="volume-export-pdf"]').click()`)
    const file = await download(dl, '.pdf')
    assert(/^AXCore-Volume-ZZE2EVolume-2026-11\.pdf$/.test(file), `download: ${file}`)
    const pdf = readFileSync(join(dl, file)).toString('latin1')
    assert(pdf.startsWith('%PDF-1.4') && pdf.trimEnd().endsWith('%%EOF'), 'pdf file')
    assert((pdf.match(/\/Subtype \/Image/g) || []).length === 3 && /\/Filter \/DCTDecode/.test(pdf), 'three JPEG charts')
  })

  await test('Kelompokkan per Wilayah + Periode: chips numbered 1. Wilayah 2. Periode; pivot = wilayah group row, months below (no repeated wilayah)', async () => {
    await ev(`document.querySelector('[data-preset="tier_monthly"]').click()`)
    const before = calcRequests.length
    await ev(`document.querySelector('[data-field="wilayah"]').click()`)
    await waitFor(`document.querySelector('[data-testid="volume-group-hierarchy"]')?.innerText.includes('1. Wilayah') && document.querySelector('[data-testid="volume-group-hierarchy"]').innerText.includes('2. Periode')`, 'hierarchy text')
    const order = await ev(`[...document.querySelectorAll('[data-testid="volume-groupby"] label')].filter((l) => l.querySelector('[data-testid="volume-group-order"]')).map((l) => l.innerText.trim().replace(/\\s+/g, ' '))`)
    assert(JSON.stringify(order) === JSON.stringify(['2 Periode', '1 Wilayah']), `chip numbers: ${order}`)
    await noCalcSince(before, 'grouping chip')
    await shot('group-order')
    await apply()
    await waitFor(`document.querySelectorAll('[data-testid="volume-pivot-group"]').length === 1`, 'one wilayah group row')
    assert((await ev(`document.querySelector('[data-testid="volume-pivot-group"]').innerText.trim()`)) === W, 'group row = the wilayah')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-pivot"] th[data-col="wilayah"]')`)), 'no wilayah column')
    assert((await ev(`document.querySelector('[data-testid="volume-pivot"] th[data-col="period"]').innerText`)).toLowerCase().startsWith('wilayah / periode'), 'header')
    const cells = await ev(`[...document.querySelector('[data-testid="volume-pivot-row"]').cells].map((c) => c.innerText.trim())`)
    assert(cells[0] === '2026-11' && cells[1] === 'November' && !cells.includes(W), `child row: ${cells}`)
    await shot('pivot-grouped')
  })

  await test('no raw rows in any /api/volume response (no resi, sender or recipient)', async () => {
    for (const id of responses) {
      const r = await send('Network.getResponseBody', { requestId: id }).catch(() => null)
      if (!r || r.base64Encoded) continue
      assert(!/E2EV000|Rahasia/.test(r.body), 'raw data leaked: ' + r.body.slice(0, 200))
    }
    assert(responses.length >= 8, `responses checked: ${responses.length}`)
  })

  await test('English UI: labels from the dictionary', async () => {
    await ev(`[...document.querySelector('aside').querySelectorAll('button[aria-pressed]')].find((b) => b.getAttribute('lang') === 'en').click()`)
    await waitFor(`document.documentElement.lang === 'en'`, 'english')
    const t = await text()
    assert(t.includes('Volume & Tier Analyzer') && t.includes('Monthly tier breakdown') && t.includes('Weight tiers (KG)') && t.includes('Charts') && t.includes('Outside the tiers'), 'english labels')
    await shot('en')
  })
}

main()
  .catch((e) => { failed++; console.error(e) })
  .finally(async () => {
    await cleanup().catch((e) => console.error('cleanup:', e.message))
    await restoreTiers().catch((e) => console.error('restore tiers:', e.message))
    await pool.end().catch(() => {})
    try { chrome.kill() } catch {}
    await sleep(300)
    try { rmSync(work, { recursive: true, force: true }) } catch {}
    console.log(`\n${passed} passed, ${failed} failed`)
    process.exit(failed ? 1 : 0)
  })
