"use strict";

/**
 * Insentif — Excel input.
 *
 * readKpiWorkbook: the KPI Subcon SiCepat export (sheet "Query result"; any
 *   sheet whose header has GRANULAR_AREA / GRANULAR AREA + SLA_PERFORMANCE).
 *   Both shapes seen in practice are accepted:
 *     PERIODE | VENDOR | GRANULAR_AREA ("A1219003 - Ciamis Banjar LM") | VOLUME_* | rates | FILTER_NATIONAL
 *     PERIODE ("OKTOBER") | AREA | GRANULAR AREA ("Ciamis Banjar LM") | VOLUME_* | rates
 *   The raw sheet is kept cell by cell (value + number format) so the export
 *   can reproduce "Query result" unchanged; nothing is normalised or dropped.
 *
 * parseInsentifWorkbook: a previous INSENTIF workbook → settings proposal
 *   (DISTRIC COORD blocks, gerai with INSENTIF ASSCORD, gerai on BREAKDOWN sheets).
 */

const XLSX = require("xlsx");
const { IncentiveError } = require("./rules");

const MAX_ROWS = 20000;
const norm = (s) => String(s === null || s === undefined ? "" : s).toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Same key as loader_hub_kota.hub_key: lowercase letters/digits only. */
const hubKey = (s) => String(s === null || s === undefined ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");

const COLUMNS = {
  periode: ["PERIODE"],
  vendor: ["VENDOR"],
  area: ["AREA"],
  granular: ["GRANULARAREA"],
  slaMeet: ["VOLUMESLAMEET"],
  slaAll: ["VOLUMESLAALL"],
  sla: ["SLAPERFORMANCE"],
  codTf: ["VOLUMECODTF"],
  codAll: ["VOLUMECODALL"],
  cod: ["CODTRANSFERREDRATE"],
  fd: ["VOLUMEFD"],
  fdAll: ["VOLUMEFDALL"],
  fdRate: ["FAILEDDELIVERYRATE"],
  backlog: ["VOLUMEBACKLOG"],
  backlogAll: ["VOLUMEBACKLOGALL"],
  backlogRate: ["BACKLOGRATE"],
};

function readBook(buffer) {
  try {
    return XLSX.read(buffer, { type: "buffer", cellNF: true, cellFormula: true, cellDates: false });
  } catch (_) {
    throw new IncentiveError("The file could not be read as Excel.", 400, "FILE_UNREADABLE");
  }
}

/** "A1219003 - Ciamis Banjar LM" → { code: "A1219003", name: "Ciamis Banjar LM" }; plain names keep code null. */
function splitGranular(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw).trim();
  const m = s.match(/^([A-Za-z]\d{4,})\s*-\s*(.+)$/);
  return m ? { code: m[1].toUpperCase(), name: m[2].trim() } : { code: null, name: s };
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v.replace(",", "."))) ? Number(v.replace(",", ".")) : null);

/**
 * @returns {{ sheetName, headers: string[], cells: Array<Array<{v, z?, t?}|null>>, records: object[] }}
 *   cells: every data row of the sheet as read (for "Query result")
 *   records: one per data row with the parsed metrics
 */
