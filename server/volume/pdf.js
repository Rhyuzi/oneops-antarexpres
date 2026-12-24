"use strict";

/**
 * Minimal PDF writer for the volume report (no dependency): A4 landscape,
 * Helvetica (WinAnsi) text, JPEG chart images (DCTDecode — the browser's
 * JPEG bytes are embedded as they are), Flate-compressed page content.
 *
 * Layout: title + meta lines, a row of summary metrics, every chart scaled
 * proportionally to fit the page (a chart never splits across pages: it moves
 * to the next page instead), then the pivot table with its header repeated
 * on every page and long cells shortened with "…". Footer: "page n / N".
 * Pure: buildPdf(report) → Buffer (unit-tested in tests/test-volume.js).
 */

const zlib = require("zlib");

const PAGE_W = 842;
const PAGE_H = 595;
const MARGIN = 36;
const CONTENT_W = PAGE_W - 2 * MARGIN;

// Helvetica glyph widths (1/1000 em) for ASCII 32…126 (Adobe AFM).
const W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** Text → WinAnsi-safe text (characters outside it become close equivalents or "?"). */
function winAnsi(s) {
  return String(s === null || s === undefined ? "" : s)
    .replace(/[≤]/g, "<=")
    .replace(/[≥]/g, ">=")
    .replace(/[−]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e\u00a0-\u00ff\u2013\u2014\u2026\u2022]/g, "?");
}
const WIN = { "\u2013": 0x96, "\u2014": 0x97, "\u2026": 0x85, "\u2022": 0x95 };

function textWidth(s, size, bold = false) {
  let w = 0;
  for (const ch of winAnsi(s)) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? W[c - 32] : 556;
  }
  return (w * size * (bold ? 1.06 : 1)) / 1000;
}

/** Shorten to fit a width, with "…". */
function fit(s, width, size, bold) {
  let t = winAnsi(s);
  if (textWidth(t, size, bold) <= width) return t;
  while (t.length > 1 && textWidth(`${t}\u2026`, size, bold) > width) t = t.slice(0, -1);
  return `${t}\u2026`;
}

