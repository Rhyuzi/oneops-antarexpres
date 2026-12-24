"use strict";

/**
 * Audit trail — writer, sanitizer, module registry and read-side helpers.
 *
 * Storage: the existing `storage_audit_logs` table (migration 006):
 *   id, user_id (actor), action, entity_type, entity_id, metadata (JSON),
 *   ip_address, created_at
 * The table has no columns for user agent, module, description, before/after
 * or an actor snapshot, so those live in a versioned JSON envelope inside
 * `metadata` (no schema change):
 *
 *   { v: 2, module, description, result: "success" | "failure",
 *     actor: { username, full_name, roles }, before, after, details,
 *     user_agent, resource_id? }
 *
 * Rows written before this envelope existed (v1: arbitrary metadata object)
 * are still readable — normalizeRecord() maps both shapes to one API shape.
 *
 * Module is DERIVED from the action name (one rule table below) rather than
 * stored in a column, so old and new rows filter identically and the
 * indexed `action` column serves module filters (LIKE 'prefix%').
 *
 * Rules for callers:
 *   - Call logAudit() only AFTER the mutation succeeded, or with
 *     result: "failure" for a failed attempt worth recording (never both).
 *   - Pass `req` — actor, roles, IP and user agent are captured from it.
 *   - Never pass secrets on purpose; sanitize() is a safety net, not a licence.
 * Audit rows are append-only: there is no update/delete code path anywhere.
 */

const { query } = require("./db");

// ---------------------------------------------------------------------------
// Action constants (Data Warrior names kept for continuity with stored rows)
// ---------------------------------------------------------------------------

const ACTIONS = {
  FOLDER_CREATE: "folder.create",
  FOLDER_BULK_CREATE: "folder.bulk_create",
  FOLDER_DOWNLOAD_ALL: "folder.download_all",
  FOLDER_DOWNLOAD_SELECTION: "folder.download_selection",
  FOLDER_BULK_DELETE: "folder.bulk_delete",
  FOLDER_UPLOAD_TREE: "folder.upload_tree",
  FOLDER_DELETE_APPROVAL: "folder.delete_approval",
  FILE_DELETE_APPROVAL: "file.delete_approval",
  DELETE_REQUEST_CREATED: "delete_request.created",
  DELETE_REQUEST_APPROVED: "delete_request.approved",
  DELETE_REQUEST_REJECTED: "delete_request.rejected",
  INCENTIVE_CALCULATED: "incentive.calculated",
  INCENTIVE_EXPORTED: "incentive.exported",
  INCENTIVE_SETTINGS_UPDATED: "incentive.settings_updated",
  EMPLOYEE_CREATED: "employee.created",
  EMPLOYEE_UPDATED: "employee.updated",
  EMPLOYEE_DELETED: "employee.deleted",
  EMPLOYEE_BULK_UPLOADED: "employee.bulk_uploaded",
  EMPLOYEE_DETAIL_SUBMITTED: "employee.detail_submitted",
  EMPLOYEE_DETAIL_REOPENED: "employee.detail_reopened",
  EMPLOYEE_PAYMENT_HOLD_PLACED: "employee.payment_hold_placed",
  EMPLOYEE_PAYMENT_HOLD_RELEASED: "employee.payment_hold_released",
  EMPLOYEE_PAYMENT_RECAP_EXPORTED: "employee.payment_recap_exported",
  EMPLOYEE_BRANCH_CREATED: "employee.branch_created",
  EMPLOYEE_BRANCH_UPDATED: "employee.branch_updated",
  EMPLOYEE_BRANCH_DELETED: "employee.branch_deleted",
  EMPLOYEE_DEPARTMENT_CREATED: "employee.department_created",
  EMPLOYEE_DEPARTMENT_DELETED: "employee.department_deleted",
  FOLDER_UPDATE: "folder.update",
  FOLDER_RENAME: "folder.rename",
  FOLDER_MOVE: "folder.move",
  FOLDER_DELETE: "folder.delete",
  FILE_UPLOAD: "file.upload",
  FILE_DOWNLOAD: "file.download",
  FILE_USED_AS_INPUT: "file.used_as_input",
  FILE_PREVIEW: "file.preview",
  FILE_RENAME: "file.rename",
  FILE_MOVE: "file.move",
  FILE_DELETE: "file.delete",
  PERMISSION_UPDATE: "permission.update",
  STORAGE_SETTINGS_UPDATE: "storage.settings_update",
  USER_LOGIN: "user.login",
  USER_LOGIN_FAILED: "user.login_failed",
  USER_LOGOUT: "user.logout",
};

