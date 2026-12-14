"use strict";

/**
 * Ops SLA check — database side (migration 023).
 *
 *   importFile     LPB export → ops_resi (latest data per resi; an older export
 *                  never overwrites a newer one), optionally also onto a list
 *   sessions       a checking list = place + reference date; resi are put on
 *                  it first (status "waiting"), then checkSession() fills them in
 * Wilayah and gerai/HUB come from Master Data, read fresh on every call.
 */

const { pool, query } = require("../db");
const R = require("./rules");
const { OpsError, readLpbFile } = require("./lpbFile");

const CHUNK = 1000;
const MAX_TYPED = 5000;
const fail = (message, status = 400, code = "INVALID") => new OpsError(message, status, code);
const isMissingTable = (err) => Boolean(err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146));
const marks = (n) => Array(n).fill("?").join(", ");

async function refs() {
  const [wilayah, hubs] = await Promise.all([
    query("SELECT id, name, dest_code FROM master_wilayah ORDER BY name"),
    query("SELECT id, hub, hub_type, dest_code FROM loader_hub_kota ORDER BY hub"),
  ]);
  return { wilayah, hubs };
}

async function meta() {
  const r = await refs();
  const [last] = await query(
    `SELECT i.id, i.file_name, i.rows_total, i.rows_saved, i.rows_invalid, i.snapshot_date, i.created_at, u.username AS imported_by
       FROM ops_imports i LEFT JOIN users u ON u.id = i.imported_by ORDER BY i.id DESC LIMIT 1`
  );
  const [{ n: dataRows }] = await query("SELECT COUNT(*) AS n FROM ops_resi");
  const code = (s) => String(s || "").toUpperCase();
  return {
    dataRows: Number(dataRows),
    today: R.todayWib(),
    wilayah: r.wilayah.map((w) => ({ id: Number(w.id), name: w.name, dest_code: w.dest_code })),
    // Only LAST MILE gerai deliver, so only those can be the place of a list.
    hubs: r.hubs.filter((h) => code(h.hub_type) === "LAST MILE").map((h) => {
      const w = r.wilayah.find((x) => x.dest_code && code(x.dest_code) === code(h.dest_code));
      return { id: Number(h.id), hub: h.hub, wilayah_id: w ? Number(w.id) : null };
    }).filter((h) => h.wilayah_id),
    lastImport: last || null,
  };
}

// --- sessions ---------------------------------------------------------------------------

const SESSION_SELECT = `SELECT s.id, s.name, s.wilayah_id, w.name AS wilayah, w.dest_code, s.hub_id, h.hub, s.reference_date,
                               s.checked_at, s.created_at, s.created_by AS created_by_id, u.username AS created_by
                          FROM ops_sessions s JOIN master_wilayah w ON w.id = s.wilayah_id
                          LEFT JOIN loader_hub_kota h ON h.id = s.hub_id LEFT JOIN users u ON u.id = s.created_by`;

async function getSession(id) {
  const [s] = await query(`${SESSION_SELECT} WHERE s.id = ?`, [Number(id)]);
  if (!s) throw fail("Checking list not found.", 404, "NOT_FOUND");
  return s;
}

async function listSessions() {
  return query(
    `${SESSION_SELECT.replace(" FROM ops_sessions s", ", (SELECT COUNT(*) FROM ops_session_items i WHERE i.session_id = s.id) AS items FROM ops_sessions s")}
      ORDER BY s.id DESC LIMIT 50`
  );
}

async function createSession(input, userId) {
  const i = input || {};
  const { wilayah, hubs } = await refs();
  const w = wilayah.find((x) => Number(x.id) === Number(i.wilayah_id));
  if (!w) throw fail("Choose the wilayah you are working in.", 400, "WILAYAH_REQUIRED");
  let hub = null;
  if (i.hub_id) {
    hub = hubs.find((h) => Number(h.id) === Number(i.hub_id));
    if (!hub || !w.dest_code || String(hub.dest_code || "").toUpperCase() !== String(w.dest_code).toUpperCase()) {
      throw fail("The gerai does not belong to the chosen wilayah.", 400, "HUB_INVALID");
    }
  }
  let reference = null;
  if (i.reference_date) {
    reference = /^\d{4}-\d{2}-\d{2}$/.test(String(i.reference_date)) ? R.parseDate(i.reference_date) : null;
    if (!reference) throw fail("Invalid reference date.", 400, "DATE_INVALID");
  }
  const name = String(i.name || "").replace(/\s+/g, " ").trim().slice(0, 150) || `${hub ? hub.hub : w.name} ${reference || R.todayWib()}`;
  const res = await query("INSERT INTO ops_sessions (name, wilayah_id, hub_id, reference_date, created_by) VALUES (?, ?, ?, ?, ?)", [name, w.id, hub ? hub.id : null, reference, userId || null]);
  return getSession(res.insertId);
}

async function deleteSession(id, user) {
  const s = await getSession(id);
  if (Number(s.created_by_id) !== Number(user.id) && !(user.roles || []).includes("super_admin")) {
    throw fail("Only the creator or a Super Admin can delete this list.", 403, "NOT_OWNER");
  }
  await query("DELETE FROM ops_sessions WHERE id = ?", [s.id]);
  return s;
}

