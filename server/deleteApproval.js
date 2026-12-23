"use strict";

/**
 * Data Warrior — delete approval ("Notify on delete").
 *
 * Setting (Super Admin): storage_folders.delete_approval / storage_files.delete_approval
 *   NULL inherit · 1 approval required · 0 not required (overrides a parent).
 *   The nearest explicit value wins: file → its folder → … → top-level folder.
 *
 * A non-Super Admin delete of
 *   - a file whose effective rule is "required", or
 *   - a folder whose effective rule is "required", or which CONTAINS a
 *     sub-folder / file with an effective "required" rule
 * creates a pending request (storage_delete_requests) instead of deleting; the
 * Super Admins get an in-app notification (+ best-effort email). Super Admin
 * deletes are never queued.
 *
 * Approve (Super Admin): the target, every sub-folder and file is deleted —
 * R2 first (server/storageDelete.js), idempotent when it is already gone.
 * Reject (Super Admin): nothing is deleted. Both notify the requester.
 */

const { query } = require("./db");
const { getFolderChain } = require("./permissions");
const storageDelete = require("./storageDelete");

const STATUSES = ["pending", "approved", "rejected"];

class ApprovalError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const isSuperAdmin = (user) => Boolean(user && Array.isArray(user.roles) && user.roles.includes("super_admin"));
const ph = (arr) => arr.map(() => "?").join(",");
const toRule = (v) => (v === null || v === undefined ? null : Number(v) === 1 ? 1 : 0);

// ---------------------------------------------------------------------------
// Pure rules (unit-tested in tests/test-delete-approval.js)
// ---------------------------------------------------------------------------

/**
 * Effective rule from the nearest explicit value.
 * @param {Array<0|1|null|undefined>} chainValues own value first, then parent, … top level
 * @returns {boolean}
 */
function resolveApproval(chainValues) {
  for (const v of chainValues || []) {
    const r = toRule(v);
    if (r !== null) return r === 1;
  }
  return false;
}

/**
 * Effective rule of every folder in a list ({id, parent_id, delete_approval}),
 * computed top-down. Returns Map(id → boolean).
 */
function effectiveFolderMap(folders) {
  const byId = new Map(folders.map((f) => [Number(f.id), f]));
  const memo = new Map();
  const visit = (id, guard = 0) => {
    if (memo.has(id)) return memo.get(id);
    const f = byId.get(id);
    if (!f || guard > 200) return false;
    const own = toRule(f.delete_approval);
    const value = own !== null ? own === 1 : f.parent_id ? visit(Number(f.parent_id), guard + 1) : false;
    memo.set(id, value);
    return value;
  };
  for (const id of byId.keys()) visit(id);
  return memo;
}

