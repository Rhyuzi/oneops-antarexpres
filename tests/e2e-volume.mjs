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
 * every month recalculated), the chart matrix (trend / bar / donut / Tier Mix /
 * Top-N / compare) with hover text, pivot +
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
    // Tampilkan analisis: a fresh draft that waits for the metrics — nothing calculated yet.
    await waitFor(`!document.querySelector('[data-testid="volume-gate"]') && !!document.querySelector('[data-testid="volume-await-apply"]')`, 'analysis page waiting for Terapkan')
    await noCalcSince(0, 'Tampilkan analisis')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-pivot"], [data-testid="volume-charts"], [data-testid="volume-export-xlsx"]')`)), 'no pivot / chart / export before Terapkan')
    assert((await ev(`[...document.querySelectorAll('[data-chart-toggle]')].filter((c) => c.checked).map((c) => c.dataset.chartToggle).join(',')`)) === 'trend', 'default charts: Tren bulanan only')
    assert((await ev(`[...document.querySelectorAll('[data-testid="volume-metrics-tiers"] input, [data-testid="volume-metrics"] input')].filter((c) => c.checked).length`)) === 0 && await ev(`!!document.querySelector('[data-testid="volume-metrics-empty-hint"]')`), 'no metric chosen yet (hint shown)')
    assert(await ev(`!!document.querySelector('[data-testid="volume-not-calculated"]') && !document.querySelector('[data-testid="volume-applied-state"]')`), 'apply bar: "Belum dihitung", not "Hasil sesuai"')
    await shot('await-apply')
    // Terapkan without a metric: validation, no request.
    await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`/Pilih minimal satu metrik/.test(document.querySelector('[data-testid="volume-metrics-required"]')?.innerText || '')`, 'metric required message')
    await noCalcSince(0, 'Terapkan without a metric')
    await ev(`document.querySelector('[data-metric="tiers"]').click()`)
    await ev(`document.querySelector('[data-metric="grand_total"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-metrics-required"]')`, 'message gone once a metric is chosen')
    await apply()
    assert(calcRequests.filter((x) => x === 'summary').length === 1 && calcRequests.filter((x) => x === 'chart').length === 1, `one pivot + one chart request after Terapkan: ${calcRequests}`)
    assert(await ev(`!!document.querySelector('[data-testid="volume-pivot"]') && !document.querySelector('[data-testid="volume-await-apply"]')`), 'analysis shown')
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

  await test('chart matrix (Periode + tiers): trend (hover text), bar per tier, donut (tier share), Tier Mix; the rest hidden with a reason', async () => {
    const C = (type) => `[data-testid="volume-chart"][data-chart="${type}"]`
    assert((await ev(`[...document.querySelectorAll('[data-testid="volume-chart-block"]')].map((b) => b.dataset.chart).join(',')`)) === 'trend', 'default: the trend only')
    // Tick Batang, Donut, Top-N, Tier Mix: a charts-only Terapkan (no request).
    const n = calcRequests.length
    for (const c of ['bar', 'donut', 'topn', 'mix']) await ev(`document.querySelector('[data-chart-toggle="${c}"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-apply"]').disabled`, 'Terapkan enabled')
    await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-dirty-badge"]')`, 'charts applied')
    await noCalcSince(n, 'charts-only Terapkan')
    await waitFor(`(document.querySelector('${C('trend')} svg circle[data-tip]')?.getAttribute('data-tip') || '').startsWith('1-2 KG')`, 'trend chart with the new tiers')
    const types = await ev(`[...document.querySelectorAll('[data-testid="volume-chart-block"]')].map((b) => b.dataset.chart).join(',')`)
    assert(types === 'trend,bar,donut,mix', `visible blocks: ${types}`)
    await ev(`(() => { const c = document.querySelector('${C('trend')} svg circle[data-tip]'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.x + 2, clientY: r.y + 2 })) })()`)
    await waitFor(`/1-2 KG · November 2026 \\(2026-11\\): 1/.test(document.querySelector('[data-testid="volume-chart-tip"]')?.innerText || '')`, 'tooltip')
    await waitFor(`document.querySelectorAll('${C('donut')} svg path[data-tip]').length === 4`, 'donut: 1-2, 8+, invalid, outside')
    assert((await ev(`document.querySelector('${C('donut')} svg').textContent`)).includes('Di luar tier'), 'donut legend names the buckets')
    assert((await ev(`document.querySelectorAll('${C('bar')} svg rect[data-bar]').length`)) === 6, 'bar per tier: 1-2, 3, 4, 8+, invalid, outside')
    assert((await ev(`document.querySelector('[data-testid="volume-chart-block"][data-chart="bar"] [data-testid="volume-chart-title"]').innerText`)) === 'Jumlah resi per tier berat', 'bar title (tiers)')
    assert(await ev(`!!document.querySelector('${C('bar')} svg line[stroke-dasharray]')`), 'dashed grid')
    assert((await ev(`document.querySelectorAll('${C('mix')} svg [data-tip]').length`)) >= 4, 'Tier Mix: one segment per non-empty bucket')
    const hidden = await ev(`document.querySelector('[data-testid="volume-chart-hidden"]')?.innerText || ''`)
    assert(/Top-N/.test(hidden) && !/Combo/.test(hidden), `a ticked chart that cannot be drawn names its reason (unticked ones are not listed): ${hidden}`)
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
    // The preset replaces the chart choice too (no leftovers): Top-N / Batang / Donut / Tren, no Tier Mix.
    const toggles = await ev(`[...document.querySelectorAll('[data-chart-toggle]')].filter((c) => c.checked).map((c) => c.dataset.chartToggle).join(',')`)
    assert(toggles === 'trend,bar,donut,topn', `preset chart toggles: ${toggles}`)
    assert((await ev(`document.querySelector('[data-chart-toggle="trend"]').dataset.available`)) === 'no', 'trend not possible without Periode')
    assert(!(await ev(`document.querySelector('[data-testid="volume-preset-custom"]').getAttribute('aria-current')`)), 'not custom while the preset is untouched')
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
    const types = await ev(`[...document.querySelectorAll('[data-testid="volume-chart-block"]')].map((b) => b.dataset.chart).join(',')`)
    assert(types === 'bar,donut,topn', `blocks: ${types}`)
    assert(await ev(`!!document.querySelector('[data-testid="volume-chart"][data-chart="topn"] svg [data-hbar]')`), 'Top-N horizontal bars')
    assert(/Periode/.test(await ev(`document.querySelector('[data-testid="volume-chart-hidden"]')?.innerText || ''`)), 'trend hidden with a note (add Periode)')
    const seen = await ev(`(() => { window.__mo.disconnect(); return window.__seen })()`)
    assert(seen.overlay && seen.button && seen.discard, `loading overlay / busy Terapkan (disabled) / nothing to discard: ${JSON.stringify(seen)}`)
    assert(calcRequests.slice(before).filter((x) => x === 'summary').length === 1 && calcRequests.slice(before).filter((x) => x === 'chart').length === 1, `double click = one request each: ${calcRequests.slice(before)}`)
    await ev(`(() => { const c = document.querySelector('[data-testid="volume-chart"][data-chart="bar"] svg rect[data-bar="0"]'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height - 4 })) })()`)
    await waitFor(`/Jumlah resi: \\d/.test(document.querySelector('[data-testid="volume-chart-tip"]')?.innerText || '')`, 'bar tooltip with the total')
    assert((await ev(`document.querySelector('[data-testid="volume-chart-block"][data-chart="bar"] [data-testid="volume-chart-title"]').innerText`)).includes('Tujuan Kota'), 'bar title names the field')
    // Charts only: Terapkan without a request (the data is already on screen).
    const n = calcRequests.length
    await ev(`document.querySelector('[data-chart-toggle="donut"]').click()`)
    await waitFor(`document.querySelector('[data-testid="volume-preset-custom"]').getAttribute('aria-current') === 'true'`, 'a hand change releases the preset to Kustom')
    await waitFor(`!document.querySelector('[data-testid="volume-apply"]').disabled`, 'Terapkan enabled')
    await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-dirty-badge"]') && !document.querySelector('[data-testid="volume-chart-block"][data-chart="donut"]')`, 'donut hidden after Terapkan')
    await noCalcSince(n, 'charts-only Terapkan')
    await ev(`document.querySelector('[data-chart-toggle="donut"]').click()`)
    await waitFor(`!document.querySelector('[data-testid="volume-apply"]').disabled`, 'Terapkan enabled')
    await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="volume-chart-block"][data-chart="donut"]')`, 'donut back')
    await noCalcSince(n, 'charts-only Terapkan')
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

  await test('save the selection as a preset, then export .xlsx: pivot (chosen columns) + Diagram sheet = the visible charts × their metric variants (Batang / Donut / Top-N × tiers, Jumlah resi, Total berat), headed per section', async () => {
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
    // Tujuan Kota → Zona: the group tree (city once with subtotals, its zona below it).
    assert(JSON.stringify(head) === JSON.stringify(['Tujuan Kota / Zona Tujuan', '1-2 KG', '3 KG', '4 KG', '8+ KG', 'Berat tidak valid (<=0 / kosong)', 'Di luar tier', 'Jumlah Resi', 'Total Berat (kg)']), JSON.stringify(head))
    const group = wb.getWorksheet('Pivot').getRow(2).values.slice(1)
    assert(JSON.stringify(group) === JSON.stringify(['Kab. Ciamis', 0, 0, 0, 1, 1, 1, 3, 30]) && wb.getWorksheet('Pivot').getRow(2).font.bold, JSON.stringify(group))
    const row = wb.getWorksheet('Pivot').getRow(3).values.slice(1)
    assert(JSON.stringify(row) === JSON.stringify(['D', 0, 0, 0, 1, 1, 1, 3, 30]), JSON.stringify(row))
    // Preset charts (no Periode → no trend): Batang + Donut (Kolektif) and Top-N, each for tiers / Jumlah resi / Total berat.
    const images = wb.getWorksheet('Diagram').getImages()
    assert(images.length === 9, `chart images: ${images.length}`)
    const heads = []
    wb.getWorksheet('Diagram').eachRow((r) => { const c = r.getCell(2); if (typeof c.value === 'string' && c.font?.size === 14) heads.push(c.value) })
    assert(heads.includes('Kolektif') && heads.includes('Top-N'), `section headings: ${heads}`)
    const media = wb.model.media.filter((m) => m.extension === 'png')
    assert(media.length === 9 && media.every((m) => m.buffer.readUInt32BE(16) === 1920), 'PNG at 2× (1920 px wide)')
    assert(!wb.getWorksheet('Diagram per Wilayah'), 'one wilayah: no per-wilayah sheet')
  })

  await test('export .pdf: report with the chart images (JPEG) and the table', async () => {
    await idle()
    await ev(`document.querySelector('[data-testid="volume-export-pdf"]').click()`)
    const file = await download(dl, '.pdf')
    assert(/^AXCore-Volume-ZZE2EVolume-2026-11\.pdf$/.test(file), `download: ${file}`)
    const pdf = readFileSync(join(dl, file)).toString('latin1')
    assert(pdf.startsWith('%PDF-1.4') && pdf.trimEnd().endsWith('%%EOF'), 'pdf file')
    assert((pdf.match(/\/Subtype \/Image/g) || []).length === 9 && /\/Filter \/DCTDecode/.test(pdf), 'nine JPEG charts (every collective chart)')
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
    const group = await ev(`[...document.querySelector('[data-testid="volume-pivot-group"]').cells].map((c) => c.innerText.trim())`)
    const footer = await ev(`[...document.querySelector('[data-testid="volume-pivot-total"]').cells].map((c) => c.innerText.trim())`)
    assert(group[0] === W && group.slice(2).join('|') === footer.slice(2).join('|'), `group row = the wilayah once + its subtotals: ${group} / ${footer}`)
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-pivot"] th[data-col="wilayah"]')`)), 'no wilayah column')
    assert((await ev(`document.querySelector('[data-testid="volume-pivot"] th[data-col="period"]').innerText`)).toLowerCase().startsWith('wilayah / periode'), 'header')
    const cells = await ev(`[...document.querySelector('[data-testid="volume-pivot-row"]').cells].map((c) => c.innerText.trim())`)
    assert(cells[0] === '2026-11' && cells[1] === 'November' && !cells.includes(W), `child row: ${cells}`)
    await shot('pivot-grouped')
  })

  await test('Semua wilayah + Periode: collective chart + one chart per wilayah (paged); chart metric switch without a request; .xlsx Diagram + Diagram per Wilayah', async () => {
    const before = calcRequests.length
    await choose('[data-testid="volume-wilayah"]', 'Semua wilayah')
    await noCalcSince(before, 'wilayah in the draft')
    await waitFor(`!document.querySelector('[data-testid="volume-apply"]').disabled`, 'Terapkan enabled')
    await ev(`document.querySelector('[data-testid="volume-apply"]').click()`)
    await waitFor(`!!document.querySelector('[data-testid="volume-chart-loading"]')?.innerText.includes('Tunggu sebentar')`, 'loading overlay', 5000)
    await waitFor(`!document.querySelector('[data-testid="volume-chart-loading"],[data-testid="volume-pivot-loading"]')`, 'every wilayah calculated', 180000)
    await waitFor(`document.querySelectorAll('[data-testid="volume-chart-wilayah-item"]').length >= 1`, 'per-wilayah charts')
    assert(await ev(`!!document.querySelector('[data-testid="volume-chart-collective"]')`), 'collective badge on the main chart')
    const opts = await ev(`[...document.querySelector('[data-testid="volume-chart-metric"]').options].map((o) => o.value)`)
    assert(JSON.stringify(opts) === JSON.stringify(['tiers', 'grand_total']), `chart metrics follow the applied metrics: ${opts}`)
    const groups = await ev(`document.querySelectorAll('[data-testid="volume-pivot-group"]').length`)
    const wilayahN = await ev(`document.querySelectorAll('[data-testid="volume-chart-wilayah-item"]').length`)
    assert(groups >= 2 && wilayahN === Math.min(6, groups), `one chart per wilayah group (page of 6): ${wilayahN} / ${groups}`)
    // Tiers: stacked bars per month (one segment per tier, legend).
    assert(await ev(`[...document.querySelectorAll('[data-testid="volume-chart-wilayah-item"] svg')].every((s) => s.querySelectorAll('[data-tip]').length >= 2)`), 'stacked segments with hover text')
    if (groups > 6) {
      assert(/Wilayah 1–6 dari/.test(await ev(`document.querySelector('[data-testid="volume-chart-wilayah-page"]').innerText`)), 'pager')
      await ev(`document.querySelector('[data-testid="volume-chart-wilayah-next"]').click()`)
    }
    await waitFor(`!![...document.querySelectorAll('[data-testid="volume-chart-wilayah-item"]')].find((x) => x.dataset.wilayah === ${JSON.stringify(W)})`, 'the e2e wilayah has its own chart')
    await shot('chart-wilayah')
    // Chart metric: Jumlah resi → line / bar only, titles follow; no request (the data has every chosen measure).
    const n = calcRequests.length
    await ev(`(() => { const s = document.querySelector('[data-testid="volume-chart-metric"]'); s.value = 'grand_total'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    const T = (type) => `document.querySelector('[data-testid="volume-chart-block"][data-chart="${type}"] [data-testid="volume-chart-title"]')?.innerText || ''`
    await waitFor(`/^Jumlah resi per Wilayah$/i.test(${T('bar')})`, 'bar: Jumlah resi per wilayah (collective comparison)')
    await waitFor(`/^Jumlah resi per bulan$/i.test(${T('trend')})`, 'trend: one measure')
    assert(!(await ev(`!!document.querySelector('[data-testid="volume-chart"][data-chart="trend"] svg [data-anchor="mean"]')`)), 'one month: no mean anchor (the unit test covers 2+ months)')
    assert((await ev(`document.querySelector('[data-testid="volume-chart-block"][data-chart="mix"]').dataset.metric`)) === 'tiers', 'Tier Mix stays on the tiers')
    // Compare wilayah: one line per wilayah; Normal ↔ % share without a request.
    assert(/perbandingan wilayah/i.test(await ev(T('compare'))), 'compare title')
    assert((await ev(`document.querySelectorAll('[data-testid="volume-chart"][data-chart="compare"] svg circle[data-tip]').length`)) >= 2, 'compare: one series per wilayah (a point per month)')
    await ev(`document.querySelector('[data-compare="share"]').click()`)
    await waitFor(`/% share/.test(${T('compare')}) && document.querySelector('[data-compare="share"]').getAttribute('aria-pressed') === 'true'`, '% share mode')
    await shot('chart-compare-share')
    await ev(`document.querySelector('[data-compare="normal"]').click()`)
    assert(await ev(`[...document.querySelectorAll('[data-testid="volume-chart-wilayah-item"]')].every((x) => /Jumlah Resi per bulan/i.test(x.querySelector('svg')?.getAttribute('aria-label') || ''))`), 'per-wilayah charts follow the metric')
    assert(await ev(`[...document.querySelectorAll('[data-testid="volume-chart-wilayah-item"]')].every((x) => x.querySelector('[data-testid="volume-chart-wilayah-title"]')?.innerText.toLowerCase() === ('Wilayah ' + x.dataset.wilayah + ' — Jumlah resi per bulan').toLowerCase())`), 'each per-wilayah chart names its wilayah')
    await noCalcSince(n, 'chart metric')
    await ev(`document.querySelector('[data-testid="volume-export-xlsx"]').click()`)
    let file = ''
    for (let i = 0; i < 1200 && !file; i++) { file = readdirSync(dl).find((x) => x.endsWith('.xlsx') && x.includes('Semua') && !x.endsWith('.crdownload')) || ''; if (!file) await sleep(100) }
    assert(file, 'xlsx downloaded')
    await sleep(300)
    const ExcelJS = require('exceljs')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(readFileSync(join(dl, file)))
    assert(JSON.stringify(wb.worksheets.map((w) => w.name)) === JSON.stringify(['Pivot', 'Breakdown Tier', 'Diagram', 'Diagram per Wilayah', 'Info']), wb.worksheets.map((w) => w.name).join(','))
    assert(wb.getWorksheet('Diagram').getImages().length === 8, `collective: trend / bar / donut × (tiers, Jumlah resi) + Tier Mix + compare: ${wb.getWorksheet('Diagram').getImages().length}`)
    const wilTitles = []
    wb.getWorksheet('Diagram per Wilayah').eachRow((r) => r.eachCell((c) => { if (typeof c.value === 'string') wilTitles.push(c.value) }))
    assert(wilTitles.some((v) => v.startsWith('Wilayah ' + W + ' — ')), `xlsx per-wilayah titles name the wilayah: ${wilTitles.slice(0, 3)}`)
    assert(wb.getWorksheet('Diagram per Wilayah').getImages().length === groups, `one image per wilayah: ${wb.getWorksheet('Diagram per Wilayah').getImages().length}`)
    const p = wb.getWorksheet('Pivot')
    assert(p.getRow(1).getCell(1).value === 'Wilayah / Periode' && p.getRow(2).font.bold && p.getRow(3).getCell(1).value === '2026-11' && p.getRow(3).getCell(2).value === 'November', 'pivot sheet: same group tree as the page')
  })

  await test('every weight tier off (draft): Tier Mix not possible, with a reason; Batalkan restores it', async () => {
    const n = calcRequests.length
    if (await ev(`document.querySelector('[data-metric="tiers"]').checked`)) await ev(`document.querySelector('[data-metric="tiers"]').click()`)
    await waitFor(`document.querySelector('[data-chart-toggle="mix"]').dataset.available === 'no'`, 'mix unavailable without tiers')
    assert(/tier/i.test(await ev(`document.querySelector('[data-chart-toggle="mix"]').closest('label').getAttribute('title') || ''`)), 'reason as tooltip')
    assert(await ev(`document.querySelector('[data-testid="volume-preset-custom"]').getAttribute('aria-current') === 'true'`), 'released to Kustom')
    await noCalcSince(n, 'tiers off')
    await ev(`document.querySelector('[data-testid="volume-discard"]').click()`)
    await waitFor(`document.querySelector('[data-chart-toggle="mix"]').dataset.available === 'yes' && !document.querySelector('[data-testid="volume-dirty-badge"]')`, 'restored')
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
