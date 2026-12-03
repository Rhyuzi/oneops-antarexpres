/**
 * Browser E2E: Insentif.
 *   Super Admin: sidebar entry, upload a KPI Subcon file (generated: SiCepat
 *   shape with analytic codes), Calculate → summary cards, INSENTIF table per
 *   AREA from Master Data, BREAKDOWN TSI tab, "not calculated" tab (Sortation,
 *   unknown gerai); Settings → import a previous INSENTIF workbook (tmp sample,
 *   if present) → save → DISTRIC COORD appears; Download .xlsx.
 *   A user with incentive.view only: no Download button, Settings read-only.
 * Settings are restored at the end. Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-incentive.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const XLSX = require('xlsx')
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9353
const SAMPLE = join(ROOT, 'tmp', 'INSENTIF OKTOBER 2026.xlsx')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-incentive-e2e-'))
const downloads = join(work, 'downloads')
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

// KPI Subcon file in the SiCepat shape (gerai from the DATAHUB seed).
const H = ['PERIODE', 'VENDOR', 'GRANULAR_AREA', 'VOLUME_SLA_MEET', 'VOLUME_SLA_ALL', 'SLA_PERFORMANCE', 'VOLUME_COD_TF', 'VOLUME_COD_ALL', 'COD_TRANSFERRED_RATE', 'VOLUME_FD', 'VOLUME_FD_ALL', 'FAILED_DELIVERY_RATE', 'VOLUME_BACKLOG', 'VOLUME_BACKLOG_ALL', 'BACKLOG_RATE', 'FILTER_NATIONAL']
const V = '1001770 - CV ANTAR JAMA ADIPURA'
const KPI = join(work, 'kpi subcon e2e.xlsx')
{
  const rows = [
    ['2026-10-01', V, 'A1219003 - Ciamis Banjar LM', 984, 1000, 0.9843, 10, 10, 1, 1, 100, 0.0075, 1, 100, 0.0014, 'NATIONAL'],
    ['2026-10-01', V, 'A1204005 - Tasikmalaya Mangkubumi LM', 981, 1000, 0.9813, 9999, 10000, 0.9999, 1, 100, 0.007, 1, 100, 0.0058, 'NATIONAL'],
    ['2026-10-01', V, 'A1202003 - Garut Tarogong LM', 964, 1000, 0.9641, 10, 10, 1, 1, 100, 0.0074, 4, 100, 0.0376, 'NATIONAL'],
    ['2026-10-01', V, 'A1203010 - Sukabumi Sagaranten LM', 931, 1000, 0.9313, 10, 10, 1, 1, 100, 0.0098, 3, 100, 0.0303, 'NATIONAL'],
    ['2026-10-01', V, 'A1203006 - Sukabumi Sortation', null, null, null, 0, 0, 1, 0, 0, 0, null, null, null, 'NATIONAL'],
    ['2026-10-01', V, 'A0000009 - Gerai E2E Tidak Ada LM', 990, 1000, 0.99, 1, 1, 1, 0, 10, 0, 0, 10, 0, 'NATIONAL'],
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([H, ...rows]), 'Query result')
  writeFileSync(KPI, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))
}

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const setValue = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `incentive-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)
async function setFile(selector, file) {
  const { result } = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` })
  await send('DOM.setFileInputFiles', { objectId: result.objectId, files: [file] })
}

let passed = 0, failed = 0
async function test(name, fn) { try { const r = await fn(); if (r === 'skip') { console.log(`  skip  ${name}`); return } passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function login(user, pass) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await setValue('#username', user); await setValue('#password', pass)
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/') || location.pathname === '/no-access'`, `login ${user}`)
}
async function calculate() {
  await setFile('[data-testid="incentive-file"]', KPI)
  await waitFor(`document.querySelector('[data-testid="incentive-file-name"]').innerText.includes('kpi subcon e2e')`, 'file chosen')
  await click('[data-testid="incentive-calculate"]')
  await waitFor(`!!document.querySelector('[data-testid="incentive-table"]')`, 'result table')
}

let original = null
let financeRoleId = null
let financeOriginalPerms = null

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('DOM.enable')
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }).catch(() => send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }))
  console.log(`Insentif browser E2E against ${BASE}\n`)

  await login('superadmin', 'admin123')
  original = (await api('GET', '/api/incentive/settings')).json

  try {
    await test('Super Admin: sidebar entry; Calculate → summary, INSENTIF per AREA (Master Data), tabs', async () => {
      await go('/ops/incentive', `!!document.querySelector('[data-testid="incentive-calculate"]')`, 'incentive page')
      assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Insentif')`), 'sidebar item')
      await calculate()
      const areas = await ev(`[...document.querySelectorAll('[data-testid="incentive-area"]')].map((r) => r.dataset.area)`)
      assert(JSON.stringify(areas) === JSON.stringify(['GARUT', 'SUKABUMI', 'TASIKMALAYA']), `areas ${areas}`)
      const gerai = await ev(`[...document.querySelectorAll('[data-testid="incentive-gerai"]')].map((r) => r.innerText.split('\\t')[0].trim())`)
      assert(gerai.length === 4 && gerai.includes('Ciamis Banjar LM') && gerai.includes('Sukabumi Sagaranten LM'), `gerai ${gerai}`)
      assert((await ev(`document.querySelector('[data-testid="incentive-sum-gerai"]').innerText`)).includes('4'), 'gerai card')
      assert((await ev(`document.querySelector('[data-testid="incentive-period"]').value`)) === 'OKTOBER 2026', 'period from PERIODE')
      // TASIKMALAYA on the KPI matrix: Banjar 1.500.000, Mangkubumi 1.300.000 (COD 99.99% → tier 2).
      const tasik = await ev(`[...document.querySelectorAll('[data-testid="incentive-gerai"]')].filter((r) => /Banjar|Mangkubumi/.test(r.innerText)).map((r) => r.children[3].innerText)`)
      assert(JSON.stringify(tasik) === JSON.stringify(['Rp 1.500.000', 'Rp 1.300.000']), `kpi scheme ${tasik}`)
      // Sagaranten 93.13% < 95% gate: red, no COD incentive.
      const sag = await ev(`(() => { const r = [...document.querySelectorAll('[data-testid="incentive-gerai"]')].find((x) => /Sagaranten/.test(x.innerText)); return { coord: r.children[3].innerText, cod: r.children[5].innerText, red: r.children[1].className.includes('rose') } })()`)
      assert(sag.coord === '-' && sag.cod === '-' && sag.red, JSON.stringify(sag))
      await shot('result')
    })

    await test('BREAKDOWN TSI tab (tier per component) and "not calculated" tab with reasons', async () => {
      await click('[data-testid="incentive-tab-bd-TSI"]')
      await waitFor(`document.querySelectorAll('[data-testid="incentive-breakdown-row"]').length === 2`, 'breakdown rows')
      assert((await ev(`document.querySelector('[data-testid="incentive-breakdown-row"]').innerText`)).includes('Ciamis Banjar LM'), 'highest total first')
      await ev(`[...document.querySelectorAll('[role="tab"]')].find((b) => b.dataset.testid === 'incentive-tab-skipped').click()`)
      await waitFor(`!!document.querySelector('[data-testid="incentive-skipped"]')`, 'skipped table')
      const reasons = await ev(`[...document.querySelectorAll('[data-testid="incentive-skipped"] tbody tr')].map((r) => r.dataset.reason).sort()`)
      assert(JSON.stringify(reasons) === JSON.stringify(['not_last_mile', 'unknown_gerai']), `reasons ${reasons}`)
      await shot('skipped')
    })

    await test('Settings: import the previous INSENTIF workbook → save → DISTRIC COORD in the result', async () => {
      if (!existsSync(SAMPLE)) return 'skip'
      await click('[data-testid="incentive-settings-btn"]')
      await waitFor(`!!document.querySelector('[data-testid="incentive-settings"]')`, 'settings dialog')
      await setFile('[data-testid="incentive-import-input"]', SAMPLE)
      await waitFor(`!!document.querySelector('[data-testid="incentive-import-notice"]')`, 'import notice')
      assert((await ev(`document.querySelectorAll('[data-testid="incentive-coordinator"]').length`)) === 6, 'six coordinators')
      // Matrix laid out like MATRICS: TIER 1–3 with the template conditions, no weight inputs.
      const matrix = await ev(`(() => {
        const m = document.querySelector('[data-testid="incentive-matrix"]')
        const byId = (prefix, id) => document.querySelector('[data-testid="' + prefix + id + '"]')
        return {
          tiers: [...m.querySelectorAll('thead tr:nth-child(2) th')].map((th) => th.innerText.trim()).filter(Boolean),
          cond: ['sla-1', 'sla-2', 'sla-3', 'cod-1', 'cod-2', 'fd-2', 'fd-3', 'backlog-3'].map((id) => byId('incentive-cond-', id).innerText.trim()),
          fees: ['sla-3', 'cod-2'].map((id) => byId('incentive-fee-', id).value),
          weight: /weight|bobot/i.test(m.innerText),
        }
      })()`)
      assert(matrix.tiers.length === 11 && matrix.tiers.filter((x) => x === 'TIER 3').length === 3, `tiers ${matrix.tiers}`)
      assert(JSON.stringify(matrix.cond) === JSON.stringify(['≥ 96.00%', '> 95.00%  -  ≤95.99%', '< 95.99%', '100.00%', '≤ 99.99%', '> 1.00%  -  ≤1.50%', '< 1.50%', '< 2.25%']), `conditions ${JSON.stringify(matrix.cond)}`)
      assert(JSON.stringify(matrix.fees) === JSON.stringify(['0', '0']) && !matrix.weight, JSON.stringify(matrix))
      // The dialog body scrolls (long content) and Save stays visible in the footer.
      const scroll = await ev(`(() => { const b = document.querySelector('[data-testid="incentive-settings-body"]'); const before = b.scrollTop; b.scrollTop = b.scrollHeight; const save = document.querySelector('[data-testid="incentive-settings-save"]').getBoundingClientRect(); return { overflow: b.scrollHeight > b.clientHeight, moved: b.scrollTop > before, saveVisible: save.bottom <= innerHeight && save.top >= 0 } })()`)
      assert(scroll.overflow && scroll.moved && scroll.saveVisible, `settings scroll ${JSON.stringify(scroll)}`)
      await ev(`document.querySelector('[data-testid="incentive-settings-body"]').scrollTop = 0`)
      await shot('settings')
      await click('[data-testid="incentive-settings-save"]')
      await waitFor(`!document.querySelector('[data-testid="incentive-settings"]') && document.querySelector('[data-testid="incentive-message"]')?.innerText.includes('Settings saved')`, 'saved')
      await waitFor(`!!document.querySelector('[data-testid="incentive-table"]')`, 'recalculated')
      await click('[data-testid="incentive-tab-district"]')
      await waitFor(`!!document.querySelector('[data-testid="incentive-district"]')`, 'district table')
      const txt = await ev(`document.querySelector('[data-testid="incentive-district"]').innerText`)
      assert(/Banjar/.test(txt) && /Grand Total/.test(txt), txt.slice(0, 200))
      // ASSCORD from the sample (Mangkubumi) now paid.
      await click('[data-testid="incentive-tab-insentif"]')
      await waitFor(`!!document.querySelector('[data-testid="incentive-table"]')`, 'insentif tab')
      const ass = await ev(`[...document.querySelectorAll('[data-testid="incentive-gerai"]')].find((r) => /Mangkubumi/.test(r.innerText)).children[4].innerText`)
      assert(ass === 'Rp 800.000', `asscord ${ass}`)
    })

    await test('Download .xlsx → file with the INSENTIF sheets', async () => {
      await click('[data-testid="incentive-export"]')
      await waitFor(`document.querySelector('[data-testid="incentive-message"]')?.innerText.includes('downloaded')`, 'exported message')
      let file = ''
      for (let i = 0; i < 50 && !file; i++) { file = (existsSync(downloads) ? readdirSync(downloads) : []).find((f) => f.endsWith('.xlsx')) || ''; if (!file) await sleep(200) }
      assert(file === 'INSENTIF OKTOBER 2026.xlsx', `download ${file}`)
      const wb = XLSX.readFile(join(downloads, file))
      assert(JSON.stringify(wb.SheetNames) === JSON.stringify(['Query result', 'INSENTIF', 'BREAKDOWN INSENTIF TSI', 'MATRICS']), wb.SheetNames.join())
      assert(XLSX.utils.sheet_to_json(wb.Sheets['Query result']).length === 6, 'all KPI rows kept')
    })

    await test('Master Data → Wilayah shows the DATAHUB dest code', async () => {
      await go('/ops/master-data/wilayah', `document.body.innerText.toUpperCase().includes('DATAHUB DEST CODE')`, 'wilayah tab')
      await waitFor(`document.body.innerText.includes('TSI') && document.body.innerText.includes('GRT')`, 'codes listed')
    })

    await test('incentive.view only: no Download button, Settings read-only', async () => {
      const roles = (await api('GET', '/api/access-management/roles')).json
      const fin = (roles.roles || roles).find((r) => r.name === 'finance')
      financeRoleId = fin.id
      const perms = (await api('GET', `/api/access-management/roles/${fin.id}/permissions`)).json
      financeOriginalPerms = perms.permissions || perms.granted || perms.keys || []
      const r = await api('PUT', `/api/access-management/roles/${fin.id}/permissions`, { permissions: [...financeOriginalPerms, 'incentive.view'] })
      assert(r.status === 200, `grant ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
      await login('finance', 'admin123')
      await go('/ops/incentive', `!!document.querySelector('[data-testid="incentive-calculate"]')`, 'incentive page (finance)')
      await calculate()
      assert(!(await ev(`!!document.querySelector('[data-testid="incentive-export"]')`)), 'no export button')
      await click('[data-testid="incentive-settings-btn"]')
      await waitFor(`!!document.querySelector('[data-testid="incentive-settings"]')`, 'settings dialog')
      assert(await ev(`!document.querySelector('[data-testid="incentive-settings-save"]') && !document.querySelector('[data-testid="incentive-import"]')`), 'read-only')
    })
  } finally {
    try {
      await login('superadmin', 'admin123')
      if (original) await api('PUT', '/api/incentive/settings', { matrix: original.matrix, areas: original.areas.map((a) => ({ wilayah_id: a.wilayah_id, scheme: a.scheme })), coordinators: original.coordinators, asscordHubIds: original.asscordHubIds })
      if (financeRoleId && financeOriginalPerms) await api('PUT', `/api/access-management/roles/${financeRoleId}/permissions`, { permissions: financeOriginalPerms })
    } catch (e) { console.log('  cleanup failed:', e.message) }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
