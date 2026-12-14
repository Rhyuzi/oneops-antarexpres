"use strict";

/**
 * Data Warrior — serial number mode for dropped folders.
 *
 * While the mode is ON (storage_settings, Super Admin only) AND the user's role
 * holds `data_warrior.drop_serial` (granted by a Super Admin in Access
 * Management; super_admin always has it), files dropped inside a folder are
 * stored as "<serial number> - <file name>". Otherwise a folder drop is a
 * normal upload.
 *
 * normalizeSerial / withSerial are mirrored in src/lib/dropSerial.ts (preview);
 * tests/test-drop-serial.js runs the same cases through both.
 */

const { query } = require("./db");

const PERMISSION = "data_warrior.drop_serial";
const SETTING_KEY = "drop_serial_enabled";
const MAX_SERIAL = 60;

class DropSerialError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Spaces collapsed, invisible characters and leading dots removed; unsafe characters are refused. */
function normalizeSerial(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw)
    .replace(/[​-‏⁠﻿]/g, "")
    .replace(/[\s\u0000-\u001F\u007F]+/g, " ")
    .trim()
    .replace(/^[. ]+/, "");
  if (!s) throw new DropSerialError("Serial number is required.", "SERIAL_REQUIRED");
  if (s.length > MAX_SERIAL) throw new DropSerialError(`Serial number may be at most ${MAX_SERIAL} characters.`, "SERIAL_TOO_LONG");
  if (/[\\/:*?"<>|]/.test(s)) throw new DropSerialError('Serial number may not contain \\ / : * ? " < > |', "SERIAL_INVALID");
  if (!/[\p{L}\p{N}]/u.test(s)) throw new DropSerialError("Serial number must contain a letter or a digit.", "SERIAL_INVALID");
  return s;
}

/** "SN1" + "foto.jpg" → "SN1 - foto.jpg"; a name that already starts with the same serial is kept. */
function withSerial(serial, fileName) {
  const prefix = `${serial} - `;
  const name = String(fileName).trim();
  return name.toLowerCase().startsWith(prefix.toLowerCase()) ? name : prefix + name;
}

const isMissingTable = (err) => err && (err.code === "ER_NO_SUCH_TABLE" || /doesn't exist/i.test(err.message || ""));

/** Off by default, also while migration 024 is not applied yet. */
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
    if (isMissingTable(err)) throw new DropSerialError("Data Warrior settings are missing. Run database migration 024.", "MIGRATION_REQUIRED", 503);
    throw err;
  }
}

const isSuperAdmin = (user) => Boolean(user && Array.isArray(user.roles) && user.roles.includes("super_admin"));

function isAllowed(user) {
  return isSuperAdmin(user) || Boolean(user && user.permissions && user.permissions.has(PERMISSION));
}

/** What the current user gets: active = the folder drop asks for a serial number. */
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

module.exports = { PERMISSION, MAX_SERIAL, DropSerialError, normalizeSerial, withSerial, isEnabled, setEnabled, isAllowed, statusFor, grantedRoles };
