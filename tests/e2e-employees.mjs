/**
 * Browser E2E: Data Karyawan.
 *   Super Admin: sidebar entry; Bulk upload a Finance-format file (note row +
 *   merged header) → preview with reasons (cabang not registered) → "create
 *   missing cabang & departments" → valid / invalid counts, cabang → hub
 *   mapping → Save → only the valid rows are saved, invalid ones stay listed;
 *   Add employee: department choices follow the cabang, hub/wilayah shown,
 *   duplicate NIK refused; Cabang & departments: add a department, wilayah
 *   locked to the hub DEST CODE; Edit an employee (prefilled, departments
 *   follow the new cabang) and Delete it.
 *   A user with employee.view only: list visible, no create / upload / cabang /
 *   edit / delete buttons, and the API refuses edit / delete (403).
 * Everything created uses the ZZE prefix and is deleted at the end; the finance
 * role permissions are restored. Node >= 22, local Chrome.
 *
 *   npm run build && EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/e2e-employees.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const XLSX = require('xlsx')
const BASE = process.env.BASE_URL || 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9354
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const work = mkdtempSync(join(tmpdir(), 'oneops-employees-e2e-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' })

// Finance layout: note row, header merged over two rows, data from row 4.
const FILE = join(work, 'data karyawan e2e.xlsx')
{
  const rows = [
    ['ZZE001', 'Satu E2E', 'ZZE2E  - MANGKUBUMI', 'A1 - LAST MILE KOORDINATOR '], // row 4
    ['ZZE002', 'Dua E2E', 'ZZE2E - MANGKUBUMI', 'SC - SECURITY'], // row 5
    ['ZZE003', 'Tiga E2E', 'ZZE2E - TAROGONG', '2 - LAST MILE SIGESIT CPD'], // row 6
    ['', 'Tanpa NIK', 'ZZE2E - TAROGONG', '2 - LAST MILE SIGESIT CPD'], // row 7 invalid
    ['ZZE001', 'Dobel', 'ZZE2E - MANGKUBUMI', 'SC - SECURITY'], // row 8 invalid (dup)
  ]
  const ws = XLSX.utils.aoa_to_sheet([['Catatan : tanda * wajib diisi'], ['NO', 'NO INDUK KARYAWAN', 'NAMA KARYAWAN', 'NAMA CABANG', 'NAMA DEPARTEMEN'], [], ...rows.map((r, i) => [String(i + 1), ...r])])
  ws['!merges'] = [0, 1, 2, 3, 4].map((c) => ({ s: { r: 1, c }, e: { r: 2, c } }))
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
  writeFileSync(FILE, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))
}

let ws, seq = 0
const pend = new Map()
const send = (method, params = {}) => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((res, rej) => pend.set(i, { res, rej })) }
const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
const waitFor = async (e, label, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(e).catch(() => false)) return; await sleep(80) } throw new Error('timeout: ' + label) }
const setValue = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
const setSelect = (sel, v) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(String(v))}; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`)
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`)
const shot = async (n) => { if (!process.env.SCREENSHOT_DIR) return; const { data } = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.SCREENSHOT_DIR, `employees-${n}.png`), Buffer.from(data, 'base64')) }
const go = async (path, ready, label) => { await send('Page.navigate', { url: BASE + path }); await waitFor(ready, label) }
const api = (method, url, body) => ev(`(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, ${body ? `body: JSON.stringify(${JSON.stringify(body)})` : ''} }); return { status: r.status, json: await r.json().catch(() => null) } })()`)
async function setFile(selector, file) {
  const { result } = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` })
  await send('DOM.setFileInputFiles', { objectId: result.objectId, files: [file] })
}
/** Option texts of a <select>. */
const options = (sel) => ev(`[...document.querySelectorAll(${JSON.stringify(sel + ' option')})].map((o) => o.textContent.trim())`)
/** Value of the option whose text is `label`. */
const optionValue = (sel, label) => ev(`([...document.querySelectorAll(${JSON.stringify(sel + ' option')})].find((o) => o.textContent.trim() === ${JSON.stringify(label)}) || {}).value || ''`)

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
const openPage = () => go('/ops/employees', `!!document.querySelector('[data-testid="employees-table"]')`, 'employees page')

