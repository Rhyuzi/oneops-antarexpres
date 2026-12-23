"use strict";

/**
 * Insentif — .xlsx output (ExcelJS), same structure as the INSENTIF workbook
 * the team already uses:
 *   Query result            the uploaded KPI sheet, cell by cell (values + number formats)
 *   INSENTIF                per AREA: gerai SLA / COD rate, INSENTIF COORD / ASSCORD / COD
 *                           (+ area SUM formulas, Grand Total); DISTRIC COORD block in J:L
 *   BREAKDOWN INSENTIF <DC> one per wilayah on the KPI scheme (e.g. TSI): tier, bobot, fee per component
 *   MATRICS                 the KPI matrix + rules that produced the numbers
 * Titillium Web 9, thin borders, theme fills, Rupiah / percent formats and
 * formulas (with cached results) as in the original.
 */

const ExcelJS = require("exceljs");
const R = require("./rules");

const FONT = { name: "Titillium Web", size: 9 };
const RP = '_-[$Rp-421]* #,##0_-;\\-[$Rp-421]* #,##0_-;_-[$Rp-421]* "-"_-;_-@_-';
const PCT = "#,##0.00%";
const BOBOT = "0.00%";
const TINT = 0.7999816888943144;
const theme = (n) => ({ type: "pattern", pattern: "solid", fgColor: { theme: n, tint: TINT } });
const solid = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
const FILL = { header: theme(4), sub: theme(5), grey: theme(6), green: theme(9), yellow: solid("FFFFFF00"), red: solid("FFC00000") };
const thin = { style: "thin" };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

function put(ws, addr, value, { bold = false, fill = null, fmt = null, align = null, border = true } = {}) {
  const c = ws.getCell(addr);
  c.value = value;
  c.font = { ...FONT, bold };
  if (fill) c.fill = fill;
  if (fmt) c.numFmt = fmt;
  if (align) c.alignment = { horizontal: align, vertical: "middle" };
  if (border) c.border = BORDER;
  return c;
}
const f = (formula, result) => ({ formula, result: result === null || result === undefined ? undefined : result });
const widths = (ws, list) => list.forEach((w, i) => { if (w) ws.getColumn(i + 1).width = w; });

/** Query result: the uploaded sheet unchanged. */
function addQueryResult(wb, kpi) {
  const ws = wb.addWorksheet("Query result", { views: [{ state: "frozen", xSplit: 0, ySplit: 1, topLeftCell: "A2", activeCell: "A2" }] });
  kpi.headers.forEach((h, i) => put(ws, ws.getRow(1).getCell(i + 1).address, h, { bold: true, fill: FILL.sub }));
  kpi.cells.forEach((row, r) => {
    row.forEach((cell, c) => {
      const addr = ws.getRow(r + 2).getCell(c + 1).address;
      put(ws, addr, cell ? cell.v : null, { fmt: cell && cell.z ? cell.z : null });
    });
  });
  kpi.headers.forEach((h, i) => {
    const longest = Math.max(String(h).length, ...kpi.cells.slice(0, 300).map((r) => (r[i] ? String(r[i].v).length : 0)));
    ws.getColumn(i + 1).width = Math.min(45, Math.max(12, longest + 4));
  });
  return ws;
}

