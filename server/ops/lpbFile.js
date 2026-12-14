"use strict";

/**
 * Reader for the SiCepat LPB export (.csv, also .xlsx / .xls) — pure, unit-tested.
 *
 * A week of one perwakilan is ~45,000 rows x 67 columns (27 MB), so CSV is read
 * with a small parser that keeps only the columns the check needs; names,
 * phones and notes never leave this function.
 *
 * Export date (snapshot): for open parcels Tgl. Over SLA + Over SLA = the day
 * the export was made; the most frequent value wins.
 *
 * A file with only a resi column is accepted too (hasData = false): it can fill
 * a checking list but brings no SLA data.
 */

const XLSX = require("xlsx");
const { detectDateOrder, parseDate, parseInteger, resiKey, addDays } = require("./rules");

const MAX_ROWS = 300000;
const HEADER_SCAN = 20;

class OpsError extends Error {
  constructor(message, status = 400, code = "INVALID") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const COLUMNS = {
  resi: ["no resi", "resi", "no. resi", "nomor resi", "awb"],
  perwakilan: ["perwakilan"],
  tujuan_kota: ["tujuan kota"],
  tujuan_kecamatan: ["tujuan kecamatan"],
  gerai_terakhir: ["gerai terakhir"],
  last_status: ["last status"],
  final_status: ["final status public"],
  over_sla: ["over sla (external)"],
  due_date: ["tgl. over sla (external)", "tgl over sla (external)"],
};

/** Calls onRow(cells) per record; onRow returns false to stop. Quotes, "" and line breaks in quotes supported. */
function parseCsv(text, delimiter, onRow) {
  const n = text.length;
  let i = 0;
  let row = [];
  while (i < n) {
    let cell;
    if (text[i] === '"') {
      cell = "";
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) { cell += text.slice(i); i = n; break; }
        cell += text.slice(i, q);
        i = q + 1;
        if (text[i] !== '"') break;
        cell += '"';
        i++;
      }
      while (i < n && text[i] !== delimiter && text[i] !== "\n" && text[i] !== "\r") cell += text[i++];
    } else {
      let j = i;
      while (j < n && text[j] !== delimiter && text[j] !== "\n" && text[j] !== "\r") j++;
      cell = text.slice(i, j);
      i = j;
    }
    row.push(cell);
    if (i < n && text[i] === delimiter) {
      i++;
      if (i >= n) row.push("");
      continue;
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    if (onRow(row) === false) return;
    row = [];
  }
  if (row.length) onRow(row);
}

function delimiterOf(text) {
  const head = text.slice(0, 5000);
  return [",", ";", "\t"].map((d) => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
}

const headerKey = (v) => String(v === null || v === undefined ? "" : v).replace(/\s+/g, " ").trim().toLowerCase();

function columnsOf(cells) {
  const keys = cells.map(headerKey);
  const out = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    const at = keys.findIndex((k) => names.includes(k));
    if (at >= 0) out[field] = at;
  }
  return out.resi === undefined ? null : out;
}

const textOf = (v, max) => {
  const s = String(v === null || v === undefined ? "" : v).replace(/\s+/g, " ").trim();
  return !s || s.toUpperCase() === "NULL" ? null : s.slice(0, max);
};

function mostFrequent(counts) {
  let best = null;
  for (const [k, n] of counts) if (!best || n > best[1]) best = [k, n];
  return best ? best[0] : null;
}

/**
 * @returns {{ hasData, snapshotDate, total, invalid, duplicates,
 *             rows: [{ resi_key, resi, perwakilan, …, due_date, over_sla }] }}
 */
function readLpbFile(buffer, fileName = "lpb.csv") {
  let cols = null;
  let scanned = 0;
  const raw = [];
  let total = 0;
  const onRow = (cells) => {
    if (!cols) {
      cols = columnsOf(cells);
      return cols || ++scanned < HEADER_SCAN ? undefined : false;
    }
    const rec = {};
    let any = false;
    for (const f of Object.keys(cols)) {
      rec[f] = cells[cols[f]];
      if (rec[f] !== undefined && rec[f] !== null && rec[f] !== "") any = true;
    }
    if (!any) return undefined;
    if (++total > MAX_ROWS) throw new OpsError(`The file has more than ${MAX_ROWS} rows.`, 400, "TOO_MANY_ROWS");
    raw.push(rec);
    return undefined;
  };

  if (/\.csv$/i.test(fileName)) {
    const text = buffer.toString("utf8").replace(/^﻿/, "");
    parseCsv(text, delimiterOf(text), onRow);
  } else {
    let wb;
    try {
      wb = XLSX.read(buffer, { type: "buffer" });
    } catch (_) {
      throw new OpsError("The file could not be read as a spreadsheet.", 400, "FILE_UNREADABLE");
    }
    const ws = wb.Sheets[wb.SheetNames[0]];
    const grid = ws ? XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true }) : [];
    for (const r of grid) if (onRow(r) === false) break;
  }
  if (!cols) throw new OpsError('No "No Resi" column found in the file.', 400, "HEADER_NOT_FOUND");

  const hasData = cols.due_date !== undefined || cols.over_sla !== undefined;
  const order = detectDateOrder(raw.map((r) => r.due_date));
  if (!order) throw new OpsError("The file mixes day/month and month/day dates. Export it again without editing it.", 400, "DATE_ORDER_MIXED");

  const rows = new Map();
  const snapshots = new Map();
  let invalid = 0;
  let duplicates = 0;
  for (const r of raw) {
    const key = resiKey(r.resi);
    if (!key) { invalid++; continue; }
    if (rows.has(key)) duplicates++;
    const row = {
      resi_key: key,
      resi: String(r.resi).trim(),
      perwakilan: textOf(r.perwakilan, 20),
      tujuan_kota: textOf(r.tujuan_kota, 100),
      tujuan_kecamatan: textOf(r.tujuan_kecamatan, 100),
      gerai_terakhir: textOf(r.gerai_terakhir, 150),
      last_status: textOf(r.last_status, 40),
      final_status: textOf(r.final_status, 40),
      due_date: parseDate(r.due_date, order),
      over_sla: parseInteger(r.over_sla),
    };
    rows.set(key, row);
    if (!row.final_status && row.due_date && row.over_sla !== null) {
      const day = addDays(row.due_date, row.over_sla);
      snapshots.set(day, (snapshots.get(day) || 0) + 1);
    }
  }
  return { hasData, snapshotDate: mostFrequent(snapshots), total, invalid, duplicates, rows: [...rows.values()] };
}

module.exports = { OpsError, MAX_ROWS, parseCsv, readLpbFile };
