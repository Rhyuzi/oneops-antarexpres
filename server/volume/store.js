"use strict";

/**
 * Volume analyzer — database access (migration 032). Aggregates only.
 *
 * Idempotency: a snapshot is unique per (wilayah, period). Saving a month
 * that already exists deletes the old snapshot (its aggregates go with it,
 * ON DELETE CASCADE) and inserts the new one in the SAME transaction, so a
 * re-upload of a month replaces it and never doubles the numbers.
 *
 * Tier counts are never stored: every read applies the current tier list
 * to the Berat key of the aggregates (query.js).
 */

const { pool, query } = require("../db");
const { DIMENSION_KEYS, MEASURES, normalizeCharts } = require("./rules");
const { VolumeError, buildSummarySql, buildValuesSql, numericRow, metricCatalog, tierBucketKeys } = require("./query");
const { leafRows, pivotEntries } = require("./tree");

const INSERT_BATCH = 500;

const isMissingTable = (err) => err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146);

async function getWilayah(id) {
  const [w] = await query("SELECT id, name, name_key, kodepos_wilayah, dest_code FROM master_wilayah WHERE id = ?", [id]);
  return w || null;
}

async function listWilayah() {
  return query("SELECT id, name, dest_code FROM master_wilayah ORDER BY name");
}

const AGG_COLS = [...DIMENSION_KEYS, "berat", ...MEASURES];

async function insertAggregates(conn, snapshotId, groups) {
  for (let i = 0; i < groups.length; i += INSERT_BATCH) {
    const chunk = groups.slice(i, i + INSERT_BATCH);
    const placeholders = chunk.map(() => `(?, ${AGG_COLS.map(() => "?").join(", ")})`).join(", ");
    const params = [];
    for (const g of chunk) params.push(snapshotId, ...g);
    await conn.query(`INSERT INTO volume_aggregates (snapshot_id, ${AGG_COLS.join(", ")}) VALUES ${placeholders}`, params);
  }
}

/**
 * Save the worker result of an LPB file: every month in it replaces that
 * month of the wilayah. One transaction for the whole file.
 * @returns {Promise<Array<{ period, rows, replaced: null | { rows, fileName } }>>}
 */
