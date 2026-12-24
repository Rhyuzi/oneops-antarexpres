"use strict";

/**
 * Streaming readers for LPB files — never load a whole file in memory.
 *
 *   .xlsx → ExcelJS WorkbookReader (SAX, shared strings cached, styles and
 *           hyperlinks ignored), first worksheet only
 *   .csv  → quote-aware parser on the byte stream (",", ";" or tab, UTF-8 BOM
 *           tolerated, quoted fields may hold separators / line breaks)
 *
 * Both call onRow(values) with a 0-based array per row; a Transform in front
 * counts the bytes read so the job can report its progress.
 */

const fs = require("fs");
const { Transform } = require("stream");
const { StringDecoder } = require("string_decoder");

/** "xlsx" | "csv" | null from the name + the first bytes of the file. */
function detectFormat(fileName, head) {
  const ext = String(fileName || "").toLowerCase().split(".").pop();
  const zip = head && head.length >= 2 && head[0] === 0x50 && head[1] === 0x4b; // "PK"
  const ole = head && head.length >= 4 && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0;
  if (ole) return null; // legacy .xls — not supported
  if (ext === "xlsx" || ext === "xlsm") return zip ? "xlsx" : null;
  if (ext === "csv" || ext === "txt") return zip ? null : "csv";
  return zip ? "xlsx" : null;
}

function counter(onBytes) {
  let bytes = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      onBytes(bytes);
      cb(null, chunk);
    },
  });
}

/**
 * Quote-aware CSV state machine fed with text chunks.
 * Returns { write(text), end() }; calls onRow(values) for every record.
 */
function createCsvParser(onRow) {
  let sep = null;
  let field = "";
  let row = [];
  let inQuotes = false;
  let quoteSeen = false; // previous char was a quote inside a quoted field
  let started = false;
  let firstLine = "";

  function emitRow() {
    row.push(field);
    field = "";
    const r = row;
    row = [];
    if (!(r.length === 1 && r[0] === "")) onRow(r);
  }

  function feed(text) {
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (quoteSeen) {
          quoteSeen = false;
          if (c === '"') {
            field += '"';
            continue;
          }
          inQuotes = false; // closing quote, fall through to normal handling
        } else if (c === '"') {
          quoteSeen = true;
          continue;
        } else {
          field += c;
          continue;
        }
      }
      if (c === '"' && field === "") inQuotes = true;
      else if (c === sep) {
        row.push(field);
        field = "";
      } else if (c === "\n") emitRow();
      else if (c === "\r") {
        /* \r\n: the \n ends the row */
      } else field += c;
    }
  }

  return {
    write(text) {
      if (!started) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        if (sep === null) {
          firstLine += text;
          const nl = firstLine.indexOf("\n");
          if (nl < 0 && firstLine.length < 65536) return;
          const line = nl < 0 ? firstLine : firstLine.slice(0, nl);
          const count = (ch) => line.split(ch).length - 1;
          const candidates = [[",", count(",")], [";", count(";")], ["\t", count("\t")]].sort((a, b) => b[1] - a[1]);
          sep = candidates[0][1] > 0 ? candidates[0][0] : ",";
          text = firstLine;
          firstLine = "";
        }
        started = true;
      }
      feed(text);
    },
    end() {
      if (!started && firstLine) {
        sep = firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";
        started = true;
        feed(firstLine);
      }
      if (quoteSeen) {
        quoteSeen = false;
        inQuotes = false;
      }
      if (field !== "" || row.length) emitRow();
    },
  };
}

async function readCsv(stream, onRow) {
  const decoder = new StringDecoder("utf8");
  const parser = createCsvParser(onRow);
  for await (const chunk of stream) parser.write(decoder.write(chunk));
  parser.write(decoder.end());
  parser.end();
}

async function readXlsx(stream, onRow) {
  const ExcelJS = require("exceljs");
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(stream, {
    sharedStrings: "cache",
    hyperlinks: "ignore",
    styles: "ignore",
    worksheets: "emit",
    entries: "emit",
  });
  // ExcelJS 4.4 reads `this.model.sheets` for a worksheet that comes after the
  // shared strings but BEFORE xl/workbook.xml in the zip → TypeError. An empty
  // model only loses the sheet name (not needed); workbook.xml replaces it.
  if (!reader.model) reader.model = {};
  let first = true;
  for await (const ws of reader) {
    if (!first) {
      // Only the first sheet is the LPB; drain the rest without work.
      for await (const _row of ws) { /* skip */ }
      continue;
    }
    first = false;
    for await (const row of ws) {
      const v = row.values; // 1-based, sparse
      const out = new Array(Math.max(0, v.length - 1));
      for (let i = 1; i < v.length; i++) out[i - 1] = v[i];
      onRow(out);
    }
  }
}

/**
 * Stream a file into onRow. onBytes(bytesRead) reports progress.
 * @returns {Promise<void>}
 */
async function readRows(filePath, format, onRow, onBytes = () => {}) {
  const src = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  const counted = src.pipe(counter(onBytes));
  src.on("error", (err) => counted.destroy(err));
  try {
    if (format === "xlsx") await readXlsx(counted, onRow);
    else await readCsv(counted, onRow);
  } finally {
    src.destroy();
  }
}

module.exports = { detectFormat, createCsvParser, readRows };