function addInsentif(wb, res) {
  const ws = wb.addWorksheet("INSENTIF", { views: [{ showGridLines: false }] });
  widths(ws, [4, 26, 17, 16, 14, 16, 12, 4, 7, 31, 17, 12]);
  const H = { bold: true, fill: FILL.header, align: "center" };
  put(ws, "B3", `INSENTIF ${res.period}`.trim(), { bold: true, fill: FILL.header });
  put(ws, "C3", "SLA_PERFORMANCE", H);
  put(ws, "D3", "COD_TRANSFERRED", H);
  put(ws, "E3", "INSENTIF COORD", H);
  put(ws, "F3", "INSENTIF ASSCORD", H);
  put(ws, "G3", "INSENTIF COD", H);

  let r = 4;
  const areaRows = [];
  for (const a of res.areas) {
    const first = r + 1;
    const last = r + a.gerai.length;
    const A = { bold: true, fill: FILL.yellow, align: "center" };
    put(ws, `B${r}`, a.area, { bold: true, fill: FILL.yellow, align: "left" });
    put(ws, `C${r}`, a.avgSla, { ...A, fmt: PCT });
    put(ws, `D${r}`, a.avgCod, { ...A, fmt: a.avgCod !== null && a.avgCod < 1 && a.avgCod > 0.999 ? "#,##0.000%" : PCT });
    put(ws, `E${r}`, f(`SUM(E${first}:E${last})`, a.coord), { ...A, fmt: RP });
    put(ws, `F${r}`, f(`SUM(F${first}:F${last})`, a.asscord), { ...A, fmt: RP });
    put(ws, `G${r}`, f(`SUM(G${first}:G${last})`, a.cod), { ...A, fmt: RP });
    areaRows.push(r);
    r++;
    for (const g of a.gerai) {
      put(ws, `B${r}`, g.name, { align: "left" });
      put(ws, `C${r}`, g.metrics.sla, { fmt: PCT, align: "center" });
      put(ws, `D${r}`, g.metrics.cod, { fmt: PCT, align: "center" });
      put(ws, `E${r}`, g.coord, { fmt: RP, align: "center" });
      put(ws, `F${r}`, g.asscord, { fmt: RP, align: "center" });
      put(ws, `G${r}`, g.cod, { fmt: RP, align: "center" });
      r++;
    }
  }
  const T = { bold: true, fill: FILL.header, align: "center" };
  const list = (col) => areaRows.map((x) => `${col}${x}`).reverse();
  put(ws, `B${r}`, "Grand Total", { bold: true, fill: FILL.header, align: "left" });
  put(ws, `C${r}`, areaRows.length ? f(`AVERAGE(${list("C").join(",")})`, res.totals.avgSla) : null, { ...T, fmt: PCT });
  put(ws, `D${r}`, res.totals.avgCod, { ...T, fmt: PCT });
  for (const [col, key] of [["E", "coord"], ["F", "asscord"], ["G", "cod"]]) {
    put(ws, `${col}${r}`, areaRows.length ? f(list(col).join("+"), res.totals[key]) : 0, { ...T, fmt: RP });
  }

  // DISTRIC COORD (J:L)
  put(ws, "J3", "DISTRIC COORD", H);
  put(ws, "K3", "SLA_PERFORMANCE", H);
  put(ws, "L3", "INSENTIF", H);
  let d = 4;
  const coordRows = [];
  for (const c of res.district) {
    const first = d + 1;
    const last = d + c.gerai.length;
    put(ws, `J${d}`, c.name, { bold: true, fill: FILL.yellow, align: "left" });
    put(ws, `K${d}`, f(`AVERAGE(K${first}:K${last})`, c.avgSla), { bold: true, fill: FILL.yellow, align: "center", fmt: PCT });
    put(ws, `L${d}`, f(`SUM(L${first}:L${last})`, c.total), { bold: true, fill: FILL.yellow, align: "center", fmt: RP });
    coordRows.push(d);
    d++;
    for (const g of c.gerai) {
      put(ws, `J${d}`, g.name, { align: "left" });
      put(ws, `K${d}`, g.sla, { fmt: PCT, align: "center" });
      put(ws, `L${d}`, g.amount, { bold: true, fmt: RP });
      d++;
    }
  }
  const clist = coordRows.map((x) => `K${x}`).reverse();
  put(ws, `J${d}`, "Grand Total", { bold: true, fill: FILL.header, align: "left" });
  put(ws, `K${d}`, coordRows.length ? f(`AVERAGE(${clist.join(",")})`, res.totals.districtAvgSla) : null, { ...T, fmt: PCT });
  put(ws, `L${d}`, coordRows.length ? f(`SUM(${coordRows.map((x) => `L${x}`).reverse().join("+")})`, res.totals.district) : 0, { ...T, fmt: RP });
  return ws;
}

