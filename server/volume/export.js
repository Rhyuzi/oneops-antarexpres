"use strict";

/**
 * Export of the AGGREGATED pivot — the chosen fields (group by), metrics,
 * months and the current tier list; never raw LPB rows.
 *
 *   .xlsx → sheet "Pivot" (table + Grand Total row), sheet "Breakdown Tier"
 *           (the stored months of the same wilayah + range, per tier), sheet
 *           "Diagram" with the collective charts the browser rendered from the
 *           same aggregates, sheet "Diagram per Wilayah" (one chart per wilayah,
 *           two per row) when sent, sheet "Info"; PNG images at their own aspect ratio
 *   .pdf  → report: meta, summary metrics, the collective charts (JPEG), the
 *           table (server/volume/pdf.js; at most VOLUME_PDF_MAX_ROWS table rows)
 *   .csv  → the table only (UTF-8 with BOM)
 * Column titles follow the UI language (lang "id" | "en"); tier columns use
 * the tier labels ("1-2 KG", "8+ KG"). Periode is followed by a "Nama Bulan"
 * column (the month only — "November"; the year is in Periode).
 * Two or more fields: the group tree of server/volume/tree.js — the same
 * layout as the page: field 1 a group row (once, with its subtotals), the next
 * fields nested and indented below it, the last field the rows.
 */

const { buildPdf } = require("./pdf");
const { isTree, pivotEntries, leafRows } = require("./tree");

const LABELS = {
  id: {
    period: "Periode", wilayah: "Wilayah", berat: "Berat (kg)", asal_kota: "Asal Kota", tujuan_kota: "Tujuan Kota",
    tujuan_kecamatan: "Tujuan Kecamatan", zona: "Zona Tujuan", layanan: "Layanan", gerai_manifest: "Gerai Manifest",
    gerai_terakhir: "Gerai Terakhir", status_sla: "Status SLA", final_status: "Final Status Public",
    last_status: "Last Status", cod: "COD", partner: "Partner", stage: "Stage",
    grand_total: "Jumlah Resi", t_invalid: "Berat tidak valid (<=0 / kosong)", t_unmatched: "Di luar tier",
    sum_berat: "Total Berat (kg)", avg_berat: "Rata-rata Berat (kg)", sum_berat_volume: "Total Berat Volume (kg)",
    sum_total_biaya: "Total Biaya",
    info: "Info", pivot: "Pivot", charts: "Diagram", generated: "Dibuat", by: "Oleh", months: "Periode", filters: "Filter",
    tiers: "Tier KG", none: "(tanpa)", empty: "(kosong)", totalRow: "Grand Total",
    note: "Data teragregasi AX Core — tanpa baris mentah / data pribadi.",
    title: "Analisis Volume & Tier", allWilayah: "Semua wilayah", page: "AX Core — Analisis Volume & Tier",
    truncated: "Tabel PDF dibatasi {max} baris dari {total}; unduh .xlsx / .csv untuk semua baris.",
    period_name: "Nama Bulan", breakdown: "Breakdown Tier", file: "File", noBreakdown: "Belum ada bulan tersimpan untuk pilihan ini.",
    chartsWilayah: "Diagram per Wilayah", groupOrder: "Kelompokkan per", continued: "(lanjutan)",
  },
  en: {
    period: "Period", wilayah: "Wilayah", berat: "Weight (kg)", asal_kota: "Origin city", tujuan_kota: "Destination city",
    tujuan_kecamatan: "Destination district", zona: "Destination zone", layanan: "Service", gerai_manifest: "Manifest outlet",
    gerai_terakhir: "Last outlet", status_sla: "SLA status", final_status: "Final public status",
    last_status: "Last status", cod: "COD", partner: "Partner", stage: "Stage",
    grand_total: "Resi count", t_invalid: "Invalid weight (<=0 / empty)", t_unmatched: "Outside the tiers",
    sum_berat: "Total weight (kg)", avg_berat: "Average weight (kg)", sum_berat_volume: "Total volume weight (kg)",
    sum_total_biaya: "Total charge",
    info: "Info", pivot: "Pivot", charts: "Charts", generated: "Generated", by: "By", months: "Months", filters: "Filters",
    tiers: "Weight tiers", none: "(none)", empty: "(empty)", totalRow: "Grand Total",
    note: "AX Core aggregated data — no raw rows / personal data.",
    title: "Volume & Tier Analyzer", allWilayah: "All wilayah", page: "AX Core — Volume & Tier Analyzer",
    truncated: "The PDF table is limited to {max} of {total} rows; download .xlsx / .csv for every row.",
    period_name: "Month", breakdown: "Tier breakdown", file: "File", noBreakdown: "No stored month for this selection yet.",
    chartsWilayah: "Charts by wilayah", groupOrder: "Grouped by", continued: "(continued)",
  },
};

