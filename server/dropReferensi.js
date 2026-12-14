"use strict";

/**
 * Data Warrior — reference number mode for dropped folders.
 *
 * While the mode is ON (storage_settings, Super Admin only) AND the user's role
 * holds `data_warrior.drop_referensi` (granted by a Super Admin in Access
 * Management; super_admin always has it), files dropped inside a folder are
 * stored as "<no_referensi>_<file name>_REVISI.<ext>". Otherwise a folder drop is a
 * normal upload.
 *
 * normalizeReferensi / withReferensi are mirrored in src/lib/dropReferensi.ts (preview);
 * tests/test-drop-referensi.js runs the same cases through both.
 */

const { query } = require("./db");

const PERMISSION = "data_warrior.drop_referensi";
const SETTING_KEY = "drop_referensi_enabled";
const MAX_REFERENSI = 60;
/** Same limit as r2.sanitizeFilename. */
const MAX_FILE_NAME = 120;

class DropReferensiError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** The reference number as typed, tidied. Characters that are unsafe in a file name ("REF/2026/01") are replaced by withReferensi. */
function normalizeReferensi(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw)
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, "")
    .replace(/[\s\u0000-\u001F\u007F]+/g, " ")
    .trim()
    .replace(/^[. ]+/, "");
  if (!s) throw new DropReferensiError("Reference number is required.", "REFERENSI_REQUIRED");
  if (s.length > MAX_REFERENSI) throw new DropReferensiError(`Reference number may be at most ${MAX_REFERENSI} characters.`, "REFERENSI_TOO_LONG");
  if (!/[\p{L}\p{N}]/u.test(s)) throw new DropReferensiError("Reference number must contain a letter or a digit.", "REFERENSI_INVALID");
  return s;
}

/** The reference as part of a file name: spaces and unsafe characters become one underscore. */
function safePart(raw) {
  return String(raw)
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, "")
    .replace(/[\s\\/:*?"<>|\u0000-\u001F\u007F]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
}

/**
 * "REF1" + "surat jalan.pdf" → "REF1_surat jalan_REVISI.pdf": the real file name
 * stays as it is (only the reference is made safe). The reference and _REVISI are
 * never doubled; a long name is shortened, never its ending.
 * `copy` (> 0) tells same-named files apart: "REF1_surat jalan_(1)_REVISI.pdf".
 */
function withReferensi(referensi, fileName, copy = 0) {
  const name = String(fileName).trim();
  const ext = (/\.[a-z0-9]{1,20}$/i.exec(name) || [""])[0];
  const ref = safePart(referensi);
  let stem = name.slice(0, name.length - ext.length).replace(/(?:(?:^|[_ ])REVISI)+$/i, "");
  if (stem.toLowerCase().startsWith(`${ref.toLowerCase()}_`)) stem = stem.slice(ref.length + 1);
  else if (stem.toLowerCase() === ref.toLowerCase()) stem = "";
  const end = `${copy ? `_(${copy})` : ""}_REVISI${ext}`;
  stem = stem
    .slice(0, MAX_FILE_NAME - ref.length - 1 - end.length)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
  return `${ref}${stem ? `_${stem}` : ""}${end}`;
}

const isMissingTable = (err) => err && (err.code === "ER_NO_SUCH_TABLE" || /doesn't exist/i.test(err.message || ""));

/** Off by default, also while migrations 024 and 025 are not applied yet. */
async function isEnabled() {
  try {
    const [row] = await query("SELECT setting_value FROM storage_settings WHERE setting_key = ?", [SETTING_KEY]);
    return Boolean(row && row.setting_value === "1");
  } catch (err) {
    if (isMissingTable(err)) return false;
    throw err;
  }
}

async function setEnabled(enabled, user) {
  try {
    await query(
      `INSERT INTO storage_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [SETTING_KEY, enabled ? "1" : "0", user.id]
    );
  } catch (err) {
    if (isMissingTable(err)) throw new DropReferensiError("Data Warrior settings are missing. Run database migrations 024 and 025.", "MIGRATION_REQUIRED", 503);
    throw err;
  }
}

const isSuperAdmin = (user) => Boolean(user && Array.isArray(user.roles) && user.roles.includes("super_admin"));

function isAllowed(user) {
  return isSuperAdmin(user) || Boolean(user && user.permissions && user.permissions.has(PERMISSION));
}

/** What the current user gets: active = the folder drop asks for a reference number. */
async function statusFor(user) {
  const enabled = await isEnabled();
  const allowed = isAllowed(user);
  return { enabled, allowed, active: enabled && allowed };
}

/** Active roles that may use the mode (shown to the Super Admin; super_admin itself is implied). */
async function grantedRoles() {
  return query(
    `SELECT r.id, r.name FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id
       JOIN roles r ON r.id = rp.role_id
      WHERE p.permission_key = ? AND r.is_active = 1 AND r.name <> 'super_admin'
      ORDER BY r.name`,
    [PERMISSION]
  );
}

module.exports = { PERMISSION, MAX_REFERENSI, DropReferensiError, normalizeReferensi, withReferensi, isEnabled, setEnabled, isAllowed, statusFor, grantedRoles };
