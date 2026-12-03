"use strict";

/**
 * Insentif — combines the KPI file with the database references. Pure (the
 * caller loads hubs / wilayah / settings), so it is unit-testable.
 *
 * Gerai → wilayah (no duplicated reference data):
 *   KPI GRANULAR_AREA code (A1219003) = loader_hub_kota.analytic_code, else the
 *   gerai name = loader_hub_kota.hub (same key) → hub.dest_code (TSI) =
 *   master_wilayah.dest_code → AREA = wilayah name in capitals (TASIKMALAYA).
 * Only LAST MILE gerai with an SLA value are paid; every other row stays in
 * "Query result" and is listed in `skipped` with the reason.
 */

const R = require("./rules");
const { aggregateByGerai, hubKey, norm } = require("./kpiFile");

/**
 * @param {object} input
 * @param {ReturnType<import('./kpiFile').readKpiWorkbook>} input.kpi
 * @param {Array<{id, hub, hub_key?, analytic_code, hub_type, dest_code}>} input.hubs
 * @param {Array<{id, name, dest_code, scheme}>} input.wilayah
 * @param {Array<{id, name, sort_order, tier1_min, tier1_amount, tier2_min, tier2_amount, hub_ids: number[]}>} input.coordinators
 * @param {Set<number>|number[]} input.asscordHubIds
 * @param {object} input.matrix   normalised matrix (rules.normalizeMatrix)
 * @param {string} [input.period] sheet title period ("OKTOBER 2026"); derived from PERIODE when empty
 */
function calculate({ kpi, hubs, wilayah, coordinators = [], asscordHubIds = [], matrix = R.DEFAULT_MATRIX, period = "" }) {
  const byCode = new Map();
  const byKey = new Map();
  for (const h of hubs) {
    if (h.analytic_code) byCode.set(String(h.analytic_code).toUpperCase(), h);
    byKey.set(h.hub_key || hubKey(h.hub), h);
  }
  const wilayahByDest = new Map(wilayah.filter((w) => w.dest_code).map((w) => [String(w.dest_code).toUpperCase(), w]));
  const asscord = new Set([...asscordHubIds].map(Number));

  const skipped = [];
  const warnings = [];
  const areaMap = new Map();
  const geraiByHub = new Map();

  for (const g of aggregateByGerai(kpi.records)) {
    const hub = (g.code && byCode.get(g.code)) || byKey.get(hubKey(g.name));
    const base = { granular: g.granular, rows: g.rows };
    if (!hub) { skipped.push({ ...base, reason: "unknown_gerai" }); continue; }
    if (String(hub.hub_type || "").toUpperCase() !== "LAST MILE") { skipped.push({ ...base, reason: "not_last_mile", hubType: hub.hub_type || null }); continue; }
    const w = hub.dest_code ? wilayahByDest.get(String(hub.dest_code).toUpperCase()) : null;
    if (!w) { skipped.push({ ...base, reason: "no_wilayah", destCode: hub.dest_code || null }); continue; }
    if (g.metrics.sla === null) { skipped.push({ ...base, reason: "no_sla" }); continue; }
    const area = String(w.name).toUpperCase();
    if (g.area && norm(g.area) !== norm(area)) warnings.push({ type: "area_mismatch", granular: g.granular, fileArea: g.area, dbArea: area });
    if (g.rows.length > 1) warnings.push({ type: "aggregated", granular: g.granular, rows: g.rows.length });

    const scheme = w.scheme === "kpi" ? "kpi" : "sla";
    const calc = R.geraiIncentive(g.metrics, { scheme, hasAsscord: asscord.has(Number(hub.id)) }, matrix);
    const gerai = {
      hubId: Number(hub.id),
      name: g.name, // as written in the KPI file (no renaming)
      code: g.code || hub.analytic_code || null,
      granular: g.granular,
      metrics: g.metrics,
      volumes: g.volumes,
      kpi: calc.kpi,
      coord: calc.coord,
      asscord: calc.asscord,
      cod: calc.cod,
    };
    geraiByHub.set(gerai.hubId, gerai);
    if (!areaMap.has(w.id)) areaMap.set(w.id, { wilayahId: Number(w.id), area, destCode: String(w.dest_code).toUpperCase(), scheme, gerai: [] });
    areaMap.get(w.id).gerai.push(gerai);
  }

  const bySla = (a, b) => (b.metrics.sla - a.metrics.sla) || a.name.localeCompare(b.name);
  const areas = [...areaMap.values()]
    .sort((a, b) => a.area.localeCompare(b.area))
    .map((a) => {
      a.gerai.sort(bySla);
      return {
        ...a,
        avgSla: R.average(a.gerai.map((g) => g.metrics.sla)),
        avgCod: R.average(a.gerai.map((g) => g.metrics.cod)),
        coord: R.sum(a.gerai.map((g) => g.coord)),
        asscord: R.sum(a.gerai.map((g) => g.asscord)),
        cod: R.sum(a.gerai.map((g) => g.cod)),
      };
    });
  const allGerai = areas.flatMap((a) => a.gerai);

  // BREAKDOWN INSENTIF <dest code>: one sheet per wilayah on the KPI scheme,
  // ordered like the original sheet: TOTAL INSENTIF desc, then SLA desc.
  const byTotal = (a, b) => (b.kpi.totalFee - a.kpi.totalFee) || bySla(a, b);
  const breakdowns = areas
    .filter((a) => a.scheme === "kpi")
    .map((a) => ({ area: a.area, destCode: a.destCode, sheetName: `BREAKDOWN INSENTIF ${a.destCode}`.slice(0, 31), gerai: [...a.gerai].sort(byTotal) }));

  // DISTRIC COORD: configured order; gerai of the coordinator found in this file, by SLA.
  const district = [];
  for (const c of [...coordinators].sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id))) {
    const list = (c.hub_ids || []).map((id) => geraiByHub.get(Number(id))).filter(Boolean).sort(bySla);
    const missing = (c.hub_ids || []).filter((id) => !geraiByHub.has(Number(id)));
    if (missing.length) warnings.push({ type: "coordinator_gerai_missing", coordinator: c.name, count: missing.length });
    if (!list.length) continue;
    const rows = list.map((g) => ({ hubId: g.hubId, name: g.name, sla: g.metrics.sla, amount: R.districtAmount(g.metrics.sla, c, matrix) }));
    district.push({ id: c.id, name: c.name, avgSla: R.average(rows.map((r) => r.sla)), total: R.sum(rows.map((r) => r.amount)), gerai: rows });
  }

  const totals = {
    gerai: allGerai.length,
    coord: R.sum(areas.map((a) => a.coord)),
    asscord: R.sum(areas.map((a) => a.asscord)),
    cod: R.sum(areas.map((a) => a.cod)),
    district: R.sum(district.map((d) => d.total)),
    avgSla: R.average(areas.map((a) => a.avgSla)),
    avgCod: R.average(allGerai.map((g) => g.metrics.cod)),
    districtAvgSla: R.average(district.map((d) => d.avgSla)),
  };
  totals.all = totals.coord + totals.asscord + totals.cod + totals.district;

  return {
    period: String(period || "").trim() || R.periodLabel(kpi.records.map((r) => r.periode)),
    sheetName: kpi.sheetName,
    rawRows: kpi.cells.length,
    areas,
    breakdowns,
    district,
    totals,
    skipped,
    warnings,
  };
}

module.exports = { calculate };
