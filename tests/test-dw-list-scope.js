"use strict";

/**
 * Data Warrior listing scope — unit tests (no DB, no browser):
 *   - server/storageListScope.js: scope per place + search, sub-tree, folder path
 *   - src/lib/dwListing.ts: folder cards per place / search, per-file rights,
 *     empty state + "files are in the folders" hint
 *   - the route and the page use them (no root listing of every folder's files)
 *   - i18n texts in both languages
 *
 *   node tests/test-dw-list-scope.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const S = require("../server/storageListScope");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
function bundle(contents) {
  const out = esbuild.buildSync({ stdin: { contents, resolveDir: ROOT, loader: "ts" }, bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent", external: ["axios"] });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const L = bundle("export * from './src/lib/dwListing'");
const I = bundle("export * from './src/i18n/index'");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
  }
}

// Finance(1) › 2026(2) › Invoices(3) ; Ops(4) › Scan(5) ; Empty(6)
const FOLDERS = [
  { id: 1, parent_id: null, name: "Finance" },
  { id: 2, parent_id: 1, name: "2026" },
  { id: 3, parent_id: 2, name: "Invoices" },
  { id: 4, parent_id: null, name: "Ops" },
  { id: 5, parent_id: 4, name: "Scan invoices" },
  { id: 6, parent_id: null, name: "Empty" },
];

console.log("server/storageListScope.js");
test("scope: All folders → none (no search) / all (search); folder → folder / folder_tree; blank search = no search", () => {
  for (const root of ["root", undefined, null, "", 0, "0"]) {
    assert.strictEqual(S.listScope(root, ""), "none", String(root));
    assert.strictEqual(S.listScope(root, "inv"), "all", String(root));
  }
  assert.strictEqual(S.listScope("3", ""), "folder");
  assert.strictEqual(S.listScope(3, "  "), "folder");
  assert.strictEqual(S.listScope(3, "inv"), "folder_tree");
});
test("descendantIds: every depth, not the folder itself, not siblings; survives a parent loop", () => {
  assert.deepStrictEqual(S.descendantIds(FOLDERS, 1), [2, 3]);
  assert.deepStrictEqual(S.descendantIds(FOLDERS, 4), [5]);
  assert.deepStrictEqual(S.descendantIds(FOLDERS, 6), []);
  assert.deepStrictEqual(S.descendantIds([{ id: 1, parent_id: 2 }, { id: 2, parent_id: 1 }], 1), [2]);
});
test("folderPath: 'Finance / 2026 / Invoices'; unknown → ''", () => {
  assert.strictEqual(S.folderPath(FOLDERS, 3), "Finance / 2026 / Invoices");
  assert.strictEqual(S.folderPath(FOLDERS, 6), "Empty");
  assert.strictEqual(S.folderPath(FOLDERS, 99), "");
});
test("route GET /files: scope decides the folders; root without search returns before any file query; per-file caps + folder_path", () => {
  const src = read("server/routes/storage.js");
  const body = src.slice(src.indexOf('router.get("/files", async'), src.indexOf('router.post("/files/upload-url"'));
  assert.ok(body.includes("const scope = listScope(folderId, search);"));
  assert.ok(body.indexOf('if (scope === "none") return res.json(empty);') < body.indexOf("SELECT COUNT(*) AS total"), "no file query for All folders");
  assert.ok(body.includes("candidates = [fid, ...descendantIds(allFolders, fid)]"), "search in a folder = its sub-tree");
  assert.ok(body.includes("filterFoldersByView(req.user, candidates"), "only folders the role may view");
  assert.ok(body.includes('await authorizeFolder(req.user, fid, "can_view")'));
  assert.ok(body.includes("capabilities: capsByFolder.get(Number(f.folder_id))") && body.includes("folder_path: folderPath(allFolders, f.folder_id)"));
});

console.log("src/lib/dwListing.ts");
test("folder cards: top folders on All folders, children in a folder (no search)", () => {
  assert.deepStrictEqual(L.foldersInView(FOLDERS, "root").map((f) => f.id), [1, 4, 6]);
  assert.deepStrictEqual(L.foldersInView(FOLDERS, 1).map((f) => f.id), [2]);
  assert.deepStrictEqual(L.foldersInView(FOLDERS, 6, "  ").map((f) => f.id), []);
});
test("search: matching folders of the whole context — every folder on All folders, the sub-tree in a folder (case-insensitive)", () => {
  assert.deepStrictEqual(L.foldersInView(FOLDERS, "root", "INVOICES").map((f) => f.id), [3, 5]);
  assert.deepStrictEqual(L.foldersInView(FOLDERS, 1, "invoices").map((f) => f.id), [3]);
  assert.deepStrictEqual(L.foldersInView(FOLDERS, 4, "finance").map((f) => f.id), []);
  assert.deepStrictEqual(L.descendantsOf(FOLDERS, 1).map((f) => f.id), [2, 3]);
});
test("fileCapsOf: the file's own folder rights win; else the listing's; else null", () => {
  const own = { can_download: false, can_preview: true, can_rename: false, can_move: false, can_delete: true, can_upload: false };
  const listing = { ...own, can_download: true, can_delete: false };
  assert.strictEqual(L.fileCapsOf({ capabilities: own }, listing), own);
  assert.strictEqual(L.fileCapsOf({}, listing), listing);
  assert.strictEqual(L.fileCapsOf({}, null), null);
});
test("listingState: empty states and the 'files are in the folders' hint", () => {
  const st = (o) => L.listingState({ current: "root", search: "", folders: 0, files: 0, ...o });
  assert.deepStrictEqual(st({}), { empty: "emptyRoot", filesHint: null });
  assert.deepStrictEqual(st({ current: 3 }), { empty: "emptyFolder", filesHint: null });
  assert.deepStrictEqual(st({ search: "x" }), { empty: "noSearchResults", filesHint: null });
  assert.deepStrictEqual(st({ current: 3, search: "x" }), { empty: "noSearchResults", filesHint: null });
  assert.deepStrictEqual(st({ folders: 3 }), { empty: null, filesHint: "pickFolder" }, "All folders: folders, never files");
  assert.deepStrictEqual(st({ current: 1, folders: 1 }), { empty: null, filesHint: "noFilesHere" });
  assert.deepStrictEqual(st({ current: 1, folders: 1, files: 2 }), { empty: null, filesHint: null });
  assert.deepStrictEqual(st({ folders: 2, search: "x" }), { empty: null, filesHint: null }, "search shows its folder hits without a hint");
});

console.log("page + i18n");
test("DataWarriorView: folder cards / empty state / hint from dwListing; every file action uses that file's rights; folder path shown", () => {
  const view = read("src/views/DataWarriorView.vue");
  assert.ok(view.includes("foldersInView(store.state.folders, store.state.currentFolderId, store.state.search)"));
  assert.ok(view.includes('v-else-if="listing.empty"') && view.includes('data-testid="dw-files-hint"'));
  assert.ok(!/fileCaps\?\.can_/.test(view), "no file action reads the listing-wide rights in the template");
  assert.strictEqual((view.match(/v-if="capsOf\(file\)\?\.can_/g) || []).length, 10, "5 actions × grid + list");
  assert.ok(view.includes("selectedFiles.value.every((f) => Boolean(capsOf(f)?.[cap]))"), "bulk actions per file");
  assert.strictEqual((view.match(/data-testid="file-folder-path"/g) || []).length, 2, "grid + list");
});
test("i18n: empty root / hint texts in Indonesian and English", () => {
  I.setLocale("id");
  assert.strictEqual(I.t("storage.emptyRoot"), "Belum ada folder yang bisa Anda lihat.");
  assert.ok(I.t("storage.pickFolderHint").includes("buka folder"));
  assert.ok(I.t("storage.noFilesHere").includes("sub-folder"));
  I.setLocale("en");
  assert.ok(I.t("storage.pickFolderHint").startsWith("Every file lives inside a folder"));
  assert.strictEqual(I.t("storage.noSearchResults"), "No files match your search.");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
