"use strict";

/**
 * Data Karyawan — database side (migration 020).
 *
 *   employee_branches     NAMA CABANG → loader_hub_kota (hub_id) + master_wilayah (wilayah_id)
 *   employee_departments  departments of one cabang
 *   employees             NIK (unique), name, cabang, department, hub, wilayah
 *
 * References (hubs, wilayah) are read fresh from Master Data on every call.
 * A cabang's wilayah is the wilayah of its hub's DEST CODE
 * (master_wilayah.dest_code) whenever the hub has one; only hubs without a
 * DEST CODE wilayah take an explicit wilayah.
 * The bulk commit re-validates the file on the server (the preview is never
 * trusted) and inserts the valid rows in one transaction; invalid rows are
 * returned with their reasons and nothing of them is written.
 */

const { pool, query } = require("../db");
const R = require("./rules");

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const INSERT_CHUNK = 500;

const fail = (message, status = 400, code = "INVALID") => new R.EmployeeError(message, status, code);

function isMissingTable(err) {
  return Boolean(err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146 || err.code === "ER_BAD_FIELD_ERROR"));
}
const isDuplicate = (err) => Boolean(err && (err.code === "ER_DUP_ENTRY" || err.errno === 1062));
const isReferenced = (err) => Boolean(err && (err.code === "ER_ROW_IS_REFERENCED_2" || err.errno === 1451));
const isMissingParent = (err) => Boolean(err && (err.code === "ER_NO_REFERENCED_ROW_2" || err.errno === 1452));

// --- references --------------------------------------------------------------------------

const loadHubs = (q = query) => q("SELECT id, hub, hub_key, hub_type, dest_code, city, analytic_code FROM loader_hub_kota ORDER BY hub");
const loadWilayah = (q = query) => q("SELECT id, name, dest_code FROM master_wilayah ORDER BY name");
const loadBranches = (q = query) =>
  q(
    `SELECT b.id, b.name, b.name_key, b.hub_id, b.wilayah_id, h.hub, h.hub_type, h.dest_code, w.name AS wilayah,
            (SELECT COUNT(*) FROM employees e WHERE e.branch_id = b.id) AS employees
       FROM employee_branches b
       JOIN loader_hub_kota h ON h.id = b.hub_id
       JOIN master_wilayah w ON w.id = b.wilayah_id
      ORDER BY w.name, b.name`
  );
const loadDepartments = (q = query) =>
  q(
    `SELECT d.id, d.branch_id, d.name, d.name_key,
            (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id) AS employees
       FROM employee_departments d ORDER BY d.name`
  );

/** Wrap a connection so the loaders above can run inside a transaction. */
const connQuery = (conn) => async (sql, params) => (await conn.query(sql, params))[0];

/** Everything the page needs: wilayah, hubs, cabang (with hub/wilayah) and their departments. */
async function meta() {
  const [hubs, wilayah, branches, departments] = await Promise.all([loadHubs(), loadWilayah(), loadBranches(), loadDepartments()]);
  return {
    wilayah: wilayah.map((w) => ({ id: Number(w.id), name: w.name, dest_code: w.dest_code || null })),
    hubs: hubs.map((h) => {
      const w = R.wilayahOfHub(h, wilayah);
      return { id: Number(h.id), hub: h.hub, hub_type: h.hub_type || null, dest_code: h.dest_code || null, wilayah_id: w ? Number(w.id) : null };
    }),
    branches: branches.map((b) => ({
      id: Number(b.id),
      name: b.name,
      hub_id: Number(b.hub_id),
      hub: b.hub,
      hub_type: b.hub_type || null,
      wilayah_id: Number(b.wilayah_id),
      wilayah: b.wilayah,
      employees: Number(b.employees),
      departments: departments
        .filter((d) => Number(d.branch_id) === Number(b.id))
        .map((d) => ({ id: Number(d.id), name: d.name, employees: Number(d.employees) })),
    })),
  };
}

// --- employees: list / create ------------------------------------------------------------

