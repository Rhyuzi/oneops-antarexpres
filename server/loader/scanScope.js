"use strict";

/**
 * Scan resi 3PL — per-account wilayah scope for the "leader_hub" role
 * (migration 028, table user_scan_scope).
 *
 *   super_admin                      → everything
 *   leader hub with a scope row     → that wilayah; kota_ids NULL = all its
 *                                      cabang, else only the listed cabang
 *   leader hub without a scope row  → nothing (an admin must set it first)
 *   anyone else                      → everything (the row is ignored)
 *
 * Roles are the EFFECTIVE roles (Switch Role), so a user acting as another
 * role is not restricted by the leader hub scope.
 */

const { query } = require("../db");
const { ScanError } = require("./scan");

const ROLE = "leader_hub";
const ALL = Object.freeze({ mode: "all" });

const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** "3,5,9" → [3, 5, 9]; NULL / "" → null (= all cabang). */
function parseKotaIds(text) {
  if (text === null || text === undefined || String(text).trim() === "") return null;
  const ids = [...new Set(String(text).split(",").map(idOf).filter(Boolean))].sort((a, b) => a - b);
  return ids.length ? ids : null;
}

/** [9, 3, 3] → "3,9"; empty → null. */
function formatKotaIds(ids) {
  const list = [...new Set((ids || []).map(idOf).filter(Boolean))].sort((a, b) => a - b);
  return list.length ? list.join(",") : null;
}

/** Pure: roles + scope row → scope. */
function scopeFor(roles, row) {
  const r = Array.isArray(roles) ? roles : [];
  if (r.includes("super_admin") || !r.includes(ROLE)) return ALL;
  if (!row) return { mode: "missing" };
  return {
    mode: "scoped",
    wilayahId: Number(row.wilayah_id),
    wilayahName: row.wilayah_name || null,
    kotaIds: parseKotaIds(row.kota_ids),
  };
}

/** Pure: does the scope allow this wilayah + cabang? Throws ScanError (403) when not. */
function assertAllowed(scope, wilayahId, kotaId) {
  if (!scope || scope.mode === "all") return;
  if (scope.mode === "missing") {
    throw new ScanError("Your account has no wilayah set for resi scanning. Ask an admin to set it in Account Management.", "SCOPE_MISSING", 403);
  }
  if (Number(wilayahId) !== scope.wilayahId) {
    throw new ScanError("Your account can only scan in its own wilayah.", "SCOPE_WILAYAH", 403);
  }
  if (scope.kotaIds && !scope.kotaIds.includes(Number(kotaId))) {
    throw new ScanError("Your account cannot scan for this cabang.", "SCOPE_CABANG", 403);
  }
}

/** Pure: wilayah → cabang options narrowed to the scope. */
function filterOptions(options, scope) {
  if (!scope || scope.mode === "all") return options;
  if (scope.mode === "missing") return [];
  return options
    .filter((w) => w.id === scope.wilayahId)
    .map((w) => ({ ...w, cabang: scope.kotaIds ? w.cabang.filter((c) => scope.kotaIds.includes(c.id)) : w.cabang }));
}

/** What the scan page needs to know (no ids of other wilayah). */
function scopeView(scope) {
  if (!scope || scope.mode === "all") return { mode: "all" };
  if (scope.mode === "missing") return { mode: "missing" };
  return { mode: "scoped", wilayahId: scope.wilayahId, wilayahName: scope.wilayahName, kotaIds: scope.kotaIds };
}

async function loadRow(userId) {
  try {
    const [row] = await query(
      `SELECT s.user_id, s.wilayah_id, s.kota_ids, w.name AS wilayah_name
         FROM user_scan_scope s JOIN master_wilayah w ON w.id = s.wilayah_id
        WHERE s.user_id = ?`,
      [userId]
    );
    return row || null;
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) return null; // 028 not run
    throw err;
  }
}

