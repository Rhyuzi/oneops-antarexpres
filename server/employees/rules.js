"use strict";

/**
 * Data Karyawan — pure rules (no DB): text cleaning, the Finance file reader
 * (.xlsx / .xls / .csv), NAMA CABANG → existing gerai/HUB matching and the
 * per-row validation of a bulk upload. Unit-tested in tests/test-employees.js.
 *
 * Finance format ("data karyawan.xlsx"): an optional note row ("Catatan :
 * tanda * wajib diisi"), a header row (NO | NO INDUK KARYAWAN | NAMA KARYAWAN |
 * NAMA CABANG | NAMA DEPARTEMEN, merged over two rows), then one employee per
 * row. Values may carry extra spaces ("TSI  - MANGKUBUMI", " AJA22120063 ").
 */

const XLSX = require("xlsx");

const MAX_ROWS = 5000;
const MAX_NAME = 150;
const MAX_NIK = 30;
const HEADER_SCAN_ROWS = 20;

class EmployeeError extends Error {
  constructor(message, status = 400, code = "INVALID") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Collapses whitespace (incl. non-breaking spaces) and trims. */
function clean(value, max = MAX_NAME) {
  return String(value === null || value === undefined ? "" : value).replace(/[\s ]+/g, " ").trim().slice(0, max);
}
/** NAMA CABANG key: lowercase letters/digits only ("TSI  - MANGKUBUMI" → "tsimangkubumi"). */
const branchKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** NAMA DEPARTEMEN key: lowercase, single spaces — punctuation matters ("CPD" ≠ "CPD++", "1800/2000"). */
const departmentKey = (s) => clean(s).toLowerCase();
/** NO INDUK KARYAWAN: trimmed, upper case. */
const nikOf = (s) => clean(s, 60).toUpperCase();
const NIK_RE = /^[A-Z0-9][A-Z0-9._/-]{2,29}$/;

// --- file reader -------------------------------------------------------------------------

const COLUMNS = {
  nik: ["no induk karyawan", "nomor induk karyawan", "nik", "no induk"],
  name: ["nama karyawan", "nama", "nama lengkap"],
  branch: ["nama cabang", "cabang"],
  department: ["nama departemen", "departemen", "nama department", "department"],
};
const headerKey = (s) => clean(s).toLowerCase().replace(/\*/g, "").replace(/\s+/g, " ").trim();

function findColumns(row) {
  const keys = (row || []).map(headerKey);
  const out = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    const idx = keys.findIndex((k) => names.includes(k));
    if (idx >= 0) out[field] = idx;
  }
  return out;
}

/**
 * Reads the first sheet that has the employee header (searched in the first
 * 20 rows, so note/title rows above it are fine).
 * @returns {{ sheetName, headerRow, rows: Array<{ row, nik, name, branch, department }> }}
 *   row = the spreadsheet row number (1-based) for messages.
 */
function readEmployeeFile(buffer, fileName = "upload.xlsx") {
  const isCsv = /\.csv$/i.test(fileName);
  let wb;
  try {
    // CSV: every value stays text (NIK leading zeros, no date guessing).
    wb = isCsv ? XLSX.read(buffer.toString("utf8").replace(/^﻿/, ""), { type: "string", raw: true }) : XLSX.read(buffer, { type: "buffer" });
  } catch (_) {
    throw new EmployeeError("The file could not be read as a spreadsheet.", 400, "FILE_UNREADABLE");
  }
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws["!ref"]) continue;
    const firstRow = XLSX.utils.decode_range(ws["!ref"]).s.r + 1;
    const grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", blankrows: true, raw: false });
    for (let h = 0; h < Math.min(grid.length, HEADER_SCAN_ROWS); h++) {
      const cols = findColumns(grid[h]);
      if (cols.nik === undefined || cols.name === undefined || cols.branch === undefined || cols.department === undefined) continue;
      const rows = [];
      for (let i = h + 1; i < grid.length; i++) {
        const r = grid[i] || [];
        const rec = {
          row: firstRow + i,
          nik: clean(r[cols.nik], 60),
          name: clean(r[cols.name], 200),
          branch: clean(r[cols.branch], 200),
          department: clean(r[cols.department], 200),
        };
        if (!rec.nik && !rec.name && !rec.branch && !rec.department) continue; // empty / merged header row
        rows.push(rec);
        if (rows.length > MAX_ROWS) throw new EmployeeError(`The file has more than ${MAX_ROWS} employee rows.`, 400, "TOO_MANY_ROWS");
      }
      return { sheetName, headerRow: firstRow + h, rows };
    }
  }
  throw new EmployeeError("No employee header found (NO INDUK KARYAWAN, NAMA KARYAWAN, NAMA CABANG, NAMA DEPARTEMEN).", 400, "HEADER_NOT_FOUND");
}

// --- NAMA CABANG → gerai/HUB -------------------------------------------------------------

