"use strict";

/**
 * Self-service detail karyawan (migration 021) — database + Data Warrior side.
 *
 * Public flow (no login, server/routes/employeeDetailPublic.js):
 *   1. search(q)        name (≥ 3 characters) or exact NIK → max 10 matches with
 *                       a masked NIK; never returns submitted details
 *   2. verify(id, nik)  the full NIK must match → short-lived signed token
 *   3. submit(token, …) details + KTP / KK photos. Photos go to Data Warrior:
 *                       folder <EMPLOYEE_DOCUMENT_FOLDER, default "Archive/data karyawan">/<Nama Karyawan>,
 *                       object in R2 (documents/<folderId>/…), storage_files +
 *                       storage_file_versions rows like a normal upload. The form
 *                       then LOCKS: a second submit needs an admin "reopen".
 *                       A re-submit after a reopen REPLACES the photos: the previous
 *                       KTP / KK are deleted (R2 objects incl. versions — failures
 *                       queued in storage_r2_cleanup — and the rows soft-deleted),
 *                       so the new files keep the plain names "KTP - <Nama>.<ext>".
 *
 * Admin side (routes/employees.js): detail (employee.view_detail), KTP / KK
 * preview URL (employee.view_detail — independent of folder permissions),
 * reopen (employee.edit).
 */

const { pool, query } = require("../db");
const { config } = require("../config");
const r2 = require("../r2");
const R = require("./rules");
const D = require("./detailRules");
const { filesAndKeys, purgeObjects } = require("../storageDelete");

const fail = (message, status = 400, code = "INVALID", extra) => Object.assign(new R.EmployeeError(message, status, code), extra || {});
const NIK_LIKE = /^(?=.*\d)[A-Z0-9][A-Z0-9._/-]{2,29}$/;
const FOLDER_LOCK = "oneops_employee_ktp_folders";

function statusOf(row) {
  if (!row || !row.submitted_at) return "empty";
  return row.reopened_at ? "reopened" : "filled";
}

// --- public: search / verify -------------------------------------------------------------