const labelsOf = (lang) => LABELS[lang === "en" ? "en" : "id"];

const MONTHS = {
  id: ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};
/** "2026-11" → "November" (id / en; the year is in the Periode column); anything else → "". */
function monthName(period, lang) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(period || ""));
  return m ? MONTHS[lang === "en" ? "en" : "id"][Number(m[2]) - 1] : "";
}
const periodText = (p, lang) => (monthName(p, lang) ? `${p} (${monthName(p, lang)})` : String(p || ""));
const DECIMAL = new Set(["sum_berat", "avg_berat", "sum_berat_volume", "sum_total_biaya"]);

/**
 * Columns of an export: fields, then metrics (tier metrics titled by their label).
 * Tree (≥ 2 fields): one field column — the last field — titled with the whole
 * hierarchy ("Wilayah / Periode"); the parent fields are the group rows.
 */
function columnsOf(q, lang, tiers = []) {
  const L = labelsOf(lang);
  const tierLabel = new Map((tiers || []).map((t) => [`tier:${t.id}`, t.label]));
  const tree = isTree(q);
  const fieldKeys = tree ? [q.groupBy[q.groupBy.length - 1]] : q.groupBy;
  // "Nama Bulan" right after Periode (derived from the period, not a stored field).
  const fields = fieldKeys.flatMap((k) => (k === "period" ? ["period", "period_name"] : [k]));
  return [...fields, ...q.metrics].map((key, i) => ({
    key,
    title: tree && i === 0 ? q.groupBy.map((g) => L[g] || g).join(" / ") : tierLabel.get(key) || L[key] || key,
    metric: q.metrics.includes(key),
    kind: DECIMAL.has(key) ? "dec" : "int",
  }));
}

/** Text of a group row: the value of its field ("2026-11 (November)" for Periode). */
function groupText(L, lang, e) {
  const v = e.value === null || e.value === undefined ? "" : String(e.value);
  const text = e.dim === "period" && v ? periodText(v, lang) : fieldText(L, e.dim, v);
  return e.continued ? `${text} ${L.continued}` : text;
}

/** Text of a field cell (the derived month name included). */
const cellText = (L, lang, key, r) => (key === "period_name" ? monthName(r.period, lang) : fieldText(L, key, r[key]));

const fieldText = (L, key, v) => (v === "" || v === null || v === undefined ? (key === "berat" ? L.t_invalid : L.empty) : v);

function filterText(q, L) {
  const parts = Object.entries(q.filters || {}).map(([k, v]) => `${L[k] || k}: ${v.map((x) => (x === "" ? L.empty : x)).join(", ")}`);
  return parts.length ? parts.join(" · ") : L.none;
}

