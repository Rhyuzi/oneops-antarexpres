"use strict";

/**
 * Data Warrior rename — unit tests (no DB, no browser):
 *   F2 shortcut (ignored while typing), which item it renames, name checks,
 *   extension handling, and Enter / Esc in the rename dialog source.
 *
 *   node tests/test-rename.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");

const out = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src/lib/rename.ts")],
  bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
});
const mod = { exports: {} };
new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
const R = mod.exports;
const r2 = require("../server/r2");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}
/** Minimal DOM element: closest() answers for its own tag / contenteditable or an editable ancestor. */
const el = (tag, insideEditable = false) => ({
  isContentEditable: false,
  closest: (sel) => (insideEditable || sel.split(",").some((s) => s.trim() === tag) ? {} : null),
});

console.log("F2 shortcut");
test("plain F2 on an item, the page or nothing focused starts a rename", () => {
  assert.ok(R.isRenameShortcut({ key: "F2", target: el("div") }));
  assert.ok(R.isRenameShortcut({ key: "F2", target: null }));
});
test("ignored inside input, textarea, select and contenteditable", () => {
  for (const tag of ["input", "textarea", "select"]) assert.strictEqual(R.isRenameShortcut({ key: "F2", target: el(tag) }), false, tag);
  assert.strictEqual(R.isRenameShortcut({ key: "F2", target: el("b", true) }), false, "child of an editable element");
  assert.strictEqual(R.isRenameShortcut({ key: "F2", target: { closest: () => null, isContentEditable: true } }), false);
});
test("ignored with modifiers, on key repeat, when already handled, and for other keys", () => {
  for (const extra of ["shiftKey", "ctrlKey", "altKey", "metaKey", "repeat", "defaultPrevented"]) {
    assert.strictEqual(R.isRenameShortcut({ key: "F2", target: el("div"), [extra]: true }), false, extra);
  }
  assert.strictEqual(R.isRenameShortcut({ key: "F3", target: el("div") }), false);
});
test("target: the only selected item, else the focused one; several or none → a hint", () => {
  assert.deepStrictEqual(R.renameKey(["file:7"], "folder:1"), { key: "file:7" });
  assert.deepStrictEqual(R.renameKey([], "folder:1"), { key: "folder:1" });
  assert.deepStrictEqual(R.renameKey(["file:7", "file:8"], "file:7"), { problem: "many" });
  assert.deepStrictEqual(R.renameKey([], null), { problem: "none" });
});

console.log("name checks");
test("empty, dots only or only an extension → empty", () => {
  for (const v of ["", "   ", "..", ".pdf"]) assert.strictEqual(R.renameError("file", v, "a.pdf", []), "empty", JSON.stringify(v));
  assert.strictEqual(R.renameError("folder", "..", "A", []), "empty");
});
test("path characters are refused for files and folders", () => {
  for (const c of ["/", "\\", ":", "*", "?", '"', "<", ">", "|"]) {
    assert.strictEqual(R.renameError("file", `a${c}b.pdf`, "a.pdf", []), "invalidChars", c);
    assert.strictEqual(R.renameError("folder", `a${c}b`, "a", []), "invalidChars", c);
  }
});
test("name clash is case-insensitive, also after the extension is put back", () => {
  assert.strictEqual(R.renameError("file", "Foto", "a.jpg", ["foto.JPG"]), "conflict");
  assert.strictEqual(R.renameError("folder", "arsip", "x", ["Arsip"]), "conflict");
  assert.strictEqual(R.renameError("file", "Foto 2", "a.jpg", ["foto.jpg"]), null);
});
test("length limits", () => {
  assert.strictEqual(R.renameError("folder", "x".repeat(192), "a", []), "tooLong");
  assert.strictEqual(R.renameError("file", `${"x".repeat(117)}.pdf`, "a.pdf", []), "tooLong");
  assert.strictEqual(R.renameError("file", `${"x".repeat(116)}.pdf`, "a.pdf", []), null);
});

console.log("extension");
test("a removed extension comes back; another extension is left for the server to judge", () => {
  assert.strictEqual(R.finalName("file", "laporan", "a.pdf"), "laporan.pdf");
  assert.strictEqual(R.finalName("file", "laporan.", "a.pdf"), "laporan.pdf");
  assert.strictEqual(R.finalName("file", "laporan v1.2", "a.pdf"), "laporan v1.2.pdf", "digits are not an extension");
  assert.strictEqual(R.finalName("file", "foto.png", "a.jpg"), "foto.png");
  assert.strictEqual(R.finalName("folder", "  Box   v1.2 ", "Box"), "Box v1.2");
});
test("the dialog selects the name without its extension", () => {
  assert.strictEqual(R.stemLength("file", "foto.jpg"), 4);
  assert.strictEqual(R.stemLength("folder", "foto.jpg"), 8);
});
test("server: shortening a long name never cuts the extension", () => {
  const s = r2.sanitizeFilename(`SN1 - ${"x".repeat(200)}.pdf`);
  assert.strictEqual(s.length, 120);
  assert.ok(s.startsWith("SN1 - x") && s.endsWith(".pdf"), s);
});

console.log("dialog");
test("Enter saves, Esc cancels (neither while composing text or saving)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src/components/storage/RenameDialog.vue"), "utf8");
  assert.ok(/@keydown\.enter\.prevent="onEnter"/.test(src));
  assert.ok(/e\.key !== 'Escape' \|\| e\.isComposing \|\| props\.busy/.test(src));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