/** Name (contains, ≥ 3 characters) or exact NIK. Public: masked NIK, no details. */
async function search(q) {
  const text = R.clean(q, 100);
  if (text.length < 3) throw fail("Type at least 3 characters of your name or your NIK.", 400, "QUERY_TOO_SHORT");
  const upper = text.toUpperCase();
  const like = `%${text.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
  const rows = await query(
    `SELECT e.id, e.nik, e.name, b.name AS branch, d.submitted_at, d.reopened_at
       FROM employees e
       JOIN employee_branches b ON b.id = e.branch_id
       LEFT JOIN employee_details d ON d.employee_id = e.id
      WHERE ${NIK_LIKE.test(upper) ? "e.nik = ? OR " : ""}e.name LIKE ?
      ORDER BY (e.nik = ?) DESC, e.name
      LIMIT 10`,
    NIK_LIKE.test(upper) ? [upper, like, upper] : [like, upper]
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, branch: r.branch, nikMasked: D.maskNik(r.nik), status: statusOf(r) }));
}

async function employeeForForm(id) {
  const [row] = await query(
    `SELECT e.id, e.nik, e.name, b.name AS branch, dp.name AS department, h.hub, w.name AS wilayah,
            d.submitted_at, d.reopened_at
       FROM employees e
       JOIN employee_branches b ON b.id = e.branch_id
       JOIN employee_departments dp ON dp.id = e.department_id
       JOIN loader_hub_kota h ON h.id = e.hub_id
       JOIN master_wilayah w ON w.id = e.wilayah_id
       LEFT JOIN employee_details d ON d.employee_id = e.id
      WHERE e.id = ?`,
    [Number(id)]
  );
  return row || null;
}

/** The full NIK must match the chosen employee. Same answer for "unknown id" and "wrong NIK". */
async function verify(id, nik) {
  const employee = (parseInt(id, 10) > 0 && (await employeeForForm(id))) || null;
  if (!employee || String(employee.nik).toUpperCase() !== R.nikOf(nik)) {
    throw fail("The NIK does not match the selected employee.", 403, "NIK_MISMATCH");
  }
  const status = statusOf(employee);
  return {
    // Already submitted (and not reopened by an admin): no token at all, so the
    // public form cannot submit again — submit() refuses it a second time anyway.
    token: status === "filled" ? null : D.signToken(employee.id, employee.nik, config.session.secret),
    employee: { name: employee.name, nikMasked: D.maskNik(employee.nik), branch: employee.branch, department: employee.department, hub: employee.hub, wilayah: employee.wilayah },
    status,
    submittedAt: employee.submitted_at || null,
  };
}

/** Employee of a valid token (NIK unchanged since the token was issued), else 401. */
async function employeeOfToken(token) {
  const t = D.verifyToken(token, config.session.secret);
  const employee = t ? await employeeForForm(t.employeeId) : null;
  if (!employee || D.nikHash(employee.nik) !== t.nikHash) {
    throw fail("Your session expired. Search your name again.", 401, "TOKEN_INVALID");
  }
  return employee;
}

// --- Data Warrior folders / files ----------------------------------------------------------

async function findOrCreateFolder(conn, parentId, name) {
  const [found] = await conn.query(
    `SELECT id FROM storage_folders WHERE ${parentId ? "parent_id = ?" : "parent_id IS NULL"} AND name = ? AND deleted_at IS NULL ORDER BY id LIMIT 1`,
    parentId ? [parentId, name] : [name]
  );
  if (found[0]) return Number(found[0].id);
  const [res] = await conn.query("INSERT INTO storage_folders (parent_id, name, description) VALUES (?, ?, ?)", [parentId || null, name, parentId ? null : "Created by the employee detail form"]);
  return Number(res.insertId);
}

/** Segments of the configured document folder ("Archive/data karyawan" → ["Archive", "data karyawan"]). */
const documentRootSegments = () =>
  String(config.employees.documentFolderPath || "Archive/data karyawan").split("/").map((s) => D.folderNameFor(s, "data karyawan")).filter(Boolean);

/**
 * Full Data Warrior path of a folder, read from the folder chain in the DB —
 * so records saved under an older root ("Archive/KTP/<Nama>") still show
 * where their files really are.
 */
async function folderPath(folderId, q = query) {
  const names = [];
  let id = folderId ? Number(folderId) : null;
  for (let depth = 0; id && depth < 20; depth++) {
    const rows = await q("SELECT parent_id, name FROM storage_folders WHERE id = ?", [id]);
    if (!rows[0]) break;
    names.unshift(rows[0].name);
    id = rows[0].parent_id ? Number(rows[0].parent_id) : null;
  }
  return names.join("/");
}

/**
 * Document folder of one employee: <documentFolderPath>/<Nama Karyawan>
 * (default "Archive/data karyawan/<Nama Karyawan>"). A folder of that name
 * already linked to ANOTHER employee → "<Nama Karyawan> (<NIK>)", so two
 * people with the same name never share a folder. The employee's linked folder
 * is reused only while it is inside the current root: after a root change
 * (e.g. the old "Archive/KTP") a re-submit goes to the new structure.
 */
async function employeeFolder(conn, employee, linkedFolderId) {
  let parent = null;
  for (const s of documentRootSegments()) parent = await findOrCreateFolder(conn, parent, s);
  if (linkedFolderId) {
    const [rows] = await conn.query("SELECT id FROM storage_folders WHERE id = ? AND parent_id = ? AND deleted_at IS NULL", [linkedFolderId, parent]);
    if (rows[0]) return Number(rows[0].id);
  }
  const base = D.folderNameFor(employee.name, employee.nik);
  for (const name of [base, `${base} (${employee.nik})`]) {
    const [rows] = await conn.query(
      `SELECT f.id, (SELECT COUNT(*) FROM employee_details d WHERE d.folder_id = f.id AND d.employee_id <> ?) AS others
         FROM storage_folders f WHERE f.parent_id = ? AND f.name = ? AND f.deleted_at IS NULL ORDER BY f.id LIMIT 1`,
      [employee.id, parent, name]
    );
    if (!rows[0]) return findOrCreateFolder(conn, parent, name);
    if (!Number(rows[0].others)) return Number(rows[0].id);
  }
  return findOrCreateFolder(conn, parent, `${base} (${employee.nik}-${Date.now()})`);
}

async function uniqueFileName(conn, folderId, baseName) {
  let finalName = baseName;
  for (let i = 1; i <= 50; i++) {
    const [dupe] = await conn.query("SELECT id FROM storage_files WHERE folder_id = ? AND file_name = ? AND deleted_at IS NULL LIMIT 1", [folderId, finalName]);
    if (!dupe.length) break;
    const dot = baseName.lastIndexOf(".");
    finalName = dot > 0 ? `${baseName.slice(0, dot)} (${i})${baseName.slice(dot)}` : `${baseName} (${i})`;
  }
  return finalName;
}

/** Decodes + checks one upload ({ name, data(base64) }). */
function decodeUpload(input, field) {
  if (!input || typeof input !== "object" || typeof input.data !== "string" || !input.data) return { error: "REQUIRED" };
  const buffer = Buffer.from(input.data, "base64");
  if (!buffer.length) return { error: "REQUIRED" };
  if (buffer.length > D.MAX_FILE_BYTES) return { error: "FILE_TOO_LARGE" };
  const type = D.detectFile(buffer);
  if (!type) return { error: "FILE_TYPE" };
  return { buffer, type, field };
}

// --- public: submit -----------------------------------------------------------------------

/**
 * Saves the details and both photos. Field problems → 400 { code: DETAIL_INVALID,
 * fields: { field: CODE } }. Already submitted (not reopened) → 409.
 * @returns {{ employee, folder, files, submittedAt, resubmitted }}
 */
async function submit(token, body) {
  const employee = await employeeOfToken(token);
  if (statusOf(employee) === "filled") throw fail("Your details were already submitted. Contact the admin to change them.", 409, "ALREADY_SUBMITTED");

  const b = body || {};
  const { value, errors } = D.validateDetail(b);
  const ktp = decodeUpload(b.foto_ktp, "foto_ktp");
  const kk = decodeUpload(b.foto_kk, "foto_kk");
  if (ktp.error) errors.foto_ktp = ktp.error;
  if (kk.error) errors.foto_kk = kk.error;
  if (Object.keys(errors).length) throw fail("Some fields are invalid.", 400, "DETAIL_INVALID", { fields: errors });

  const conn = await pool.getConnection();
  const uploadedKeys = [];
  let old = null; // previous photos replaced by a re-submit
  try {
    // Named lock: two submits never create the same document folders twice.
    const [[lock]] = await conn.query("SELECT GET_LOCK(?, 10) AS ok", [FOLDER_LOCK]);
    if (!lock || Number(lock.ok) !== 1) throw fail("The server is busy. Try again in a moment.", 503, "BUSY");
    await conn.beginTransaction();
    const [currentRows] = await conn.query("SELECT folder_id, ktp_file_id, kk_file_id, submitted_at, reopened_at FROM employee_details WHERE employee_id = ? FOR UPDATE", [employee.id]);
    const current = currentRows[0] || null;
    if (current && current.submitted_at && !current.reopened_at) throw fail("Your details were already submitted. Contact the admin to change them.", 409, "ALREADY_SUBMITTED");

    const folderId = await employeeFolder(conn, employee, current ? current.folder_id : null);
    const label = D.folderNameFor(employee.name, employee.nik);

    // Re-submit: the previous KTP / KK are replaced. Their R2 keys (file + every
    // version) are read now; the rows are soft-deleted inside this transaction
    // (so the new files get the plain names) and the objects are purged from R2
    // only after the commit — a failed submit keeps the old photos untouched.
    const oldIds = current ? [current.ktp_file_id, current.kk_file_id].filter(Boolean).map(Number) : [];
    old = oldIds.length ? await filesAndKeys({ fileIds: oldIds }) : null;
    if (old && old.files.length) {
      await conn.query(`UPDATE storage_files SET deleted_at = NOW() WHERE id IN (${old.files.map(() => "?").join(",")}) AND deleted_at IS NULL`, old.files.map((x) => Number(x.id)));
    }
    const files = {};
    for (const [kind, up] of [["ktp", ktp], ["kk", kk]]) {
      const fileName = await uniqueFileName(conn, folderId, `${kind.toUpperCase()} - ${label}.${up.type.ext}`);
      const objectKey = r2.buildObjectKey(folderId, fileName);
      await r2.putObject(objectKey, up.buffer, up.type.mime);
      uploadedKeys.push(objectKey);
      const [res] = await conn.query(
        `INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, storage_provider, bucket_name, object_key, file_url, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, 'r2', ?, ?, NULL, NULL)`,
        [folderId, fileName, r2.sanitizeFilename(String((kind === "ktp" ? b.foto_ktp : b.foto_kk).name || fileName)).slice(0, 255), up.type.mime, up.type.ext, up.buffer.length, config.r2.bucketName || "", objectKey]
      );
      await conn.query("INSERT INTO storage_file_versions (file_id, version_number, object_key, file_size, mime_type, uploaded_by) VALUES (?, 1, ?, ?, ?, NULL)", [res.insertId, objectKey, up.buffer.length, up.type.mime]);
      files[kind] = { id: Number(res.insertId), fileName, size: up.buffer.length, mime: up.type.mime };
    }

    const cols = [value.alamat, value.kecamatan, value.kabupaten, value.email, value.nomor_wa, value.status_perkawinan, value.jumlah_tanggungan, value.bank, value.no_rekening, folderId, files.ktp.id, files.kk.id];
    if (current) {
      await conn.query(
        `UPDATE employee_details SET alamat = ?, kecamatan = ?, kabupaten = ?, email = ?, nomor_wa = ?, status_perkawinan = ?, jumlah_tanggungan = ?, bank = ?, no_rekening = ?,
                folder_id = ?, ktp_file_id = ?, kk_file_id = ?, submitted_at = NOW(), submit_count = submit_count + 1, reopened_at = NULL, reopened_by = NULL
          WHERE employee_id = ?`,
        [...cols, employee.id]
      );
    } else {
      await conn.query(
        `INSERT INTO employee_details (alamat, kecamatan, kabupaten, email, nomor_wa, status_perkawinan, jumlah_tanggungan, bank, no_rekening, folder_id, ktp_file_id, kk_file_id, submitted_at, employee_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [...cols, employee.id]
      );
    }
    await conn.commit();
    // Free the storage of the replaced photos (failures are queued, never fatal).
    const replaced = old && old.files.length ? { files: old.files.map((x) => ({ id: Number(x.id), fileName: x.file_name, folderId: Number(x.folder_id) })), r2: await purgeObjects(old.keyOwner, { context: "employee document replace" }) } : null;
    const [[folderRow]] = await conn.query("SELECT name FROM storage_folders WHERE id = ?", [folderId]);
    const path = await folderPath(folderId, async (sql, params) => (await conn.query(sql, params))[0]);
    return {
      employee: { id: Number(employee.id), nik: employee.nik, name: employee.name, branch: employee.branch },
      folder: { id: folderId, name: folderRow ? folderRow.name : label, path },
      files,
      resubmitted: Boolean(current),
      replaced,
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (uploadedKeys.length) await r2.deleteObjects(uploadedKeys).catch(() => {});
    if (err && err.r2) throw fail("File storage is not available. Try again later.", 503, "STORAGE_UNAVAILABLE");
    throw err;
  } finally {
    await conn.query("SELECT RELEASE_LOCK(?)", [FOLDER_LOCK]).catch(() => {});
    conn.release();
  }
}