// ---------------------------------------------------------------------------
// Modules: action → module (longest matching rule wins; "x.*" = prefix)
// ---------------------------------------------------------------------------

const MODULE_LABELS = {
  authentication: "Authentication",
  account_management: "Account Management",
  access_management: "Access Management",
  data_warrior: "Data Warrior",
  number_rechecking: "Number Rechecking",
  loader: "3PL Loader",
  master_data: "Master Data",
  incentive: "Insentif",
  employee: "Data Karyawan",
  scan_resi: "Scan Resi 3PL",
  volume: "Volume & Tier Analyzer",
  system: "System",
  other: "Other",
};

const MODULE_RULES = [
  ["user.login*", "authentication"], // user.login, user.login_failed
  ["user.logout", "authentication"],
  ["auth.*", "authentication"],
  ["account.activated", "authentication"],
  ["account.password_changed", "authentication"],
  ["account.password_change_failed", "authentication"],
  ["user.role_switch*", "authentication"], // user.role_switched, user.role_switch_denied
  ["account.*", "account_management"],
  ["role.*", "access_management"],
  ["user.roles.*", "access_management"],
  ["user.activate", "access_management"],
  ["user.deactivate", "access_management"],
  ["folder.*", "data_warrior"],
  ["file.*", "data_warrior"],
  ["permission.*", "data_warrior"],
  ["delete_request.*", "data_warrior"],
  ["storage.*", "data_warrior"],
  ["recheck.*", "number_rechecking"],
  ["loader.*", "loader"],
  ["loader.scan_*", "scan_resi"], // Scan Resi 3PL (more specific than loader.*)
  ["master_data.*", "master_data"],
  ["incentive.*", "incentive"],
  ["employee.*", "employee"],
  ["volume.*", "volume"],
  ["smtp.*", "system"],
].map(([pattern, module]) => ({
  prefix: pattern.endsWith("*"),
  p: pattern.endsWith("*") ? pattern.slice(0, -1) : pattern,
  module,
}));

function moduleOf(action) {
  const a = String(action || "");
  let best = null;
  for (const r of MODULE_RULES) {
    const hit = r.prefix ? a.startsWith(r.p) : a === r.p;
    if (hit && (!best || r.p.length > best.p.length)) best = r;
  }
  return best ? best.module : "other";
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (m) => "\\" + m);
}

/**
 * SQL condition selecting exactly the rows moduleOf() assigns to `module`
 * (own rules, minus more specific rules that belong to other modules).
 * Returns { sql, params } or null for an unknown module.
 */
function moduleCondition(module, column = "a.action") {
  const own = MODULE_RULES.filter((r) => r.module === module);
  if (!own.length) return null;
  const inc = [];
  const params = [];
  for (const r of own) {
    if (r.prefix) {
      inc.push(`${column} LIKE ?`);
      params.push(escapeLike(r.p) + "%");
    } else {
      inc.push(`${column} = ?`);
      params.push(r.p);
    }
  }
  const exc = [];
  for (const o of MODULE_RULES) {
    if (o.module === module) continue;
    const shadows = own.some((r) => r.prefix && o.p.startsWith(r.p) && o.p.length > r.p.length);
    if (!shadows) continue;
    if (o.prefix) {
      exc.push(`${column} LIKE ?`);
      params.push(escapeLike(o.p) + "%");
    } else {
      exc.push(`${column} = ?`);
      params.push(o.p);
    }
  }
  const sql = `((${inc.join(" OR ")})${exc.length ? ` AND NOT (${exc.join(" OR ")})` : ""})`;
  return { sql, params };
}

// ---------------------------------------------------------------------------
// Sanitizer — recursive, applied on write AND on read
// ---------------------------------------------------------------------------

const SENSITIVE_KEY =
  /(pass(word|wd|phrase)?|pwd|secret|token|authori[sz]ation|cookie|api[-_]?key|access[-_]?key|private[-_]?key|session|hash|credential|signature|otp)/i;
const REDACTED = "[REDACTED]";
const MAX_DEPTH = 6;
const MAX_STRING = 1000;
const MAX_ARRAY = 100;
const MAX_KEYS = 100;