async function list(params = {}) {
  const page = Math.max(1, parseInt(params.page, 10) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(params.pageSize, 10) || DEFAULT_PAGE_SIZE));
  const where = [];
  const args = [];
  const search = R.clean(params.search, 100);
  if (search) {
    where.push("(e.nik LIKE ? OR e.name LIKE ?)");
    const like = `%${search.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    args.push(like, like);
  }
  for (const [param, col] of [["wilayahId", "e.wilayah_id"], ["branchId", "e.branch_id"], ["departmentId", "e.department_id"]]) {
    const id = parseInt(params[param], 10);
    if (id > 0) {
      where.push(`${col} = ?`);
      args.push(id);
    }
  }
  // Fill status of the self-service detail form (migration 021): the summary
  // counts follow every filter except the status filter itself.
  const baseWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [summary] = await query(
    `SELECT COUNT(*) AS total,
            SUM(ed.submitted_at IS NOT NULL AND ed.reopened_at IS NULL) AS filled,
            SUM(ed.reopened_at IS NOT NULL) AS reopened,
            SUM(ph.id IS NOT NULL) AS held
       FROM employees e LEFT JOIN employee_details ed ON ed.employee_id = e.id
       LEFT JOIN employee_payment_holds ph ON ph.employee_id = e.id AND ph.released_at IS NULL ${baseWhere}`,
    args
  );
  const status = String(params.detailStatus || "");
  if (status === "filled") where.push("ed.submitted_at IS NOT NULL AND ed.reopened_at IS NULL");
  else if (status === "empty") where.push("ed.employee_id IS NULL");
  else if (status === "reopened") where.push("ed.reopened_at IS NOT NULL");
  // Hold Pembayaran (migration 022)
  if (params.hold === "held") where.push("ph.id IS NOT NULL");
  else if (params.hold === "not_held") where.push("ph.id IS NULL");
  const sqlWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [{ total }] = await query(
    `SELECT COUNT(*) AS total FROM employees e LEFT JOIN employee_details ed ON ed.employee_id = e.id
       LEFT JOIN employee_payment_holds ph ON ph.employee_id = e.id AND ph.released_at IS NULL ${sqlWhere}`,
    args
  );
  const rows = await query(
    `SELECT e.id, e.nik, e.name, e.source, e.created_at, e.branch_id, b.name AS branch, e.department_id, d.name AS department,
            e.hub_id, h.hub, e.wilayah_id, w.name AS wilayah, u.username AS created_by,
            CASE WHEN ed.employee_id IS NULL THEN 'empty' WHEN ed.reopened_at IS NOT NULL THEN 'reopened' ELSE 'filled' END AS detail_status,
            ed.submitted_at AS detail_submitted_at,
            ph.id AS hold_id, ph.category AS hold_category, ph.reason AS hold_reason, ph.held_at AS hold_at, phu.username AS hold_by
       FROM employees e
       LEFT JOIN employee_details ed ON ed.employee_id = e.id
       LEFT JOIN employee_payment_holds ph ON ph.employee_id = e.id AND ph.released_at IS NULL
       LEFT JOIN users phu ON phu.id = ph.held_by
       JOIN employee_branches b ON b.id = e.branch_id
       JOIN employee_departments d ON d.id = e.department_id
       JOIN loader_hub_kota h ON h.id = e.hub_id
       JOIN master_wilayah w ON w.id = e.wilayah_id
       LEFT JOIN users u ON u.id = e.created_by
       ${sqlWhere}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize]
  );
  return {
    rows,
    total: Number(total),
    page,
    pageSize,
    detailSummary: { total: Number(summary.total), filled: Number(summary.filled || 0), reopened: Number(summary.reopened || 0), empty: Number(summary.total) - Number(summary.filled || 0) - Number(summary.reopened || 0), held: Number(summary.held || 0) },
  };
}

const snapshot = (e) => ({ nik: e.nik, name: e.name, branch: e.branch, department: e.department, hub: e.hub, wilayah: e.wilayah });

