"use strict";

/**
 * 3PL Loader — scan resi per wilayah + cabang (migration 027).
 *
 *   batch      one per wilayah + cabang (master_wilayah_kota) + operational
 *              date, created on the first scan, "closed" when the operation
 *              is finished (no more scans until reopened).
 *   item       one per scanned resi of a batch.
 *   processed  loader_processed_resi: every resi of a template the Loader
 *              Kodepos turned into a loader file (file or API mode) —
 *              written by markProcessed() from routes/loader.js and jobs.js.
 *
 *   scanned resi → NOT processed (belum diproses)
 *   its template processed in the Loader Kodepos → processed (sudah diproses)
 *   The order does not matter: a resi processed before it was scanned shows
 *   as processed right away.
 *
 * Scans are race-free without locks: an INSERT guarded by the unique key
 * (batch_id, resi) — the loser of a race gets ER_DUP_ENTRY → "duplicate".
 *
 * Phone numbers are never stored: the two phone columns of the template are
 * dropped, and exported empty.
 */

const XLSX = require("xlsx");
const { query } = require("../db");

/** TEMPLATE 3PL.xlsx — Sheet1, 41 columns, in this order. */
const TEMPLATE_HEADERS = Object.freeze([
  "Resi", "Partner", "Berat", "Perwakilan Tujuan", "Kode Gerai Manifest", "Gerai Manifest",
  "Kode Gerai Terakhir", "Nama Gerai Terakhir", "Pengirim", "No HP Pengirim", "Kota Pengirim",
  "Asal_kecamatan", "Penerima", "No HP Penerima", "Kota_Tujuan", "Kecamatan Tujuan",
  "Alamat Penerima", "Nama Barang", "Nilai Barang", "Koli", "Keterangan",
  "Nomor pesanan e-commerce", "COD", "Layanan", "Biaya", "Nilai COD", "Asuransi Biaya",
  "Status Terakhir", "Tanggal Status Terakhir", "Tanggal Manifest", "Status SLA", "Berat Asli",
  "Tujuan", "status_public", "tgl_status_public", "kota_asal", "Zona", "claim_value",
  "Threshold", "SLA Max", "Max X Days (EDD)",
]);
const SHEET_NAME = "Sheet1";
/** Never stored (DB) — exported empty. */
const PHONE_COLUMNS = new Set(["No HP Pengirim", "No HP Penerima"]);

const MAX_SCAN_PER_REQUEST = 500;
const STATUSES = ["all", "processed", "unprocessed"];