async function summaryOf(sessionId) {
  const rows = await query("SELECT status, COUNT(*) AS n FROM ops_session_items WHERE session_id = ? GROUP BY status", [sessionId]);
  const out = { total: 0, waiting: 0 };
  for (const s of R.STATUSES) out[s] = 0;
  for (const r of rows) { out[r.status] = Number(r.n); out.total += Number(r.n); }
  return out;
}

const ITEM_SELECT = `SELECT i.id, i.resi, i.status, i.reason, i.sla, i.resi_place, i.reference_date, i.checked_at,
                            r.perwakilan, r.tujuan_kota, r.tujuan_kecamatan, r.gerai_terakhir, r.last_status, r.final_status, r.due_date, r.snapshot_date
                       FROM ops_session_items i LEFT JOIN ops_resi r ON r.resi_key = i.resi_key`;

async function sessionDetail(id, params = {}) {
  const session = await getSession(id);
  const page = Math.max(1, parseInt(params.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(params.pageSize, 10) || 50));
  const where = ["i.session_id = ?"];
  const args = [session.id];
  if (params.status === "waiting" || R.STATUSES.includes(params.status)) { where.push("i.status = ?"); args.push(params.status); }
  const search = String(params.search || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 20);
  if (search) { where.push("i.resi_key LIKE ?"); args.push(`%${search}%`); }
  const [{ n }] = await query(`SELECT COUNT(*) AS n FROM ops_session_items i WHERE ${where.join(" AND ")}`, args);
  const items = await query(`${ITEM_SELECT} WHERE ${where.join(" AND ")} ORDER BY i.id DESC LIMIT ? OFFSET ?`, [...args, pageSize, (page - 1) * pageSize]);
  return { session, summary: await summaryOf(session.id), items, total: Number(n), page, pageSize };
}

/** INSERT IGNORE onto the list. @returns number of new items */
async function insertItems(q, sessionId, items) {
  let added = 0;
  for (let i = 0; i < items.length; i += CHUNK) {
    const part = items.slice(i, i + CHUNK);
    const res = await q(
      `INSERT IGNORE INTO ops_session_items (session_id, resi_key, resi) VALUES ${part.map(() => "(?, ?, ?)").join(", ")}`,
      part.flatMap((x) => [sessionId, x.key, String(x.resi).slice(0, 40)])
    );
    added += res.affectedRows;
  }
  return added;
}

/** Step 1: typed / pasted resi go onto the list (not checked yet). */
async function addItems(id, text) {
  const session = await getSession(id);
  const parsed = R.parseResiText(text);
  if (!parsed.items.length && !parsed.invalid.length) throw fail("Type or paste at least one resi.", 400, "RESI_REQUIRED");
  if (parsed.items.length > MAX_TYPED) throw fail(`At most ${MAX_TYPED} resi can be pasted at once. Import a file instead.`, 400, "TOO_MANY_RESI");
  const added = await insertItems(query, session.id, parsed.items);
  return { added, duplicates: parsed.duplicates + parsed.items.length - added, invalid: parsed.invalid, keys: parsed.items.map((x) => x.key) };
}

async function removeItem(id, itemId) {
  const res = await query("DELETE FROM ops_session_items WHERE id = ? AND session_id = ?", [Number(itemId), Number(id)]);
  if (!res.affectedRows) throw fail("Resi not found on this list.", 404, "NOT_FOUND");
}

/**
 * Step 2: check the list — everything (default) or only `keys` (the resi just typed).
 * @returns {{ session, referenceDate, checked, counts, summary, item }} item = the result when one resi was checked
 */