async function getEmployee(id) {
  const [row] = await query(
    `SELECT e.id, e.nik, e.name, b.name AS branch, d.name AS department, h.hub, w.name AS wilayah
       FROM employees e
       JOIN employee_branches b ON b.id = e.branch_id
       JOIN employee_departments d ON d.id = e.department_id
       JOIN loader_hub_kota h ON h.id = e.hub_id
       JOIN master_wilayah w ON w.id = e.wilayah_id
      WHERE e.id = ?`,
    [Number(id)]
  );
  return row || null;
}

/**
 * Validates an employee form (create / edit): NIK, name, cabang and a
 * department of THAT cabang (also enforced by the composite FK).
 * @returns {{ nik, name, branchId, departmentId, hubId, wilayahId }}
 */
async function prepareEmployee(input) {
  const i = input || {};
  const nik = R.nikOf(i.nik);
  const name = R.clean(i.name, 200);
  const nikError = R.checkNik(nik);
  if (nikError) throw fail(nikError.code === "NIK_REQUIRED" ? "NO INDUK KARYAWAN is required." : "NO INDUK KARYAWAN may only contain letters, digits, . _ / - (3–30 characters, no spaces).", 400, nikError.code);
  const nameError = R.checkName(name);
  if (nameError) throw fail(nameError.code === "NAME_REQUIRED" ? "NAMA KARYAWAN is required." : `NAMA KARYAWAN may be at most ${R.MAX_NAME} characters.`, 400, nameError.code);
  const branchId = parseInt(i.branch_id, 10);
  const departmentId = parseInt(i.department_id, 10);
  if (!(branchId > 0)) throw fail("Choose a cabang.", 400, "BRANCH_REQUIRED");
  if (!(departmentId > 0)) throw fail("Choose a department.", 400, "DEPARTMENT_REQUIRED");

  const [branch] = await query("SELECT id, hub_id, wilayah_id FROM employee_branches WHERE id = ?", [branchId]);
  if (!branch) throw fail("The selected cabang does not exist.", 400, "BRANCH_UNKNOWN");
  const [dept] = await query("SELECT id, branch_id FROM employee_departments WHERE id = ?", [departmentId]);
  if (!dept || Number(dept.branch_id) !== branchId) throw fail("The department does not belong to the selected cabang.", 400, "DEPARTMENT_NOT_IN_BRANCH");
  return { nik, name, branchId, departmentId, hubId: Number(branch.hub_id), wilayahId: Number(branch.wilayah_id) };
}

function mapEmployeeWriteError(err) {
  if (isDuplicate(err)) return fail("This NO INDUK KARYAWAN is already registered.", 409, "NIK_EXISTS");
  if (isMissingParent(err)) return fail("The department does not belong to the selected cabang.", 400, "DEPARTMENT_NOT_IN_BRANCH");
  return err;
}

/** One employee. Hub and wilayah are copied from the cabang. */
async function createEmployee(input, userId) {
  const d = await prepareEmployee(input);
  let res;
  try {
    [res] = await pool.query(
      "INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id, source, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?)",
      [d.nik, d.name, d.branchId, d.departmentId, d.hubId, d.wilayahId, userId || null, userId || null]
    );
  } catch (err) {
    throw mapEmployeeWriteError(err);
  }
  const row = await getEmployee(res.insertId);
  return { id: Number(res.insertId), after: snapshot(row), row };
}

/** Edit NIK / name / cabang / department; hub + wilayah follow the (new) cabang. */
async function updateEmployee(id, input, userId) {
  const current = await getEmployee(id);
  if (!current) throw fail("Employee not found.", 404, "NOT_FOUND");
  const d = await prepareEmployee(input);
  try {
    await pool.query(
      "UPDATE employees SET nik = ?, name = ?, branch_id = ?, department_id = ?, hub_id = ?, wilayah_id = ?, updated_by = ? WHERE id = ?",
      [d.nik, d.name, d.branchId, d.departmentId, d.hubId, d.wilayahId, userId || null, Number(id)]
    );
  } catch (err) {
    throw mapEmployeeWriteError(err);
  }
  const row = await getEmployee(id);
  return { id: Number(id), before: snapshot(current), after: snapshot(row), row };
}

