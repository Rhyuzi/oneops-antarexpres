"use strict";

/**
 * ZIP with PDFs → ZIP with JPGs.
 *
 *  - Every .pdf (any case, any sub-folder) becomes "<name>.jpg" (1 page) or
 *    "<name>_p1.jpg", "<name>_p2.jpg", … (several pages), in the same folder.
 *  - Every other file is copied unchanged.
 *  - A PDF that cannot be converted (damaged, password) is kept as it is and
 *    listed in a notes file inside the result.
 *
 * Safety: entries are never extracted to disk — they are read into memory one by
 * one and written to the new archive, so a path in the ZIP can never reach the
 * file system. An archive with "../", absolute or drive paths is refused as a
 * whole. Declared sizes are checked before reading and enforced while inflating
 * (yauzl), so a ZIP bomb is stopped early.
 *
 * Runs inside a worker thread (worker.js): rendering is CPU-heavy.
 */

const fs = require("fs");
const yauzl = require("yauzl");
const jpeg = require("jpeg-js");
const { createZip, safeEntryName } = require("../zipWriter");
const { createPdfium } = require("./pdfium");

const MB = 1024 * 1024;
const LIMITS = {
  /** Sum of all uncompressed files. */
  maxExtractedBytes: 500 * MB,
  /** One file inside the ZIP (it is held in memory). */
  maxEntryBytes: 200 * MB,
  maxEntries: 2000,
  maxPages: 2000,
  /** Classic ZIP offsets end at 4 GB; also protects the temp disk. */
  maxOutputBytes: 2048 * MB,
};
const DPI = 200;
const MAX_SIDE_PX = 5000;
const JPEG_QUALITY = 85;

class ConvertError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const isPdf = (name) => /\.pdf$/i.test(name);
const isFolder = (name) => name.endsWith("/");
/** Finder's metadata copies ("__MACOSX/._a.pdf"): not the user's files. */
const isJunk = (name) => /^__MACOSX\//.test(name) || /(^|\/)\.DS_Store$/.test(name);

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function openZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) reject(new ConvertError("The file is not a valid ZIP archive.", "ZIP_INVALID"));
      else resolve(zip);
    });
  });
}

function readEntries(zip, limits) {
  return new Promise((resolve, reject) => {
    const entries = [];
    let total = 0;
    zip.on("error", (err) => {
      reject(
        /relative path|absolute path|invalid characters in fileName/i.test(err.message)
          ? new ConvertError("The ZIP contains unsafe file paths.", "ZIP_UNSAFE_PATH")
          : new ConvertError("The file is not a valid ZIP archive.", "ZIP_INVALID")
      );
    });
    zip.on("end", () => resolve(entries));
    zip.on("entry", (entry) => {
      if (!isFolder(entry.fileName) && !isJunk(entry.fileName)) {
        if (entry.generalPurposeBitFlag & 1) return reject(new ConvertError("The ZIP is password-protected.", "ZIP_ENCRYPTED"));
        entries.push(entry);
        total += entry.uncompressedSize;
        if (entries.length > limits.maxEntries) {
          return reject(new ConvertError(`The ZIP contains more than ${limits.maxEntries} files.`, "ZIP_TOO_MANY_FILES"));
        }
        if (entry.uncompressedSize > limits.maxEntryBytes || total > limits.maxExtractedBytes) {
          return reject(new ConvertError(`The extracted files are larger than ${Math.round(limits.maxExtractedBytes / MB)} MB.`, "ZIP_TOO_LARGE", 413));
        }
      }
      zip.readEntry();
    });
    zip.readEntry();
  });
}

/** Opens the archive and checks everything that needs no extraction. The caller closes `zip`. */
async function openChecked(file, limits) {
  const zip = await openZip(file);
  try {
    const entries = await readEntries(zip, limits);
    const pdfs = entries.filter((e) => isPdf(e.fileName)).length;
    if (!pdfs) throw new ConvertError("The ZIP contains no PDF files.", "NO_PDF");
    return { zip, entries, pdfs };
  } catch (err) {
    zip.close();
    throw err;
  }
}

/** Quick check right after the upload, so a bad file is refused at once. */
async function inspectZip(file, limits = LIMITS) {
  const { zip, entries, pdfs } = await openChecked(file, limits);
  zip.close();
  return { files: entries.length, pdfs };
}

function readEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** Hands out names that do not clash; case-insensitive, because Windows is. */
function createNames(reserved = []) {
  const used = new Set(reserved.map((n) => n.toLowerCase()));
  const free = (names) => names.every((n) => !used.has(n.toLowerCase()));
  const take = (names) => {
    names.forEach((n) => used.add(n.toLowerCase()));
    return names;
  };
  return {
    /** "a/b.txt" → itself, or "a/b (1).txt" when it is taken. */
    file(name) {
      const m = /^(.*?)(\.[^./]*)?$/.exec(name);
      for (let i = 0; ; i++) {
        const candidate = i ? `${m[1]} (${i})${m[2] || ""}` : name;
        if (free([candidate])) return take([candidate])[0];
      }
    },
    /** JPG names of one PDF; all its pages share the same base name. */
    pages(pdfName, count) {
      const base = pdfName.replace(/\.pdf$/i, "");
      for (let i = 0; ; i++) {
        const b = i ? `${base} (${i})` : base;
        const names = count === 1 ? [`${b}.jpg`] : Array.from({ length: count }, (_, p) => `${b}_p${p + 1}.jpg`);
        if (free(names)) return take(names);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// PDF → JPG
// ---------------------------------------------------------------------------

/** Pixels per point: DPI, less for posters so one page never needs huge memory. */
function scaleFor(widthPt, heightPt) {
  return Math.min(DPI / 72, MAX_SIDE_PX / Math.max(widthPt, heightPt, 1));
}

async function renderPage(doc, index) {
  const page = doc.getPage(index);
  const { originalWidth, originalHeight } = page.getOriginalSize();
  const image = await page.render({ scale: scaleFor(originalWidth, originalHeight), render: "bitmap", renderFormFields: true });
  return jpeg.encode({ data: image.data, width: image.width, height: image.height }, JPEG_QUALITY).data;
}

const NOTES = {
  en: { file: "conversion-notes.txt", title: "These PDF files could not be converted and are included unchanged:", password: "password-protected", damaged: "damaged or not a valid PDF" },
  id: { file: "catatan-konversi.txt", title: "File PDF berikut gagal dikonversi dan disertakan apa adanya:", password: "dilindungi kata sandi", damaged: "rusak atau bukan PDF yang valid" },
};

/**
 * Converts `input` (path) into `output` (path).
 * onProgress({ done, total, pages }) after every PDF and every page.
 * Returns { files, pdfs, converted, pages, failed: [{ name, reason }], bytes }.
 */
async function convertZip({ input, output, limits = LIMITS, locale = "en", onProgress = () => {} }) {
  const { zip, entries, pdfs } = await openChecked(input, limits);
  const out = fs.createWriteStream(output);
  let writeError = null;
  out.on("error", (err) => { writeError = err; });
  let pdfium = null;
  let spool = []; // temp page files of the PDF being converted
  const clearSpool = async () => {
    for (const file of spool) await fs.promises.unlink(file).catch(() => {});
    spool = [];
  };
  try {
    const writer = createZip(out);
    // Files that are copied keep their names; the JPGs give way.
    const names = createNames();
    const plan = entries.map((entry) => {
      const name = safeEntryName(entry.fileName);
      return isPdf(entry.fileName) ? { entry, name, pdf: true } : { entry, name: names.file(name), pdf: false };
    });

    const result = { files: entries.length, pdfs, converted: 0, pages: 0, failed: [], bytes: 0 };
    const add = async (name, data, date) => {
      if (writeError) throw writeError;
      if (result.bytes + data.length > limits.maxOutputBytes) {
        throw new ConvertError("The converted images are too large. Split the ZIP into smaller parts.", "OUTPUT_TOO_LARGE", 413);
      }
      result.bytes += await writer.addFile(name, data, { date });
    };
    let done = 0;

    for (const item of plan) {
      const date = item.entry.getLastModDate();
      let data;
      try {
        data = await readEntry(zip, item.entry);
      } catch (_) {
        throw new ConvertError("The file is not a valid ZIP archive.", "ZIP_INVALID");
      }
      if (!item.pdf) {
        await add(item.name, data, date);
        continue;
      }

      // All pages are rendered first (to temp files next to the output), then added:
      // a PDF is converted as a whole or kept, and only one page is in memory.
      let converted = false;
      let reason = "damaged";
      try {
        if (!pdfium) pdfium = await createPdfium();
        const doc = await pdfium.loadDocument(data);
        const count = doc.getPageCount();
        if (result.pages + count > limits.maxPages) {
          throw new ConvertError(`The PDF files have more than ${limits.maxPages} pages in total.`, "TOO_MANY_PAGES");
        }
        for (let i = 0; i < count; i++) {
          const file = `${output}.page${i + 1}`;
          spool.push(file);
          await fs.promises.writeFile(file, await renderPage(doc, i));
          onProgress({ done, total: pdfs, pages: result.pages + spool.length });
        }
        converted = count > 0;
        doc.destroy();
      } catch (err) {
        if (err instanceof ConvertError || /^E[A-Z]+$/.test(err.code || "")) throw err; // limits, disk
        converted = false;
        if (/password/i.test(err.message)) reason = "password";
        // A failed document can leave the engine in a bad state: the next PDF gets a new one.
        pdfium = null;
      }

      if (converted) {
        const jpgs = names.pages(item.name, spool.length);
        for (let i = 0; i < spool.length; i++) await add(jpgs[i], await fs.promises.readFile(spool[i]), date);
        result.converted++;
        result.pages += spool.length;
      } else {
        const name = names.file(item.name);
        await add(name, data, date);
        result.failed.push({ name, reason });
      }
      await clearSpool();
      done++;
      onProgress({ done, total: pdfs, pages: result.pages });
    }

    if (result.failed.length) {
      const n = NOTES[locale] || NOTES.en;
      const text = [n.title, "", ...result.failed.map((f) => `- ${f.name} (${n[f.reason]})`), ""].join("\r\n");
      await add(names.file(n.file), Buffer.from(`﻿${text}`, "utf8"), new Date());
    }
    await writer.finish();
    await new Promise((resolve, reject) => {
      out.once("error", reject);
      out.end(resolve);
    });
    if (writeError) throw writeError;
    result.bytes = (await fs.promises.stat(output)).size;
    return result;
  } catch (err) {
    out.destroy();
    await clearSpool();
    throw err;
  } finally {
    zip.close();
  }
}

module.exports = { LIMITS, ConvertError, inspectZip, convertZip, createNames, scaleFor };