/** Scope of the signed-in user (req.user). */
async function scopeOfUser(user) {
  const roles = (user && user.roles) || [];
  if (roles.includes("super_admin") || !roles.includes(ROLE)) return ALL;
  return scopeFor(roles, await loadRow(user.id));
}

/** Scope rows of many accounts (Account Management list) → Map(userId → view). */
async function scopesOfAccounts(userIds) {
  const ids = (userIds || []).map(idOf).filter(Boolean);
  const out = new Map();
  if (!ids.length) return out;
  let rows;
  try {
    rows = await query(
      `SELECT s.user_id, s.wilayah_id, s.kota_ids, w.name AS wilayah_name
         FROM user_scan_scope s JOIN master_wilayah w ON w.id = s.wilayah_id
        WHERE s.user_id IN (${ids.map(() => "?").join(", ")})`,
      ids
    );
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) return out;
    throw err;
  }
  const kotaIds = [...new Set(rows.flatMap((r) => parseKotaIds(r.kota_ids) || []))];
  const names = new Map();
  if (kotaIds.length) {
    const kota = await query(`SELECT id, kota FROM master_wilayah_kota WHERE id IN (${kotaIds.map(() => "?").join(", ")})`, kotaIds);
    for (const k of kota) names.set(Number(k.id), k.kota);
  }
  for (const r of rows) {
    const ids2 = (parseKotaIds(r.kota_ids) || []).filter((id) => names.has(id));
    out.set(Number(r.user_id), {
      wilayahId: Number(r.wilayah_id),
      wilayahName: r.wilayah_name,
      kotaIds: ids2.length ? ids2 : null,
      kotaNames: ids2.map((id) => names.get(id)),
    });
  }
  return out;
}

/**
 * Validate + save (or clear, wilayahId null) an account's scope.
 * Returns { before, after } views for the audit row.
 */
async function saveScope(userId, input, actorId) {
  const b = input || {};
  const before = (await scopesOfAccounts([userId])).get(Number(userId)) || null;
  if (b.wilayahId === null || b.wilayahId === undefined || b.wilayahId === "") {
    await query("DELETE FROM user_scan_scope WHERE user_id = ?", [userId]);
    return { before, after: null };
  }
  const wilayahId = idOf(b.wilayahId);
  const [w] = wilayahId ? await query("SELECT id, name FROM master_wilayah WHERE id = ?", [wilayahId]) : [];
  if (!w) throw new ScanError("The selected wilayah does not exist in Master Data.", "WILAYAH_UNKNOWN");
  if (b.kotaIds !== undefined && b.kotaIds !== null && !Array.isArray(b.kotaIds)) {
    throw new ScanError("The selected cabang does not belong to the selected wilayah.", "CABANG_MISMATCH");
  }
  const kotaIds = parseKotaIds(formatKotaIds(b.kotaIds || []));
  if (kotaIds) {
    const rows = await query(`SELECT id FROM master_wilayah_kota WHERE wilayah_id = ? AND id IN (${kotaIds.map(() => "?").join(", ")})`, [wilayahId, ...kotaIds]);
    if (rows.length !== kotaIds.length) {
      throw new ScanError("The selected cabang does not belong to the selected wilayah.", "CABANG_MISMATCH");
    }
  }
  await query(
    `INSERT INTO user_scan_scope (user_id, wilayah_id, kota_ids, updated_by) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE wilayah_id = VALUES(wilayah_id), kota_ids = VALUES(kota_ids), updated_by = VALUES(updated_by)`,
    [userId, wilayahId, formatKotaIds(kotaIds), actorId || null]
  );
  const after = (await scopesOfAccounts([userId])).get(Number(userId)) || null;
  return { before, after };
}

module.exports = {
  ROLE,
  parseKotaIds,
  formatKotaIds,
  scopeFor,
  assertAllowed,
  filterOptions,
  scopeView,
  scopeOfUser,
  scopesOfAccounts,
  saveScope,
};
