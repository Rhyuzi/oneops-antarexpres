/**
 * Browser E2E: employee self-service detail form + fill status in Data Karyawan.
 *   Phone viewport, NOT logged in: /form-karyawan opens (no redirect to login),
 *   no horizontal scrolling; search by name → confirm with the full NIK (wrong
 *   NIK refused) → field errors (BRI account length, tanggungan not a whole
 *   number, photos missing) → valid submit with KTP / KK files → done; searching
 *   again shows "already filled in" and the form is locked.
 *   A photo over 2 MB is refused as soon as it is chosen (no preview, not sent).
 *   After the submit, choosing the name again shows "already filled in" at once
 *   (no NIK step, no form).
 *   Super Admin (laptop viewport): badge "Filled in", summary, status filter,
 *   detail dialog (fields, Data Warrior folder <EMPLOYEE_DOCUMENT_FOLDER>/<Nama>),
 *   reopen → "Reopened"; Hold Pembayaran: place → red HOLD badge + count,
 *   payment recap lists the employee under HOLD, release → badge gone;
 *   the public form still opens while logged in.
 * Start the server with EMPLOYEE_DOCUMENT_FOLDER="ZZTEST Archive/data karyawan" so the real
 * Archive folder is untouched. Uploaded R2 objects, folders and the ZZE
 * employee are deleted at the end. Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 EMPLOYEE_DOCUMENT_FOLDER="ZZTEST Archive/data karyawan" node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-employee-detail.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9355
const TEST_ROOT = 'ZZTEST Archive'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-employee-detail-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

const BIG_PDF = join(work, 'kk-besar.pdf')
writeFileSync(BIG_PDF, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2 * 1024 * 1024 + 10, 0x20)]))
const KTP = join(work, 'ktp.png')
const KK = join(work, 'kk.png')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
writeFileSync(KTP, PNG)
writeFileSync(KK, PNG)

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const setValue = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const setSelect = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(String(v))}; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`)
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); writeFileSync(join(process.env.SCREENSHOT_DIR, `employee-form-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
async function setFile(selector, file) {
  const { result } = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` })
  await send('DOM.setFileInputFiles', { objectId: result.objectId, files: [file] })
}
const phone = () => send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
const laptop = () => send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false })
const noHorizontalScroll = () => ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`)

let passed = 0, failed = 0
async function test(name, fn) { try { await fn(); passed++; console.log(`  ok    ${name}`) } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

async function login(user, pass) {
  await send('Network.clearBrowserCookies')
  await go('/login', `!!document.querySelector('#username')`, 'login page')
  await ev(`localStorage.setItem('oneops.locale', 'en')`)
  await setValue('#username', user); await setValue('#password', pass)
  await ev(`document.querySelector('form').requestSubmit()`)
  await waitFor(`location.pathname.startsWith('/ops/')`, `login ${user}`)
}

const { query, pool } = require('../server/db')
const r2 = require('../server/r2')
let employeeId = 0

async function setup() {
  await cleanup()
  const [hub] = await query("SELECT id FROM loader_hub_kota WHERE hub_key = 'tasikmalayamangkubumilm'")
  const [wil] = await query("SELECT id FROM master_wilayah WHERE dest_code = 'TSI'")
  const b = await query("INSERT INTO employee_branches (name, name_key, hub_id, wilayah_id) VALUES ('ZZE2E - MANGKUBUMI', 'zze2emangkubumi', ?, ?)", [hub.id, wil.id])
  const d = await query("INSERT INTO employee_departments (branch_id, name, name_key) VALUES (?, 'SC - SECURITY', 'sc - security')", [b.insertId])
  employeeId = Number((await query("INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id) VALUES ('ZZE77001', 'Zze Form Satu', ?, ?, ?, ?)", [b.insertId, d.insertId, hub.id, wil.id])).insertId)
}
async function cleanup() {
  const folders = (await query(
    `SELECT f.id FROM storage_folders f WHERE f.name = ? AND f.parent_id IS NULL
      UNION SELECT c.id FROM storage_folders c JOIN storage_folders p ON p.id = c.parent_id WHERE p.name = ? AND p.parent_id IS NULL
      UNION SELECT g.id FROM storage_folders g JOIN storage_folders c ON c.id = g.parent_id JOIN storage_folders p ON p.id = c.parent_id WHERE p.name = ? AND p.parent_id IS NULL`,
    [TEST_ROOT, TEST_ROOT, TEST_ROOT]
  )).map((f) => Number(f.id))
  if (folders.length) {
    const files = await query(`SELECT object_key FROM storage_files WHERE folder_id IN (${folders.join(',')})`)
    const out = await r2.deleteObjects(files.map((f) => f.object_key))
    if (out.failed.length) console.log(`  cleanup: ${out.failed.length} R2 object(s) not deleted`)
  }
  await query("DELETE FROM employees WHERE nik LIKE 'ZZE%'")
  if (folders.length) {
    await query(`DELETE v FROM storage_file_versions v JOIN storage_files f ON f.id = v.file_id WHERE f.folder_id IN (${folders.join(',')})`)
    await query(`DELETE FROM storage_files WHERE folder_id IN (${folders.join(',')})`)
    for (let i = 0; i < 3; i++) await query(`DELETE FROM storage_folders WHERE id IN (${folders.join(',')}) AND id NOT IN (SELECT parent_id FROM (SELECT parent_id FROM storage_folders WHERE parent_id IS NOT NULL) x)`)
  }
  await query("DELETE d FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key LIKE 'zze2e%'")
  await query("DELETE FROM employee_branches WHERE name_key LIKE 'zze2e%'")
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('DOM.enable')
  console.log(`Employee detail form browser E2E against ${BASE}\n`)
  await setup()

  try {
    await test('phone, not logged in: form opens without login, search by name, confirm with the full NIK', async () => {
      await send('Network.clearBrowserCookies')
      await phone()
      await go('/form-karyawan', `!!document.querySelector('[data-testid="ef-q"]')`, 'public form')
      await ev(`localStorage.setItem('oneops.locale', 'en')`)
      await go('/form-karyawan', `!!document.querySelector('[data-testid="ef-q"]')`, 'public form (en)')
      assert(await ev(`location.pathname === '/form-karyawan'`), 'not redirected to login')
      assert(await noHorizontalScroll(), 'no horizontal scroll on the phone (search)')
      await setValue('[data-testid="ef-q"]', 'zze form')
      await click('[data-testid="ef-search"]')
      await waitFor(`!!document.querySelector('[data-testid="ef-result-${employeeId}"]')`, 'result')
      const row = await text(`[data-testid="ef-result-${employeeId}"]`)
      assert(row.includes('Zze Form Satu') && row.includes('ZZE•••001') && row.includes('ZZE2E - MANGKUBUMI') && row.includes('not filled in') && !row.includes('ZZE77001'), `result: ${row}`)
      await click(`[data-testid="ef-result-${employeeId}"]`)
      await waitFor(`!!document.querySelector('[data-testid="ef-nik"]')`, 'confirm step')
      await setValue('[data-testid="ef-nik"]', 'ZZE77002')
      await click('[data-testid="ef-verify"]')
      await waitFor(`(document.querySelector('[data-testid="ef-error"]') || {}).innerText === 'The NIK does not match the selected employee.'`, 'wrong NIK refused')
      await setValue('[data-testid="ef-nik"]', 'zze77001')
      await click('[data-testid="ef-verify"]')
      await waitFor(`!!document.querySelector('[data-testid="ef-step-form"] form')`, 'form step')
      assert(await noHorizontalScroll(), 'no horizontal scroll on the phone (form)')
      await shot('phone-form')
    })

    await test('field validation: required fields, BRI needs 15 digits, tanggungan must be a whole number, photos required', async () => {
      assert(await ev(`document.querySelector('[data-testid="ef-rek"]').disabled`), 'account number disabled until a bank is chosen')
      await click('[data-testid="ef-submit"]')
      await waitFor(`(document.querySelector('[data-testid="ef-err-alamat"]') || {}).innerText === 'Address is required.'`, 'required errors')
      await click('[data-testid="ef-bank-BRI"]')
      await waitFor(`!document.querySelector('[data-testid="ef-rek"]').disabled`, 'account enabled after bank')
      await setValue('[data-testid="ef-rek"]', '1234567890')
      await setValue('[data-testid="ef-tanggungan"]', '1.5')
      await click('[data-testid="ef-submit"]')
      await waitFor(`(document.querySelector('[data-testid="ef-err-rek"]') || {}).innerText === 'A BRI account number has 15 digits.'`, 'BRI length')
      assert((await text('[data-testid="ef-err-tanggungan"]')) === 'Use a whole number (0, 1, 2, …).', 'tanggungan integer')
      assert((await text('[data-testid="ef-photo-ktp"]')).includes('KTP photo is required.'), 'KTP required')
    })

    await test('a photo over 2 MB is refused when chosen: clear message, no preview, nothing kept', async () => {
      await setFile('[data-testid="ef-file-kk"]', BIG_PDF)
      await waitFor(`(document.querySelector('[data-testid="ef-photo-kk"]') || {}).innerText?.includes('The file is larger than 2 MB.')`, '2 MB message')
      assert((await text('[data-testid="ef-photo-kk"]')).includes('No photo yet'), 'file not kept')
    })

    await test('valid submit with KTP / KK files → done; searching again shows "already filled in" and the form is locked', async () => {
      await setValue('[data-testid="ef-alamat"]', 'Jl. Mangkubumi No. 12 RT 01/02')
      await waitFor(`!document.querySelector('[data-testid="ef-err-alamat"]')`, 'error cleared while typing')
      await setValue('[data-testid="ef-kecamatan"]', 'Mangkubumi')
      await setValue('[data-testid="ef-kabupaten"]', 'Kota Tasikmalaya')
      await setValue('[data-testid="ef-email"]', 'zze.form@example.com')
      await setValue('[data-testid="ef-wa"]', '0812 3456 7890')
      await setSelect('[data-testid="ef-status"]', 'belum_kawin')
      await setValue('[data-testid="ef-tanggungan"]', '0')
      await click('[data-testid="ef-bank-BCA"]')
      await waitFor(`document.querySelector('[data-testid="ef-rek"]').value === ''`, 'account reset on bank change')
      await setValue('[data-testid="ef-rek"]', '1234567890')
      await setFile('[data-testid="ef-file-ktp"]', KTP)
      await setFile('[data-testid="ef-file-kk"]', KK)
      await waitFor(`!!document.querySelector('[data-testid="ef-photo-ktp"] img') && !!document.querySelector('[data-testid="ef-photo-kk"] img')`, 'photo previews')
      await shot('phone-filled')
      await click('[data-testid="ef-submit"]')
      await waitFor(`!!document.querySelector('[data-testid="ef-step-done"]') || !!document.querySelector('[data-testid="ef-error"]')`, 'submitted', 40000)
      assert(await ev(`!!document.querySelector('[data-testid="ef-step-done"]')`), `submit error: ${await text('[data-testid="ef-error"]')}`)
      const [row] = await query("SELECT d.bank, d.no_rekening, d.nomor_wa, f.name AS folder, k.file_name FROM employee_details d JOIN storage_folders f ON f.id = d.folder_id JOIN storage_files k ON k.id = d.ktp_file_id WHERE d.employee_id = ?", [employeeId])
      assert(row && row.bank === 'BCA' && row.no_rekening === '1234567890' && row.nomor_wa === '6281234567890' && row.folder === 'Zze Form Satu' && row.file_name === 'KTP - Zze Form Satu.png', `saved: ${JSON.stringify(row)}`)
      await click('[data-testid="ef-step-done"] button')
      await setValue('[data-testid="ef-q"]', 'ZZE77001')
      await click('[data-testid="ef-search"]')
      await waitFor(`(document.querySelector('[data-testid="ef-result-${employeeId}"]') || {}).innerText?.includes('already filled in')`, 'status filled in search')
      await click(`[data-testid="ef-result-${employeeId}"]`)
      await waitFor(`!!document.querySelector('[data-testid="ef-step-blocked"]')`, 'already filled in — blocked at once')
      const blocked = await text('[data-testid="ef-step-blocked"]')
      assert(blocked.includes('Your details were already submitted') && blocked.includes('contact your admin'), `blocked: ${blocked}`)
      assert(await ev(`!document.querySelector('[data-testid="ef-nik"]') && !document.querySelector('[data-testid="ef-submit"]')`), 'no NIK step, no form')
      await shot('phone-blocked')
    })

    await test('Super Admin (laptop): badge "Filled in", summary, filter; detail dialog with folder; reopen → "Reopened"', async () => {
      await laptop()
      await login('superadmin', 'admin123')
      await go('/ops/employees', `!!document.querySelector('[data-testid="employees-table"]')`, 'employees page')
      await setValue('[data-testid="employees-search"]', 'ZZE77')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('1 ')`, 'search applied')
      await waitFor(`(document.querySelector('[data-testid="employee-status-ZZE77001"]') || {}).innerText === 'Filled in'`, 'badge filled')
      const summaryText = await text('[data-testid="employees-detail-summary"]')
      assert(summaryText.includes('1 of 1 employees filled in their details'), `summary: ${summaryText}`)
      await setSelect('[data-testid="employees-filter-detail"]', 'empty')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('0 ')`, 'filter empty → 0')
      await setSelect('[data-testid="employees-filter-detail"]', 'filled')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('1 ')`, 'filter filled → 1')
      await waitFor(`!!document.querySelector('[data-testid="employee-detail-ZZE77001"]')`, 'detail button')
      await click('[data-testid="employee-detail-ZZE77001"]')
      await waitFor(`!!document.querySelector('[data-testid="detail-fields"]')`, 'detail dialog')
      const fields = await text('[data-testid="detail-fields"]')
      assert(fields.includes('Jl. Mangkubumi No. 12 RT 01/02') && fields.includes('+6281234567890') && fields.includes('Single') && fields.includes('BCA') && fields.includes('1234567890'), `fields: ${fields}`)
      assert((await text('[data-testid="detail-folder"]')) === `${TEST_ROOT}/data karyawan/Zze Form Satu`, 'folder path')
      assert(await ev(`!document.querySelector('[data-testid="detail-open-ktp"]').disabled && !document.querySelector('[data-testid="detail-open-kk"]').disabled`), 'KTP / KK buttons')
      await shot('admin-detail')
      await ev(`window.confirm = () => true`)
      await click('[data-testid="detail-reopen"]')
      await waitFor(`(document.querySelector('[data-testid="employees-message"]') || {}).innerText === 'Detail form of ZZE77001 reopened.'`, 'reopened message')
      await ev(`document.querySelector('[data-testid="employee-detail-dialog"]').parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
      await setSelect('[data-testid="employees-filter-detail"]', '')
      await waitFor(`(document.querySelector('[data-testid="employee-status-ZZE77001"]') || {}).innerText === 'Reopened'`, 'badge reopened')
    })

    await test('Hold Pembayaran: place (fraud) → red HOLD badge + count; payment recap lists it under HOLD; release → badge gone', async () => {
      await go('/ops/employees', `!!document.querySelector('[data-testid="employees-table"]')`, 'employees page')
      await setValue('[data-testid="employees-search"]', 'ZZE77')
      await waitFor(`!!document.querySelector('[data-testid="employee-hold-ZZE77001"]')`, 'hold button')
      assert(await ev(`!document.querySelector('[data-testid="employee-hold-badge-ZZE77001"]')`), 'no badge yet')
      await click('[data-testid="employee-hold-ZZE77001"]')
      await waitFor(`!!document.querySelector('[data-testid="hold-none"]')`, 'hold dialog (not held)')
      await setSelect('[data-testid="hold-category"]', 'fraud')
      await setValue('[data-testid="hold-reason"]', 'pendek')
      await click('[data-testid="hold-place"]')
      await waitFor(`(document.querySelector('[data-testid="employee-hold-dialog"]') || {}).innerText?.includes('At least 10 characters.')`, 'reason too short')
      await setValue('[data-testid="hold-reason"]', 'Indikasi fraud COD Oktober, investigasi')
      await click('[data-testid="hold-place"]')
      await waitFor(`!!document.querySelector('[data-testid="hold-active"]')`, 'hold active')
      await shot('hold-dialog')
      await ev(`document.querySelector('[data-testid="employee-hold-dialog"]').parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
      await waitFor(`!!document.querySelector('[data-testid="employee-hold-badge-ZZE77001"]')`, 'red HOLD badge')
      assert((await text('[data-testid="employee-hold-badge-ZZE77001"]')).trim() === 'HOLD', 'badge text')
      assert((await text('[data-testid="employees-held-count"]')).includes('1 on payment hold'), 'held count')
      await shot('hold-list')
      await click('[data-testid="employees-recap"]')
      await waitFor(`!!document.querySelector('[data-testid="recap-held-list"]')`, 'recap with held list')
      assert((await text('[data-testid="recap-held-list"]')).includes('ZZE77001') && (await text('[data-testid="recap-held-list"]')).includes('Fraud'), 'held in recap')
      await shot('recap')
      await ev(`document.querySelector('[data-testid="employee-recap-dialog"]').parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
      await click('[data-testid="employee-hold-badge-ZZE77001"]')
      await waitFor(`!!document.querySelector('[data-testid="hold-note"]')`, 'release form')
      await setValue('[data-testid="hold-note"]', 'Sudah diverifikasi Finance, aman dibayar')
      await ev(`window.confirm = () => true`)
      await click('[data-testid="hold-release"]')
      await waitFor(`!!document.querySelector('[data-testid="hold-none"]') && document.querySelector('[data-testid="hold-history"]').innerText.includes('Sudah diverifikasi Finance')`, 'released + history')
      await ev(`document.querySelector('[data-testid="employee-hold-dialog"]').parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
      await waitFor(`!document.querySelector('[data-testid="employee-hold-badge-ZZE77001"]')`, 'badge gone')
    })

    await test('the public form also opens while logged in', async () => {
      await go('/form-karyawan', `!!document.querySelector('[data-testid="ef-q"]')`, 'public form while logged in')
      assert(await ev(`location.pathname === '/form-karyawan'`), 'not redirected')
    })
  } finally {
    try { await cleanup() } catch (e) { console.log('  cleanup failed:', e.message) }
    await pool.end()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