/** Effective rule of a file: own value, else its folder's effective rule. */
function effectiveFileRule(fileRule, folderEffective) {
  const own = toRule(fileRule);
  return own !== null ? own === 1 : Boolean(folderEffective);
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

/** Effective rule of a folder (walks the chain). */
async function folderRequiresApproval(folderId) {
  const chain = await getFolderChain(Number(folderId)); // folder → … → top level
  if (!chain.length) return false;
  const rows = await query(`SELECT id, delete_approval FROM storage_folders WHERE id IN (${ph(chain)})`, chain);
  const byId = new Map(rows.map((r) => [Number(r.id), r.delete_approval]));
  return resolveApproval(chain.map((id) => byId.get(Number(id))));
}

async function fileRequiresApproval(file) {
  const own = toRule(file.delete_approval);
  if (own !== null) return own === 1;
  return folderRequiresApproval(Number(file.folder_id));
}

/** Folder tree facts: ids, live files, whether anything inside needs approval. */
async function folderTreeInfo(folderId) {
  const ids = await storageDelete.descendantFolderIds([Number(folderId)]);
  if (!ids.length) return { ids: [], files: [], requires: false };
  const rootEffective = await folderRequiresApproval(folderId);
  const folders = await query(`SELECT id, parent_id, delete_approval FROM storage_folders WHERE id IN (${ph(ids)})`, ids);
  // Effective inside the tree: the root's effective value seeds the top.
  const seeded = folders.map((f) => (Number(f.id) === Number(folderId) ? { ...f, parent_id: null, delete_approval: rootEffective ? 1 : 0 } : f));
  const eff = effectiveFolderMap(seeded);
  const files = await query(
    `SELECT id, folder_id, file_name, file_size, delete_approval FROM storage_files WHERE deleted_at IS NULL AND folder_id IN (${ph(ids)})`,
    ids
  );
  const requires = [...eff.values()].some(Boolean) || files.some((f) => effectiveFileRule(f.delete_approval, eff.get(Number(f.folder_id))));
  return { ids, files, requires };
}

/** "Root / A / B" */
async function folderPath(folderId) {
  if (!folderId) return "Root";
  const chain = await getFolderChain(Number(folderId));
  if (!chain.length) return "Root";
  const rows = await query(`SELECT id, name FROM storage_folders WHERE id IN (${ph(chain)})`, chain);
  const byId = new Map(rows.map((r) => [Number(r.id), r.name]));
  return ["Root", ...chain.slice().reverse().map((i) => byId.get(Number(i)))].join(" / ");
}

async function superAdmins() {
  return query(
    `SELECT DISTINCT u.id, u.full_name, u.email FROM users u
       JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE r.name = 'super_admin' AND u.status = 'active'`
  );
}

async function notify(userIds, type, requestId, payload) {
  const ids = [...new Set(userIds.map(Number).filter(Boolean))];
  for (const uid of ids) {
    await query("INSERT INTO storage_notifications (user_id, type, request_id, payload) VALUES (?, ?, ?, ?)", [uid, type, requestId, JSON.stringify(payload)]);
  }
  return ids.length;
}

/** Best-effort email (never throws; mock transport in tests). */
async function email(recipients, build) {
  let sent = 0;
  try {
    const emailService = require("./emailService");
    if (!emailService.smtpConfigured()) return 0;
    for (const r of recipients) {
      if (!r.email) continue;
      try {
        await emailService.sendNotification({ to: r.email, ...build(r) });
        sent++;
      } catch (err) {
        emailService.smtpError("Delete-approval notification failed", err);
      }
    }
  } catch (_) {
    /* email is optional */
  }
  return sent;
}

function shape(row) {
  if (!row) return null;
  const parse = (s) => {
    if (!s) return null;
    if (typeof s === "object") return s;
    try { return JSON.parse(s); } catch (_) { return null; }
  };
  return {
    id: Number(row.id),
    status: row.status,
    target_type: row.target_type,
    target_id: Number(row.target_id),
    target_name: row.target_name,
    target_path: row.target_path,
    folder_count: Number(row.folder_count || 0),
    file_count: Number(row.file_count || 0),
    total_bytes: Number(row.total_bytes || 0),
    snapshot: parse(row.snapshot),
    requested_by: row.requested_by ? Number(row.requested_by) : null,
    requested_by_name: row.requested_by_name || null,
    requested_at: row.requested_at,
    decided_by: row.decided_by ? Number(row.decided_by) : null,
    decided_by_name: row.decided_by_name || null,
    decided_at: row.decided_at || null,
    decision_note: row.decision_note || null,
    result: parse(row.result),
  };
}

const REQUEST_SELECT = `
  SELECT d.*, ru.full_name AS requested_by_name, du.full_name AS decided_by_name
    FROM storage_delete_requests d
    LEFT JOIN users ru ON ru.id = d.requested_by
    LEFT JOIN users du ON du.id = d.decided_by`;

async function getRequest(id) {
  return shape((await query(`${REQUEST_SELECT} WHERE d.id = ?`, [Number(id)]))[0]);
}

// ---------------------------------------------------------------------------
// Use cases
// ---------------------------------------------------------------------------

/**
 * Does this delete need approval for this user? (never for Super Admin)
 * @returns {Promise<boolean>}
 */
async function needsApproval(user, kind, target) {
  if (isSuperAdmin(user)) return false;
  if (kind === "file") return fileRequiresApproval(target);
  return (await folderTreeInfo(target.id)).requires;
}

/**
 * Creates (or returns the existing) pending request for a target.
 * @returns {{ request, created: boolean, notified: number }}
 */
async function createRequest({ user, kind, target }) {
  const existing = (await query(
    `SELECT id FROM storage_delete_requests WHERE target_type = ? AND target_id = ? AND status = 'pending' LIMIT 1`,
    [kind, Number(target.id)]
  ))[0];
  if (existing) return { request: await getRequest(existing.id), created: false, notified: 0 };

  let snapshot;
  let folderCount = 0;
  let files = [];
  let path;
  let name;
  if (kind === "folder") {
    const info = await folderTreeInfo(target.id);
    folderCount = info.ids.length;
    files = info.files;
    path = await folderPath(target.id);
    name = target.name;
    snapshot = {
      kind,
      name,
      path,
      parent_id: target.parent_id ? Number(target.parent_id) : null,
      folder_ids: info.ids.slice(0, 500),
      files_sample: files.slice(0, 20).map((f) => f.file_name),
    };
  } else {
    files = [target];
    path = `${await folderPath(target.folder_id)} / ${target.file_name}`;
    name = target.file_name;
    snapshot = { kind, name, path, folder_id: Number(target.folder_id), file_size: Number(target.file_size || 0) };
  }
  const totalBytes = files.reduce((s, f) => s + Number(f.file_size || 0), 0);
  const r = await query(
    `INSERT INTO storage_delete_requests
       (status, target_type, target_id, target_name, target_path, folder_count, file_count, total_bytes, snapshot, requested_by)
     VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [kind, Number(target.id), String(name).slice(0, 255), String(path).slice(0, 1000), folderCount, files.length, totalBytes, JSON.stringify(snapshot), user.id]
  );
  const request = await getRequest(r.insertId);
  const admins = await superAdmins();
  const payload = { name, path, kind, actor: user.full_name || user.username, files: files.length, folders: folderCount };
  const notified = await notify(admins.map((a) => a.id), "delete_requested", request.id, payload);
  await email(admins, () => ({
    subject: `AX Core: delete approval needed — ${name}`,
    title: "A delete is waiting for your approval",
    lines: [
      `${payload.actor} asked to delete the ${kind} "${name}".`,
      `Location: ${path}`,
      kind === "folder" ? `Affected: ${folderCount} folder(s), ${files.length} file(s).` : null,
      "Open Data Warrior → Delete Request Notifications to approve (ACC) or reject it.",
    ].filter(Boolean),
  }));
  return { request, created: true, notified };
}

function assertSuper(user) {
  if (!isSuperAdmin(user)) throw new ApprovalError("Only a Super Admin can approve or reject delete requests.", "SUPER_ADMIN_ONLY", 403);
}

/** Atomically moves pending → status; 404 / 409 otherwise. */
async function claim(id, status, user, note = null) {
  const r = await query(
    `UPDATE storage_delete_requests SET status = ?, decided_by = ?, decided_at = NOW(), decision_note = ?
      WHERE id = ? AND status = 'pending'`,
    [status, user.id, note, Number(id)]
  );
  if (!r.affectedRows) {
    const row = await getRequest(id);
    if (!row) throw new ApprovalError("Delete request not found.", "REQUEST_NOT_FOUND", 404);
    throw new ApprovalError("This delete request has already been decided.", "ALREADY_DECIDED", 409);
  }
}

/** ACC: delete the target (R2 + rows), idempotent when it is already gone. */
async function approve({ id, user }) {
  assertSuper(user);
  await claim(id, "approved", user);
  const reqRow = await getRequest(id);
  let result;
  if (reqRow.target_type === "folder") {
    const [live] = await query("SELECT id FROM storage_folders WHERE id = ? AND deleted_at IS NULL", [reqRow.target_id]);
    if (!live) result = { already_deleted: true, folders: 0, files: 0, r2: { objects: 0, deleted: 0, failed: 0 } };
    else {
      const out = await storageDelete.deleteFolderTrees([reqRow.target_id], user.id, { context: `delete request ${id}` });
      result = { already_deleted: false, folders: out.folderIds.length, files: out.files.length, r2: out.r2 };
    }
  } else {
    const [live] = await query("SELECT id FROM storage_files WHERE id = ? AND deleted_at IS NULL", [reqRow.target_id]);
    if (!live) result = { already_deleted: true, folders: 0, files: 0, r2: { objects: 0, deleted: 0, failed: 0 } };
    else {
      const out = await storageDelete.deleteFiles([reqRow.target_id], { context: `delete request ${id}` });
      result = { already_deleted: false, folders: 0, files: out.files.length, r2: out.r2 };
    }
  }
  await query("UPDATE storage_delete_requests SET result = ? WHERE id = ?", [JSON.stringify(result), Number(id)]);
  await informRequester(reqRow, "delete_approved", user, null);
  return { request: await getRequest(id), result };
}

/** Reject: nothing is deleted. */
async function reject({ id, user, note }) {
  assertSuper(user);
  const clean = note ? String(note).trim().slice(0, 500) || null : null;
  await claim(id, "rejected", user, clean);
  const reqRow = await getRequest(id);
  await informRequester(reqRow, "delete_rejected", user, clean);
  return { request: reqRow };
}

async function informRequester(reqRow, type, user, note) {
  if (!reqRow.requested_by) return;
  const payload = { name: reqRow.target_name, path: reqRow.target_path, kind: reqRow.target_type, actor: user.full_name || user.username, note };
  await notify([reqRow.requested_by], type, reqRow.id, payload);
  const [requester] = await query("SELECT id, full_name, email FROM users WHERE id = ?", [reqRow.requested_by]);
  if (requester) {
    const approved = type === "delete_approved";
    await email([requester], () => ({
      subject: `AX Core: delete ${approved ? "approved" : "rejected"} — ${reqRow.target_name}`,
      title: approved ? "Your delete request was approved" : "Your delete request was rejected",
      lines: [
        `${payload.actor} ${approved ? "approved" : "rejected"} the deletion of the ${reqRow.target_type} "${reqRow.target_name}".`,
        `Location: ${reqRow.target_path}`,
        approved ? "The item and everything inside it have been deleted." : "Nothing was deleted.",
        note ? `Note: ${note}` : null,
      ].filter(Boolean),
    }));
  }
}

/** Queue list: Super Admin sees all, everyone else their own requests. */
async function listRequests({ user, status = "pending", page = 1, pageSize = 50 }) {
  const where = [];
  const params = [];
  if (!isSuperAdmin(user)) {
    where.push("d.requested_by = ?");
    params.push(user.id);
  }
  const countWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const countRows = await query(`SELECT d.status, COUNT(*) AS n FROM storage_delete_requests d ${countWhere} GROUP BY d.status`, params);
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const r of countRows) counts[r.status] = Number(r.n);
  if (STATUSES.includes(status)) {
    where.push("d.status = ?");
    params.push(status);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const p = Math.max(1, Number(page) || 1);
  const rows = await query(`${REQUEST_SELECT} ${whereSql} ORDER BY d.status = 'pending' DESC, d.id DESC LIMIT ? OFFSET ?`, [...params, size, (p - 1) * size]);
  return { requests: rows.map(shape), counts };
}

async function listNotifications(userId, limit = 50) {
  const rows = await query(
    // age_seconds from the DB clock (DATETIMEs are DB-local) — the UI shows "5 min ago".
    "SELECT id, type, request_id, payload, read_at, created_at, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds FROM storage_notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    [userId, Math.min(200, Number(limit) || 50)]
  );
  const [{ n }] = await query("SELECT COUNT(*) AS n FROM storage_notifications WHERE user_id = ? AND read_at IS NULL", [userId]);
  return {
    unread: Number(n),
    notifications: rows.map((r) => {
      let payload = null;
      try { payload = typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload; } catch (_) {}
      return { id: Number(r.id), type: r.type, request_id: r.request_id ? Number(r.request_id) : null, payload, read_at: r.read_at, created_at: r.created_at, age_seconds: Math.max(0, Number(r.age_seconds) || 0) };
    }),
  };
}

async function markNotificationsRead(userId, ids) {
  if (Array.isArray(ids) && ids.length) {
    const clean = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
    if (!clean.length) return 0;
    const r = await query(`UPDATE storage_notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND id IN (${ph(clean)})`, [userId, ...clean]);
    return r.affectedRows;
  }
  const r = await query("UPDATE storage_notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL", [userId]);
  return r.affectedRows;
}

/** Super Admin sets the rule of a folder / file: true (required), false (not required), null (inherit). */
async function setRule({ user, kind, id, value }) {
  if (!isSuperAdmin(user)) throw new ApprovalError("Only a Super Admin can manage Data Warrior permissions.", "SUPER_ADMIN_ONLY", 403);
  if (!(value === true || value === false || value === null)) {
    throw new ApprovalError("`value` must be true, false or null.", "INVALID_VALUE");
  }
  const table = kind === "file" ? "storage_files" : "storage_folders";
  const [row] = await query(`SELECT id, delete_approval FROM ${table} WHERE id = ? AND deleted_at IS NULL`, [Number(id)]);
  if (!row) throw new ApprovalError(kind === "file" ? "File not found." : "Folder not found.", "NOT_FOUND", 404);
  const next = value === null ? null : value ? 1 : 0;
  await query(`UPDATE ${table} SET delete_approval = ? WHERE id = ?`, [next, Number(id)]);
  return { before: toRule(row.delete_approval), after: next };
}

const ruleLabel = (v) => (v === null || v === undefined ? "inherit" : Number(v) === 1 ? "required" : "not_required");

module.exports = {
  ApprovalError,
  STATUSES,
  isSuperAdmin,
  resolveApproval,
  effectiveFolderMap,
  effectiveFileRule,
  folderRequiresApproval,
  fileRequiresApproval,
  folderTreeInfo,
  needsApproval,
  createRequest,
  approve,
  reject,
  getRequest,
  listRequests,
  listNotifications,
  markNotificationsRead,
  setRule,
  ruleLabel,
};