// --- admin -----------------------------------------------------------------------------------

/** Submitted details + file references (employee.view_detail). */
async function adminDetail(employeeId) {
  const [row] = await query(
    `SELECT e.id, e.nik, e.name, d.alamat, d.kecamatan, d.kabupaten, d.email, d.nomor_wa, d.status_perkawinan, d.jumlah_tanggungan,
            d.bank, d.no_rekening, d.submitted_at, d.submit_count, d.reopened_at, ru.username AS reopened_by,
            d.folder_id, f.name AS folder_name,
            d.ktp_file_id, kf.file_name AS ktp_file_name, kf.mime_type AS ktp_mime, kf.deleted_at AS ktp_deleted,
            d.kk_file_id, cf.file_name AS kk_file_name, cf.mime_type AS kk_mime, cf.deleted_at AS kk_deleted
       FROM employees e
       LEFT JOIN employee_details d ON d.employee_id = e.id
       LEFT JOIN storage_folders f ON f.id = d.folder_id
       LEFT JOIN storage_files kf ON kf.id = d.ktp_file_id
       LEFT JOIN storage_files cf ON cf.id = d.kk_file_id
       LEFT JOIN users ru ON ru.id = d.reopened_by
      WHERE e.id = ?`,
    [Number(employeeId)]
  );
  if (!row) throw fail("Employee not found.", 404, "NOT_FOUND");
  const file = (id, name, mime, deleted) => (id && !deleted ? { id: Number(id), fileName: name, mime } : null);
  return {
    employee: { id: Number(row.id), nik: row.nik, name: row.name },
    status: statusOf(row),
    detail: row.submitted_at
      ? {
          alamat: row.alamat, kecamatan: row.kecamatan, kabupaten: row.kabupaten, email: row.email, nomor_wa: row.nomor_wa,
          status_perkawinan: row.status_perkawinan, jumlah_tanggungan: Number(row.jumlah_tanggungan), bank: row.bank, no_rekening: row.no_rekening,
          submitted_at: row.submitted_at, submit_count: Number(row.submit_count), reopened_at: row.reopened_at, reopened_by: row.reopened_by,
        }
      : null,
    // Path from the DB folder chain: old records ("Archive/KTP/<Nama>") keep showing their real location.
    folder: row.folder_id && row.folder_name ? { id: Number(row.folder_id), name: row.folder_name, path: await folderPath(row.folder_id) } : null,
    documents: { ktp: file(row.ktp_file_id, row.ktp_file_name, row.ktp_mime, row.ktp_deleted), kk: file(row.kk_file_id, row.kk_file_name, row.kk_mime, row.kk_deleted) },
  };
}