async function deleteEmployee(id) {
  const current = await getEmployee(id);
  if (!current) throw fail("Employee not found.", 404, "NOT_FOUND");
  // A held employee (fraud / problem) keeps its record until the hold is released.
  const [held] = await query("SELECT id FROM employee_payment_holds WHERE employee_id = ? AND released_at IS NULL", [Number(id)]);
  if (held) throw fail("This employee's payments are on hold. Release the hold before deleting the employee.", 409, "EMPLOYEE_HELD");
  await pool.query("DELETE FROM employees WHERE id = ?", [Number(id)]);
  return { id: Number(id), before: snapshot(current) };
}

// --- bulk upload -------------------------------------------------------------------------

async function validationContext(parsedRows, createMissing, q = query) {
  const niks = [...new Set(parsedRows.map((r) => R.nikOf(r.nik)).filter(Boolean))];
  const existing = new Set();
  for (let i = 0; i < niks.length; i += 1000) {
    const chunk = niks.slice(i, i + 1000);
    const found = await q(`SELECT nik FROM employees WHERE nik IN (${chunk.map(() => "?").join(", ")})`, chunk);
    for (const f of found) existing.add(String(f.nik).toUpperCase());
  }
  const [hubs, wilayah, branches, departments] = await Promise.all([loadHubs(q), loadWilayah(q), loadBranches(q), loadDepartments(q)]);
  return { hubs, wilayah, branches, departments, existingNiks: existing, createMissing: Boolean(createMissing) };
}

/** Public row shape (no internal ids besides the resolved references). */
const publicRow = (r) => ({
  row: r.row,
  nik: r.nik,
  name: r.name,
  branch: r.branch,
  department: r.department,
  hub: r.hub,
  wilayah: r.wilayah,
  status: r.status,
  errors: r.errors,
  newBranch: r.newBranch,
  newDepartment: r.newDepartment,
});

/** Validates a Finance employee file. Nothing is written. */
async function preview(buffer, fileName, { createMissing = false } = {}) {
  const file = R.readEmployeeFile(buffer, fileName);
  const rows = R.validateRows(file.rows, await validationContext(file.rows, createMissing));
  return { sheetName: file.sheetName, headerRow: file.headerRow, summary: R.summarize(rows), rows: rows.map(publicRow) };
}

/**
 * Inserts the valid rows (and, with createMissing, the cabang / departments
 * they need) in one transaction. Invalid rows are skipped and returned.
 */