function addBreakdown(wb, res, b) {
  const ws = wb.addWorksheet(b.sheetName, { views: [{ showGridLines: false }] });
  widths(ws, [9, 25, 17, 4, 10, 11, 22, 4, 10, 11, 20, 4, 10, 11, 13, 4, 10, 11, 16, 13]);
  put(ws, "B3", ` ${res.period}`, { bold: true, fill: FILL.header });
  const groups = [["C", "D", "E", "F", "sla"], ["G", "H", "I", "J", "cod"], ["K", "L", "M", "N", "fd"], ["O", "P", "Q", "R", "backlog"]];
  for (const [v, t, w, fee, k] of groups) {
    put(ws, `${v}3`, R.COMPONENT_LABEL[k], { bold: true, fill: FILL.green, align: "center" });
    put(ws, `${t}3`, "TIER", { bold: true, fill: FILL.sub, align: "center" });
    put(ws, `${w}3`, "BOBOT NILAI", { bold: true, fill: FILL.sub, align: "center" });
    put(ws, `${fee}3`, "FEE", { bold: true, fill: FILL.sub, align: "center" });
  }
  put(ws, "S3", "TOTAL BOBOT NILAI ", { bold: true, fill: FILL.red, align: "center" });
  put(ws, "T3", "TOTAL INSENTIF", { bold: true, fill: FILL.red, align: "center" });
  b.gerai.forEach((g, i) => {
    const r = 4 + i;
    put(ws, `B${r}`, g.name, { bold: true });
    for (const [v, t, w, fee, k] of groups) {
      put(ws, `${v}${r}`, g.kpi[k].value, { bold: true, fmt: PCT, align: "center" });
      put(ws, `${t}${r}`, g.kpi[k].tier, { bold: true, fill: FILL.sub, align: "center" });
      put(ws, `${w}${r}`, g.kpi[k].weight, { bold: true, fill: FILL.sub, align: "center", fmt: BOBOT });
      put(ws, `${fee}${r}`, g.kpi[k].fee, { bold: true, align: "center", fmt: RP });
    }
    put(ws, `S${r}`, f(`Q${r}+M${r}+I${r}+E${r}`, g.kpi.totalWeight), { bold: true, fill: FILL.grey, align: "center", fmt: BOBOT });
    put(ws, `T${r}`, f(`R${r}+N${r}+J${r}+F${r}`, g.kpi.totalFee), { bold: true, align: "center", fmt: RP });
  });
  return ws;
}

/** Condition cell as in the template: COD tier 1 (= 100%) is the number 1 formatted as percent. */
function condCell(comp, i, texts) {
  if (i === 0 && comp.direction === "higher" && comp.tiers[0].limit >= 1) return { value: 1, fmt: PCT };
  return { value: texts[i], fmt: null };
}