function readKpiWorkbook(buffer) {
  const wb = readBook(buffer);
  for (const sheetName of [...wb.SheetNames].sort((a, b) => (norm(b) === "QUERYRESULT") - (norm(a) === "QUERYRESULT"))) {
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws["!ref"]) continue;
    const range = XLSX.utils.decode_range(ws["!ref"]);
    // Header row: the first of the first 10 rows that has GRANULAR AREA + SLA_PERFORMANCE.
    for (let hr = range.s.r; hr <= Math.min(range.e.r, range.s.r + 9); hr++) {
      const headers = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r: hr, c })];
        headers.push(cell ? String(cell.v === undefined ? "" : cell.v).trim() : "");
      }
      const keys = headers.map(norm);
      const col = {};
      for (const [k, names] of Object.entries(COLUMNS)) col[k] = keys.findIndex((h) => names.includes(h));
      if (col.granular < 0 || col.sla < 0) continue;

      // Trailing empty header columns are not part of the table.
      let lastCol = headers.length - 1;
      while (lastCol > 0 && !headers[lastCol]) lastCol--;
      const cells = [];
      const records = [];
      for (let r = hr + 1; r <= range.e.r; r++) {
        const row = [];
        let any = false;
        for (let c = 0; c <= lastCol; c++) {
          const cell = ws[XLSX.utils.encode_cell({ r, c: range.s.c + c })];
          if (cell && cell.v !== undefined && cell.v !== null && cell.v !== "") {
            any = true;
            row.push({ v: cell.v, z: cell.z && cell.z !== "General" ? cell.z : undefined, t: cell.t });
          } else row.push(null);
        }
        if (!any) continue;
        if (cells.length >= MAX_ROWS) throw new IncentiveError(`The KPI file has more than ${MAX_ROWS} rows.`, 400, "FILE_TOO_MANY_ROWS");
        cells.push(row);
        const val = (k) => (col[k] >= 0 && row[col[k]] ? row[col[k]].v : null);
        const granular = val("granular");
        if (granular === null || String(granular).trim() === "") continue;
        const g = splitGranular(granular);
        records.push({
          rowNumber: r + 1,
          periode: val("periode"),
          vendor: val("vendor"),
          area: val("area") === null ? null : String(val("area")).trim(),
          granular: String(granular).trim(),
          code: g.code,
          name: g.name,
          key: g.code || hubKey(g.name),
          volumes: {
            slaMeet: num(val("slaMeet")), slaAll: num(val("slaAll")),
            codTf: num(val("codTf")), codAll: num(val("codAll")),
            fd: num(val("fd")), fdAll: num(val("fdAll")),
            backlog: num(val("backlog")), backlogAll: num(val("backlogAll")),
          },
          metrics: { sla: num(val("sla")), cod: num(val("cod")), fd: num(val("fdRate")), backlog: num(val("backlogRate")) },
        });
      }
      return { sheetName, headers: headers.slice(0, lastCol + 1), cells, records };
    }
  }
  throw new IncentiveError("No KPI sheet found: the file needs a header row with GRANULAR_AREA and SLA_PERFORMANCE (sheet \"Query result\").", 400, "KPI_COLUMNS_MISSING");
}

const round4 = (v) => Math.round(v * 10000) / 10000;

/**
 * One entry per gerai. A gerai that appears once keeps its rates exactly as
 * written; several rows (e.g. daily periods) are combined by summing the
 * volumes and recomputing each rate (4 decimals, like the KPI export).
 */
function aggregateByGerai(records) {
  const groups = new Map();
  for (const rec of records) {
    if (!groups.has(rec.key)) groups.set(rec.key, []);
    groups.get(rec.key).push(rec);
  }
  const out = [];
  for (const rows of groups.values()) {
    const first = rows[0];
    if (rows.length === 1) {
      out.push({ ...first, rows: [first.rowNumber], metrics: { ...first.metrics } });
      continue;
    }
    const total = (k) => {
      const vals = rows.map((r) => r.volumes[k]).filter((v) => v !== null);
      return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    };
    const firstRate = (k) => (rows.find((r) => r.metrics[k] !== null) || { metrics: {} }).metrics[k] ?? null;
    const rate = (part, all, k) => {
      const p = total(part);
      const a = total(all);
      return a ? round4((p || 0) / a) : firstRate(k);
    };
    const volumes = {};
    for (const k of Object.keys(first.volumes)) volumes[k] = total(k);
    out.push({
      ...first,
      rows: rows.map((r) => r.rowNumber),
      volumes,
      metrics: {
        sla: rate("slaMeet", "slaAll", "sla"),
        cod: rate("codTf", "codAll", "cod"),
        fd: rate("fd", "fdAll", "fd"),
        backlog: rate("backlog", "backlogAll", "backlog"),
      },
    });
  }
  return out;
}