let financeRoleId = null
let financeOriginalPerms = null

async function cleanupDb() {
  const { query, pool } = require('../server/db')
  await query("DELETE FROM employees WHERE nik LIKE 'ZZE%'")
  await query("DELETE d FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key LIKE 'zze2e%'")
  await query("DELETE FROM employee_branches WHERE name_key LIKE 'zze2e%'")
  await pool.end()
}

async function main() {
  let u = ''
  for (let i = 0; i < 50 && !u; i++) { try { u = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl || '' } catch {} if (!u) await sleep(200) }
  ws = new WebSocket(u)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result) } })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('DOM.enable')
  console.log(`Data Karyawan browser E2E against ${BASE}\n`)

  await login('superadmin', 'admin123')

  try {
    await test('Super Admin: sidebar entry, buttons, empty list for the test prefix', async () => {
      await openPage()
      assert(await ev(`[...document.querySelectorAll('aside a')].some((a) => a.innerText.trim() === 'Data Karyawan')`), 'sidebar item')
      await waitFor(`!!document.querySelector('[data-testid="employees-add"]') && !!document.querySelector('[data-testid="employees-bulk"]') && !!document.querySelector('[data-testid="employees-branches"]')`, 'buttons (after meta)')
      await setValue('[data-testid="employees-search"]', 'ZZE')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('0 ')`, 'no ZZE employees yet')
    })

    await test('Bulk upload: preview with reasons → create missing cabang → save valid rows only', async () => {
      await click('[data-testid="employees-bulk"]')
      await waitFor(`!!document.querySelector('[data-testid="employee-bulk-dialog"]')`, 'bulk dialog')
      const body = await ev(`getComputedStyle(document.querySelector('[data-testid="bulk-body"]')).overflowY`)
      assert(body === 'auto', `bulk body scrolls (${body})`)
      await setFile('[data-testid="bulk-file"]', FILE)
      await waitFor(`!!document.querySelector('[data-testid="bulk-total"]')`, 'preview')
      assert((await text('[data-testid="bulk-total"]')) === '5', 'total 5')
      assert((await text('[data-testid="bulk-valid"]')) === '0', `valid without createMissing: ${await text('[data-testid="bulk-valid"]')}`)
      const reasons = await text('[data-testid="bulk-reasons-4"]')
      assert(reasons.includes('Cabang not registered yet (would map to Tasikmalaya Mangkubumi LM)'), `row 4 reason: ${reasons}`)
      assert((await text('[data-testid="bulk-reasons-7"]')).includes('NO INDUK KARYAWAN is empty'), 'row 7 reason')
      assert((await text('[data-testid="bulk-reasons-8"]')).includes('NIK appears twice in the file (first on row 4)'), 'row 8 reason')
      assert(await ev(`document.querySelector('[data-testid="bulk-save"]').disabled`), 'save disabled without valid rows')
      await shot('bulk-preview')

      await click('[data-testid="bulk-create-missing"]')
      await waitFor(`document.querySelector('[data-testid="bulk-valid"]').innerText === '3'`, 'revalidated with createMissing')
      assert((await text('[data-testid="bulk-invalid"]')) === '2', 'invalid 2')
      assert((await text('[data-testid="bulk-new-branches"]')) === '2', 'new cabang 2')
      assert((await text('[data-testid="bulk-new-departments"]')) === '3', 'new departments 3')
      const mapping = await text('[data-testid="bulk-branch-mapping"]')
      assert(mapping.includes('ZZE2E - MANGKUBUMI') && mapping.includes('Tasikmalaya Mangkubumi LM') && mapping.includes('ZZE2E - TAROGONG') && mapping.includes('Garut Tarogong LM') && mapping.includes('Garut'), `mapping: ${mapping}`)
      assert((await text('[data-testid="bulk-save"]')).includes('Save 3 valid row(s)'), 'save label')
      await click('[data-testid="bulk-save"]')
      await waitFor(`!!document.querySelector('[data-testid="bulk-result"]')`, 'saved')
      const result = await text('[data-testid="bulk-result"]')
      assert(result.includes('3 employee(s) saved, 2 row(s) not saved, 2 new cabang, 3 new department(s)'), `result: ${result}`)
      const left = await ev(`[...document.querySelectorAll('[data-testid^="bulk-row-"]')].map((r) => r.dataset.testid)`)
      assert(JSON.stringify(left) === JSON.stringify(['bulk-row-7', 'bulk-row-8']), `left: ${left}`)
      assert(await ev(`!!document.querySelector('[data-testid="bulk-download-invalid"]')`), 'download invalid rows')
      await shot('bulk-saved')
      await ev(`document.querySelector('[data-testid="employee-bulk-dialog"]').parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
      await waitFor(`!document.querySelector('[data-testid="employee-bulk-dialog"]')`, 'bulk dialog closed')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('3 ')`, 'list has 3 ZZE employees')
      const rows = await text('[data-testid="employees-table"] tbody')
      assert(rows.includes('ZZE2E - MANGKUBUMI') && rows.includes('Tasikmalaya Mangkubumi LM') && rows.includes('Tasikmalaya') && rows.includes('bulk upload'), 'row shows cabang, hub, wilayah')
    })

    await test('Add employee: departments follow the cabang, hub/wilayah shown, duplicate NIK refused', async () => {
      await click('[data-testid="employees-add"]')
      await waitFor(`!!document.querySelector('[data-testid="employee-create-dialog"]')`, 'create dialog')
      assert(await ev(`document.querySelector('[data-testid="emp-department"]').disabled`), 'department disabled before cabang')
      const tarogong = await optionValue('[data-testid="emp-branch"]', 'ZZE2E - TAROGONG')
      const mangkubumi = await optionValue('[data-testid="emp-branch"]', 'ZZE2E - MANGKUBUMI')
      assert(tarogong && mangkubumi, 'both cabang offered')
      await setSelect('[data-testid="emp-branch"]', mangkubumi)
      await waitFor(`document.querySelectorAll('[data-testid="emp-department"] option').length === 3`, 'Mangkubumi departments')
      let opts = await options('[data-testid="emp-department"]')
      assert(opts.includes('A1 - LAST MILE KOORDINATOR') && opts.includes('SC - SECURITY') && !opts.includes('2 - LAST MILE SIGESIT CPD'), `Mangkubumi options: ${opts}`)
      await setSelect('[data-testid="emp-branch"]', tarogong)
      await waitFor(`document.querySelectorAll('[data-testid="emp-department"] option').length === 2`, 'Tarogong departments')
      opts = await options('[data-testid="emp-department"]')
      assert(opts.includes('2 - LAST MILE SIGESIT CPD') && !opts.includes('SC - SECURITY'), `Tarogong options: ${opts}`)
      assert((await text('[data-testid="emp-branch-ref"]')) === 'Hub: Garut Tarogong LM · Wilayah: Garut', 'hub/wilayah of the cabang')
      await setValue('[data-testid="emp-nik"]', 'zze001')
      await setValue('[data-testid="emp-name"]', 'Dobel Manual')
      await setSelect('[data-testid="emp-department"]', await optionValue('[data-testid="emp-department"]', '2 - LAST MILE SIGESIT CPD'))
      await click('[data-testid="emp-save"]')
      await waitFor(`(document.querySelector('[data-testid="emp-error"]') || {}).innerText === 'This NO INDUK KARYAWAN is already registered.'`, 'duplicate NIK refused')
      await setValue('[data-testid="emp-nik"]', 'ZZE010')
      await click('[data-testid="emp-save"]')
      await waitFor(`!document.querySelector('[data-testid="employee-create-dialog"]')`, 'saved + closed')
      await waitFor(`(document.querySelector('[data-testid="employees-message"]') || {}).innerText === 'Employee ZZE010 added.'`, 'message')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('4 ')`, '4 ZZE employees')
    })

    await test('Cabang & departments: add a department, wilayah locked to the hub DEST CODE', async () => {
      await click('[data-testid="employees-branches"]')
      await waitFor(`!!document.querySelector('[data-testid="branches-table"]')`, 'branches dialog')
      const id = await ev(`(() => { const row = [...document.querySelectorAll('[data-testid^="branch-"]')].find((r) => r.innerText.includes('ZZE2E - TAROGONG')); return row ? row.dataset.testid.replace('branch-', '') : '' })()`)
      assert(id, 'Tarogong row')
      const row = await text(`[data-testid="branch-${id}"]`)
      assert(row.includes('Garut Tarogong LM') && row.includes('Garut') && row.includes('2 - LAST MILE SIGESIT CPD'), `row: ${row}`)
      await setValue(`[data-testid="dept-input-${id}"]`, 'A3 - BRANCH ADMIN STAFF')
      await click(`[data-testid="dept-add-${id}"]`)
      await waitFor(`(document.querySelector('[data-testid="branches-message"]') || {}).innerText === 'Department A3 - BRANCH ADMIN STAFF added to ZZE2E - TAROGONG.'`, 'department added')
      await waitFor(`document.querySelector('[data-testid="branch-${id}"]').innerText.includes('A3 - BRANCH ADMIN STAFF')`, 'chip shown')
      await click('[data-testid="branch-add"]')
      await waitFor(`!!document.querySelector('[data-testid="branch-form"]')`, 'branch form')
      await setSelect('[data-testid="branch-hub"]', await ev(`([...document.querySelectorAll('[data-testid="branch-hub"] option')].find((o) => o.textContent.startsWith('Sukabumi Pusat LM')) || {}).value`))
      await waitFor(`document.querySelector('[data-testid="branch-wilayah"]').disabled`, 'wilayah locked')
      const wil = await ev(`(() => { const s = document.querySelector('[data-testid="branch-wilayah"]'); return s.options[s.selectedIndex].textContent.trim() })()`)
      assert(wil === 'Sukabumi', `wilayah ${wil}`)
      await shot('branches')
    })

    await test('Edit employee (form prefilled, change cabang → departments follow) and delete with confirmation', async () => {
      await openPage()
      await setValue('[data-testid="employees-search"]', 'ZZE')
      await waitFor(`!!document.querySelector('[data-testid="employee-edit-ZZE010"]')`, 'edit button')
      await click('[data-testid="employee-edit-ZZE010"]')
      await waitFor(`!!document.querySelector('[data-testid="employee-create-dialog"]')`, 'edit dialog')
      assert((await text('[data-testid="employee-create-dialog"] h3')) === 'Edit employee', 'edit title')
      assert(await ev(`document.querySelector('[data-testid="emp-nik"]').value === 'ZZE010' && document.querySelector('[data-testid="emp-name"]').value === 'Dobel Manual'`), 'prefilled')
      const deptText = await ev(`(() => { const s = document.querySelector('[data-testid="emp-department"]'); return s.options[s.selectedIndex].textContent.trim() })()`)
      assert(deptText === '2 - LAST MILE SIGESIT CPD', `department prefilled (${deptText})`)
      await setSelect('[data-testid="emp-branch"]', await optionValue('[data-testid="emp-branch"]', 'ZZE2E - MANGKUBUMI'))
      await waitFor(`document.querySelector('[data-testid="emp-department"]').value === '' && [...document.querySelectorAll('[data-testid="emp-department"] option')].some((o) => o.textContent.trim() === 'SC - SECURITY')`, 'department reset + Mangkubumi departments')
      await setSelect('[data-testid="emp-department"]', await optionValue('[data-testid="emp-department"]', 'SC - SECURITY'))
      await setValue('[data-testid="emp-name"]', 'Diubah E2E')
      await click('[data-testid="emp-save"]')
      await waitFor(`!document.querySelector('[data-testid="employee-create-dialog"]') || !!document.querySelector('[data-testid="emp-error"]')`, 'saved')
      assert(!(await ev(`!!document.querySelector('[data-testid="emp-error"]')`)), `edit error: ${await text('[data-testid="emp-error"]')}`)
      await waitFor(`(document.querySelector('[data-testid="employees-message"]') || {}).innerText === 'Employee ZZE010 saved.'`, 'saved message')
      const row = await text('[data-testid="employee-row-ZZE010"]')
      assert(row.includes('Diubah E2E') && row.includes('ZZE2E - MANGKUBUMI') && row.includes('SC - SECURITY') && row.includes('Tasikmalaya Mangkubumi LM'), `row after edit: ${row}`)

      await ev(`window.confirm = () => true`)
      await click('[data-testid="employee-delete-ZZE010"]')
      await waitFor(`(document.querySelector('[data-testid="employees-message"]') || {}).innerText === 'Employee ZZE010 deleted.'`, 'deleted message')
      await waitFor(`!document.querySelector('[data-testid="employee-row-ZZE010"]') && document.querySelector('[data-testid="employees-total"]').innerText.startsWith('3 ')`, 'row gone')
    })

    await test('employee.view only: list visible, no create / upload / cabang / edit / delete buttons', async () => {
      await login('superadmin', 'admin123')
      const roles = (await api('GET', '/api/access-management/roles')).json
      const fin = (roles.roles || roles).find((r) => r.name === 'finance')
      financeRoleId = fin.id
      const perms = (await api('GET', `/api/access-management/roles/${fin.id}/permissions`)).json
      financeOriginalPerms = perms.permissions || perms.granted || perms.keys || []
      const r = await api('PUT', `/api/access-management/roles/${fin.id}/permissions`, { permissions: [...financeOriginalPerms.filter((p) => !p.startsWith('employee.')), 'employee.view'] })
      assert(r.status === 200, `grant ${r.status}`)
      await login('finance', 'admin123')
      await openPage()
      await setValue('[data-testid="employees-search"]', 'ZZE')
      await waitFor(`document.querySelector('[data-testid="employees-total"]').innerText.startsWith('3 ')`, 'finance sees the list')
      await waitFor(`!!document.querySelector('[data-testid="employees-filter-wilayah"] option:nth-child(2)')`, 'meta loaded (wilayah filter)')
      assert(await ev(`!document.querySelector('[data-testid="employees-add"]') && !document.querySelector('[data-testid="employees-bulk"]') && !document.querySelector('[data-testid="employees-branches"]') && !document.querySelector('[data-testid^="employee-edit-"]') && !document.querySelector('[data-testid^="employee-delete-"]')`), 'no buttons')
      const put = await api('PUT', '/api/employees/1', { nik: 'ZZE098', name: 'x', branch_id: 1, department_id: 1 })
      const del = await api('DELETE', '/api/employees/1')
      assert(put.status === 403 && del.status === 403, `edit/delete refused ${put.status}/${del.status}`)
      const post = await api('POST', '/api/employees', { nik: 'ZZE099', name: 'x', branch_id: 1, department_id: 1 })
      assert(post.status === 403, `create refused ${post.status}`)
    })
  } finally {
    try {
      await login('superadmin', 'admin123')
      if (financeRoleId && financeOriginalPerms) await api('PUT', `/api/access-management/roles/${financeRoleId}/permissions`, { permissions: financeOriginalPerms })
    } catch (e) { console.log('  cleanup (permissions) failed:', e.message) }
    try { await cleanupDb() } catch (e) { console.log('  cleanup (db) failed:', e.message) }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  ws.close()
  chrome.kill()
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); chrome.kill(); process.exit(1) })
