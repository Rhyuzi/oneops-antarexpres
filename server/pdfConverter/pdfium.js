"use strict";

/**
 * PDFium (the PDF engine of Chrome) as WebAssembly: no native binary, no
 * Ghostscript / poppler on the host, the same output on Windows and cPanel.
 *
 * @hyzyla/pdfium is published for Node 16+. This app still supports Node 14,
 * which runs the WebAssembly fine and only lacks the `??=` / `||=` syntax of the
 * JS wrapper. On Node 14 / 15 the wrapper is therefore rewritten while loading.
 * The version is pinned EXACTLY in package.json; when updating it, run
 * tests/test-pdf-converter.js on Node 14 too.
 */

const fs = require("fs");
const Module = require("module");

function loadLibrary() {
  if (Number(process.versions.node.split(".")[0]) >= 16) return require("@hyzyla/pdfium");

  const file = require.resolve("@hyzyla/pdfium");
  const source = fs
    .readFileSync(file, "utf8")
    .replace(/([\w$.]+) (\?\?|\|\|)= /g, "$1 = $1 $2 ")
    .replace("if (numericVersion < 16e4)", "if (false)");
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = module.paths;
  mod._compile(source, file);
  return mod.exports;
}

/** A fresh PDFium instance (its memory is freed by destroy() + garbage collection). */
async function createPdfium() {
  return loadLibrary().PDFiumLibrary.init();
}

module.exports = { createPdfium };