/** PDF string literal (WinAnsi bytes). */
function pdfString(s) {
  let out = "(";
  for (const ch of winAnsi(s)) {
    const c = WIN[ch] || ch.charCodeAt(0);
    if (ch === "(" || ch === ")" || ch === "\\") out += `\\${ch}`;
    else if (c < 32 || c > 126) out += `\\${c.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return `${out})`;
}

/** { width, height, components } of a JPEG, or null. */
function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), components: buf[i + 9] };
    }
    i += 2 + len;
  }
  return null;
}

/**
 * @param {{
 *   title: string, meta: string[], summary: Array<[string, string]>,
 *   charts: Array<{ title: string, jpeg: Buffer }>,
 *   table: { columns: Array<{ title: string, numeric: boolean }>, rows: Array<string[] | { cells, indent? } | { group, level?, cells? }>, totals?: string[] | null },
 *          a { group } row (group tree, server/volume/tree.js) is drawn bold and shaded by level,
 *          its label indented by level, with its subtotal cells; { cells, indent } = a row indented under its groups
 *   note?: string, footer: string
 * }} report
 * @returns {Buffer}
 */
/** Cells of a table row (plain array, { cells } or a { group } row). */
const cellsOf = (r) => (Array.isArray(r) ? r : r && r.cells ? r.cells : null);
/** Left indent (pt) of a row's first cell: 8 pt per tree level. */
const indentOf = (r) => (Array.isArray(r) || !r ? 0 : 8 * (Number(r.group !== undefined ? r.level : r.indent) || 0));

function buildPdf(report) {
  const pages = []; // { ops: string[], images: Set<number> }
  let page;
  let y;
  const newPage = () => {
    page = { ops: [], images: new Set() };
    pages.push(page);
    y = PAGE_H - MARGIN;
  };
  const text = (x, yy, s, size, bold = false, gray = 0) => {
    page.ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${gray} g ${x.toFixed(2)} ${yy.toFixed(2)} Td ${pdfString(s)} Tj ET`);
  };
  const rect = (x, yy, w, h, gray) => page.ops.push(`${gray} g ${x.toFixed(2)} ${yy.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);

  newPage();
  text(MARGIN, y - 16, fit(report.title, CONTENT_W, 16, true), 16, true);
  y -= 26;
  for (const line of report.meta || []) {
    text(MARGIN, y - 9, fit(line, CONTENT_W, 9), 9, false, 0.3);
    y -= 13;
  }
  // Summary metrics: label above a big value, in columns.
  const summary = report.summary || [];
  if (summary.length) {
    y -= 6;
    const perRow = Math.min(6, summary.length);
    const colW = CONTENT_W / perRow;
    for (let i = 0; i < summary.length; i += perRow) {
      summary.slice(i, i + perRow).forEach(([label, value], j) => {
        const x = MARGIN + j * colW;
        text(x, y - 8, fit(label, colW - 8, 8), 8, false, 0.35);
        text(x, y - 24, fit(value, colW - 8, 14, true), 14, true);
      });
      y -= 34;
    }
  }

  // Charts: proportional, never split.
  const images = [];
  for (const c of report.charts || []) {
    const info = jpegInfo(c.jpeg);
    if (!info) continue;
    const idx = images.push({ data: c.jpeg, info }) - 1;
    const maxH = 230;
    let w = CONTENT_W;
    let h = (w * info.height) / info.width;
    if (h > maxH) {
      h = maxH;
      w = (h * info.width) / info.height;
    }
    if (y - (h + 20) < MARGIN + 16) newPage();
    text(MARGIN, y - 11, fit(c.title, CONTENT_W, 11, true), 11, true);
    y -= 16;
    page.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${MARGIN.toFixed(2)} ${(y - h).toFixed(2)} cm /Im${idx} Do Q`);
    page.images.add(idx);
    y -= h + 12;
  }

  // Table.
  const { columns = [], rows = [], totals = null } = report.table || {};
  if (columns.length) {
    const size = 8;
    const rowH = 14;
    const natural = columns.map((c, i) => {
      let w = textWidth(c.title, size, true);
      for (const r of rows.slice(0, 300)) {
        const cells = cellsOf(r);
        if (cells) w = Math.max(w, textWidth(cells[i], size, !Array.isArray(r) && r.group !== undefined) + (i === 0 ? indentOf(r) : 0));
      }
      if (totals) w = Math.max(w, textWidth(totals[i], size, true));
      return Math.min(Math.max(w + 10, 36), 220);
    });
    const sum = natural.reduce((a, b) => a + b, 0);
    const widths = natural.map((w) => (sum > CONTENT_W ? (w * CONTENT_W) / sum : w));
    const header = () => {
      rect(MARGIN, y - rowH, widths.reduce((a, b) => a + b, 0), rowH, 0.92);
      let x = MARGIN;
      columns.forEach((c, i) => {
        const s = fit(c.title, widths[i] - 6, size, true);
        const tx = c.numeric ? x + widths[i] - 3 - textWidth(s, size, true) : x + 3;
        text(tx, y - rowH + 4, s, size, true);
        x += widths[i];
      });
      y -= rowH;
    };
    if (y - rowH * 3 < MARGIN + 16) newPage();
    else y -= 6;
    header();
    const drawRow = (cells, bold, shade, indent = 0, keepNext = 1) => {
      if (y - rowH * keepNext < MARGIN + 16) {
        newPage();
        header();
      }
      if (shade) rect(MARGIN, y - rowH, widths.reduce((a, b) => a + b, 0), rowH, shade === true ? 0.97 : shade);
      let x = MARGIN;
      columns.forEach((c, i) => {
        const pad = i === 0 ? indent : 0;
        const s = fit(cells[i], widths[i] - 6 - pad, size, bold);
        const tx = c.numeric ? x + widths[i] - 3 - textWidth(s, size, bold) : x + 3 + pad;
        text(tx, y - rowH + 4, s, size, bold);
        x += widths[i];
      });
      y -= rowH;
    };
    const GROUP_SHADE = [0.86, 0.9, 0.94];
    let stripe = 0;
    rows.forEach((r) => {
      if (!Array.isArray(r) && r.group !== undefined) {
        // A group row: kept with at least one row below it.
        const cells = r.cells || [String(r.group), ...columns.slice(1).map(() => "")];
        drawRow(cells, true, GROUP_SHADE[Math.min(r.level || 0, GROUP_SHADE.length - 1)], indentOf(r), 2);
        stripe = 0;
        return;
      }
      drawRow(cellsOf(r), false, stripe++ % 2 === 1, indentOf(r));
    });
    if (totals) drawRow(totals, true, true);
  }
  if (report.note) {
    if (y - 14 < MARGIN + 16) newPage();
    text(MARGIN, y - 12, fit(report.note, CONTENT_W, 8), 8, false, 0.35);
  }

  // Footer with page numbers.
  pages.forEach((p, i) => {
    const s = `${report.footer || ""} \u2022 ${i + 1} / ${pages.length}`;
    p.ops.push(`BT /F1 7 Tf 0.45 g ${(PAGE_W - MARGIN - textWidth(s, 7)).toFixed(2)} ${(MARGIN - 18).toFixed(2)} Td ${pdfString(s)} Tj ET`);
  });

  // Objects: 1 catalog, 2 pages, 3 F1, 4 F2, images, then (page, content) pairs.
  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(null); // pages, filled below
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const imageIds = images.map((im) => add({
    dict: `<< /Type /XObject /Subtype /Image /Width ${im.info.width} /Height ${im.info.height} /ColorSpace /${im.info.components === 1 ? "DeviceGray" : im.info.components === 4 ? "DeviceCMYK" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>`,
    data: im.data,
  }));
  const pageIds = [];
  for (const p of pages) {
    const content = zlib.deflateSync(Buffer.from(p.ops.join("\n"), "latin1"));
    const contentId = add({ dict: `<< /Length ${content.length} /Filter /FlateDecode >>`, data: content });
    const xobj = [...p.images].map((i) => `/Im${i} ${imageIds[i]} 0 R`).join(" ");
    pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobj ? ` /XObject << ${xobj} >>` : ""} >> /Contents ${contentId} 0 R >>`));
  }
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let offset = chunks[0].length;
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(offset);
    const parts = typeof o === "string"
      ? [Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, "latin1")]
      : [Buffer.from(`${i + 1} 0 obj\n${o.dict}\nstream\n`, "latin1"), o.data, Buffer.from("\nendstream\nendobj\n", "latin1")];
    for (const b of parts) {
      chunks.push(b);
      offset += b.length;
    }
  });
  const xref = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n", ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

module.exports = { buildPdf, jpegInfo, textWidth, fit, winAnsi, PAGE_W, PAGE_H };
