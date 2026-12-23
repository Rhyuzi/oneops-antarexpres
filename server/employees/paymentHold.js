"use strict";

/**
 * Hold Pembayaran (migration 022) + payment recap for Finance.
 *
 *   placeHold / releaseHold / holdInfo   employee.payment_hold (history kept)
 *   assertPayable(ids)                   THE guard for any payment flow: throws
 *                                        423 PAYMENT_HOLD when one of the
 *                                        employees has an active hold
 *   paymentRecap(filters) / recapWorkbook(recap)
 *                                        employee.payment_recap: payable employees
 *                                        with bank accounts; held and incomplete
 *                                        ones on their own sheets — a held
 *                                        employee NEVER appears on "Siap Dibayar"
 */

const ExcelJS = require("exceljs");
const { pool, query } = require("../db");
const R = require("./rules");
const H = require("./paymentHoldRules");

const fail = (message, status = 400, code = "INVALID", extra) => Object.assign(new R.EmployeeError(message, status, code), extra || {});
const isDuplicate = (err) => Boolean(err && (err.code === "ER_DUP_ENTRY" || err.errno === 1062));

const HOLD_SELECT = `SELECT h.id, h.employee_id, h.category, h.reason, h.held_at, hu.username AS held_by, h.released_at, ru.username AS released_by, h.release_note
                       FROM employee_payment_holds h
                       LEFT JOIN users hu ON hu.id = h.held_by
                       LEFT JOIN users ru ON ru.id = h.released_by`;

async function employeeRef(id) {
  const [e] = await query("SELECT e.id, e.nik, e.name, b.name AS branch FROM employees e JOIN employee_branches b ON b.id = e.branch_id WHERE e.id = ?", [Number(id)]);
  if (!e) throw fail("Employee not found.", 404, "NOT_FOUND");
  return e;
}

/** Active hold + full history of one employee. */
async function holdInfo(employeeId) {
  const employee = await employeeRef(employeeId);
  const history = await query(`${HOLD_SELECT} WHERE h.employee_id = ? ORDER BY h.held_at DESC, h.id DESC`, [employee.id]);
  return { employee: { id: Number(employee.id), nik: employee.nik, name: employee.name }, active: history.find((h) => !h.released_at) || null, history };
}

async function placeHold(employeeId, input, userId) {
  const employee = await employeeRef(employeeId);
  const { value, errors } = H.validateHold(input);
  if (Object.keys(errors).length) throw fail("Some fields are invalid.", 400, "HOLD_INVALID", { fields: errors });
  try {
    await pool.query("INSERT INTO employee_payment_holds (employee_id, category, reason, held_by, held_at) VALUES (?, ?, ?, ?, NOW())", [employee.id, value.category, value.reason, userId || null]);
  } catch (err) {
    if (isDuplicate(err)) throw fail("This employee's payments are already on hold.", 409, "ALREADY_HELD");
    throw err;
  }
  return { employee, hold: value };
}

async function releaseHold(employeeId, input, userId) {
  const employee = await employeeRef(employeeId);
  const { value, errors } = H.validateRelease(input);
  if (Object.keys(errors).length) throw fail("Some fields are invalid.", 400, "HOLD_INVALID", { fields: errors });
  const [res] = await pool.query(
    "UPDATE employee_payment_holds SET released_at = NOW(), released_by = ?, release_note = ? WHERE employee_id = ? AND released_at IS NULL",
    [userId || null, value.note, employee.id]
  );
  if (!res.affectedRows) throw fail("This employee has no active payment hold.", 409, "NOT_HELD");
  const [last] = await query("SELECT category, reason FROM employee_payment_holds WHERE employee_id = ? ORDER BY released_at DESC, id DESC LIMIT 1", [employee.id]);
  return { employee, note: value.note, hold: last };
}

/**
 * THE payment guard. Call it before ANY payment / disbursement of employees.
 * @throws 423 PAYMENT_HOLD { held: [{ id, nik, name, category, reason }] }
 */
async function assertPayable(employeeIds) {
  const ids = [...new Set((employeeIds || []).map(Number).filter((n) => n > 0))];
  if (!ids.length) return;
  const held = await query(
    `SELECT e.id, e.nik, e.name, h.category, h.reason FROM employee_payment_holds h JOIN employees e ON e.id = h.employee_id
      WHERE h.released_at IS NULL AND h.employee_id IN (${ids.map(() => "?").join(", ")}) ORDER BY e.name`,
    ids
  );
  if (held.length) {
    throw fail(`Payment blocked: ${held.length} employee(s) are on payment hold.`, 423, "PAYMENT_HOLD", { held: held.map((h) => ({ id: Number(h.id), nik: h.nik, name: h.name, category: h.category, reason: h.reason })) });
  }
}

