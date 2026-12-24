"use strict";

/**
 * Dynamic weight tiers of the volume analyzer — one list for the AX Core
 * workspace, stored in volume_settings (key "tiers", JSON) by a user with
 * volume.manage_tiers. Nothing has to be reprocessed when it changes: the
 * aggregates keep Berat, so every following query (pivot, charts, monthly
 * breakdown, export) applies the new list.
 */

const { query } = require("../db");
const { DEFAULT_TIERS, validateTiers } = require("./rules");
const { VolumeError } = require("./query");

const KEY = "tiers";
const isMissingTable = (err) => err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146);

/** Current tier list (validated); the default list when nothing is saved yet. */
async function getTiers() {
  let rows;
  try {
    rows = await query("SELECT value, updated_at FROM volume_settings WHERE setting_key = ?", [KEY]);
  } catch (err) {
    if (isMissingTable(err)) return { tiers: [...DEFAULT_TIERS], isDefault: true, updatedAt: null };
    throw err;
  }
  if (!rows.length) return { tiers: [...DEFAULT_TIERS], isDefault: true, updatedAt: null };
  let list = [];
  try {
    list = JSON.parse(rows[0].value);
  } catch (_) {
    list = [];
  }
  const v = validateTiers(list);
  if (!v.ok) {
    console.error("[volume] stored tier list is invalid — using the default list.");
    return { tiers: [...DEFAULT_TIERS], isDefault: true, updatedAt: rows[0].updated_at };
  }
  return { tiers: v.tiers, isDefault: false, updatedAt: rows[0].updated_at };
}

/** Message of the first validation error (localized on the client by its text). */
function tierErrorMessage(e) {
  switch (e.code) {
    case "none": return "Add at least one tier.";
    case "too_many": return `At most ${e.max} tiers.`;
    case "overlap": return `Tiers ${e.text} and ${e.other} overlap.`;
    case "duplicate": return `Tier ${e.text} appears twice.`;
    case "min": return `Tier ${e.text}: the weight must be more than 0.`;
    case "order": return `Tier ${e.text}: the first number is bigger than the second.`;
    case "empty": return "A tier is empty.";
    default: return `"${e.text}" is not a tier. Use 1-2, 3 or 8+.`;
  }
}

/**
 * Validate + save. Returns { before, after } tier lists.
 * @throws VolumeError 400 with details.errors
 */
async function saveTiers(input, userId) {
  const v = validateTiers(input);
  if (!v.ok) throw new VolumeError(tierErrorMessage(v.errors[0]), "VOLUME_TIERS_INVALID", 400, { errors: v.errors });
  const before = (await getTiers()).tiers;
  await query(
    `INSERT INTO volume_settings (setting_key, value, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by)`,
    [KEY, JSON.stringify(v.tiers.map((t) => t.id)), userId || null]
  );
  return { before, after: v.tiers };
}

module.exports = { getTiers, saveTiers, tierErrorMessage };