async function commit(buffer, fileName, { createMissing = false } = {}, userId) {
  const file = R.readEmployeeFile(buffer, fileName);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const q = connQuery(conn);
    // Serialize concurrent uploads on the cabang table so two commits never create the same cabang/NIK.
    await q("SELECT id FROM employee_branches ORDER BY id LIMIT 1 FOR UPDATE");
    const rows = R.validateRows(file.rows, await validationContext(file.rows, createMissing, q));
    const valid = rows.filter((r) => r.status === "valid");
    if (!valid.length) {
      await conn.rollback();
      return { inserted: 0, createdBranches: [], createdDepartments: [], sheetName: file.sheetName, summary: R.summarize(rows), rows: rows.map(publicRow) };
    }

    // 1) cabang matched to a hub but not registered yet
    const branchIdByKey = new Map();
    const createdBranches = [];
    for (const r of valid) {
      const key = R.branchKey(r.branch);
      if (r.branchId) branchIdByKey.set(key, r.branchId);
      else if (!branchIdByKey.has(key)) {
        const [res] = await conn.query(
          "INSERT INTO employee_branches (name, name_key, hub_id, wilayah_id, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?)",
          [r.branch, key, r.hubId, r.wilayahId, userId || null, userId || null]
        );
        branchIdByKey.set(key, Number(res.insertId));
        createdBranches.push({ name: r.branch, hub: r.hub, wilayah: r.wilayah });
      }
    }
    // 2) departments missing in their cabang
    const deptIdByKey = new Map();
    const createdDepartments = [];
    for (const r of valid) {
      const branchId = branchIdByKey.get(R.branchKey(r.branch));
      const key = `${branchId}|${R.departmentKey(r.department)}`;
      if (r.departmentId) deptIdByKey.set(key, r.departmentId);
      else if (!deptIdByKey.has(key)) {
        const [res] = await conn.query(
          "INSERT INTO employee_departments (branch_id, name, name_key, created_by) VALUES (?, ?, ?, ?)",
          [branchId, r.department, R.departmentKey(r.department), userId || null]
        );
        deptIdByKey.set(key, Number(res.insertId));
        createdDepartments.push({ branch: r.branch, name: r.department });
      }
    }
    // 3) employees
    for (let i = 0; i < valid.length; i += INSERT_CHUNK) {
      const chunk = valid.slice(i, i + INSERT_CHUNK);
      const values = [];
      for (const r of chunk) {
        const branchId = branchIdByKey.get(R.branchKey(r.branch));
        values.push(r.nik, r.name, branchId, deptIdByKey.get(`${branchId}|${R.departmentKey(r.department)}`), r.hubId, r.wilayahId, userId || null, userId || null);
      }
      await conn.query(
        `INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id, source, created_by, updated_by) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, 'bulk', ?, ?)").join(", ")}`,
        values
      );
    }
    await conn.commit();
    return { inserted: valid.length, createdBranches, createdDepartments, sheetName: file.sheetName, summary: R.summarize(rows), rows: rows.filter((r) => r.status !== "valid").map(publicRow) };
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (isDuplicate(err)) throw fail("The data changed while uploading (a NIK, cabang or department was added meanwhile). Validate the file again.", 409, "CONFLICT");
    throw err;
  } finally {
    conn.release();
  }
}

// --- cabang & departments ----------------------------------------------------------------

/** Validates a cabang form: name, hub (required), wilayah (= the hub's DEST CODE wilayah when it has one). */
async function prepareBranch(input) {
  const i = input || {};
  const name = R.clean(i.name, 200);
  if (name.length < 2 || !R.branchKey(name)) throw fail("NAMA CABANG must be at least 2 characters.", 400, "BRANCH_NAME_INVALID");
  if (name.length > R.MAX_NAME) throw fail(`NAMA CABANG may be at most ${R.MAX_NAME} characters.`, 400, "BRANCH_NAME_INVALID");
  const hubId = parseInt(i.hub_id, 10);
  if (!(hubId > 0)) throw fail("Choose the gerai/HUB of this cabang.", 400, "HUB_REQUIRED");
  const [hub] = await query("SELECT id, hub, dest_code FROM loader_hub_kota WHERE id = ?", [hubId]);
  if (!hub) throw fail("The selected gerai/HUB does not exist.", 400, "HUB_UNKNOWN");
  const wilayah = await loadWilayah();
  const byDest = R.wilayahOfHub(hub, wilayah);
  let wilayahId = parseInt(i.wilayah_id, 10) || 0;
  if (byDest) {
    if (wilayahId && wilayahId !== Number(byDest.id)) throw fail(`This hub belongs to wilayah ${byDest.name} (DEST CODE ${hub.dest_code}).`, 400, "WILAYAH_MISMATCH");
    wilayahId = Number(byDest.id);
  } else {
    if (!wilayahId) throw fail("This hub has no wilayah by DEST CODE — choose the wilayah.", 400, "WILAYAH_REQUIRED");
    if (!wilayah.some((w) => Number(w.id) === wilayahId)) throw fail("The selected wilayah does not exist.", 400, "WILAYAH_UNKNOWN");
  }
  return { name, name_key: R.branchKey(name), hub_id: hubId, wilayah_id: wilayahId };
}

async function getBranch(id) {
  const [row] = await query(
    `SELECT b.id, b.name, b.hub_id, b.wilayah_id, h.hub, w.name AS wilayah
       FROM employee_branches b JOIN loader_hub_kota h ON h.id = b.hub_id JOIN master_wilayah w ON w.id = b.wilayah_id
      WHERE b.id = ?`,
    [Number(id)]
  );
  return row || null;
}
const branchSnapshot = (b) => ({ name: b.name, hub: b.hub, wilayah: b.wilayah });

