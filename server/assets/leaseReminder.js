"use strict";

/**
 * Lease expiry reminders for assets (Mobil & Gudang) with ownership "sewa".
 *
 * Window: H-10 … H-7 — the reminder is active on every WIB day where
 *   7 <= (end_date − today) <= 10.
 * Triggers:
 *   - login        : handleLogin (and opening the reminder list) creates the
 *                    user's "login" reminder for today.
 *   - 10:00 / 12:00 / 15:00 WIB : an in-process timer (startScheduler) plus a
 *                    catch-up on every reminder read (ensureDueSlots), so a
 *                    slot missed while no worker was alive (Passenger spins
 *                    processes down) is still created once.
 * Idempotency: every reminder row has the UNIQUE key (asset_id, user_id,
 *   due_date, reminder_day, slot) and is written with INSERT IGNORE, so
 *   several workers / restarts never duplicate a slot.
 * Recipients ("like permissions"): the asset's own list (recipient_mode
 *   'custom') or the global default; roles and/or specific users. Super Admins
 *   always receive reminders and are never stored as recipients.
 *
 * Asia/Jakarta has no DST: WIB = UTC+7 at all times.
 */

const { query } = require("../db");

const SLOTS = ["10:00", "12:00", "15:00"];
const ALL_SLOTS = ["login", ...SLOTS];
const WINDOW_MAX = 10; // H-10
const WINDOW_MIN = 7; // H-7
const WIB_OFFSET_MS = 7 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** WIB calendar date ("YYYY-MM-DD") and minutes since WIB midnight. */
function wibNow(now = Date.now()) {
  const shifted = new Date(Number(now) + WIB_OFFSET_MS);
  return {
    date: shifted.toISOString().slice(0, 10),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

function isIsoDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Whole days from `today` to `date` (both "YYYY-MM-DD"); negative = past. */
function daysUntil(date, today) {
  if (!isIsoDate(String(date || "").slice(0, 10)) || !isIsoDate(today)) return null;
  const a = Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  return Math.round((a - b) / DAY_MS);
}

/** "YYYY-MM-DD" + n days. */
function addDays(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Days left when the asset is inside the H-10…H-7 window today, else null. */
function reminderDay(asset, today) {
  if (!asset || asset.ownership !== "sewa" || !asset.end_date) return null;
  const d = daysUntil(asset.end_date, today);
  return d !== null && d >= WINDOW_MIN && d <= WINDOW_MAX ? d : null;
}

/**
 * Due status for lists / filters:
 *   owned (milik) | no_date | expired (<0) | critical (0–6) | reminder (7–10) | active (>10)
 */
function dueStatus(asset, today) {
  if (!asset || asset.ownership !== "sewa") return "owned";
  const d = daysUntil(asset.end_date, today);
  if (d === null) return "no_date";
  if (d < 0) return "expired";
  if (d < WINDOW_MIN) return "critical";
  if (d <= WINDOW_MAX) return "reminder";
  return "active";
}

function slotMinutes(slot) {
  const [h, m] = String(slot).split(":").map(Number);
  return h * 60 + m;
}

/** Scheduled slots whose WIB time has been reached today (oldest first). */
function passedSlots(now = Date.now()) {
  const { minutes } = wibNow(now);
  return SLOTS.filter((s) => slotMinutes(s) <= minutes);
}

/** Next scheduled slot after `now`: { slot, date (WIB), delayMs }. */
function nextSlot(now = Date.now()) {
  const { date, minutes } = wibNow(now);
  const secondsToday = Math.floor(((Number(now) + WIB_OFFSET_MS) % DAY_MS) / 1000);
  for (const s of SLOTS) {
    if (slotMinutes(s) > minutes) {
      return { slot: s, date, delayMs: Math.max(1000, (slotMinutes(s) * 60 - secondsToday) * 1000) };
    }
  }
  const first = SLOTS[0];
  return { slot: first, date: addDays(date, 1), delayMs: Math.max(1000, (86400 - secondsToday + slotMinutes(first) * 60) * 1000) };
}

/**
 * Users who receive reminders for one asset.
 * @param {{roleNames:string[], userIds:number[]}} list  the asset's effective recipient list
 * @param {Array<{id:number, roles:string[]}>} users     active users with their assigned roles
 * @returns {Set<number>}
 */
function resolveRecipients(list, users) {
  const roles = new Set((list && list.roleNames) || []);
  const ids = new Set(((list && list.userIds) || []).map(Number));
  const out = new Set();
  for (const u of users || []) {
    const r = u.roles || [];
    if (r.includes("super_admin") || ids.has(Number(u.id)) || r.some((x) => roles.has(x))) out.add(Number(u.id));
  }
  return out;
}

/** Recipient list that applies to an asset (own list or the global default). */
function effectiveList(asset, ownLists, defaultList) {
  if (asset && asset.recipient_mode === "custom") return ownLists.get(Number(asset.id)) || { roleNames: [], userIds: [] };
  return defaultList || { roleNames: [], userIds: [] };
}

// ---------------------------------------------------------------------------
// DB access
// ---------------------------------------------------------------------------

function isMissingTable(err) {
  return Boolean(err && (err.code === "ER_NO_SUCH_TABLE" || /doesn't exist/i.test(err.dbMessage || err.message || "")));
}

/** Recipient lists: Map(asset_id → list) + the global default list. */
async function loadRecipientLists(assetIds) {
  const params = [];
  let where = "r.asset_id IS NULL";
  if (assetIds && assetIds.length) {
    where += " OR r.asset_id IN (?)";
    params.push(assetIds);
  }
  const rows = await query(
    `SELECT r.asset_id, r.recipient_type, r.user_id, ro.name AS role_name
       FROM asset_notification_recipients r
       LEFT JOIN roles ro ON ro.id = r.role_id
      WHERE ${where}`,
    params
  );
  const own = new Map();
  const def = { roleNames: [], userIds: [] };
  for (const row of rows) {
    const list = row.asset_id === null ? def : own.get(Number(row.asset_id)) || own.set(Number(row.asset_id), { roleNames: [], userIds: [] }).get(Number(row.asset_id));
    if (row.recipient_type === "role" && row.role_name) list.roleNames.push(row.role_name);
    if (row.recipient_type === "user" && row.user_id) list.userIds.push(Number(row.user_id));
  }
  return { own, def };
}

/** Active users with their ASSIGNED roles (optionally only one user). */
async function loadActiveUsers(onlyUserId) {
  const rows = await query(
    `SELECT u.id, GROUP_CONCAT(r.name) AS roles
       FROM users u
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       LEFT JOIN roles r ON r.id = ur.role_id
      WHERE u.is_active = 1 AND (u.status IS NULL OR u.status = 'active')${onlyUserId ? " AND u.id = ?" : ""}
      GROUP BY u.id`,
    onlyUserId ? [onlyUserId] : []
  );
  return rows.map((r) => ({ id: Number(r.id), roles: r.roles ? String(r.roles).split(",") : [] }));
}

/** "sewa" assets inside the window on `today`. */
async function assetsInWindow(today) {
  return query(
    `SELECT id, vendor_name, asset_type, plate_no, location, ownership,
            DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, recipient_mode
       FROM assets
      WHERE ownership = 'sewa' AND end_date BETWEEN ? AND ?`,
    [addDays(today, WINDOW_MIN), addDays(today, WINDOW_MAX)]
  );
}

function snapshot(asset) {
  return JSON.stringify({
    vendor: asset.vendor_name,
    type: asset.asset_type,
    plate: asset.plate_no || null,
    location: asset.location,
  });
}

/**
 * Creates reminder rows for one slot (idempotent). userId limits generation
 * to one user (login trigger). Returns { created, candidates }.
 */
async function generate({ slot, now = Date.now(), userId = null } = {}) {
  if (!ALL_SLOTS.includes(slot)) throw new Error(`unknown slot ${slot}`);
  const today = wibNow(now).date;
  const assets = await assetsInWindow(today);
  if (!assets.length) return { created: 0, candidates: 0 };
  const [{ own, def }, users] = await Promise.all([loadRecipientLists(assets.map((a) => a.id)), loadActiveUsers(userId)]);
  const values = [];
  for (const a of assets) {
    const day = reminderDay(a, today);
    if (day === null) continue;
    for (const uid of resolveRecipients(effectiveList(a, own, def), users)) {
      values.push([a.id, uid, a.end_date, day, slot, today, snapshot(a)]);
    }
  }
  if (!values.length) return { created: 0, candidates: 0 };
  const res = await query(
    `INSERT IGNORE INTO asset_lease_reminders
       (asset_id, user_id, due_date, reminder_day, slot, reminder_date, payload)
     VALUES ?`,
    [values]
  );
  return { created: Number(res.affectedRows || 0), candidates: values.length };
}

// Per-process memo: slots already ensured today (the DB key stays the real guard).
const ensured = new Set();
const loginEnsured = new Set();

/** Catch-up: creates every scheduled slot of today whose time has passed. */
async function ensureDueSlots(now = Date.now()) {
  const { date } = wibNow(now);
  let created = 0;
  for (const slot of passedSlots(now)) {
    const key = `${date} ${slot}`;
    if (ensured.has(key)) continue;
    created += (await generate({ slot, now })).created;
    ensured.add(key);
  }
  return created;
}

/** Login trigger for one user (also used when the reminder list is opened). */
async function onLogin(userId, now = Date.now()) {
  if (!userId) return 0;
  const key = `${wibNow(now).date} ${userId}`;
  const out = await generate({ slot: "login", now, userId });
  loginEnsured.add(key);
  return out.created;
}

/**
 * Active (not dismissed) reminders of today for a user, one per asset
 * (latest slot wins), re-checked against the asset's CURRENT data and
 * recipients — an asset that left the window / changed recipients drops out.
 */
async function listActive(userId, now = Date.now()) {
  const today = wibNow(now).date;
  await ensureDueSlots(now);
  if (!loginEnsured.has(`${today} ${userId}`)) await onLogin(userId, now);

  const rows = await query(
    `SELECT lr.id, lr.asset_id, lr.slot, lr.reminder_day, lr.read_at,
            DATE_FORMAT(lr.due_date, '%Y-%m-%d') AS due_date, lr.created_at,
            TIMESTAMPDIFF(SECOND, lr.created_at, NOW()) AS age_seconds,
            a.vendor_name, a.asset_type, a.plate_no, a.location, a.ownership, a.recipient_mode,
            DATE_FORMAT(a.end_date, '%Y-%m-%d') AS end_date
       FROM asset_lease_reminders lr
       JOIN assets a ON a.id = lr.asset_id
      WHERE lr.user_id = ? AND lr.reminder_date = ? AND lr.dismissed_at IS NULL
      ORDER BY lr.id DESC`,
    [userId, today]
  );
  const live = rows.filter((r) => r.end_date === r.due_date && reminderDay(r, today) !== null);
  if (!live.length) return [];
  const [{ own, def }, users] = await Promise.all([loadRecipientLists([...new Set(live.map((r) => Number(r.asset_id)))]), loadActiveUsers(userId)]);

  const byAsset = new Map();
  for (const r of live) {
    if (!resolveRecipients(effectiveList({ id: r.asset_id, recipient_mode: r.recipient_mode }, own, def), users).has(Number(userId))) continue;
    // Rows come newest first: the latest slot represents the asset (and decides unread).
    if (!byAsset.has(r.asset_id)) byAsset.set(r.asset_id, { ...r, unread: !r.read_at });
  }
  return [...byAsset.values()]
    .map((r) => ({
      id: Number(r.id),
      asset_id: Number(r.asset_id),
      vendor_name: r.vendor_name,
      asset_type: r.asset_type,
      plate_no: r.plate_no || null,
      location: r.location,
      end_date: r.end_date,
      days_left: daysUntil(r.end_date, today),
      slot: r.slot,
      unread: Boolean(r.unread),
      created_at: r.created_at,
      age_seconds: Number(r.age_seconds) || 0,
      source: "system",
    }))
    .sort((a, b) => a.days_left - b.days_left || b.id - a.id);
}

/** Marks reminder rows read (own rows only). */
async function markRead(userId, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  if (!list.length) return 0;
  const res = await query(
    `UPDATE asset_lease_reminders lr
       JOIN asset_lease_reminders src ON src.id IN (?) AND src.user_id = lr.user_id
            AND src.asset_id = lr.asset_id AND src.due_date = lr.due_date
        SET lr.read_at = NOW()
      WHERE lr.user_id = ? AND lr.read_at IS NULL`,
    [list, userId]
  );
  return Number(res.affectedRows || 0);
}

/**
 * Close (×): dismisses every active reminder row of that asset / due date for
 * this user. The next scheduled slot creates a new reminder; the asset itself
 * is never modified. Returns the number of rows closed, or null when the
 * reminder does not exist / belongs to someone else (closing twice = 0).
 */
async function dismiss(userId, id) {
  const rows = await query(
    "SELECT asset_id, DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date FROM asset_lease_reminders WHERE id = ? AND user_id = ? LIMIT 1",
    [id, userId]
  );
  if (!rows[0]) return null;
  const res = await query(
    `UPDATE asset_lease_reminders SET dismissed_at = NOW(), read_at = COALESCE(read_at, NOW())
      WHERE user_id = ? AND asset_id = ? AND due_date = ? AND dismissed_at IS NULL`,
    [userId, rows[0].asset_id, rows[0].due_date]
  );
  return Number(res.affectedRows || 0);
}

// ---------------------------------------------------------------------------
// Scheduler (10:00 / 12:00 / 15:00 WIB)
// ---------------------------------------------------------------------------

let timer = null;
let running = false;

/**
 * Starts the in-process slot timer. Safe to call twice (no-op). The timer is
 * unref'd (never keeps the process alive) and stopScheduler() clears it —
 * tests call it so no open handle remains.
 * Options are for tests: now(), setTimer, generate(args), catchUp (default
 * true), log, onRun(slot, result, err).
 */
function startScheduler(opts = {}) {
  if (running) return false;
  running = true;
  const now = opts.now || Date.now;
  const setTimer = opts.setTimer || setTimeout;
  const log = opts.log || ((m) => console.log(m));
  const run = opts.generate || generate;
  const tick = (slot) => {
    timer = null;
    if (!running) return;
    Promise.resolve()
      .then(() => run({ slot, now: now() }))
      .then((r) => {
        ensured.add(`${wibNow(now()).date} ${slot}`);
        if (r.created) log(`[lease-reminders] ${slot} WIB: ${r.created} reminder(s) created`);
        if (opts.onRun) opts.onRun(slot, r);
      })
      .catch((err) => {
        if (!isMissingTable(err)) console.error("[lease-reminders] slot failed:", err.dbMessage || err.message);
        if (opts.onRun) opts.onRun(slot, null, err);
      })
      .finally(() => schedule());
  };
  const schedule = () => {
    if (!running) return;
    const next = nextSlot(now());
    timer = setTimer(() => tick(next.slot), next.delayMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  };
  // Catch up slots of today that passed while no process was running.
  if (opts.catchUp !== false) {
    ensureDueSlots(now()).catch((err) => {
      if (!isMissingTable(err)) console.error("[lease-reminders] catch-up failed:", err.dbMessage || err.message);
    });
  }
  schedule();
  return true;
}

function stopScheduler(clearTimer = clearTimeout) {
  running = false;
  if (timer) clearTimer(timer);
  timer = null;
}

function schedulerRunning() {
  return running;
}

/** Tests: { running, pending timer?, keeps the process alive? }. */
function schedulerState() {
  return { running, hasTimer: Boolean(timer), refed: Boolean(timer && typeof timer.hasRef === "function" && timer.hasRef()) };
}

/** Tests: forget the per-process memo. */
function resetMemo() {
  ensured.clear();
  loginEnsured.clear();
}

module.exports = {
  SLOTS,
  ALL_SLOTS,
  WINDOW_MIN,
  WINDOW_MAX,
  wibNow,
  isIsoDate,
  daysUntil,
  addDays,
  reminderDay,
  dueStatus,
  passedSlots,
  nextSlot,
  resolveRecipients,
  effectiveList,
  isMissingTable,
  loadRecipientLists,
  generate,
  ensureDueSlots,
  onLogin,
  listActive,
  markRead,
  dismiss,
  startScheduler,
  stopScheduler,
  schedulerRunning,
  schedulerState,
  resetMemo,
};