function addMatrics(wb, res, matrix) {
  const ws = wb.addWorksheet("MATRICS", { views: [{ showGridLines: false }] });
  widths(ws, [9, 25, 20, 20, 20, 14, 14, 17, 17, 17, 20, 20, 20]);
  // Top table: one column per tier (incl. the no-fee tier), grouped per component.
  let col = 3;
  for (const k of R.COMPONENTS) {
    const comp = matrix.components[k];
    const texts = R.conditionTexts(comp);
    const start = col;
    comp.tiers.forEach((tier, i) => {
      const letter = ws.getColumn(col).letter;
      const cond = condCell(comp, i, texts);
      put(ws, `${letter}4`, `TIER ${i + 1}`, { bold: true, fill: FILL.red, align: "center" });
      put(ws, `${letter}5`, cond.value, { bold: true, fill: FILL.grey, align: "center", fmt: cond.fmt });
      put(ws, `${letter}6`, tier.fee, { bold: true, align: "center", fmt: RP });
      col++;
    });
    const a = ws.getColumn(start).letter;
    const z = ws.getColumn(col - 1).letter;
    put(ws, `${a}3`, R.COMPONENT_LABEL[k], { bold: true, fill: FILL.red, align: "center" });
    if (z !== a) ws.mergeCells(`${a}3:${z}3`);
  }

  // Detail table (TIER / FEE pairs per component).
  put(ws, "C10", "TIER 1", { bold: true, fill: FILL.header, align: "center" });
  put(ws, "D10", "FEE", { bold: true, fill: FILL.header, align: "center" });
  put(ws, "E10", "TIER 2", { bold: true, fill: FILL.header, align: "center" });
  put(ws, "F10", "FEE", { bold: true, fill: FILL.header, align: "center" });
  put(ws, "G10", "TIER 3", { bold: true, fill: FILL.header, align: "center" });
  put(ws, "H10", "FEE", { bold: true, fill: FILL.header, align: "center" });
  R.COMPONENTS.forEach((k, i) => {
    const r = 11 + i;
    const comp = matrix.components[k];
    const texts = R.conditionTexts(comp);
    put(ws, `B${r}`, R.COMPONENT_LABEL[k], { bold: true, fill: FILL.header, align: "center" });
    ["C", "E", "G"].forEach((c, j) => {
      const cond = j < comp.tiers.length ? condCell(comp, j, texts) : { value: "-", fmt: null };
      put(ws, `${c}${r}`, cond.value, { bold: true, align: "center", fmt: cond.fmt });
    });
    ["D", "F", "H"].forEach((c, j) => put(ws, `${c}${r}`, j < comp.tiers.length ? comp.tiers[j].fee : 0, { bold: true, align: "center", fmt: RP }));
  });

  // The other rules used by the INSENTIF sheet.
  const tiersText = (list) => list.map((t) => `≥ ${R.pct(t.min)} = Rp ${t.amount.toLocaleString("id-ID")}`).join(" · ");
  put(ws, "B16", "INSENTIF COORD (SLA)", { bold: true, fill: FILL.header });
  put(ws, "C16", `${tiersText(matrix.slaScheme)} · lainnya = Rp 0`, { bold: true, border: false });
  put(ws, "B17", "INSENTIF COD", { bold: true, fill: FILL.header });
  put(ws, "C17", `COD_TRANSFERRED_RATE ≥ ${R.pct(matrix.cod.minRate)} dan SLA ≥ ${R.pct(matrix.gateMinSla)} = Rp ${matrix.cod.amount.toLocaleString("id-ID")}`, { bold: true, border: false });
  put(ws, "B18", "DISTRIC COORD", { bold: true, fill: FILL.header });
  put(ws, "C18", `${tiersText(matrix.district)} (default; per koordinator dapat berbeda)`, { bold: true, border: false });

  const kpiAreas = res.areas.filter((a) => a.scheme === "kpi").map((a) => a.area);
  put(ws, "B21", `MATRIKS KPI ${kpiAreas.join(", ")}`.trim(), { bold: true, border: false });
  (matrix.notes || []).forEach((n, i) => put(ws, `B${22 + i}`, n, { bold: true, border: false }));
  return ws;
}

/** Builds the INSENTIF workbook → Buffer. */
async function buildWorkbook({ kpi, result, matrix }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "AX Core — Insentif";
  wb.created = new Date();
  addQueryResult(wb, kpi);
  addInsentif(wb, result);
  for (const b of result.breakdowns) addBreakdown(wb, result, b);
  addMatrics(wb, result, matrix);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** "INSENTIF OKTOBER 2026.xlsx" (safe characters only). */
function fileName(period) {
  const p = String(period || "").replace(/[^\w\s-]+/g, "").replace(/\s+/g, " ").trim();
  return `INSENTIF${p ? ` ${p}` : ""}.xlsx`;
}

module.exports = { buildWorkbook, fileName, RP, PCT };