async function createBranch(input, userId) {
  const data = await prepareBranch(input);
  let res;
  try {
    [res] = await pool.query(
      "INSERT INTO employee_branches (name, name_key, hub_id, wilayah_id, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?)",
      [data.name, data.name_key, data.hub_id, data.wilayah_id, userId || null, userId || null]
    );
  } catch (err) {
    if (isDuplicate(err)) throw fail("This cabang is already registered.", 409, "BRANCH_EXISTS");
    throw err;
  }
  const row = await getBranch(res.insertId);
  return { id: Number(res.insertId), before: null, after: branchSnapshot(row) };
}

/** Re-pointing a cabang to another hub/wilayah moves its employees too (FK ON UPDATE CASCADE). */
async function updateBranch(id, input, userId) {
  const current = await getBranch(id);
  if (!current) throw fail("Cabang not found.", 404, "NOT_FOUND");
  const data = await prepareBranch(input);
  try {
    await pool.query("UPDATE employee_branches SET name = ?, name_key = ?, hub_id = ?, wilayah_id = ?, updated_by = ? WHERE id = ?", [data.name, data.name_key, data.hub_id, data.wilayah_id, userId || null, Number(id)]);
  } catch (err) {
    if (isDuplicate(err)) throw fail("This cabang is already registered.", 409, "BRANCH_EXISTS");
    throw err;
  }
  const row = await getBranch(id);
  const [{ n }] = await query("SELECT COUNT(*) AS n FROM employees WHERE branch_id = ?", [Number(id)]);
  return { id: Number(id), before: branchSnapshot(current), after: branchSnapshot(row), employees: Number(n) };
}

async function deleteBranch(id) {
  const current = await getBranch(id);
  if (!current) throw fail("Cabang not found.", 404, "NOT_FOUND");
  try {
    await pool.query("DELETE FROM employee_branches WHERE id = ?", [Number(id)]);
  } catch (err) {
    if (isReferenced(err)) throw fail("This cabang still has departments or employees.", 409, "BRANCH_IN_USE");
    throw err;
  }
  return { id: Number(id), before: branchSnapshot(current) };
}

async function createDepartment(branchId, input, userId) {
  const branch = await getBranch(branchId);
  if (!branch) throw fail("Cabang not found.", 404, "NOT_FOUND");
  const name = R.clean((input || {}).name, 200);
  if (!name) throw fail("NAMA DEPARTEMEN is required.", 400, "DEPARTMENT_REQUIRED");
  if (name.length > R.MAX_NAME) throw fail(`NAMA DEPARTEMEN may be at most ${R.MAX_NAME} characters.`, 400, "DEPARTMENT_NAME_INVALID");
  let res;
  try {
    [res] = await pool.query("INSERT INTO employee_departments (branch_id, name, name_key, created_by) VALUES (?, ?, ?, ?)", [Number(branchId), name, R.departmentKey(name), userId || null]);
  } catch (err) {
    if (isDuplicate(err)) throw fail("This department already exists in the cabang.", 409, "DEPARTMENT_EXISTS");
    throw err;
  }
  return { id: Number(res.insertId), after: { branch: branch.name, name } };
}

async function deleteDepartment(id) {
  const [d] = await query("SELECT d.id, d.name, b.name AS branch FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE d.id = ?", [Number(id)]);
  if (!d) throw fail("Department not found.", 404, "NOT_FOUND");
  try {
    await pool.query("DELETE FROM employee_departments WHERE id = ?", [Number(id)]);
  } catch (err) {
    if (isReferenced(err)) throw fail("This department still has employees.", 409, "DEPARTMENT_IN_USE");
    throw err;
  }
  return { id: Number(id), before: { branch: d.branch, name: d.name } };
}

module.exports = {
  isMissingTable,
  meta,
  list,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  preview,
  commit,
  createBranch,
  updateBranch,
  deleteBranch,
  createDepartment,
  deleteDepartment,
};