function sanitize(value, depth = 0) {
  if (value === null || value === undefined) return value === undefined ? undefined : null;
  if (typeof value === "string") {
    if (/^\s*(bearer|basic)\s+\S+/i.test(value)) return REDACTED;
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated]` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value)) return "[binary]";
  if (typeof value !== "object") return undefined; // functions, symbols
  if (depth >= MAX_DEPTH) return "[depth limit]";

  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_ARRAY).map((v) => sanitize(v, depth + 1));
    if (value.length > MAX_ARRAY) out.push(`…[${value.length - MAX_ARRAY} more]`);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
    if (SENSITIVE_KEY.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    const v = sanitize(value[key], depth + 1);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request context
// ---------------------------------------------------------------------------

function clientIp(req) {
  if (!req) return null;
  const fwd = req.headers && req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length) return fwd.split(",")[0].trim().slice(0, 45);
  const ip = (req.socket && req.socket.remoteAddress) || null;
  return ip ? String(ip).slice(0, 45) : null;
}

function userAgent(req) {
  const ua = req && req.headers && req.headers["user-agent"];
  return typeof ua === "string" && ua ? ua.slice(0, 300) : null;
}

/** Username/full name/roles of a user id, for flows without req.user (token links). */
async function lookupActor(userId) {
  try {
    const rows = await query("SELECT username, full_name FROM users WHERE id = ? LIMIT 1", [userId]);
    if (!rows[0]) return null;
    const roles = await query(
      "SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.name",
      [userId]
    );
    return { username: rows[0].username, full_name: rows[0].full_name, roles: roles.map((r) => r.name) };
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Descriptions (also used for legacy rows that never stored one)
// ---------------------------------------------------------------------------

/** Module that read a Data Warrior file as its upload (file.used_as_input). */
const USED_BY = { number_rechecking: "Number Rechecking", loader: "3PL Loader", employee: "Data Karyawan", incentive: "Insentif", master_data: "Master Data", storage: "bulk folders", volume: "Volume & Tier Analyzer" };

function describe(action, d, entityId) {
  const x = d || {};
  const who = x.username ? `@${x.username}` : entityId ? `#${entityId}` : "";
  const list = (v) => (Array.isArray(v) && v.length ? v.join(", ") : "none");
  const roleLabel = (v) => (!v || v === "all" ? "all roles" : String(v));
  switch (action) {
    case "user.login": return "Signed in";
    case "user.login_failed": return `Failed sign-in${x.identifier ? ` for "${x.identifier}"` : ""}${x.reason ? ` (${String(x.reason).replace(/_/g, " ")})` : ""}`;
    case "user.logout": return "Signed out";
    case "account.activated": return "Activated account via invitation link";
    case "auth.activation_failed": return `Account activation failed (${String(x.reason || "invalid link").replace(/_/g, " ")})`;
    case "account.password_changed": return x.via === "account_settings" ? "Changed own password in account settings" : "Changed password via reset link";
    case "account.password_change_failed": return `Password change failed (${String(x.reason || "error").replace(/_/g, " ")})`;
    case "user.role_switched": return `Switched active role from ${roleLabel(x.from)} to ${roleLabel(x.to)}`;
    case "user.role_switch_denied": return `Refused switch to unassigned role "${x.requested || "?"}"`;
    case "account.self_profile_updated": return `Updated own account information${Array.isArray(x.fields) && x.fields.length ? ` (${x.fields.join(", ")})` : ""}`;
    case "account.self_update_rejected": return `Refused change of protected fields${Array.isArray(x.fields) && x.fields.length ? ` (${x.fields.join(", ")})` : ""}`;
    case "auth.password_reset_requested": return "Requested a password reset link";
    case "auth.password_reset_failed": return `Password reset failed (${String(x.reason || "invalid link").replace(/_/g, " ")})`;
    case "account.password_reset_requested": return `Sent password reset email to ${who}`.trim();
    case "account.password_reset_failed": return `Password reset email to ${who} failed`.trim();
    case "account.created": return `Created account ${who}${x.roles ? ` with roles: ${list(x.roles)}` : ""}`;
    case "account.username_changed": return `Changed username of account from "${x.from || "?"}" to "${x.to || "?"}"${x.via === "admin_reset_password" ? " (admin password reset)" : ""}`;
    case "account.profile_updated": return `Updated profile of ${who}`.trim();
    case "account.status_changed": return `Changed status of ${who}${x.from || x.to ? ` from ${x.from || "?"} to ${x.to || "?"}` : ""}`;
    case "account.roles_changed": return `Changed roles of ${who}`.trim();
    case "account.invitation_resent": return `Resent invitation to ${who}`.trim();
    case "account.invitation_failed": return `Invitation to ${who} failed`.trim();
    case "account.invitation_revoked": return `Revoked invitation of ${who}`.trim();
    case "account.deleted": return `Deleted account ${who}`.trim();
    case "role.create": return `Created role "${x.name || entityId}"`;
    case "role.update": return `Updated role "${x.role || x.name || entityId}"`;
    case "role.delete": return `Deleted role "${x.name || entityId}"`;
    case "role.permissions.update": return `Changed module permissions of role "${x.role || entityId}" (+${(x.granted || []).length} / −${(x.revoked || []).length})`;
    case "user.roles.update": return `Changed roles of ${who}`.trim();
    case "user.activate": return `Activated user ${who}`.trim();
    case "user.deactivate": return `Deactivated user ${who}`.trim();
    case "folder.create": return `Created folder "${x.name || entityId}"`;
    case "folder.bulk_create": return `Bulk-created ${x.created || 0} folder(s)${x.parent ? ` in "${x.parent}"` : ""} from Excel${x.skipped ? ` (${x.skipped} skipped)` : ""}`;
    case "folder.delete_approval":
    case "file.delete_approval": return `Set delete approval of ${action.startsWith("file") ? "file" : "folder"} "${x.name || entityId}" from ${String(x.from || "inherit").replace(/_/g, " ")} to ${String(x.to || "inherit").replace(/_/g, " ")}`;
    case "delete_request.created": return `Requested deletion of ${x.kind || "item"} "${x.name || entityId}" — waiting for Super Admin approval${x.kind === "folder" ? ` (${x.folders || 0} folder(s), ${x.files || 0} file(s))` : ""}`;
    case "delete_request.approved": return `Approved (ACC) deletion of "${x.name || entityId}"${x.requested_by ? ` requested by ${x.requested_by}` : ""}${x.already_deleted ? " — it was already deleted" : ` (${x.folders_deleted || 0} folder(s), ${x.files_deleted || 0} file(s) deleted)`}`;
    case "delete_request.rejected": return `Rejected deletion of "${x.name || entityId}"${x.requested_by ? ` requested by ${x.requested_by}` : ""}${x.note ? `: ${x.note}` : ""}`;
    case "folder.upload_tree": return `${x.source === "paste" ? "Pasted" : "Dropped"} local folders into "${x.parent || "Root"}": ${x.created || 0} created, ${x.merged || 0} merged into existing${Array.isArray(x.merged_paths) && x.merged_paths.length ? ` (${x.merged_paths.slice(0, 5).join(", ")})` : ""}`;
    case "folder.bulk_delete": return `Bulk-deleted ${x.folders_deleted || 0} folder(s) and ${x.files_deleted || 0} file(s)${x.r2_objects ? ` (${x.r2_deleted || 0}/${x.r2_objects} storage object(s) removed${x.r2_failed ? `, ${x.r2_failed} queued for cleanup` : ""})` : ""}`;
    case "folder.download_selection": return `Downloaded a selection as zip (${x.files || 0} file(s) from ${x.folders || 0} folder(s) and ${x.selected_files || 0} selected file(s))`;
    case "folder.download_all": return `Downloaded all files of folder "${x.folder || entityId}" as zip (${x.files || 0} file(s))`;
    case "folder.update": return `Updated folder "${x.name || entityId}"`;
    case "folder.rename": return `Renamed folder "${x.from || ""}" → "${x.to || ""}"`;
    case "folder.move": return x.to_path ? `Moved folder "${x.name || entityId}" from "${x.from_path}" to "${x.to_path}"` : `Moved folder "${x.name || entityId}"`;
    case "folder.delete": return `Deleted folder "${x.name || entityId}"${x.folders_deleted > 1 ? ` (${x.folders_deleted} folder(s) incl. subfolders)` : ""}${x.files_deleted ? `, ${x.files_deleted} file(s)` : ""}${x.r2_failed ? ` — ${x.r2_failed} storage object(s) queued for cleanup` : ""}`;
    case "permission.update": return `Changed folder permissions of "${x.folder || entityId}"`;
    // serial_number / drop_serial_enabled: rows written before the mode was renamed to "no referensi".
    case "file.upload": return `Uploaded "${x.file_name || entityId}"${x.source === "drop" ? " (drag & drop)" : x.source === "paste" ? " (paste)" : x.source === "employee_form" ? " (employee detail form)" : ""}${x.no_referensi || x.serial_number ? ` with reference number "${x.no_referensi || x.serial_number}"` : ""}`;
    case "storage.settings_update": return `Turned ${x.drop_referensi_enabled || x.drop_serial_enabled ? "on" : "off"} the reference number mode for dropped folders`;
    case "file.download": return `Downloaded "${x.file_name || entityId}"`;
    case "file.used_as_input": return `Used "${x.file_name || entityId}" as the upload of ${USED_BY[x.used_by] || "a module"}`;
    case "file.preview": return `Previewed "${x.file_name || entityId}"`;
    case "file.rename": return `Renamed file "${x.from || ""}" → "${x.to || ""}"`;
    case "file.move": return x.to_path ? `Moved file "${x.file_name || entityId}" from "${x.from_path}" to "${x.to_path}"` : `Moved file "${x.file_name || entityId}"`;
    case "file.delete": return `Deleted file "${x.file_name || entityId}"${x.source === "employee_form_replace" ? " (replaced by a new upload in the employee detail form)" : ""}`;
    case "recheck.credentials_rejected": return `SiCepat rejected the configured credentials (HTTP ${x.upstream_status || "?"})`;
    case "loader.resi_checked": return `Checked resi list${x.file ? ` "${x.file}"` : ""}${x.rows !== undefined ? ` (${x.rows} resi, ${x.with_issues || 0} with issues)` : ""}`;
    case "loader.processed": return `Generated loader file${x.template ? ` from "${x.template}"` : ""}${x.rows ? ` (${x.rows} rows)` : ""}`;
    case "loader.process_failed": return `Loader processing failed (${String(x.reason || "invalid input").replace(/_/g, " ")})`;
    case "loader.reference_imported": return `Imported kodepos reference${x.file ? ` "${x.file}"` : ""}`;
    case "loader.job_started": return `Started loader API recheck${x.template ? ` for "${x.template}"` : ""}${x.awb_total ? ` (${x.awb_total} AWB)` : ""}`;
    case "loader.job_completed": return `Loader API recheck finished${x.template ? ` for "${x.template}"` : ""} (${x.awb_success || 0}/${x.awb_total || 0} numbers found)`;
    case "loader.job_paused": return "Loader API recheck paused — SiCepat rejected the token";
    case "loader.job_resumed": return "Loader API recheck resumed with a new token";
    case "loader.job_cancelled": return "Loader API recheck cancelled";
    case "loader.job_failed": return `Loader API recheck failed (${String(x.reason || "error").replace(/_/g, " ")})`;
    case "loader.kota_mapping_created": return `Mapped Kota_Tujuan "${x.kota || "?"}" to a wilayah`;
    case "loader.kota_mapping_updated": return `Changed the wilayah of Kota_Tujuan "${x.kota || "?"}"`;
    case "loader.kota_mapping_deleted": return `Removed the wilayah mapping of Kota_Tujuan "${x.kota || "?"}"`;
    case "loader.hub_mapping_updated": return `Changed KOTA PENERIMA / NAMA PENGIRIM of hub "${x.hub || "?"}"`;
    case "loader.scan_recorded": return `Scanned ${x.ok || 0} resi for ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"})${x.duplicate ? `, ${x.duplicate} already scanned` : ""}${x.invalid ? `, ${x.invalid} invalid` : ""}`;
    case "loader.scan_closed": return `Finished the scan of ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"}): ${x.processed || 0} processed, ${x.unprocessed || 0} not processed`;
    case "loader.scan_reopened": return `Reopened the scan of ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"})`;
    case "loader.scan_items_deleted": return `Deleted ${x.deleted || 0} processed resi from the scan of ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"})${x.all ? " — all processed" : ""}`;
    case "loader.scan_unprocessed_deleted": return `Deleted ${x.deleted || 0} not processed resi from the scan of ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"})${x.all ? " — all not processed" : ""}`;
    case "loader.scan_denied": return `Scan refused for ${x.wilayah || "?"} / ${x.cabang || "?"}: outside the account's wilayah scope (${String(x.reason || "?")})`;
    case "account.scan_scope_updated": return (x.scope_to ? `Set the scan wilayah of ${who} to ${x.scope_to}` : `Removed the scan wilayah of ${who}`).trim();
    case "loader.scan_history_exported": return `Exported ${x.rows || 0} resi from the scan history ${x.date_from === x.date_to ? x.date_from || "?" : `${x.date_from || "?"} – ${x.date_to || "?"}`}${x.wilayah ? ` (${x.wilayah}${x.cabang ? ` / ${x.cabang}` : ""})` : ""}, ${x.status || "all"}`;
    case "loader.scan_history_deleted": return `Deleted ${x.deleted || 0} resi from the scan history ${x.date_from === x.date_to ? x.date_from || "?" : `${x.date_from || "?"} – ${x.date_to || "?"}`}${x.wilayah ? ` (${x.wilayah}${x.cabang ? ` / ${x.cabang}` : ""})` : ""}, ${x.status || "all"}${x.q ? `, search "${x.q}"` : ""} — all matching${x.skipped ? `, ${x.skipped} skipped` : ""}`;
    case "volume.upload_queued": return `Queued LPB file "${x.file_name || "?"}" (${x.wilayah || "?"}, ${x.format || "?"}, ${Math.round((x.file_size || 0) / 1048576)} MB) for the volume analyzer`;
    case "volume.upload_processed": return `Processed LPB file "${x.file_name || "?"}" for ${x.wilayah || "?"}: ${x.rows || 0} resi in ${(x.periods || []).join(", ") || "?"}${x.invalid ? `, ${x.invalid} with invalid weight` : ""}`;
    case "volume.upload_failed": return `LPB file "${x.file_name || "?"}" (${x.wilayah || "?"}) could not be processed: ${x.code || "?"}`;
    case "volume.period_replaced": return `Replaced the volume data of ${x.wilayah || "?"} ${x.period || "?"} with "${x.file_name || "?"}"`;
    case "volume.tiers_updated": return `Changed the weight tiers to ${x.tiers || "?"} (${x.count || 0} tiers)`;
    case "volume.exported": return `Exported ${x.rows || 0} aggregated volume rows${x.charts ? ` with ${x.charts} chart(s)` : ""} (${x.format || "?"}) of ${x.wilayah || "all wilayah"}, ${x.period_from === x.period_to ? x.period_from || "?" : `${x.period_from || "?"} – ${x.period_to || "?"}`}${(x.group_by || []).length ? ` by ${x.group_by.join(", ")}` : ""}`;
    case "volume.preset_saved": return `Saved volume preset "${x.name || "?"}"${x.shared ? " (shared)" : ""}`;
    case "volume.preset_deleted": return `Deleted volume preset "${x.name || "?"}"`;
    case "loader.scan_exported": return `Exported ${x.rows || 0} scanned resi of ${x.wilayah || "?"} / ${x.cabang || "?"} (${x.date || "?"}, ${x.status || "all"})`;
    case "loader.hubs_imported": return `Imported gerai/HUB master${x.file ? ` "${x.file}"` : ""}`;
    case "master_data.create": return `Master Data: created ${x.entity_label || x.entity || "record"} "${x.record_key || entityId || "?"}"`;
    case "master_data.update": return `Master Data: updated ${x.entity_label || x.entity || "record"} "${x.record_key || entityId || "?"}"`;
    case "master_data.delete": return `Master Data: deleted ${x.entity_label || x.entity || "record"} "${x.record_key || entityId || "?"}"`;
    case "master_data.import": return `Master Data: imported ${x.entity_label || x.entity || "records"}${x.file ? ` from "${x.file}"` : ""}`;
    case "incentive.calculated": return `Calculated incentive${x.period ? ` ${x.period}` : ""} from "${x.file || "?"}" (${x.gerai || 0} gerai${Array.isArray(x.areas) && x.areas.length ? `: ${x.areas.join(", ")}` : ""})`;
    case "incentive.exported": return `Exported "${x.output || "INSENTIF.xlsx"}" from "${x.file || "?"}" (${x.gerai || 0} gerai)`;
    case "incentive.settings_updated": return `Changed incentive settings (${x.coordinators || 0} district coordinator(s), ${x.asscord || 0} ASSCORD gerai${Array.isArray(x.kpi_areas) && x.kpi_areas.length ? `, KPI matrix: ${x.kpi_areas.join(", ")}` : ""})`;
    case "employee.created": return `Created employee "${x.nik || entityId || "?"}"${x.branch ? ` in ${x.branch}` : ""}${x.department ? ` (${x.department})` : ""}`;
    case "employee.updated": return `Updated employee "${x.nik || entityId || "?"}"${x.branch ? ` (${x.branch}${x.department ? `, ${x.department}` : ""})` : ""}`;
    case "employee.deleted": return `Deleted employee "${x.nik || entityId || "?"}"${x.branch ? ` of ${x.branch}` : ""}`;
    case "employee.detail_submitted": return `Employee "${x.nik || entityId || "?"}"${x.name ? ` (${x.name})` : ""} ${x.resubmitted ? "re-submitted" : "submitted"} the detail form — KTP/KK in "${x.folder || "?"}"`;
    case "employee.detail_reopened": return `Reopened the detail form of employee "${x.nik || entityId || "?"}"`;
    case "employee.payment_hold_placed": return `Put the payments of employee "${x.nik || entityId || "?"}"${x.name ? ` (${x.name})` : ""} on HOLD (${x.category || "?"})`;
    case "employee.payment_hold_released": return `Released the payment hold of employee "${x.nik || entityId || "?"}"${x.name ? ` (${x.name})` : ""}`;
    case "employee.payment_recap_exported": return `Exported the employee payment recap (${x.payable || 0} payable, ${x.held || 0} on hold, ${x.incomplete || 0} incomplete)`;
    case "employee.bulk_uploaded": return `Bulk uploaded employees from "${x.file || "?"}" (${x.inserted || 0} added, ${x.invalid || 0} invalid row(s)${Array.isArray(x.created_branches) && x.created_branches.length ? `, ${x.created_branches.length} new cabang` : ""}${x.created_departments ? `, ${x.created_departments} new department(s)` : ""})`;
    case "employee.branch_created": return `Mapped cabang "${x.branch || "?"}" to hub ${x.hub || "?"} (${x.wilayah || "?"})`;
    case "employee.branch_updated": return `Changed cabang "${x.branch || "?"}" → hub ${x.hub || "?"} (${x.wilayah || "?"})${x.employees ? `, ${x.employees} employee(s) moved along` : ""}`;
    case "employee.branch_deleted": return `Deleted cabang "${x.branch || "?"}"`;
    case "employee.department_created": return `Added department "${x.department || "?"}" to cabang "${x.branch || "?"}"`;
    case "employee.department_deleted": return `Deleted department "${x.department || "?"}" of cabang "${x.branch || "?"}"`;
    case "smtp.verify": return `Verified SMTP connection (${x.ok ? "ok" : "failed"})`;
    case "smtp.test_email": return `Sent SMTP test email${x.recipient ? ` to ${x.recipient}` : ""} (${x.result || "?"})`;
    default: return String(action || "").replace(/[._]/g, " ");
  }
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

const health = { writeFailures: 0, lastFailureAt: null };

/**
 * Persists one audit event. Never throws (the business operation already
 * happened and must not be reported as failed); returns true/false.
 * A failed write is logged server-side WITH the sanitized event so it is not
 * lost, and counted in auditHealth() (exposed on /api/health).
 *
 * @param {object} e
 * @param {import('express').Request} [e.req]  request — actor/IP/UA source
 * @param {number} [e.userId]       actor id (defaults to req.user.id)
 * @param {object} [e.actor]        actor snapshot override { username, full_name, roles }
 * @param {string} e.action         e.g. "account.created"
 * @param {string} e.entityType     resource type, e.g. "user" | "folder"
 * @param {number|string} [e.entityId]
 * @param {string} [e.description]  human readable (generated when omitted)
 * @param {*} [e.before] [e.after]  previous / new values (sanitized)
 * @param {object} [e.metadata]     extra details (sanitized); legacy
 *                                  metadata.before/after are lifted out
 * @param {"success"|"failure"} [e.result]
 * @param {string} [e.ip]           override IP (defaults to req)
 */
async function logAudit(e) {
  const {
    req = null,
    action,
    entityType,
    entityId = null,
    description = null,
    result = "success",
  } = e || {};
  // Capture request context synchronously, BEFORE any await: fire-and-forget
  // callers may already have sent the response, after which the socket's
  // remoteAddress is gone.
  const ip = (e && e.ip) || clientIp(req);
  const ua = userAgent(req);
  let { before, after } = e || {};
  const details = { ...((e && e.metadata) || {}) };
  if (before === undefined && "before" in details) before = details.before;
  if (after === undefined && "after" in details) after = details.after;
  delete details.before;
  delete details.after;
  // Upload source of the request (local / data_warrior — server/dataWarriorSource.js).
  if (req && req.fileSources && details.file_source === undefined && action !== "file.used_as_input") {
    const source = require("./dataWarriorSource").fileSourceOf(req);
    if (source) details.file_source = source;
  }

  const actorId = (e && e.userId) || (req && req.user && req.user.id) || null;
  let actor = (e && e.actor) || null;
  if (!actor && actorId && req && req.user && Number(req.user.id) === Number(actorId)) {
    actor = { username: req.user.username, full_name: req.user.full_name, roles: req.user.roles || [] };
  }
  if (!actor && actorId) actor = await lookupActor(actorId);

  const numericId = Number(entityId);
  const storableId = Number.isInteger(numericId) && numericId > 0 && numericId <= 4294967295 ? numericId : null;
  const cleanDetails = sanitize(details) || {};

  const envelope = {
    v: 2,
    module: moduleOf(action),
    description: String(description || describe(action, cleanDetails, storableId)).slice(0, 500),
    result: result === "failure" ? "failure" : "success",
    actor: actor ? sanitize(actor) : null,
    before: before === undefined ? null : sanitize(before),
    after: after === undefined ? null : sanitize(after),
    details: cleanDetails,
    user_agent: ua,
  };
  if (entityId !== null && entityId !== undefined && storableId === null) {
    envelope.resource_id = String(entityId).slice(0, 100);
  }

  const row = [
    actorId,
    String(action).slice(0, 60),
    String(entityType || "unknown").slice(0, 30),
    storableId,
    JSON.stringify(envelope),
    ip,
  ];
  try {
    await query(
      `INSERT INTO storage_audit_logs
         (user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row
    );
    return true;
  } catch (err) {
    health.writeFailures += 1;
    health.lastFailureAt = new Date().toISOString();
    // Keep the (already sanitized) event in the server log so it is not lost.
    console.error(
      `[audit] WRITE FAILED (${action}): ${err.dbMessage || err.message} — event=${JSON.stringify({
        user_id: row[0], action: row[1], entity_type: row[2], entity_id: row[3], ip: row[5], metadata: envelope,
      })}`
    );
    return false;
  }
}

function auditHealth() {
  return { ...health };
}

// ---------------------------------------------------------------------------
// Read side: one API shape for v1 (legacy) and v2 rows
// ---------------------------------------------------------------------------

function parseJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return { raw: String(value) };
  }
}

/** Legacy rows stored before/after at different keys; lift what is obvious. */
function legacyChange(action, m) {
  if (!m || typeof m !== "object") return { before: null, after: null };
  if (m.before !== undefined || m.after !== undefined) {
    const wrap = (v) => (Array.isArray(v) ? { roles: v } : v);
    return { before: wrap(m.before) ?? null, after: wrap(m.after) ?? null };
  }
  if (m.from !== undefined || m.to !== undefined) {
    const field = action.endsWith(".move") ? "parent_id" : action === "account.status_changed" ? "status" : "name";
    return { before: { [field]: m.from ?? null }, after: { [field]: m.to ?? null } };
  }
  return { before: null, after: null };
}

/**
 * row: storage_audit_logs columns + current user columns
 * (cur_username, cur_full_name, cur_roles) + created_at_ts (epoch seconds).
 */
function normalizeRecord(row, { full = false } = {}) {
  const meta = sanitize(parseJson(row.metadata)) || {};
  const v2 = meta && meta.v === 2;
  const details = v2 ? meta.details || {} : meta;
  const change = v2 ? { before: meta.before ?? null, after: meta.after ?? null } : legacyChange(row.action, meta);
  const module = moduleOf(row.action);
  const entityId = row.entity_id === null || row.entity_id === undefined ? null : Number(row.entity_id);
  const snapshot = v2 && meta.actor ? meta.actor : null;
  const currentRoles = row.cur_roles ? String(row.cur_roles).split(",") : [];

  const record = {
    id: Number(row.id),
    created_at: row.created_at_ts ? new Date(Number(row.created_at_ts) * 1000).toISOString() : null,
    action: row.action,
    module,
    module_label: MODULE_LABELS[module] || module,
    result: v2 ? meta.result || "success" : row.action.endsWith("_failed") || details.result === "failed" ? "failure" : "success",
    description: (v2 && meta.description) || describe(row.action, details, entityId),
    entity_type: row.entity_type,
    entity_id: entityId,
    resource_id: (v2 && meta.resource_id) || (entityId !== null ? String(entityId) : null),
    actor: {
      id: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
      username: (snapshot && snapshot.username) || row.cur_username || null,
      full_name: (snapshot && snapshot.full_name) || row.cur_full_name || null,
      // Role at the time of the action when recorded; legacy rows fall back
      // to the user's CURRENT roles (flagged so the UI can say so).
      roles: snapshot && Array.isArray(snapshot.roles) ? snapshot.roles : currentRoles,
      roles_are_current: !(snapshot && Array.isArray(snapshot.roles)),
      // No actor at all (e.g. failed sign-in with an unknown username).
      anonymous: (row.user_id === null || row.user_id === undefined) && !snapshot,
      // Actor recorded, but the account no longer exists (FK set user_id NULL).
      deleted: Boolean(snapshot) && !row.cur_username,
    },
    ip_address: row.ip_address || null,
  };
  if (full) {
    record.user_agent = (v2 && meta.user_agent) || null;
    record.before = change.before;
    record.after = change.after;
    record.details = details;
    record.format = v2 ? 2 : 1;
  }
  return record;
}

module.exports = {
  logAudit,
  ACTIONS,
  MODULE_LABELS,
  moduleOf,
  moduleCondition,
  escapeLike,
  sanitize,
  describe,
  normalizeRecord,
  auditHealth,
  clientIp,
};
