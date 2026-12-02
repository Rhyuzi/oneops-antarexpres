"use strict";

/**
 * Asset Management (Mobil & Gudang) — validation, CRUD, list/filter and the
 * lease-reminder recipient lists (per asset + global default).
 * Routes: server/routes/assets.js. Reminders: ./leaseReminder.js.
 */

const { pool, query } = require("../db");
const lr = require("./leaseReminder");

class AssetError extends Error {
  constructor(message, status = 400, code = "INVALID") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TYPES = ["mobil", "gudang"];
const OWNERSHIP = ["sewa", "milik"];
const DUE_FILTERS = ["reminder", "critical", "expired", "active", "no_date"];
const TYPE_LABEL = { mobil: "Mobil", gudang: "Gudang" };

const clean = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** "Vendor - Mobil" / "Vendor - Gudang" (stored language-neutral; the UI localizes). */
function assetLabel(a) {
  return `${a.vendor_name} - ${TYPE_LABEL[a.asset_type] || a.asset_type}`;
}

/** "b 1234  xy" → "B 1234 XY". */
function normalizePlate(v) {
  return clean(v).toUpperCase();
}

/**
 * Validates an asset payload. Pure (no DB). Returns the normalized row.
 * Mobil: plate required. Gudang: plate always null.
 * Sewa: start + end dates required, end >= start. Milik: dates optional.
 */
function validateAsset(input) {
  const b = input || {};
  const vendor = clean(b.vendor_name);
  if (vendor.length < 2 || vendor.length > 150) throw new AssetError("Vendor name must be 2–150 characters.", 400, "VENDOR_INVALID");
  const type = String(b.asset_type || "").toLowerCase();
  if (!TYPES.includes(type)) throw new AssetError("Asset type must be Mobil or Gudang.", 400, "TYPE_INVALID");
  let plate = null;
  if (type === "mobil") {
    plate = normalizePlate(b.plate_no);
    if (!/^[A-Z0-9][A-Z0-9 -]{1,18}[A-Z0-9]$/.test(plate)) throw new AssetError("No Pol is required for Mobil (letters, digits, spaces; max 20).", 400, "PLATE_INVALID");
  }
  const location = clean(b.location);
  if (location.length < 2 || location.length > 200) throw new AssetError("Location must be 2–200 characters.", 400, "LOCATION_INVALID");
  const ownership = String(b.ownership || "").toLowerCase();
  if (!OWNERSHIP.includes(ownership)) throw new AssetError("Ownership must be Sewa or Milik.", 400, "OWNERSHIP_INVALID");

  const date = (v) => {
    const s = clean(v).slice(0, 10);
    if (!s) return null;
    if (!lr.isIsoDate(s)) throw new AssetError("Dates must be valid (YYYY-MM-DD).", 400, "DATE_INVALID");
    return s;
  };
  const start = date(b.start_date);
  const end = date(b.end_date);
  if (ownership === "sewa" && (!start || !end)) throw new AssetError("Lease start and end dates are required for Sewa.", 400, "DATES_REQUIRED");
  if (start && end && end < start) throw new AssetError("Lease end date must be on or after the start date.", 400, "DATE_ORDER");
  const notes = clean(b.notes).slice(0, 500) || null;
  return { vendor_name: vendor, asset_type: type, plate_no: plate, location, ownership, start_date: start, end_date: end, notes };
}

/**
 * Validates a recipient list { roles: [names], users: [ids] } against the DB.
 * super_admin is refused (Super Admins always receive reminders).
 * Returns { roles: [{id,name}], users: [{id,username,full_name}] }.
 */
async function validateRecipients(input, { requireOne = false } = {}) {
  const b = input || {};
  const roleNames = [...new Set((Array.isArray(b.roles) ? b.roles : []).map((r) => String(r).trim()).filter(Boolean))].slice(0, 100);
  const userIds = [...new Set((Array.isArray(b.users) ? b.users : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  if (roleNames.includes("super_admin")) throw new AssetError("Super Admin always receives reminders and cannot be selected.", 400, "SUPER_ADMIN_IMPLICIT");
  let roles = [];
  if (roleNames.length) {
    roles = await query("SELECT id, name FROM roles WHERE name IN (?) AND name <> 'super_admin'", [roleNames]);
    const known = new Set(roles.map((r) => r.name));
    const missing = roleNames.filter((n) => !known.has(n));
    if (missing.length) throw new AssetError(`Unknown role: ${missing[0]}`, 400, "ROLE_UNKNOWN");
  }
  let users = [];
  if (userIds.length) {
    users = await query("SELECT id, username, full_name FROM users WHERE id IN (?) AND is_active = 1", [userIds]);
    if (users.length !== userIds.length) throw new AssetError("One or more selected users do not exist or are inactive.", 400, "USER_UNKNOWN");
  }
  if (requireOne && !roles.length && !users.length) throw new AssetError("Choose at least one role or user to notify.", 400, "RECIPIENTS_REQUIRED");
  return {
    roles: roles.map((r) => ({ id: Number(r.id), name: r.name })),
    users: users.map((u) => ({ id: Number(u.id), username: u.username, full_name: u.full_name })),
  };
}

/** Recipient summary for audit before/after (role names + usernames). */
const recipientSummary = (r) => ({ roles: r.roles.map((x) => x.name).sort(), users: r.users.map((x) => x.username).sort() });

async function readRecipients(assetId) {
  const rows = await query(
    `SELECT r.recipient_type, ro.id AS role_id, ro.name AS role_name, u.id AS user_id, u.username, u.full_name
       FROM asset_notification_recipients r
       LEFT JOIN roles ro ON ro.id = r.role_id
       LEFT JOIN users u ON u.id = r.user_id
      WHERE ${assetId === null ? "r.asset_id IS NULL" : "r.asset_id = ?"}
      ORDER BY r.id`,
    assetId === null ? [] : [assetId]
  );
  return {
    roles: rows.filter((r) => r.recipient_type === "role" && r.role_name).map((r) => ({ id: Number(r.role_id), name: r.role_name })),
    users: rows.filter((r) => r.recipient_type === "user" && r.user_id).map((r) => ({ id: Number(r.user_id), username: r.username, full_name: r.full_name })),
  };
}

async function writeRecipients(conn, assetId, rec) {
  await conn.query(assetId === null ? "DELETE FROM asset_notification_recipients WHERE asset_id IS NULL" : "DELETE FROM asset_notification_recipients WHERE asset_id = ?", assetId === null ? [] : [assetId]);
  const values = [
    ...rec.roles.map((r) => [assetId, "role", r.id, null]),
    ...rec.users.map((u) => [assetId, "user", null, u.id]),
  ];
  if (values.length) await conn.query("INSERT INTO asset_notification_recipients (asset_id, recipient_type, role_id, user_id) VALUES ?", [values]);
}

async function inTransaction(fn) {
  if (!pool) throw Object.assign(new Error("Database is not configured"), { status: 503 });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** API shape of one asset row (+ due status for today WIB). */
function present(row, today) {
  const a = {
    id: Number(row.id),
    vendor_name: row.vendor_name,
    asset_type: row.asset_type,
    plate_no: row.plate_no || null,
    location: row.location,
    ownership: row.ownership,
    start_date: row.start_date || null,
    end_date: row.end_date || null,
    recipient_mode: row.recipient_mode,
    notes: row.notes || null,
    label: assetLabel(row),
    updated_at: row.updated_at || null,
    updated_by: row.updated_by_name || null,
  };
  a.days_left = a.ownership === "sewa" ? lr.daysUntil(a.end_date, today) : null;
  a.due_status = lr.dueStatus(a, today);
  return a;
}

const SELECT = `SELECT a.id, a.vendor_name, a.asset_type, a.plate_no, a.location, a.ownership,
         DATE_FORMAT(a.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(a.end_date, '%Y-%m-%d') AS end_date,
         a.recipient_mode, a.notes, a.updated_at, COALESCE(u.full_name, u.username) AS updated_by_name
    FROM assets a LEFT JOIN users u ON u.id = a.updated_by`;

/**
 * List with filters: type (mobil|gudang), ownership (sewa|milik),
 * due (reminder|critical|expired|active|no_date), search (vendor / No Pol /
 * location), page, pageSize. Counts per due status for the filter chips.
 */
async function list(q = {}, now = Date.now()) {
  const today = lr.wibNow(now).date;
  const where = [];
  const params = [];
  const type = String(q.type || "").toLowerCase();
  if (type) {
    if (!TYPES.includes(type)) throw new AssetError("Invalid filter.", 400, "FILTER_INVALID");
    where.push("a.asset_type = ?");
    params.push(type);
  }
  const own = String(q.ownership || "").toLowerCase();
  if (own) {
    if (!OWNERSHIP.includes(own)) throw new AssetError("Invalid filter.", 400, "FILTER_INVALID");
    where.push("a.ownership = ?");
    params.push(own);
  }
  const search = clean(q.search).slice(0, 100);
  if (search) {
    where.push("(a.vendor_name LIKE ? OR a.plate_no LIKE ? OR REPLACE(a.plate_no, ' ', '') LIKE ? OR a.location LIKE ?)");
    const like = `%${search.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    params.push(like, like, `%${search.replace(/\s+/g, "").replace(/[\\%_]/g, (m) => "\\" + m)}%`, like);
  }
  const baseWhere = where.length ? where.join(" AND ") : "1=1";

  const DUE_SQL = {
    reminder: `a.ownership = 'sewa' AND DATEDIFF(a.end_date, ?) BETWEEN ${lr.WINDOW_MIN} AND ${lr.WINDOW_MAX}`,
    critical: `a.ownership = 'sewa' AND DATEDIFF(a.end_date, ?) BETWEEN 0 AND ${lr.WINDOW_MIN - 1}`,
    expired: "a.ownership = 'sewa' AND DATEDIFF(a.end_date, ?) < 0",
    active: `a.ownership = 'sewa' AND DATEDIFF(a.end_date, ?) > ${lr.WINDOW_MAX}`,
    no_date: "a.ownership = 'sewa' AND a.end_date IS NULL AND ? IS NOT NULL",
  };
  const due = String(q.due || "").toLowerCase();
  if (due && !DUE_FILTERS.includes(due)) throw new AssetError("Invalid filter.", 400, "FILTER_INVALID");

  const countsRow = (await query(
    `SELECT COUNT(*) AS total,
            ${DUE_FILTERS.map((k) => `SUM(CASE WHEN ${DUE_SQL[k]} THEN 1 ELSE 0 END) AS \`${k}\``).join(", ")}
       FROM assets a WHERE ${baseWhere}`,
    [...DUE_FILTERS.map(() => today), ...params]
  ))[0] || {};
  const counts = { all: Number(countsRow.total) || 0 };
  for (const k of DUE_FILTERS) counts[k] = Number(countsRow[k]) || 0;

  const filterSql = due ? `${baseWhere} AND ${DUE_SQL[due]}` : baseWhere;
  const filterParams = due ? [...params, today] : params;
  const pageSize = Math.min(Math.max(Number(q.pageSize) || 25, 1), 100);
  const totalRow = await query(`SELECT COUNT(*) AS n FROM assets a WHERE ${filterSql}`, filterParams);
  const total = Number(totalRow[0].n) || 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Number(q.page) || 1, 1), pages);
  const rows = await query(
    `${SELECT} WHERE ${filterSql}
      ORDER BY (a.ownership = 'sewa' AND a.end_date IS NOT NULL) DESC, a.end_date IS NULL, a.end_date, a.vendor_name, a.id
      LIMIT ? OFFSET ?`,
    [...filterParams, pageSize, (page - 1) * pageSize]
  );
  return { rows: rows.map((r) => present(r, today)), total, page, pageSize, pages, counts, today };
}

async function getAsset(id, now = Date.now()) {
  const rows = await query(`${SELECT} WHERE a.id = ? LIMIT 1`, [id]);
  if (!rows[0]) throw new AssetError("Asset not found.", 404, "NOT_FOUND");
  const asset = present(rows[0], lr.wibNow(now).date);
  asset.recipients = asset.recipient_mode === "custom" ? await readRecipients(asset.id) : { roles: [], users: [] };
  return asset;
}

/** Audit snapshot (no timestamps). */
function auditView(a) {
  return {
    label: a.label,
    vendor_name: a.vendor_name,
    asset_type: a.asset_type,
    plate_no: a.plate_no,
    location: a.location,
    ownership: a.ownership,
    start_date: a.start_date,
    end_date: a.end_date,
    recipient_mode: a.recipient_mode,
    recipients: a.recipient_mode === "custom" ? recipientSummary(a.recipients) : "default",
    notes: a.notes,
  };
}

async function parseRecipientInput(body) {
  const mode = String((body || {}).recipient_mode || "default");
  if (!["default", "custom"].includes(mode)) throw new AssetError("Recipient mode must be default or custom.", 400, "RECIPIENT_MODE_INVALID");
  const recipients = mode === "custom" ? await validateRecipients(body.recipients, { requireOne: true }) : { roles: [], users: [] };
  return { mode, recipients };
}

async function create(body, userId) {
  const row = validateAsset(body);
  const { mode, recipients } = await parseRecipientInput(body);
  const id = await inTransaction(async (conn) => {
    const [res] = await conn.query(
      `INSERT INTO assets (vendor_name, asset_type, plate_no, location, ownership, start_date, end_date, recipient_mode, notes, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.vendor_name, row.asset_type, row.plate_no, row.location, row.ownership, row.start_date, row.end_date, mode, row.notes, userId, userId]
    );
    if (mode === "custom") await writeRecipients(conn, res.insertId, recipients);
    return res.insertId;
  });
  const asset = await getAsset(id);
  return { id, asset, after: auditView(asset) };
}

async function update(id, body, userId) {
  const before = await getAsset(id);
  const row = validateAsset(body);
  const { mode, recipients } = await parseRecipientInput(body);
  await inTransaction(async (conn) => {
    await conn.query(
      `UPDATE assets SET vendor_name = ?, asset_type = ?, plate_no = ?, location = ?, ownership = ?, start_date = ?, end_date = ?,
              recipient_mode = ?, notes = ?, updated_by = ? WHERE id = ?`,
      [row.vendor_name, row.asset_type, row.plate_no, row.location, row.ownership, row.start_date, row.end_date, mode, row.notes, userId, id]
    );
    await writeRecipients(conn, id, mode === "custom" ? recipients : { roles: [], users: [] });
  });
  const asset = await getAsset(id);
  return { id, asset, before: auditView(before), after: auditView(asset) };
}

async function remove(id) {
  const before = await getAsset(id);
  await query("DELETE FROM assets WHERE id = ?", [id]);
  return { id, before: auditView(before) };
}

async function getDefaultRecipients() {
  return readRecipients(null);
}

async function setDefaultRecipients(body) {
  const before = await readRecipients(null);
  const next = await validateRecipients(body);
  await inTransaction((conn) => writeRecipients(conn, null, next));
  const after = await readRecipients(null);
  return { recipients: after, before: recipientSummary(before), after: recipientSummary(after) };
}

/** Choices for the recipient picker: roles (never super_admin) + active users (no Super Admins). */
async function recipientOptions() {
  const roles = await query("SELECT id, name, description FROM roles WHERE name <> 'super_admin' AND (is_active = 1 OR is_active IS NULL) ORDER BY name");
  const users = await query(
    `SELECT u.id, u.username, u.full_name, GROUP_CONCAT(r.name ORDER BY r.name) AS roles
       FROM users u
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       LEFT JOIN roles r ON r.id = ur.role_id
      WHERE u.is_active = 1 AND (u.status IS NULL OR u.status = 'active')
      GROUP BY u.id
     HAVING SUM(r.name = 'super_admin') IS NULL OR SUM(r.name = 'super_admin') = 0
      ORDER BY COALESCE(u.full_name, u.username)`
  );
  return {
    roles: roles.map((r) => ({ id: Number(r.id), name: r.name, description: r.description || null })),
    users: users.map((u) => ({ id: Number(u.id), username: u.username, full_name: u.full_name, roles: u.roles ? String(u.roles).split(",") : [] })),
  };
}

module.exports = {
  AssetError,
  TYPES,
  OWNERSHIP,
  DUE_FILTERS,
  assetLabel,
  normalizePlate,
  validateAsset,
  validateRecipients,
  recipientSummary,
  list,
  getAsset,
  create,
  update,
  remove,
  getDefaultRecipients,
  setDefaultRecipients,
  recipientOptions,
};