async function saveLpbResult({ wilayahId, result, fileName, dateBasis, jobId, userId }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = [];
    for (const p of result.periods) {
      const [old] = (await conn.query(
        "SELECT id, total_rows, file_name FROM volume_snapshots WHERE wilayah_id = ? AND period = ? FOR UPDATE",
        [wilayahId, p.period]
      ))[0];
      if (old) await conn.query("DELETE FROM volume_snapshots WHERE id = ?", [old.id]);
      const [res] = await conn.query(
        `INSERT INTO volume_snapshots (wilayah_id, period, file_name, date_basis, total_rows, invalid_rows, date_min, date_max, job_id, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [wilayahId, p.period, fileName ? String(fileName).slice(0, 255) : null, dateBasis || null, p.rows, p.invalid || 0,
          p.dateMin || null, p.dateMax || null, jobId || null, userId || null]
      );
      await insertAggregates(conn, res.insertId, p.groups);
      out.push({ period: p.period, rows: p.rows, replaced: old ? { rows: Number(old.total_rows), fileName: old.file_name } : null });
    }
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Months stored for a wilayah (or all), each with its tier breakdown under
 * the CURRENT tier list (computed now from the aggregates).
 */
/**
 * Stored months with their tier breakdown; sort period (default, newest
 * first) / wilayah / total, dir asc | desc.
 * paging { page, pageSize }: one page + total; without it at most 500 months
 * (export). Returns { snapshots, total, page, pageSize }.
 */
const SNAPSHOT_SORTS = { period: "s.period", wilayah: "w.name", total: "s.total_rows" };
async function listSnapshots({ wilayahId = null, periodFrom = null, periodTo = null, sort = "period", dir = "desc" } = {}, tiers = [], paging = null) {
  const where = [];
  const params = [];
  if (wilayahId) {
    where.push("s.wilayah_id = ?");
    params.push(wilayahId);
  }
  if (periodFrom) {
    where.push("s.period >= ?");
    params.push(periodFrom);
  }
  if (periodTo) {
    where.push("s.period <= ?");
    params.push(periodTo);
  }
  const buckets = metricCatalog(tiers).filter((m) => tierBucketKeys(tiers).includes(m.key));
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const pageSize = paging ? Math.min(100, Math.max(1, Math.floor(Number(paging.pageSize)) || 12)) : 500;
  const [{ total }] = await query(`SELECT COUNT(*) AS total FROM volume_snapshots s ${whereSql}`, params);
  const pages = Math.max(1, Math.ceil(Number(total) / pageSize));
  const page = paging ? Math.min(pages, Math.max(1, Math.floor(Number(paging.page)) || 1)) : 1;
  const rows = await query(
    `SELECT s.id, s.wilayah_id, w.name AS wilayah, s.period, s.file_name, s.date_basis, s.total_rows,
            s.date_min, s.date_max, s.updated_at, u.username AS uploaded_by
       FROM volume_snapshots s
       JOIN master_wilayah w ON w.id = s.wilayah_id
       LEFT JOIN users u ON u.id = s.uploaded_by
      ${whereSql}
      ORDER BY ${SNAPSHOT_SORTS[sort] || SNAPSHOT_SORTS.period} ${dir === "asc" ? "ASC" : "DESC"}, s.period DESC, w.name ASC
      LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );
  const counts = new Map();
  if (rows.length) {
    const ids = rows.map((r) => Number(r.id));
    const agg = await query(
      `SELECT a.snapshot_id, ${buckets.map((b, i) => `${b.sql} AS b${i}`).join(", ")}
         FROM volume_aggregates a WHERE a.snapshot_id IN (${ids.map(() => "?").join(", ")}) GROUP BY a.snapshot_id`,
      ids
    );
    for (const a of agg) counts.set(Number(a.snapshot_id), a);
  }
  const snapshots = rows.map((r) => ({
    id: Number(r.id),
    wilayahId: Number(r.wilayah_id),
    wilayah: r.wilayah,
    period: r.period,
    fileName: r.file_name,
    dateBasis: r.date_basis,
    total: Number(r.total_rows),
    tiers: Object.fromEntries(buckets.map((b, i) => [b.key, Number((counts.get(Number(r.id)) || {})[`b${i}`]) || 0])),
    dateMin: r.date_min,
    dateMax: r.date_max,
    updatedAt: r.updated_at,
    uploadedBy: r.uploaded_by,
  }));
  return { snapshots, total: Number(total), page, pageSize };
}

/**
 * One page of the pivot + totals + number of lines. rows = the normal rows of
 * the page; entries = the page laid out by the group tree (server/volume/tree.js,
 * group rows with subtotals included); total counts the group rows too (they
 * take a line of the page).
 */
async function summary(q, tiers) {
  const sql = buildSummarySql(q, tiers);
  const [rows, countRows, totalRows] = await Promise.all([
    query(sql.rows.sql, sql.rows.params),
    sql.count ? query(sql.count.sql, sql.count.params) : Promise.resolve([{ n: 1 }]),
    query(sql.totals.sql, sql.totals.params),
  ]);
  const totals = numericRow(totalRows[0] || {}, { groupBy: [], metrics: q.metrics }, sql.alias);
  const all = q.groupBy.length ? rows.map((r) => numericRow(r, q, sql.alias, sql.tree)) : [totals];
  return {
    rows: leafRows(q, all),
    entries: pivotEntries(q, all),
    total: Number((countRows[0] || {}).n) || 0,
    totals,
  };
}

/**
 * Every group (export / chart) — refused above maxRows: narrow the selection.
 * Two or more fields: the rollup subtotal rows are included (`_level`), unless flat.
 */
async function allRows(q, tiers, maxRows, { flat = false } = {}) {
  const sql = buildSummarySql(q, tiers, { limit: false, maxRows, flat });
  const rows = await query(sql.rows.sql, sql.rows.params);
  if (rows.length > maxRows) {
    throw new VolumeError(`More than ${maxRows} rows. Choose fewer fields or months.`, "VOLUME_EXPORT_TOO_MANY", 400, { max: maxRows });
  }
  const totals = numericRow((await query(sql.totals.sql, sql.totals.params))[0] || {}, { groupBy: [], metrics: q.metrics }, sql.alias);
  return { rows: q.groupBy.length ? rows.map((r) => numericRow(r, q, sql.alias, sql.tree)) : [totals], totals };
}

async function dimensionValues(q, dim, search) {
  const s = buildValuesSql(q, dim, search);
  const rows = await query(s.sql, s.params);
  return rows.map((r) => ({ value: r.value === null ? "" : String(r.value), rows: Number(r.n) }));
}

// ---------------------------------------------------------------------------
// Presets (saved field / metric selections)
// ---------------------------------------------------------------------------

function presetOut(r, userId) {
  let cfg = {};
  try {
    cfg = JSON.parse(r.config) || {};
  } catch (_) {
    cfg = {};
  }
  return {
    id: Number(r.id),
    name: r.name,
    shared: Boolean(Number(r.shared)),
    owner: r.username || null,
    mine: Number(r.user_id) === Number(userId),
    groupBy: Array.isArray(cfg.groupBy) ? cfg.groupBy : [],
    metrics: Array.isArray(cfg.metrics) ? cfg.metrics : [],
    filters: cfg.filters && typeof cfg.filters === "object" ? cfg.filters : {},
    // Older presets (saved before chart visibility) show every chart.
    charts: normalizeCharts(cfg.charts),
  };
}

async function listPresets(userId) {
  const rows = await query(
    `SELECT p.id, p.user_id, p.name, p.config, p.shared, u.username
       FROM volume_presets p LEFT JOIN users u ON u.id = p.user_id
      WHERE p.user_id = ? OR p.shared = 1
      ORDER BY p.user_id = ? DESC, p.name ASC
      LIMIT 200`,
    [userId, userId]
  );
  return rows.map((r) => presetOut(r, userId));
}

async function savePreset(userId, { name, groupBy, metrics, filters, charts, shared }) {
  await query(
    `INSERT INTO volume_presets (user_id, name, config, shared) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE config = VALUES(config), shared = VALUES(shared)`,
    [userId, name, JSON.stringify({ groupBy, metrics, filters, charts: normalizeCharts(charts) }), shared ? 1 : 0]
  );
  const [r] = await query(
    "SELECT p.id, p.user_id, p.name, p.config, p.shared, u.username FROM volume_presets p LEFT JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND p.name = ?",
    [userId, name]
  );
  return presetOut(r, userId);
}

/** Delete an own preset (a super admin may delete a shared one too). */
async function deletePreset(userId, id, isSuperAdmin) {
  const [r] = await query("SELECT id, user_id, name, shared FROM volume_presets WHERE id = ?", [id]);
  if (!r) throw new VolumeError("The preset no longer exists.", "VOLUME_PRESET_NOT_FOUND", 404);
  if (Number(r.user_id) !== Number(userId) && !isSuperAdmin) throw new VolumeError("You can only delete your own presets.", "VOLUME_PRESET_FORBIDDEN", 403);
  await query("DELETE FROM volume_presets WHERE id = ?", [id]);
  return { id: Number(r.id), name: r.name };
}

module.exports = {
  isMissingTable,
  getWilayah,
  listWilayah,
  saveLpbResult,
  listSnapshots,
  summary,
  allRows,
  dimensionValues,
  listPresets,
  savePreset,
  deletePreset,
};