/** Inline preview URL of the KTP / KK of an employee (employee.view_detail). */
async function documentUrl(employeeId, kind) {
  if (!["ktp", "kk"].includes(kind)) throw fail("Unknown document.", 400, "DOCUMENT_KIND");
  const [row] = await query(
    `SELECT e.nik, f.id, f.file_name, f.mime_type, f.object_key
       FROM employees e JOIN employee_details d ON d.employee_id = e.id
       JOIN storage_files f ON f.id = d.${kind === "ktp" ? "ktp_file_id" : "kk_file_id"} AND f.deleted_at IS NULL
      WHERE e.id = ?`,
    [Number(employeeId)]
  );
  if (!row) throw fail("Document not found.", 404, "DOCUMENT_NOT_FOUND");
  let url;
  try {
    url = await r2.presignDownload(row.object_key, { inline: true, downloadName: row.file_name, contentType: row.mime_type });
  } catch (_) {
    throw fail("File storage is not available. Try again later.", 503, "STORAGE_UNAVAILABLE");
  }
  return { url, file: { id: Number(row.id), fileName: row.file_name, mime: row.mime_type }, nik: row.nik };
}

/** Lets the employee submit again (employee.edit). Data stays until the new submit. */
async function reopen(employeeId, userId) {
  const [row] = await query("SELECT e.nik, e.name, d.submitted_at, d.reopened_at FROM employees e LEFT JOIN employee_details d ON d.employee_id = e.id WHERE e.id = ?", [Number(employeeId)]);
  if (!row) throw fail("Employee not found.", 404, "NOT_FOUND");
  if (!row.submitted_at) throw fail("This employee has not submitted the form yet.", 409, "NOT_SUBMITTED");
  await query("UPDATE employee_details SET reopened_at = NOW(), reopened_by = ? WHERE employee_id = ?", [userId || null, Number(employeeId)]);
  return { nik: row.nik, name: row.name };
}

module.exports = { folderPath, statusOf, search, verify, submit, adminDetail, documentUrl, reopen, employeeOfToken };