const words = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const GENERIC_DF = 5; // a token found in more hubs than this is too generic to identify one

/**
 * Proposes the existing hub (loader_hub_kota row) a Finance NAMA CABANG means.
 * "TSI  - MANGKUBUMI" → the part after " - " ("MANGKUBUMI") is matched against
 * the hub keys; rare tokens weigh more than common ones ("sukabumi"). Ties go
 * to the hub type the name asks for (… FM → FIRST MILE, … SORTATION →
 * SORTATION, else LAST MILE), then to the DEST CODE written before " - ".
 * @returns {{ hub, candidates } | { hub: null, reason: 'unmatched' | 'ambiguous', candidates }}
 */
function matchHub(branchName, hubs) {
  const name = clean(branchName);
  const parts = name.split(/\s+-\s+/);
  const prefix = parts.length > 1 ? words(parts[0]) : [];
  const rest = parts.length > 1 ? parts.slice(1).join(" ") : name;
  const restWords = words(rest);
  const tokens = [...new Set(restWords.filter((w) => w.length >= 3))];
  const list = hubs || [];
  const keyOf = (h) => String(h.hub_key || branchKey(h.hub));
  const df = Object.fromEntries(tokens.map((t) => [t, list.filter((h) => keyOf(h).includes(t)).length]));

  const scored = list
    .map((h) => {
      const matched = tokens.filter((t) => df[t] > 0 && keyOf(h).includes(t));
      return { h, matched, score: matched.reduce((s, t) => s + 1 / df[t], 0) };
    })
    .filter((x) => x.score > 0 && x.matched.some((t) => df[t] <= GENERIC_DF))
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { hub: null, reason: "unmatched", candidates: [] };

  let top = scored.filter((x) => Math.abs(x.score - scored[0].score) < 1e-9);
  if (top.length > 1) {
    const wanted = restWords.includes("fm") ? "FIRST MILE" : restWords.includes("sortation") ? "SORTATION" : "LAST MILE";
    const byType = top.filter((x) => String(x.h.hub_type || "").toUpperCase() === wanted);
    if (byType.length) top = byType;
  }
  if (top.length > 1 && prefix.length) {
    const byDest = top.filter((x) => prefix.includes(String(x.h.dest_code || "").toLowerCase()));
    if (byDest.length) top = byDest;
  }
  const candidates = top.map((x) => x.h);
  if (top.length > 1) return { hub: null, reason: "ambiguous", candidates };
  return { hub: top[0].h, candidates };
}

/** master_wilayah row of a hub (by DATAHUB DEST CODE = master_wilayah.dest_code), or null. */
function wilayahOfHub(hub, wilayah) {
  if (!hub || !hub.dest_code) return null;
  const code = String(hub.dest_code).toUpperCase();
  return (wilayah || []).find((w) => w.dest_code && String(w.dest_code).toUpperCase() === code) || null;
}

// --- validation --------------------------------------------------------------------------

const err = (code, params) => (params ? { code, params } : { code });

/** Single NIK / name checks shared by create and bulk upload. */
function checkNik(nik) {
  if (!nik) return err("NIK_REQUIRED");
  if (nik.length > MAX_NIK || !NIK_RE.test(nik)) return err("NIK_INVALID");
  return null;
}
function checkName(name) {
  if (!name) return err("NAME_REQUIRED");
  if (name.length > MAX_NAME) return err("NAME_TOO_LONG", { max: MAX_NAME });
  return null;
}

/**
 * Validates every row of a bulk upload against the DB references.
 * ctx = {
 *   hubs:        loader_hub_kota rows (id, hub, hub_key, hub_type, dest_code)
 *   wilayah:     master_wilayah rows (id, name, dest_code)
 *   branches:    employee_branches rows (id, name, name_key, hub_id, wilayah_id)
 *   departments: employee_departments rows (id, branch_id, name, name_key)
 *   existingNiks: Set of NIKs already in the DB (upper case)
 *   createMissing: true → unknown cabang (matched to a hub) / departments are
 *                  created on commit instead of being errors
 * }
 * Each row: { row, nik, name, branch, department, status: 'valid'|'invalid',
 *   errors: [{ code, params? }], branchId, departmentId, hubId, wilayahId,
 *   hub, wilayah, newBranch, newDepartment }
 */