/** Employees with their payment status (filters: wilayahId, branchId). */
async function paymentRecap(params = {}) {
  const where = [];
  const args = [];
  for (const [param, col] of [["wilayahId", "e.wilayah_id"], ["branchId", "e.branch_id"]]) {
    const id = parseInt(params[param], 10);
    if (id > 0) {
      where.push(`${col} = ?`);
      args.push(id);
    }
  }
  const rows = await query(
    `SELECT e.id, e.nik, e.name, b.name AS branch, dp.name AS department, w.name AS wilayah,
            d.bank, d.no_rekening, d.submitted_at AS detail_submitted_at, d.reopened_at AS detail_reopened_at,
            h.id AS hold_id, h.category AS hold_category, h.reason AS hold_reason, h.held_at, hu.username AS held_by
       FROM employees e
       JOIN employee_branches b ON b.id = e.branch_id
       JOIN employee_departments dp ON dp.id = e.department_id
       JOIN master_wilayah w ON w.id = e.wilayah_id
       LEFT JOIN employee_details d ON d.employee_id = e.id
       LEFT JOIN employee_payment_holds h ON h.employee_id = e.id AND h.released_at IS NULL
       LEFT JOIN users hu ON hu.id = h.held_by
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY w.name, b.name, e.name`,
    args
  );
  const out = { payable: [], held: [], incomplete: [] };
  for (const r of rows) {
    const status = H.paymentStatus(r);
    const base = { id: Number(r.id), nik: r.nik, name: r.name, branch: r.branch, department: r.department, wilayah: r.wilayah };
    if (status === "payable") out.payable.push({ ...base, bank: r.bank, no_rekening: r.no_rekening });
    else if (status === "held") out.held.push({ ...base, category: r.hold_category, reason: r.hold_reason, held_at: r.held_at, held_by: r.held_by });
    else out.incomplete.push({ ...base, reason: r.detail_reopened_at ? "reopened" : "no_detail" });
  }
  return { summary: { total: rows.length, payable: out.payable.length, held: out.held.length, incomplete: out.incomplete.length }, ...out };
}

const CATEGORY_LABEL = { fraud: "Fraud", operational: "Masalah operasional", finance: "Masalah keuangan", other: "Lainnya" };
const thin = { style: "thin", color: { argb: "FFBFBFBF" } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

function addSheet(wb, name, title, headers, rows, fill) {
  const ws = wb.addWorksheet(name);
  ws.addRow([title]).font = { bold: true, size: 12 };
  const head = ws.addRow(headers);
  head.eachCell((c) => {
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
    c.border = BORDER;
    c.alignment = { vertical: "middle", wrapText: true };
  });
  rows.forEach((r, i) => {
    const row = ws.addRow([i + 1, ...r]);
    row.eachCell((c) => { c.border = BORDER; });
  });
  ws.columns.forEach((col, i) => { col.width = i === 0 ? 6 : Math.min(48, Math.max(12, ...headers.slice(i, i + 1).map((h) => String(h).length + 2))); });
  ws.views = [{ state: "frozen", ySplit: 2 }];
  return ws;
}

/** Payment recap workbook: Siap Dibayar | HOLD (tertahan) | Belum Lengkap. */
async function recapWorkbook(recap, { generatedBy = "", generatedAt = new Date() } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "AX Core";
  const stamp = generatedAt.toISOString().slice(0, 16).replace("T", " ");
  const payable = addSheet(
    wb,
    "Siap Dibayar",
    `REKAP PEMBAYARAN — SIAP DIBAYAR (${recap.payable.length}) · ${stamp}${generatedBy ? ` · ${generatedBy}` : ""}`,
    ["NO", "NO INDUK KARYAWAN", "NAMA KARYAWAN", "CABANG", "DEPARTEMEN", "WILAYAH", "BANK", "NO REKENING"],
    recap.payable.map((r) => [r.nik, r.name, r.branch, r.department, r.wilayah, r.bank, r.no_rekening]),
    "FF15803D"
  );
  payable.getColumn(8).numFmt = "@"; // account numbers stay text (leading zeros, 15 digits)
  payable.getColumn(3).width = 30;
  payable.getColumn(4).width = 30;
  payable.getColumn(5).width = 34;
  const held = addSheet(
    wb,
    "HOLD (Tertahan)",
    `KARYAWAN DI-HOLD — PEMBAYARAN TERTAHAN, JANGAN DICAIRKAN (${recap.held.length})`,
    ["NO", "NO INDUK KARYAWAN", "NAMA KARYAWAN", "CABANG", "WILAYAH", "KATEGORI HOLD", "ALASAN", "DI-HOLD SEJAK", "DI-HOLD OLEH"],
    recap.held.map((r) => [r.nik, r.name, r.branch, r.wilayah, CATEGORY_LABEL[r.category] || r.category, r.reason, r.held_at, r.held_by || ""]),
    "FFC00000"
  );
  held.getColumn(3).width = 30;
  held.getColumn(7).width = 48;
  held.eachRow((row, n) => { if (n > 2) row.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE2E2" } }; }); });
  const incomplete = addSheet(
    wb,
    "Belum Lengkap",
    `DETAIL BELUM LENGKAP — BELUM BISA DIBAYAR (${recap.incomplete.length})`,
    ["NO", "NO INDUK KARYAWAN", "NAMA KARYAWAN", "CABANG", "WILAYAH", "KETERANGAN"],
    recap.incomplete.map((r) => [r.nik, r.name, r.branch, r.wilayah, r.reason === "reopened" ? "Form dibuka ulang — menunggu koreksi karyawan" : "Belum mengisi form detail (rekening belum ada)"]),
    "FFB45309"
  );
  incomplete.getColumn(3).width = 30;
  incomplete.getColumn(6).width = 46;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { holdInfo, placeHold, releaseHold, assertPayable, paymentRecap, recapWorkbook, CATEGORY_LABEL };