/**
 * Settings proposal from a previous INSENTIF workbook:
 *   coordinators: [{ name, hubs: [gerai names], amounts: [L values] }]
 *   asscordHubs:  gerai names with INSENTIF ASSCORD > 0
 *   kpiHubs:      gerai names listed on BREAKDOWN INSENTIF sheets (their wilayah use the KPI scheme)
 */
function parseInsentifWorkbook(buffer) {
  const wb = readBook(buffer);
  const sheetName = wb.SheetNames.find((n) => norm(n) === "INSENTIF");
  if (!sheetName) throw new IncentiveError("The workbook has no INSENTIF sheet.", 400, "INSENTIF_SHEET_MISSING");
  const ws = wb.Sheets[sheetName];
  const range = XLSX.utils.decode_range(ws["!ref"] || "A1:A1");
  const at = (r, c) => ws[XLSX.utils.encode_cell({ r, c })];
  const text = (cell) => (cell && cell.v !== undefined && cell.v !== null ? String(cell.v).trim() : "");

  let headerRow = -1;
  const col = {};
  for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 15) && headerRow < 0; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const h = norm(text(at(r, c)));
      if (h === "DISTRICCOORD" || h === "DISTRICTCOORD") col.district = c;
      if (h === "INSENTIFASSCORD") col.asscord = c;
      if (h === "INSENTIFCOORD") col.coord = c;
    }
    if (col.district !== undefined || col.asscord !== undefined) headerRow = r;
  }
  if (headerRow < 0) throw new IncentiveError("The INSENTIF sheet has no DISTRIC COORD / INSENTIF ASSCORD header.", 400, "INSENTIF_SHEET_MISSING");

  const coordinators = [];
  if (col.district !== undefined) {
    let current = null;
    for (let r = headerRow + 1; r <= range.e.r; r++) {
      const name = text(at(r, col.district));
      if (!name) continue;
      if (norm(name) === "GRANDTOTAL") break;
      const k = at(r, col.district + 1);
      const l = at(r, col.district + 2);
      // Coordinator rows hold the AVERAGE / SUM formulas; gerai rows hold values.
      if ((k && k.f) || (l && l.f)) {
        current = { name, hubs: [], amounts: [] };
        coordinators.push(current);
      } else if (current) {
        current.hubs.push(name);
        current.amounts.push(l && typeof l.v === "number" ? l.v : 0);
      }
    }
  }

  const asscordHubs = [];
  if (col.asscord !== undefined) {
    // Gerai names sit in the title column of the left block (first header cell).
    let nameCol = range.s.c;
    while (nameCol < col.asscord && !text(at(headerRow, nameCol))) nameCol++;
    for (let r = headerRow + 1; r <= range.e.r; r++) {
      const name = text(at(r, nameCol));
      if (!name || norm(name) === "GRANDTOTAL") continue;
      const f = at(r, col.asscord);
      if (f && !f.f && typeof f.v === "number" && f.v > 0) asscordHubs.push(name);
    }
  }

  const kpiHubs = [];
  for (const n of wb.SheetNames.filter((s) => norm(s).startsWith("BREAKDOWNINSENTIF"))) {
    const b = wb.Sheets[n];
    const br = XLSX.utils.decode_range(b["!ref"] || "A1:A1");
    let nameCol = -1;
    let start = -1;
    for (let r = br.s.r; r <= Math.min(br.e.r, br.s.r + 10) && start < 0; r++) {
      for (let c = br.s.c; c <= br.e.c; c++) {
        if (norm(text(b[XLSX.utils.encode_cell({ r, c })])) === "SLAPERFORMANCE") {
          nameCol = c - 1;
          start = r + 1;
          break;
        }
      }
    }
    if (start < 0) continue;
    for (let r = start; r <= br.e.r; r++) {
      const name = text(b[XLSX.utils.encode_cell({ r, c: nameCol })]);
      if (name && norm(name) !== "GRANDTOTAL") kpiHubs.push(name);
    }
  }
  return { coordinators, asscordHubs, kpiHubs };
}

module.exports = { readKpiWorkbook, aggregateByGerai, parseInsentifWorkbook, splitGranular, hubKey, norm };