class ScanError extends Error {
  constructor(message, code, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

// --- pure helpers ---------------------------------------------------------------------------

/** Scanner / paste input → canonical resi (upper case, no spaces). */
function normalizeResi(v) {
  return String(v === null || v === undefined ? "" : v).replace(/\s+/g, "").toUpperCase();
}

/** A scanned resi: exactly 12 digits (0-9), nothing else. */
const SCAN_RESI_RE = /^\d{12}$/;
function isValidResi(resi) {
  return typeof resi === "string" && SCAN_RESI_RE.test(resi);
}

/**
 * A resi in a Loader template (letters, digits and "-", 6–40 characters). Kept
 * lenient: marking a template row processed never hurts, only scanning is strict.
 */
function isTemplateResi(resi) {
  return /^[A-Z0-9-]{6,40}$/.test(resi);
}

/** "a\nb, c;d" → ["A", "B", "C", "D"] (order kept, empties dropped). */
function splitResiInput(input) {
  const list = Array.isArray(input) ? input : String(input || "").split(/[\s,;]+/);
  return list.map(normalizeResi).filter(Boolean);
}

/** YYYY-MM-DD in Asia/Jakarta (UTC+7, no DST). */
function jakartaDate(now = new Date()) {
  return new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** DB "YYYY-MM-DD HH:mm:ss" (session time zone = server clock, dateStrings) → ISO string. */
function iso(v) {
  if (!v) return null;
  // DB timestamps (dateStrings) are in the MySQL session time zone = the server's
  // own clock (SYSTEM, WIB), like every other module that returns them as-is —
  // so read them as server-local time, never as UTC (that showed scans +7 h late).
  const d = new Date(String(v).replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const headerKey = (h) => String(h === null || h === undefined ? "" : h).trim().toLowerCase();

/**
 * Template table ({ headers, rows } as read by the Loader, server/loader/excel.js)
 * → [{ resi, data }] with the TEMPLATE 3PL columns by name. Phone columns are
 * dropped; invalid resi skipped; the first row of a double resi wins.
 */
function templateRows(table) {
  if (!table || !Array.isArray(table.headers) || !Array.isArray(table.rows)) return [];
  const header = table.headers.map(headerKey);
  const resiIndex = header.indexOf("resi");
  if (resiIndex < 0) return [];
  const columns = TEMPLATE_HEADERS.map((name) => ({ name, index: header.indexOf(name.toLowerCase()) }))
    .filter((c) => c.index >= 0 && c.name !== "Resi" && !PHONE_COLUMNS.has(c.name));
  const seen = new Set();
  const out = [];
  for (const r of table.rows) {
    const resi = normalizeResi(r && r[resiIndex]);
    if (!isTemplateResi(resi) || seen.has(resi)) continue;
    seen.add(resi);
    const data = {};
    for (const c of columns) {
      const v = r[c.index];
      if (v !== "" && v !== null && v !== undefined) data[c.name] = typeof v === "number" ? v : String(v);
    }
    out.push({ resi, data });
  }
  return out;
}

/** Template .xlsx buffer → templateRows (sheet with a "Resi" header in its top 10 rows). */
function templateRowsFromBuffer(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: false });
  for (const name of [SHEET_NAME, ...wb.SheetNames.filter((n) => n !== SHEET_NAME)]) {
    const ws = wb.Sheets[name];
    if (!ws || !ws["!ref"]) continue;
    const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true, blankrows: false });
    const shown = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: false });
    const h = raw.slice(0, 10).findIndex((r) => r.some((c) => headerKey(c) === "resi"));
    if (h < 0) continue;
    // Keep zero-padded resi as displayed ("004689202216"), like the Loader does.
    const rows = raw.slice(h + 1).map((r, i) => r.map((v, col) => {
      const text = shown[h + 1 + i] ? shown[h + 1 + i][col] : undefined;
      return typeof v === "number" && typeof text === "string" && /^0\d+$/.test(text) ? text : v;
    }));
    return templateRows({ headers: raw[h], rows });
  }
  return [];
}

/**
 * Items → .xlsx in the TEMPLATE 3PL format: sheet "Sheet1", the 41 headers in
 * order; Resi from the scan, every other column from the processed template
 * row (phone columns and unknown values stay empty).
 */