function validateRows(rows, ctx) {
  const hubs = ctx.hubs || [];
  const wilayah = ctx.wilayah || [];
  const hubById = new Map(hubs.map((h) => [Number(h.id), h]));
  const wilayahById = new Map(wilayah.map((w) => [Number(w.id), w]));
  const branchByKey = new Map((ctx.branches || []).map((b) => [String(b.name_key || branchKey(b.name)), b]));
  const deptByKey = new Map((ctx.departments || []).map((d) => [`${Number(d.branch_id)}|${d.name_key || departmentKey(d.name)}`, d]));
  const existing = ctx.existingNiks || new Set();
  const firstRowOfNik = new Map();
  const resolved = new Map(); // branch key → resolution (same answer for every row)

  const resolveBranch = (name) => {
    const key = branchKey(name);
    if (resolved.has(key)) return resolved.get(key);
    let out;
    const b = branchByKey.get(key);
    if (b) {
      out = { branch: b, hub: hubById.get(Number(b.hub_id)) || null, wilayah: wilayahById.get(Number(b.wilayah_id)) || null, isNew: false };
    } else {
      const m = matchHub(name, hubs);
      if (!m.hub) {
        out = { error: m.reason === "ambiguous" ? err("BRANCH_AMBIGUOUS", { hubs: m.candidates.map((h) => h.hub).join(", ") }) : err("BRANCH_UNMATCHED") };
      } else {
        const w = wilayahOfHub(m.hub, wilayah);
        out = w ? { branch: null, hub: m.hub, wilayah: w, isNew: true } : { error: err("BRANCH_NO_WILAYAH", { hub: m.hub.hub }) };
      }
    }
    resolved.set(key, out);
    return out;
  };

  return rows.map((r) => {
    const nik = nikOf(r.nik);
    const name = clean(r.name, 200);
    const branch = clean(r.branch, 200);
    const department = clean(r.department, 200);
    const errors = [];
    const out = { row: r.row, nik, name, branch, department, branchId: null, departmentId: null, hubId: null, wilayahId: null, hub: null, wilayah: null, newBranch: false, newDepartment: false };

    const nikError = checkNik(nik);
    if (nikError) errors.push(nikError);
    else if (firstRowOfNik.has(nik)) errors.push(err("NIK_DUPLICATE_FILE", { row: firstRowOfNik.get(nik) }));
    else {
      firstRowOfNik.set(nik, r.row);
      if (existing.has(nik)) errors.push(err("NIK_EXISTS"));
    }
    const nameError = checkName(name);
    if (nameError) errors.push(nameError);

    if (!branch) errors.push(err("BRANCH_REQUIRED"));
    else if (branch.length > MAX_NAME) errors.push(err("BRANCH_TOO_LONG", { max: MAX_NAME }));
    else {
      const res = resolveBranch(branch);
      if (res.error) errors.push(res.error);
      else {
        out.hub = res.hub ? res.hub.hub : null;
        out.hubId = res.hub ? Number(res.hub.id) : null;
        out.wilayah = res.wilayah ? res.wilayah.name : null;
        out.wilayahId = res.wilayah ? Number(res.wilayah.id) : null;
        out.branchId = res.branch ? Number(res.branch.id) : null;
        out.newBranch = res.isNew;
        if (res.isNew && !ctx.createMissing) errors.push(err("BRANCH_NOT_REGISTERED", { hub: res.hub.hub }));
      }
    }

    if (!department) errors.push(err("DEPARTMENT_REQUIRED"));
    else if (department.length > MAX_NAME) errors.push(err("DEPARTMENT_TOO_LONG", { max: MAX_NAME }));
    else if (out.hubId) {
      const d = out.branchId ? deptByKey.get(`${out.branchId}|${departmentKey(department)}`) : null;
      if (d) {
        out.departmentId = Number(d.id);
        out.department = d.name; // the registered spelling
      } else {
        out.newDepartment = true;
        // An unregistered cabang has no departments yet — its BRANCH_NOT_REGISTERED already says so.
        if (!ctx.createMissing && !out.newBranch) errors.push(err("DEPARTMENT_UNKNOWN", { branch }));
      }
    }

    return { ...out, status: errors.length ? "invalid" : "valid", errors };
  });
}

/** Totals + the cabang / departments a commit would create. */
function summarize(rows) {
  const newBranches = new Map();
  const newDepartments = new Map();
  for (const r of rows) {
    if (r.newBranch && r.hubId) {
      const k = branchKey(r.branch);
      const x = newBranches.get(k) || { name: r.branch, hub: r.hub, wilayah: r.wilayah, rows: 0 };
      x.rows++;
      newBranches.set(k, x);
    }
    if (r.newDepartment && r.hubId) {
      const k = `${branchKey(r.branch)}|${departmentKey(r.department)}`;
      const x = newDepartments.get(k) || { branch: r.branch, name: r.department, rows: 0 };
      x.rows++;
      newDepartments.set(k, x);
    }
  }
  const valid = rows.filter((r) => r.status === "valid").length;
  return { total: rows.length, valid, invalid: rows.length - valid, newBranches: [...newBranches.values()], newDepartments: [...newDepartments.values()] };
}

module.exports = {
  MAX_ROWS,
  MAX_NAME,
  EmployeeError,
  clean,
  branchKey,
  departmentKey,
  nikOf,
  checkNik,
  checkName,
  readEmployeeFile,
  matchHub,
  wilayahOfHub,
  validateRows,
  summarize,
};
