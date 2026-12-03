"use strict";

/**
 * Insentif — database side: references (loader_hub_kota + master_wilayah, read
 * fresh on every run so Master Data edits apply at once), settings (matrix,
 * area schemes, district coordinators, assistant coordinators) and the
 * "import from a previous INSENTIF workbook" proposal.
 */

const { pool, query } = require("../db");
const R = require("./rules");
const { readKpiWorkbook, parseInsentifWorkbook, hubKey } = require("./kpiFile");
const { calculate } = require("./calculate");

function isMissingTable(err) {
  return Boolean(err && (err.code === "ER_NO_SUCH_TABLE" || err.code === "ER_BAD_FIELD_ERROR" || /doesn't exist|Unknown column/i.test(err.dbMessage || err.message || "")));
}

async function loadHubs() {
  return query("SELECT id, hub, hub_key, analytic_code, hub_type, dest_code, city FROM loader_hub_kota ORDER BY hub");
}

async function loadWilayah() {
  return query(
    `SELECT w.id, w.name, w.dest_code, COALESCE(s.scheme, 'sla') AS scheme
       FROM master_wilayah w LEFT JOIN incentive_area_settings s ON s.wilayah_id = w.id
      ORDER BY w.name`
  );
}

async function loadMatrix() {
  const rows = await query("SELECT setting_value FROM incentive_settings WHERE setting_key = 'matrix'");
  if (!rows[0]) return R.normalizeMatrix(null);
  try {
    return R.normalizeMatrix(JSON.parse(rows[0].setting_value));
  } catch (_) {
    return R.normalizeMatrix(null);
  }
}

async function loadCoordinators() {
  const rows = await query("SELECT id, name, sort_order, tier1_min, tier1_amount, tier2_min, tier2_amount FROM incentive_coordinators ORDER BY sort_order, id");
  const links = await query("SELECT coordinator_id, hub_id FROM incentive_coordinator_hubs");
  return rows.map((c) => ({
    id: Number(c.id),
    name: c.name,
    sort_order: Number(c.sort_order),
    tier1_min: Number(c.tier1_min),
    tier1_amount: Number(c.tier1_amount),
    tier2_min: Number(c.tier2_min),
    tier2_amount: Number(c.tier2_amount),
    hub_ids: links.filter((l) => Number(l.coordinator_id) === Number(c.id)).map((l) => Number(l.hub_id)),
  }));
}

async function loadAsscordHubIds() {
  return (await query("SELECT hub_id FROM incentive_hub_settings WHERE has_asscord = 1")).map((r) => Number(r.hub_id));
}

/** Everything the settings dialog needs (LAST MILE gerai with their wilayah). */
async function settingsView() {
  const [hubs, wilayah, matrix, coordinators, asscord] = await Promise.all([loadHubs(), loadWilayah(), loadMatrix(), loadCoordinators(), loadAsscordHubIds()]);
  const wByDest = new Map(wilayah.filter((w) => w.dest_code).map((w) => [String(w.dest_code).toUpperCase(), w]));
  return {
    matrix,
    defaults: R.normalizeMatrix(null),
    areas: wilayah.map((w) => ({ wilayah_id: Number(w.id), name: w.name, dest_code: w.dest_code || null, scheme: w.scheme })),
    hubs: hubs
      .filter((h) => String(h.hub_type || "").toUpperCase() === "LAST MILE")
      .map((h) => {
        const w = h.dest_code ? wByDest.get(String(h.dest_code).toUpperCase()) : null;
        return { id: Number(h.id), hub: h.hub, analytic_code: h.analytic_code, dest_code: h.dest_code, wilayah_id: w ? Number(w.id) : null, wilayah: w ? w.name : null };
      }),
    coordinators,
    asscordHubIds: asscord,
  };
}

const rateOf = (v, label) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new R.IncentiveError(`Invalid percentage in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
  return Math.round(n * 1e4) / 1e4;
};
const moneyOf = (v, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1e10) throw new R.IncentiveError(`Invalid amount in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
  return n;
};

/**
 * Validates the settings payload against the DB. Returns the clean values.
 * { matrix, areas: [{wilayah_id, scheme}], coordinators: [{name, tier1_min, tier1_amount, tier2_min, tier2_amount, hub_ids}], asscordHubIds }
 */
async function validateSettings(body) {
  const b = body || {};
  const matrix = R.normalizeMatrix(b.matrix);
  const [hubs, wilayah] = await Promise.all([loadHubs(), loadWilayah()]);
  const hubIds = new Set(hubs.map((h) => Number(h.id)));
  const wilayahIds = new Set(wilayah.map((w) => Number(w.id)));

  const areas = (Array.isArray(b.areas) ? b.areas : []).map((a) => {
    const id = Number(a && a.wilayah_id);
    if (!wilayahIds.has(id)) throw new R.IncentiveError("Unknown wilayah in the incentive settings.", 400, "WILAYAH_UNKNOWN");
    return { wilayah_id: id, scheme: a.scheme === "kpi" ? "kpi" : "sla" };
  });

  const seenHub = new Map();
  const coordinators = (Array.isArray(b.coordinators) ? b.coordinators : []).slice(0, 100).map((c, i) => {
    const name = String((c && c.name) || "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 200) throw new R.IncentiveError("District coordinator name must be 2–200 characters.", 400, "COORDINATOR_NAME_INVALID");
    const ids = [...new Set((Array.isArray(c.hub_ids) ? c.hub_ids : []).map(Number))];
    for (const id of ids) {
      if (!hubIds.has(id)) throw new R.IncentiveError("Unknown gerai in the incentive settings.", 400, "HUB_UNKNOWN");
      if (seenHub.has(id)) throw new R.IncentiveError("A gerai can belong to only one district coordinator.", 400, "HUB_TWICE");
      seenHub.set(id, name);
    }
    const t1 = rateOf(c.tier1_min ?? 0.96, "district tier 1");
    const t2 = rateOf(c.tier2_min ?? 0.95, "district tier 2");
    if (t2 > t1) throw new R.IncentiveError("Tier limits must be ordered from best to worst (district).", 400, "MATRIX_ORDER");
    return {
      name,
      sort_order: i,
      tier1_min: t1,
      tier1_amount: moneyOf(c.tier1_amount ?? 150000, "district tier 1"),
      tier2_min: t2,
      tier2_amount: moneyOf(c.tier2_amount ?? 100000, "district tier 2"),
      hub_ids: ids,
    };
  });

  const asscordHubIds = [...new Set((Array.isArray(b.asscordHubIds) ? b.asscordHubIds : []).map(Number))];
  for (const id of asscordHubIds) if (!hubIds.has(id)) throw new R.IncentiveError("Unknown gerai in the incentive settings.", 400, "HUB_UNKNOWN");
  return { matrix, areas, coordinators, asscordHubIds };
}

/** Short summary for the audit before/after. */
async function auditSummary() {
  const v = await settingsView();
  const hubName = new Map(v.hubs.map((h) => [h.id, h.hub]));
  return {
    kpi_areas: v.areas.filter((a) => a.scheme === "kpi").map((a) => a.name),
    coordinators: v.coordinators.map((c) => ({ name: c.name, gerai: c.hub_ids.length, tier1: c.tier1_amount, tier2: c.tier2_amount })),
    asscord: v.asscordHubIds.map((id) => hubName.get(id) || id),
    matrix: v.matrix,
  };
}

async function saveSettings(body, userId) {
  const clean = await validateSettings(body);
  const before = await auditSummary();
  if (!pool) throw Object.assign(new Error("Database is not configured"), { status: 503 });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO incentive_settings (setting_key, setting_value, updated_by) VALUES ('matrix', ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [JSON.stringify(clean.matrix), userId]
    );
    for (const a of clean.areas) {
      await conn.query(
        "INSERT INTO incentive_area_settings (wilayah_id, scheme) VALUES (?, ?) ON DUPLICATE KEY UPDATE scheme = VALUES(scheme)",
        [a.wilayah_id, a.scheme]
      );
    }
    await conn.query("DELETE FROM incentive_coordinators");
    for (const c of clean.coordinators) {
      const [res] = await conn.query(
        "INSERT INTO incentive_coordinators (name, sort_order, tier1_min, tier1_amount, tier2_min, tier2_amount, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [c.name, c.sort_order, c.tier1_min, c.tier1_amount, c.tier2_min, c.tier2_amount, userId]
      );
      if (c.hub_ids.length) await conn.query("INSERT INTO incentive_coordinator_hubs (coordinator_id, hub_id) VALUES ?", [c.hub_ids.map((h) => [res.insertId, h])]);
    }
    await conn.query("DELETE FROM incentive_hub_settings");
    if (clean.asscordHubIds.length) await conn.query("INSERT INTO incentive_hub_settings (hub_id, has_asscord) VALUES ?", [clean.asscordHubIds.map((h) => [h, 1])]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return { before, after: await auditSummary() };
}

/**
 * Settings proposal from a previous INSENTIF workbook (nothing is saved):
 * gerai names are matched to loader_hub_kota (same key as the KPI file).
 */
async function importProposal(buffer) {
  const parsed = parseInsentifWorkbook(buffer);
  const [hubs, wilayah] = await Promise.all([loadHubs(), loadWilayah()]);
  const byKey = new Map(hubs.map((h) => [h.hub_key || hubKey(h.hub), h]));
  const unknown = new Set();
  const idOf = (name) => {
    const h = byKey.get(hubKey(name));
    if (!h) unknown.add(name);
    return h ? Number(h.id) : null;
  };
  const coordinators = parsed.coordinators.map((c) => {
    const positive = c.amounts.filter((a) => a > 0);
    const tier1 = positive.length ? Math.max(...positive) : 150000;
    const lower = positive.filter((a) => a < tier1);
    return {
      name: c.name,
      tier1_min: 0.96,
      tier1_amount: tier1,
      tier2_min: 0.95,
      tier2_amount: lower.length ? Math.max(...lower) : tier1,
      hub_ids: c.hubs.map(idOf).filter(Boolean),
    };
  });
  const asscordHubIds = parsed.asscordHubs.map(idOf).filter(Boolean);
  const destOfKpi = new Set(parsed.kpiHubs.map((n) => byKey.get(hubKey(n))).filter(Boolean).map((h) => String(h.dest_code || "").toUpperCase()));
  const areas = wilayah.map((w) => ({ wilayah_id: Number(w.id), scheme: w.dest_code && destOfKpi.has(String(w.dest_code).toUpperCase()) ? "kpi" : parsed.kpiHubs.length ? "sla" : w.scheme }));
  return { coordinators, asscordHubIds, areas, unknownGerai: [...unknown] };
}

/** KPI file → { kpi, result, matrix } with the current DB references + settings. */
async function run(buffer, { period = "" } = {}) {
  const kpi = readKpiWorkbook(buffer);
  const [hubs, wilayah, matrix, coordinators, asscordHubIds] = await Promise.all([loadHubs(), loadWilayah(), loadMatrix(), loadCoordinators(), loadAsscordHubIds()]);
  const result = calculate({ kpi, hubs, wilayah, coordinators, asscordHubIds, matrix, period });
  return { kpi, result, matrix };
}

module.exports = { isMissingTable, settingsView, validateSettings, saveSettings, importProposal, run, loadMatrix };