/** Pure: aggregated rows → CSV text (header + rows). */
function toCsv(q, rows, lang, tiers = []) {
  const L = labelsOf(lang);
  const cols = columnsOf(q, lang, tiers);
  const esc = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    // Guard spreadsheet formula injection in text cells.
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [cols.map((c) => esc(c.title)).join(",")];
  for (const e of pivotEntries(q, rows)) {
    if (e.type === "group") lines.push(cols.map((c, i) => esc(i === 0 ? groupText(L, lang, e) : c.metric && e.values ? e.values[c.key] : "")).join(","));
    else lines.push(cols.map((c) => esc(c.metric ? e.row[c.key] : cellText(L, lang, c.key, e.row))).join(","));
  }
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/** { width, height } of a PNG. */
function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const metaLines = (q, L, ctx, tiers, lang) => [
  [L.generated, ctx.generatedAt || new Date().toISOString()],
  [L.by, ctx.user || ""],
  [L.wilayah, ctx.wilayahName || L.allWilayah],
  [L.months, q.periodFrom === q.periodTo ? periodText(q.periodFrom, lang) : `${periodText(q.periodFrom, lang)} – ${periodText(q.periodTo, lang)}`],
  ...(q.groupBy.length ? [[L.groupOrder, q.groupBy.map((g, i) => `${i + 1}. ${L[g] || g}`).join(" → ")]] : []),
  [L.filters, filterText(q, L)],
  [L.tiers, (tiers || []).map((t) => t.label).join(", ")],
];

/** Group-row fills by level (top group darkest). */
const GROUP_FILL = ["FFDCE6F5", "FFE8EEF8", "FFF2F5FB"];

/**
 * .xlsx Buffer: Pivot + Breakdown Tier + Diagram (collective) + Diagram per
 * Wilayah (chart PNGs at their aspect ratio) + Info.
 * charts: [{ title, png: Buffer, section?: "collective" | "wilayah", group?: heading of its block }]
 */
async function buildXlsx(q, rows, totals, { lang, user, wilayahName, tiers = [], charts = [], generatedAt, breakdown = null } = {}) {
  const ExcelJS = require("exceljs");
  const L = labelsOf(lang);
  const wb = new ExcelJS.Workbook();
  wb.creator = "AX Core";
  const ws = wb.addWorksheet(L.pivot, { views: [{ state: "frozen", ySplit: 1 }] });
  const cols = columnsOf(q, lang, tiers);
  ws.columns = cols.map((c) => ({
    header: c.title,
    key: c.key,
    width: c.metric ? Math.max(12, Math.min(28, c.title.length + 2)) : 24,
    style: c.metric ? { numFmt: c.kind === "int" ? "#,##0" : "#,##0.00" } : {},
  }));
  ws.getRow(1).font = { bold: true };
  if (isTree(q)) ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };
  for (const e of pivotEntries(q, rows)) {
    if (e.type === "group") {
      // Group row: its value once (indented by level) + the subtotals of its block.
      const values = { [cols[0].key]: groupText(L, lang, e) };
      for (const c of cols) if (c.metric && e.values) values[c.key] = e.values[c.key];
      const gr = ws.addRow(values);
      gr.font = { bold: true };
      gr.outlineLevel = e.level;
      gr.getCell(1).alignment = { indent: e.level };
      const fill = { type: "pattern", pattern: "solid", fgColor: { argb: GROUP_FILL[Math.min(e.level, GROUP_FILL.length - 1)] } };
      for (let i = 1; i <= cols.length; i++) gr.getCell(i).fill = fill;
      continue;
    }
    const values = {};
    for (const c of cols) values[c.key] = c.metric ? e.row[c.key] : cellText(L, lang, c.key, e.row);
    const row = ws.addRow(values);
    if (e.level) {
      row.outlineLevel = e.level;
      row.getCell(1).alignment = { indent: e.level };
    }
  }
  if (q.groupBy.length && totals) {
    const values = {};
    cols.forEach((c, i) => (values[c.key] = c.metric ? totals[c.key] : i === 0 ? L.totalRow : ""));
    const tr = ws.addRow(values);
    tr.font = { bold: true };
  }

  if (breakdown) addBreakdownSheet(wb, breakdown, { L, lang, tiers, allWilayah: !q.wilayahId });

  const valid = (charts || []).map((c) => ({ ...c, size: pngSize(c.png) })).filter((c) => c.size);
  const collective = valid.filter((c) => c.section !== "wilayah");
  const perWilayah = valid.filter((c) => c.section === "wilayah");
  if (collective.length) addChartSheet(wb, L.charts, collective, { perRow: 1, maxW: 900 });
  if (perWilayah.length) addChartSheet(wb, L.chartsWilayah, perWilayah, { perRow: 2, maxW: 560 });

  const info = wb.addWorksheet(L.info);
  info.columns = [{ width: 18 }, { width: 80 }];
  for (const line of metaLines(q, L, { user, wilayahName, generatedAt }, tiers, lang)) info.addRow(line);
  info.addRow(["", L.note]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * A sheet of chart images: perRow per row (title above each), every image at
 * its own aspect ratio, at most maxW px wide; rows / columns sized so nothing
 * overlaps or is cut (row ≈ 20 px, column = COL_PX).
 */
const COL_PX = 64;
function addChartSheet(wb, name, charts, { perRow, maxW }) {
  const cs = wb.addWorksheet(name);
  cs.getColumn(1).width = 2;
  const span = Math.ceil((maxW + 24) / COL_PX); // columns one chart (+ gap) takes
  for (let c = 2; c <= 1 + span * perRow; c++) cs.getColumn(c).width = COL_PX / 7; // ≈ COL_PX px
  let row = 1;
  let group = null;
  for (let i = 0; i < charts.length; i += perRow) {
    // A section heading when the chart group changes (Kolektif, Perbandingan wilayah, Combo, Top-N …).
    const g = charts[i].group || "";
    if (perRow === 1 && g && g !== group) {
      cs.getCell(row, 2).value = g;
      cs.getCell(row, 2).font = { bold: true, size: 14, color: { argb: "FF1B64BE" } };
      row += 2;
    }
    group = g;
    const line = charts.slice(i, i + perRow).map((c) => {
      const w = Math.min(maxW, c.size.width);
      return { ...c, w, h: Math.round((w * c.size.height) / c.size.width) };
    });
    line.forEach((c, j) => {
      const col = 1 + j * span; // 0-based column of the image
      cs.getCell(row, col + 1).value = c.title;
      cs.getCell(row, col + 1).font = { bold: true, size: 12 };
      const id = wb.addImage({ buffer: c.png, extension: "png" });
      cs.addImage(id, { tl: { col, row: row + 0.2 }, ext: { width: c.w, height: c.h }, editAs: "oneCell" });
    });
    row += 1 + Math.ceil(Math.max(...line.map((c) => c.h)) / 20) + 2; // default row ≈ 20 px
  }
  return cs;
}

/**
 * Sheet "Breakdown Tier": one row per stored month (Periode, Nama Bulan,
 * [Wilayah], File, every tier bucket, Jumlah Resi) + a total row — the same
 * numbers as the page's "Breakdown tier bulanan" table.
 */
function addBreakdownSheet(wb, snapshots, { L, lang, tiers, allWilayah }) {
  const tierLabel = new Map((tiers || []).map((t) => [`tier:${t.id}`, t.label]));
  const buckets = [...(tiers || []).map((t) => `tier:${t.id}`), "t_invalid", "t_unmatched"];
  const ws = wb.addWorksheet(L.breakdown, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [
    { header: L.period, key: "period", width: 10 },
    { header: L.period_name, key: "period_name", width: 18 },
    ...(allWilayah ? [{ header: L.wilayah, key: "wilayah", width: 20 }] : []),
    { header: L.file, key: "file", width: 32 },
    ...buckets.map((k) => ({ header: tierLabel.get(k) || L[k] || k, key: k, width: 14, style: { numFmt: "#,##0" } })),
    { header: L.grand_total, key: "grand_total", width: 14, style: { numFmt: "#,##0" } },
  ];
  ws.getRow(1).font = { bold: true };
  const sum = Object.fromEntries([...buckets, "grand_total"].map((k) => [k, 0]));
  for (const s of snapshots || []) {
    const values = { period: s.period, period_name: monthName(s.period, lang), wilayah: s.wilayah, file: s.fileName || "", grand_total: s.total };
    for (const k of buckets) values[k] = (s.tiers && s.tiers[k]) || 0;
    for (const k of buckets) sum[k] += values[k];
    sum.grand_total += Number(s.total) || 0;
    ws.addRow(values);
  }
  if (!(snapshots || []).length) ws.addRow({ period: L.noBreakdown });
  else {
    const tr = ws.addRow({ period: L.totalRow, ...sum });
    tr.font = { bold: true };
  }
}

function formatNum(v, kind, lang) {
  if (v === null || v === undefined || v === "") return "—";
  const n = Number(v);
  const s = n.toLocaleString(lang === "en" ? "en-US" : "id-ID", { maximumFractionDigits: kind === "int" ? 0 : 2 });
  return kind === "pct" ? `${s}%` : s;
}

/**
 * .pdf Buffer: meta, summary (totals of the chosen metrics), charts (JPEG),
 * table (rows capped at maxRows with a note).
 */
function buildPdfReport(q, rows, totals, { lang, user, wilayahName, tiers = [], charts = [], maxRows = 1000, generatedAt } = {}) {
  const L = labelsOf(lang);
  const cols = columnsOf(q, lang, tiers);
  const metricCols = cols.filter((c) => c.metric);
  const shown = rows.slice(0, maxRows);
  return buildPdf({
    title: `${L.title}${wilayahName ? ` — ${wilayahName}` : ""}`,
    meta: metaLines(q, L, { user, wilayahName, generatedAt }, tiers, lang).map(([k, v]) => `${k}: ${v}`),
    summary: metricCols.slice(0, 12).map((c) => [c.title, formatNum(totals ? totals[c.key] : null, c.kind, lang)]),
    // The collective charts only (the per-wilayah charts are in the .xlsx).
    charts: (charts || []).filter((c) => c.jpeg && c.section !== "wilayah").map((c) => ({ title: c.title, jpeg: c.jpeg })),
    table: {
      columns: cols.map((c) => ({ title: c.title, numeric: c.metric })),
      rows: pivotEntries(q, shown).map((e) =>
        e.type === "group"
          ? { group: groupText(L, lang, e), level: e.level, cells: cols.map((c, i) => (i === 0 ? groupText(L, lang, e) : c.metric && e.values ? formatNum(e.values[c.key], c.kind, lang) : "")) }
          : { cells: cols.map((c) => (c.metric ? formatNum(e.row[c.key], c.kind, lang) : String(cellText(L, lang, c.key, e.row)))), indent: e.level }
      ),
      totals: q.groupBy.length && totals ? cols.map((c, i) => (c.metric ? formatNum(totals[c.key], c.kind, lang) : i === 0 ? L.totalRow : "")) : null,
    },
    note: rows.length > maxRows ? L.truncated.replace("{max}", maxRows).replace("{total}", rows.length) : L.note,
    footer: L.page,
  });
}

module.exports = { LABELS, MONTHS, monthName, columnsOf, groupText, toCsv, buildXlsx, buildPdfReport, pngSize, leafRows };