function buildExportWorkbook(items) {
  const aoa = [TEMPLATE_HEADERS.slice()];
  for (const it of items) {
    const data = it.data || {};
    aoa.push(TEMPLATE_HEADERS.map((h) => (h === "Resi" ? it.resi : PHONE_COLUMNS.has(h) ? "" : data[h] === undefined ? "" : data[h])));
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = TEMPLATE_HEADERS.map((h) => ({ wch: Math.max(10, Math.min(30, h.length + 2)) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, SHEET_NAME);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

/** Processing state of a scanned resi (pure, mirrors the SQL filters). */
function itemState(it) {
  return it && (it.processed_at || it.processedAt) ? "processed" : "unprocessed";
}

/** SQL condition of a status filter (alias p = loader_processed_resi, LEFT JOINed). */
function statusCondition(status) {
  if (status === "processed") return "p.resi IS NOT NULL";
  if (status === "unprocessed") return "p.resi IS NULL";
  return "1 = 1";
}

function exportFileName(batch, status) {
  const clean = (s) => String(s || "").replace(/[\\/:*?"<>|\r\n]+/g, " ").trim();
  const suffix = status === "processed" ? " - sudah diproses" : status === "unprocessed" ? " - belum diproses" : "";
  return `3PL ${clean(batch.wilayah_name)} ${clean(batch.kota_name)} ${batch.op_date}${suffix}.xlsx`;
}

// --- DB ------------------------------------------------------------------------------------

/** Wilayah → cabang (master_wilayah → master_wilayah_kota), for the pickers. */
async function loadOptions() {
  const wilayah = await query("SELECT id, name FROM master_wilayah ORDER BY name");
  const kota = await query("SELECT id, wilayah_id, kota FROM master_wilayah_kota ORDER BY kota");
  return wilayah.map((w) => ({
    id: Number(w.id),
    name: w.name,
    cabang: kota.filter((k) => Number(k.wilayah_id) === Number(w.id)).map((k) => ({ id: Number(k.id), name: k.kota })),
  }));
}

/**
 * { wilayahId, kotaId, date } → validated context. Every scan / status
 * request goes through this: no wilayah or cabang → 400.
 */
async function resolveContext(input) {
  const b = input || {};
  const wilayahId = idOf(b.wilayahId);
  if (!wilayahId) throw new ScanError("Choose a wilayah first.", "WILAYAH_REQUIRED");
  const kotaId = idOf(b.kotaId);
  if (!kotaId) throw new ScanError("Choose a cabang first.", "CABANG_REQUIRED");
  const date = b.date === undefined || b.date === null || b.date === "" ? jakartaDate() : String(b.date);
  if (!isValidDate(date)) throw new ScanError("The operational date is not valid.", "DATE_INVALID");
  const [w] = await query("SELECT id, name FROM master_wilayah WHERE id = ?", [wilayahId]);
  if (!w) throw new ScanError("The selected wilayah does not exist in Master Data.", "WILAYAH_UNKNOWN");
  const [k] = await query("SELECT id, wilayah_id, kota FROM master_wilayah_kota WHERE id = ?", [kotaId]);
  if (!k || Number(k.wilayah_id) !== wilayahId) {
    throw new ScanError("The selected cabang does not belong to the selected wilayah.", "CABANG_MISMATCH");
  }
  return { wilayahId, kotaId, wilayahName: w.name, kotaName: k.kota, date };
}

const BATCH_SELECT = `SELECT b.*, DATE_FORMAT(b.op_date, '%Y-%m-%d') AS op_date,
       cu.full_name AS created_by_name, xu.full_name AS closed_by_name
  FROM loader_scan_batches b
  LEFT JOIN users cu ON cu.id = b.created_by
  LEFT JOIN users xu ON xu.id = b.closed_by`;

async function findBatch(ctx) {
  const [b] = await query(`${BATCH_SELECT} WHERE b.wilayah_id = ? AND b.kota_id = ? AND b.op_date = ?`, [ctx.wilayahId, ctx.kotaId, ctx.date]);
  return b || null;
}

async function getBatchById(id) {
  const [b] = await query(`${BATCH_SELECT} WHERE b.id = ?`, [idOf(id) || 0]);
  if (!b) throw new ScanError("Scan batch not found.", "BATCH_NOT_FOUND", 404);
  return b;
}

/** Get or create (unique key → safe when two operators start at once). */
async function ensureBatch(ctx, userId) {
  await query(
    `INSERT IGNORE INTO loader_scan_batches (wilayah_id, kota_id, wilayah_name, kota_name, op_date, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [ctx.wilayahId, ctx.kotaId, ctx.wilayahName, ctx.kotaName, ctx.date, userId || null]
  );
  return findBatch(ctx);
}

function assertOpen(batch) {
  if (batch.status === "closed") {
    throw new ScanError("This operation is finished. Reopen it to scan again.", "BATCH_CLOSED", 409);
  }
}

async function countsOf(batchId) {
  const [c] = await query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(p.resi IS NOT NULL), 0) AS processed,
            COALESCE(SUM(p.resi IS NULL), 0) AS unprocessed,
            COALESCE(SUM(i.scan_count > 1), 0) AS rescanned
       FROM loader_scan_items i LEFT JOIN loader_processed_resi p ON p.resi = i.resi
      WHERE i.batch_id = ?`,
    [batchId]
  );
  const n = (v) => Number(v) || 0;
  return { total: n(c.total), processed: n(c.processed), unprocessed: n(c.unprocessed), rescanned: n(c.rescanned) };
}

function batchView(b, counts) {
  return {
    id: Number(b.id),
    wilayahId: Number(b.wilayah_id),
    kotaId: Number(b.kota_id),
    wilayah: b.wilayah_name,
    cabang: b.kota_name,
    date: b.op_date,
    status: b.status,
    createdBy: b.created_by_name || null,
    createdAt: iso(b.created_at),
    closedBy: b.closed_by_name || null,
    closedAt: iso(b.closed_at),
    counts,
  };
}

/**
 * Records scanned resi (one request = up to 500, in order). Per resi:
 *   ok         saved (processed tells whether the Loader already processed it)
 *   duplicate  already scanned in this batch (scan_count + 1, first scan kept)
 *   invalid    not exactly 12 digits (nothing stored)
 */
async function recordScans(ctx, input, user) {
  const list = splitResiInput(input);
  if (!list.length) throw new ScanError("Scan or type at least one resi.", "RESI_REQUIRED");
  if (list.length > MAX_SCAN_PER_REQUEST) {
    throw new ScanError(`At most ${MAX_SCAN_PER_REQUEST} resi per request.`, "TOO_MANY_RESI");
  }
  const batch = await ensureBatch(ctx, user.id);
  assertOpen(batch);
  const results = [];
  for (const resi of list) {
    if (!isValidResi(resi)) {
      results.push({ resi, status: "invalid" });
      continue;
    }
    let status = "ok";
    try {
      await query(
        `INSERT INTO loader_scan_items (batch_id, resi, scanned_at, last_scanned_at, scanned_by, scan_count)
         VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 1)`,
        [batch.id, resi, user.id]
      );
    } catch (err) {
      if (err.code !== "ER_DUP_ENTRY") throw err;
      status = "duplicate";
      await query("UPDATE loader_scan_items SET scan_count = scan_count + 1, last_scanned_at = CURRENT_TIMESTAMP WHERE batch_id = ? AND resi = ?", [batch.id, resi]);
    }
    const [row] = await query(
      `SELECT i.scanned_at, i.scan_count, u.full_name AS scanned_by_name, p.processed_at
         FROM loader_scan_items i LEFT JOIN users u ON u.id = i.scanned_by
         LEFT JOIN loader_processed_resi p ON p.resi = i.resi
        WHERE i.batch_id = ? AND i.resi = ?`,
      [batch.id, resi]
    );
    const processedAt = iso(row.processed_at);
    results.push(
      status === "ok"
        ? { resi, status, processed: Boolean(processedAt), processedAt }
        : { resi, status, processed: Boolean(processedAt), processedAt, firstScannedAt: iso(row.scanned_at), firstScannedBy: row.scanned_by_name || null, scanCount: Number(row.scan_count) }
    );
  }
  return { batch, results };
}

/**
 * Loader Kodepos produced a loader file from these template rows → every resi
 * is "processed" (latest run wins). Never throws: the loader result must not
 * fail because of the scan module (e.g. migration 027 not installed yet).
 * @returns {Promise<{ marked: number, scanned: number }>} scanned = how many of them were scanned
 */
async function markProcessed(rows, meta = {}) {
  try {
    const list = (rows || []).filter((r) => r && isTemplateResi(r.resi));
    if (!list.length) return { marked: 0, scanned: 0 };
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      await query(
        `INSERT INTO loader_processed_resi (resi, processed_at, processed_by, mode, loader_job, template_name, wilayah_name, kota_name, row_data)
         VALUES ${chunk.map(() => "(?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
         ON DUPLICATE KEY UPDATE processed_at = CURRENT_TIMESTAMP, processed_by = VALUES(processed_by), mode = VALUES(mode),
           loader_job = VALUES(loader_job), template_name = VALUES(template_name), wilayah_name = VALUES(wilayah_name),
           kota_name = VALUES(kota_name), row_data = VALUES(row_data)`,
        chunk.flatMap((r) => [
          r.resi, meta.userId || null, String(meta.mode || "file").slice(0, 10), meta.job ? String(meta.job).slice(0, 40) : null,
          meta.templateName ? String(meta.templateName).slice(0, 200) : null,
          meta.wilayah ? String(meta.wilayah).slice(0, 100) : null, meta.kota ? String(meta.kota).slice(0, 100) : null,
          JSON.stringify(r.data || {}),
        ])
      );
    }
    const [{ n }] = await query(
      `SELECT COUNT(DISTINCT resi) AS n FROM loader_scan_items WHERE resi IN (${list.map(() => "?").join(", ")})`,
      list.map((r) => r.resi)
    );
    return { marked: list.length, scanned: Number(n) || 0 };
  } catch (err) {
    if (!(err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146))) console.error("[loader-scan] mark processed:", err.message);
    return { marked: 0, scanned: 0 };
  }
}

async function setClosed(batch, closed, userId) {
  if (closed) {
    await query("UPDATE loader_scan_batches SET status = 'closed', closed_by = ?, closed_at = CURRENT_TIMESTAMP WHERE id = ?", [userId || null, batch.id]);
  } else {
    await query("UPDATE loader_scan_batches SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = ?", [batch.id]);
  }
  return getBatchById(batch.id);
}

function itemView(r) {
  let data = {};
  try {
    data = r.row_data ? JSON.parse(r.row_data) : {};
  } catch (_) {
    data = {};
  }
  return {
    id: Number(r.id),
    resi: r.resi,
    state: r.processed_at ? "processed" : "unprocessed",
    scannedAt: iso(r.scanned_at),
    scannedBy: r.scanned_by_name || null,
    scanCount: Number(r.scan_count) || 0,
    processedAt: iso(r.processed_at),
    processedBy: r.processed_by_name || null,
    processedTemplate: r.template_name || null,
    data,
  };
}

/** Scanned resi of a batch: status filter, resi search, paging (scan order). */
async function listItems(batchId, { status = "all", q = "", page = 1, pageSize = 50, all = false } = {}) {
  const st = STATUSES.includes(status) ? status : "all";
  const where = ["i.batch_id = ?", statusCondition(st)];
  const params = [batchId];
  const term = normalizeResi(q);
  if (term) {
    where.push("i.resi LIKE ?");
    params.push(`%${term.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
  }
  const from = "FROM loader_scan_items i LEFT JOIN loader_processed_resi p ON p.resi = i.resi";
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const p = Math.max(1, Number(page) || 1);
  const [{ n }] = await query(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(" AND ")}`, params);
  const rows = await query(
    `SELECT i.*, u.full_name AS scanned_by_name, p.processed_at, p.template_name, p.row_data, pu.full_name AS processed_by_name
       ${from}
       LEFT JOIN users u ON u.id = i.scanned_by
       LEFT JOIN users pu ON pu.id = p.processed_by
      WHERE ${where.join(" AND ")}
      ORDER BY i.scanned_at, i.id
      ${all ? "" : `LIMIT ${size} OFFSET ${(p - 1) * size}`}`,
    params
  );
  return { status: st, total: Number(n) || 0, page: p, pageSize: size, items: rows.map(itemView) };
}

/**
 * Remove scanned resi of a batch that are ALREADY processed in the Loader
 * Kodepos (loader_scan_items only; the processed mark stays). itemIds = the
 * rows to remove, or null for every processed row of the batch. Rows that are
 * not processed (or not in this batch) are never removed: they come back as
 * `skipped`. Returns { deleted: [resi], skipped }.
 */
async function deleteProcessedItems(batchId, itemIds = null) {
  const ids = deleteIds(itemIds);
  const only = ids ? ` AND i.id IN (${ids.map(() => "?").join(", ")})` : "";
  const rows = await query(
    `SELECT i.id, i.resi FROM loader_scan_items i JOIN loader_processed_resi p ON p.resi = i.resi
      WHERE i.batch_id = ?${only} ORDER BY i.scanned_at, i.id`,
    [batchId, ...(ids || [])]
  );
  if (rows.length) {
    const del = rows.map((r) => r.id);
    for (let i = 0; i < del.length; i += 1000) {
      const chunk = del.slice(i, i + 1000);
      // Re-checked in the DELETE itself: only rows that are still processed go.
      await query(
        `DELETE i FROM loader_scan_items i JOIN loader_processed_resi p ON p.resi = i.resi
          WHERE i.batch_id = ? AND i.id IN (${chunk.map(() => "?").join(", ")})`,
        [batchId, ...chunk]
      );
    }
  }
  return { deleted: rows.map((r) => r.resi), skipped: ids ? ids.length - rows.length : 0 };
}

/**
 * Remove scanned resi of a batch that are NOT processed yet in the Loader
 * Kodepos (wrong scan, wrong cabang, …). itemIds = the rows to remove, or null
 * for every not-processed row of the batch. Rows that are already processed
 * (or not in this batch) are never removed: they come back as `skipped`.
 * Returns { deleted: [resi], skipped }.
 */
async function deleteUnprocessedItems(batchId, itemIds = null) {
  const ids = deleteIds(itemIds);
  const only = ids ? ` AND i.id IN (${ids.map(() => "?").join(", ")})` : "";
  const rows = await query(
    `SELECT i.id, i.resi FROM loader_scan_items i LEFT JOIN loader_processed_resi p ON p.resi = i.resi
      WHERE i.batch_id = ? AND p.resi IS NULL${only} ORDER BY i.scanned_at, i.id`,
    [batchId, ...(ids || [])]
  );
  if (rows.length) {
    const del = rows.map((r) => r.id);
    for (let i = 0; i < del.length; i += 1000) {
      const chunk = del.slice(i, i + 1000);
      // Re-checked in the DELETE itself: a row processed in the meantime stays.
      await query(
        `DELETE i FROM loader_scan_items i LEFT JOIN loader_processed_resi p ON p.resi = i.resi
          WHERE i.batch_id = ? AND p.resi IS NULL AND i.id IN (${chunk.map(() => "?").join(", ")})`,
        [batchId, ...chunk]
      );
    }
  }
  return { deleted: rows.map((r) => r.resi), skipped: ids ? ids.length - rows.length : 0 };
}

/** itemIds of a delete request → unique ids, or null (= every matching row). */
function deleteIds(itemIds) {
  if (itemIds === null || itemIds === undefined) return null;
  if (!Array.isArray(itemIds)) throw new ScanError("Choose the resi to delete.", "ITEMS_REQUIRED");
  const ids = [...new Set(itemIds.map(idOf).filter(Boolean))];
  if (!ids.length) throw new ScanError("Choose the resi to delete.", "ITEMS_REQUIRED");
  if (ids.length > 5000) throw new ScanError("At most 5000 resi per request.", "TOO_MANY_ITEMS");
  return ids;
}

// --- history (scan_resi.history): every batch of a date range -------------------------------

const HISTORY_STATUSES = ["all", "processed", "unprocessed", "rescanned"];
const HISTORY_MAX_DAYS = 92;
const HISTORY_EXPORT_MAX = 50000;

/** Days between two YYYY-MM-DD dates (to - from). */
function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

/**
 * History query input → validated filter (pure). Dates default to today;
 * one date given = that single day; range at most HISTORY_MAX_DAYS days.
 * Wilayah / cabang are optional; status all | processed | unprocessed |
 * rescanned (scanned more than once = duplicate scans).
 */
function historyFilter(input, today = jakartaDate()) {
  const b = input || {};
  const blank = (v) => v === undefined || v === null || v === "";
  let dateFrom = blank(b.dateFrom) ? null : String(b.dateFrom);
  let dateTo = blank(b.dateTo) ? null : String(b.dateTo);
  if (!dateFrom && !dateTo) dateFrom = dateTo = today;
  else if (!dateFrom) dateFrom = dateTo;
  else if (!dateTo) dateTo = dateFrom;
  if (!isValidDate(dateFrom) || !isValidDate(dateTo)) throw new ScanError("The operational date is not valid.", "DATE_INVALID");
  if (dateFrom > dateTo) throw new ScanError("The start date must be on or before the end date.", "DATE_RANGE");
  if (daysBetween(dateFrom, dateTo) + 1 > HISTORY_MAX_DAYS) {
    throw new ScanError(`Choose at most ${HISTORY_MAX_DAYS} days.`, "DATE_RANGE_TOO_LONG");
  }
  const wilayahId = blank(b.wilayahId) ? null : idOf(b.wilayahId);
  if (!blank(b.wilayahId) && !wilayahId) throw new ScanError("The selected wilayah does not exist in Master Data.", "WILAYAH_UNKNOWN");
  const kotaId = blank(b.kotaId) ? null : idOf(b.kotaId);
  if (!blank(b.kotaId) && !kotaId) throw new ScanError("The selected cabang does not belong to the selected wilayah.", "CABANG_MISMATCH");
  return {
    dateFrom,
    dateTo,
    wilayahId,
    kotaId,
    status: HISTORY_STATUSES.includes(b.status) ? b.status : "all",
    q: normalizeResi(b.q),
  };
}

/**
 * SQL (alias b = loader_scan_batches) of the caller's scan scope (pure):
 * all → nothing; missing (leader hub without wilayah) → no row; scoped →
 * the account's wilayah (+ cabang). A filter outside the scope matches
 * nothing rather than leaking other wilayah.
 */
function scopeConditions(scope) {
  if (!scope || scope.mode === "all") return { where: [], params: [] };
  if (scope.mode !== "scoped") return { where: ["1 = 0"], params: [] };
  const where = ["b.wilayah_id = ?"];
  const params = [scope.wilayahId];
  if (Array.isArray(scope.kotaIds) && scope.kotaIds.length) {
    where.push(`b.kota_id IN (${scope.kotaIds.map(() => "?").join(", ")})`);
    params.push(...scope.kotaIds);
  }
  return { where, params };
}

/** WHERE of a history filter, without (base) or with the status. */
function historyWhere(f, scope, withStatus) {
  const s = scopeConditions(scope);
  const where = ["b.op_date BETWEEN ? AND ?", ...s.where];
  const params = [f.dateFrom, f.dateTo, ...s.params];
  if (f.wilayahId) {
    where.push("b.wilayah_id = ?");
    params.push(f.wilayahId);
  }
  if (f.kotaId) {
    where.push("b.kota_id = ?");
    params.push(f.kotaId);
  }
  if (f.q) {
    where.push("i.resi LIKE ?");
    params.push(`%${f.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
  }
  if (withStatus && f.status === "rescanned") where.push("i.scan_count > 1");
  else if (withStatus && f.status !== "all") where.push(statusCondition(f.status));
  return { where: where.join(" AND "), params };
}

const HISTORY_FROM = `FROM loader_scan_items i
  JOIN loader_scan_batches b ON b.id = i.batch_id
  LEFT JOIN loader_processed_resi p ON p.resi = i.resi`;

/**
 * Scanned resi of every batch in a date range (newest first), narrowed to
 * the caller's scope. summary counts ignore the status filter (they label
 * the status tabs); total is the count for the chosen status.
 */
async function listHistory(input, scope, { all = false, today } = {}) {
  const f = historyFilter(input, today);
  const base = historyWhere(f, scope, false);
  const [c] = await query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(p.resi IS NOT NULL), 0) AS processed,
            COALESCE(SUM(p.resi IS NULL), 0) AS unprocessed,
            COALESCE(SUM(i.scan_count > 1), 0) AS rescanned,
            COUNT(DISTINCT b.id) AS batches
       ${HISTORY_FROM} WHERE ${base.where}`,
    base.params
  );
  const n = (v) => Number(v) || 0;
  const summary = { total: n(c.total), processed: n(c.processed), unprocessed: n(c.unprocessed), rescanned: n(c.rescanned), batches: n(c.batches) };
  const w = historyWhere(f, scope, true);
  const total = f.status === "all" ? summary.total : summary[f.status];
  if (all && total > HISTORY_EXPORT_MAX) {
    throw new ScanError(`The export has more than ${HISTORY_EXPORT_MAX} rows. Narrow the filter.`, "TOO_MANY_ROWS");
  }
  const size = Math.min(200, Math.max(1, Number(input && input.pageSize) || 50));
  const page = Math.max(1, Number(input && input.page) || 1);
  const rows = await query(
    `SELECT i.*, u.full_name AS scanned_by_name, p.processed_at, p.template_name, p.row_data, pu.full_name AS processed_by_name,
            b.wilayah_name, b.kota_name, b.status AS batch_status, DATE_FORMAT(b.op_date, '%Y-%m-%d') AS op_date
       ${HISTORY_FROM}
       LEFT JOIN users u ON u.id = i.scanned_by
       LEFT JOIN users pu ON pu.id = p.processed_by
      WHERE ${w.where}
      ORDER BY b.op_date DESC, i.scanned_at DESC, i.id DESC
      ${all ? "" : `LIMIT ${size} OFFSET ${(page - 1) * size}`}`,
    w.params
  );
  return {
    filter: f,
    summary,
    total,
    page,
    pageSize: size,
    items: rows.map((r) => ({
      ...itemView(r),
      date: r.op_date,
      batchId: Number(r.batch_id),
      batchStatus: r.batch_status,
      wilayah: r.wilayah_name,
      cabang: r.kota_name,
    })),
  };
}

/**
 * "Hapus semua" of the history: remove EVERY scanned resi that matches the
 * filter (all pages, any day / cabang of the range), narrowed to the
 * caller's scope. can = { processed, unprocessed } (scan_resi.delete /
 * scan_resi.delete_unprocessed): a row of a kind the caller may not delete
 * stays and is counted as `skipped`. The kind is checked again in the
 * DELETE itself, so a row processed in the meantime is never removed by
 * the wrong key. The Loader Kodepos mark (loader_processed_resi) stays.
 * Returns { filter, deleted, processed, unprocessed, skipped, batches, resi }.
 */
async function deleteHistory(input, scope, can, { today } = {}) {
  const f = historyFilter(input, today);
  if (!can || (!can.processed && !can.unprocessed)) {
    throw new ScanError("You do not have permission to perform this action.", "FORBIDDEN", 403);
  }
  const w = historyWhere(f, scope, true);
  const rows = await query(
    `SELECT i.id, i.resi, i.batch_id, (p.resi IS NOT NULL) AS processed ${HISTORY_FROM}
      WHERE ${w.where} ORDER BY b.op_date DESC, i.scanned_at DESC, i.id DESC`,
    w.params
  );
  if (rows.length > HISTORY_EXPORT_MAX) {
    throw new ScanError(`More than ${HISTORY_EXPORT_MAX} resi match. Narrow the filter.`, "TOO_MANY_ROWS");
  }
  const kinds = { processed: [], unprocessed: [] };
  let skipped = 0;
  for (const r of rows) {
    const kind = Number(r.processed) ? "processed" : "unprocessed";
    if (can[kind]) kinds[kind].push(r);
    else skipped++;
  }
  const done = { processed: 0, unprocessed: 0 };
  const batches = new Set();
  const resi = [];
  for (const kind of ["processed", "unprocessed"]) {
    const list = kinds[kind];
    const join = kind === "processed" ? "JOIN loader_processed_resi p ON p.resi = i.resi" : "LEFT JOIN loader_processed_resi p ON p.resi = i.resi";
    const still = kind === "processed" ? "" : " AND p.resi IS NULL";
    for (let i = 0; i < list.length; i += 1000) {
      const chunk = list.slice(i, i + 1000);
      const r = await query(
        `DELETE i FROM loader_scan_items i ${join} WHERE i.id IN (${chunk.map(() => "?").join(", ")})${still}`,
        chunk.map((x) => x.id)
      );
      const n = r && typeof r.affectedRows === "number" ? r.affectedRows : chunk.length;
      done[kind] += n;
      skipped += chunk.length - n;
      for (const x of chunk) batches.add(Number(x.batch_id));
      if (resi.length < 20) resi.push(...chunk.slice(0, 20 - resi.length).map((x) => x.resi));
    }
  }
  return {
    filter: f,
    deleted: done.processed + done.unprocessed,
    processed: done.processed,
    unprocessed: done.unprocessed,
    skipped,
    batches: batches.size,
    resi,
  };
}

/** "3PL Riwayat 2026-12-01 sd 2026-12-20 Tasikmalaya Ciamis - belum diproses.xlsx" */
function historyFileName(f, names = {}) {
  const clean = (s) => String(s || "").replace(/[\\/:*?"<>|\r\n]+/g, " ").trim();
  const dates = f.dateFrom === f.dateTo ? f.dateFrom : `${f.dateFrom} sd ${f.dateTo}`;
  const place = [names.wilayah, names.cabang].map(clean).filter(Boolean).join(" ");
  const suffix = { processed: " - sudah diproses", unprocessed: " - belum diproses", rescanned: " - scan ulang" }[f.status] || "";
  return `3PL Riwayat ${dates}${place ? ` ${place}` : ""}${suffix}.xlsx`;
}

module.exports = {
  HISTORY_STATUSES,
  HISTORY_MAX_DAYS,
  HISTORY_EXPORT_MAX,
  historyFilter,
  scopeConditions,
  listHistory,
  historyFileName,
  deleteHistory,
  deleteProcessedItems,
  deleteUnprocessedItems,
  TEMPLATE_HEADERS,
  SHEET_NAME,
  PHONE_COLUMNS,
  MAX_SCAN_PER_REQUEST,
  STATUSES,
  ScanError,
  normalizeResi,
  isValidResi,
  isTemplateResi,
  SCAN_RESI_RE,
  splitResiInput,
  jakartaDate,
  isValidDate,
  templateRows,
  templateRowsFromBuffer,
  buildExportWorkbook,
  itemState,
  statusCondition,
  exportFileName,
  loadOptions,
  resolveContext,
  findBatch,
  getBatchById,
  ensureBatch,
  countsOf,
  batchView,
  recordScans,
  markProcessed,
  setClosed,
  listItems,
};