async function checkSession(id, { keys = null } = {}) {
  const session = await getSession(id);
  const all = await refs();
  const place = {
    wilayah: all.wilayah.find((w) => Number(w.id) === Number(session.wilayah_id)),
    hub: session.hub_id ? all.hubs.find((h) => Number(h.id) === Number(session.hub_id)) || null : null,
  };
  const referenceDate = session.reference_date || R.todayWib();
  const only = keys ? [...new Set(keys.map(R.resiKey).filter(Boolean))].slice(0, MAX_TYPED) : null;
  if (only && !only.length) throw fail("Type or paste at least one resi.", 400, "RESI_REQUIRED");

  const counts = {};
  let checked = 0;
  let lastId = 0;
  let single = null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (;;) {
      const [rows] = await conn.query(
        `SELECT i.id, i.resi_key, i.resi, r.resi_key AS found, r.perwakilan, r.tujuan_kota, r.gerai_terakhir, r.final_status, r.due_date, r.over_sla, r.snapshot_date
           FROM ops_session_items i LEFT JOIN ops_resi r ON r.resi_key = i.resi_key
          WHERE i.session_id = ? AND i.id > ?${only ? ` AND i.resi_key IN (${marks(only.length)})` : ""} ORDER BY i.id LIMIT ${CHUNK}`,
        [session.id, lastId, ...(only || [])]
      );
      if (!rows.length) break;
      const values = [];
      for (const row of rows) {
        const out = R.checkResi(row.found ? row : null, { place, referenceDate, refs: all });
        counts[out.status] = (counts[out.status] || 0) + 1;
        values.push(row.id, session.id, row.resi_key, row.resi, out.status, out.reason, out.sla, out.place, referenceDate);
        single = row.id;
      }
      await conn.query(
        `INSERT INTO ops_session_items (id, session_id, resi_key, resi, status, reason, sla, resi_place, reference_date, checked_at)
         VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())").join(", ")}
         ON DUPLICATE KEY UPDATE status = VALUES(status), reason = VALUES(reason), sla = VALUES(sla), resi_place = VALUES(resi_place),
                                 reference_date = VALUES(reference_date), checked_at = VALUES(checked_at)`,
        values
      );
      checked += rows.length;
      lastId = rows[rows.length - 1].id;
    }
    if (!checked) throw fail("The list is empty. Add or import resi first.", 400, "LIST_EMPTY");
    await conn.query("UPDATE ops_sessions SET checked_at = NOW() WHERE id = ?", [session.id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  const item = checked === 1 ? (await query(`${ITEM_SELECT} WHERE i.id = ?`, [single]))[0] : null;
  return { session, referenceDate, checked, counts, summary: await summaryOf(session.id), item };
}

// --- import ---------------------------------------------------------------------------------

const DATA_COLS = ["perwakilan", "tujuan_kota", "tujuan_kecamatan", "gerai_terakhir", "last_status", "final_status", "due_date", "over_sla"];

/**
 * @param sessionId  also put the resi on this list; from an LPB export only the
 *                   open ones (finished parcels need no action), from a plain resi list all
 */
async function importFile(buffer, fileName, { sessionId = null } = {}, userId) {
  const session = sessionId ? await getSession(sessionId) : null;
  const file = readLpbFile(buffer, fileName);
  if (!file.rows.length) throw fail("The file has no valid resi.", 400, "NO_ROWS");
  if (!file.hasData && !session) throw fail("The file only has resi numbers, no SLA data. Open a list first to add them to it.", 400, "NO_SLA_DATA");

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const q = async (sql, args) => (await conn.query(sql, args))[0];
    if (file.hasData) {
      const imp = await q("INSERT INTO ops_imports (file_name, rows_total, rows_saved, rows_invalid, snapshot_date, imported_by) VALUES (?, ?, ?, ?, ?, ?)", [fileName, file.total, file.rows.length, file.invalid, file.snapshotDate, userId || null]);
      // An older export must not overwrite newer data. snapshot_date is assigned LAST:
      // MariaDB evaluates the list left to right and every IF() reads its old value.
      const newer = "(snapshot_date IS NULL OR COALESCE(VALUES(snapshot_date), '1000-01-01') >= snapshot_date)";
      const set = [...DATA_COLS, "import_id", "snapshot_date"].map((c) => `${c} = IF(${newer}, VALUES(${c}), ${c})`).join(", ");
      for (let i = 0; i < file.rows.length; i += CHUNK) {
        const part = file.rows.slice(i, i + CHUNK);
        await q(
          `INSERT INTO ops_resi (resi_key, ${DATA_COLS.join(", ")}, import_id, snapshot_date) VALUES ${part.map(() => `(${marks(DATA_COLS.length + 3)})`).join(", ")} ON DUPLICATE KEY UPDATE ${set}`,
          part.flatMap((r) => [r.resi_key, ...DATA_COLS.map((c) => r[c]), imp.insertId, file.snapshotDate])
        );
      }
    }
    let added = 0;
    let finished = 0;
    if (session) {
      const wanted = file.rows.filter((r) => !r.final_status);
      finished = file.rows.length - wanted.length;
      added = await insertItems(q, session.id, wanted.map((r) => ({ key: r.resi_key, resi: r.resi })));
    }
    await conn.commit();
    return { fileName, hasData: file.hasData, total: file.total, saved: file.hasData ? file.rows.length : 0, invalid: file.invalid, duplicates: file.duplicates, snapshotDate: file.snapshotDate, added, finished, session: session ? session.name : null };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Deletes ALL imported LPB data (an export is usually needed only once).
 * Checking lists keep their results (status, SLA), but lose destination / date
 * details and cannot be checked again until new data is imported.
 * @param lists  also delete the lists: every list for a Super Admin, else the user's own
 */
async function deleteData({ lists = false } = {}, user) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [resi] = await conn.query("DELETE FROM ops_resi");
    await conn.query("DELETE FROM ops_imports");
    let removed = 0;
    if (lists) {
      const all = (user.roles || []).includes("super_admin");
      const [r] = await conn.query(`DELETE FROM ops_sessions${all ? "" : " WHERE created_by = ?"}`, all ? [] : [user.id]);
      removed = r.affectedRows;
    }
    await conn.commit();
    return { resi: resi.affectedRows, lists: removed };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { isMissingTable, meta, listSessions, createSession, deleteSession, sessionDetail, addItems, removeItem, checkSession, importFile, deleteData };
