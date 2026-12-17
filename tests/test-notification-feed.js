"use strict";

/**
 * Delete requests UI — unit + component tests (no browser):
 *   - src/lib/notificationFeed.ts helpers (parts, initials, avatar tone, relative time)
 *   - NotificationFeed.vue: social-feed rendering (avatar initials, coloured
 *     action icon, bold actor + target, unread highlight + dot, mark all as read)
 *   - DeleteRequestCard.vue: status badge on the RIGHT of the title row
 *     (justify-between), actions only for Super Admin on pending requests
 *   - FolderTree.vue: deep sub-folders (indent per row, full name in the tooltip)
 *   - header label "Notifikasi Permintaan Hapus"
 * The real .vue files are compiled with @vue/compiler-sfc, bundled with esbuild
 * and rendered with @vue/server-renderer.
 *
 *   node tests/test-notification-feed.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const { parse, compileScript } = require("@vue/compiler-sfc");

const ROOT = path.join(__dirname, "..");
const vuePlugin = {
  name: "vue-sfc",
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const { descriptor } = parse(fs.readFileSync(args.path, "utf8"), { filename: args.path });
      const id = Buffer.from(args.path).toString("hex").slice(-8);
      const script = compileScript(descriptor, { id, inlineTemplate: true });
      return { contents: script.content, loader: "ts", resolveDir: path.dirname(args.path) };
    });
  },
};
async function load() {
  const result = await esbuild.build({
    stdin: {
      contents: `
        export { default as NotificationFeed } from './src/components/storage/NotificationFeed.vue'
        export { default as DeleteRequestCard } from './src/components/storage/DeleteRequestCard.vue'
        export * as feed from './src/lib/notificationFeed'
        export { default as FolderTree } from './src/components/storage/FolderTree.vue'
        export { storageStore } from './src/stores/storage'
        export { treeIndent } from './src/lib/folderTree'
        export { setLocale, t } from './src/i18n'
      `,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    target: "node14",
    logLevel: "silent",
    external: ["vue", "@vue/server-renderer", "lucide-vue-next", "axios"],
    plugins: [vuePlugin],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}

const { createSSRApp, h } = require("vue");
const { renderToString } = require("@vue/server-renderer");
/** SSR HTML without the fragment / v-if marker comments. */
const render = async (Comp, props) => (await renderToString(createSSRApp({ render: () => h(Comp, props) }))).replace(/<!--[\s\S]*?-->/g, "");
/** Elements with data-testid=id, in order. */
const count = (html, id) => (html.match(new RegExp(`data-testid="${id}"`, "g")) || []).length;

const NOTIFS = [
  { id: 3, type: "delete_requested", request_id: 9, payload: { actor: "Budi Santoso", name: "Invoices 2026", kind: "folder" }, read_at: null, created_at: "2026-11-30 10:00:00", age_seconds: 20 },
  { id: 2, type: "delete_approved", request_id: 8, payload: { actor: "Super Admin", name: "laporan.pdf", kind: "file" }, read_at: null, created_at: "2026-11-30 09:00:00", age_seconds: 600 },
  { id: 1, type: "delete_rejected", request_id: 7, payload: { actor: "Super Admin", name: "Arsip", kind: "folder", note: "Masih dipakai" }, read_at: "2026-11-29 08:00:00", created_at: "2026-11-28 08:00:00", age_seconds: 2 * 86400 },
];
const REQUEST = {
  id: 9, status: "pending", target_type: "folder", target_id: 4, target_name: "Invoices 2026", target_path: "Root / Finance / Invoices 2026",
  folder_count: 3, file_count: 12, total_bytes: 2048, requested_by: 5, requested_by_name: "Budi Santoso", requested_at: "2026-11-30 10:00:00",
  decided_by: null, decided_by_name: null, decided_at: null, decision_note: null, result: null,
};

(async () => {
  const M = await load();
  const F = M.feed;
  M.setLocale("en");

  console.log("Notification feed helpers");
  await test("feedParts highlights actor and target, keeps the rest as text (any order)", () => {
    assert.deepStrictEqual(F.feedParts("{actor} asked to delete {name}.", { actor: "Budi", name: "Invoices" }), [
      { text: "Budi", role: "actor" }, { text: " asked to delete ", role: null }, { text: "Invoices", role: "target" }, { text: ".", role: null },
    ]);
    assert.deepStrictEqual(F.feedParts("Hapus {name} oleh {actor}", { actor: "A", name: "B" }).map((p) => p.role), [null, "target", null, "actor"]);
    assert.deepStrictEqual(F.feedParts("no placeholders", { actor: "A", name: "B" }), [{ text: "no placeholders", role: null }]);
  });
  await test("notificationParts follows the locale (en / id)", () => {
    const text = (parts) => parts.map((p) => p.text).join("");
    assert.strictEqual(text(F.notificationParts("delete_approved", { actor: "Ani", name: "a.pdf" })), "Ani approved deleting a.pdf.");
    M.setLocale("id");
    assert.strictEqual(text(F.notificationParts("delete_rejected", { actor: "Ani", name: "a.pdf" })), "Ani menolak penghapusan a.pdf.");
    M.setLocale("en");
  });
  await test("initials / avatar tone are stable", () => {
    assert.strictEqual(F.initials("Budi Santoso"), "BS");
    assert.strictEqual(F.initials("superadmin"), "SU");
    assert.strictEqual(F.initials("Finance (Test)"), "FT", "punctuation ignored");
    assert.strictEqual(F.initials("Super Admin (Pusat)"), "SP");
    assert.strictEqual(F.initials("  "), "?");
    assert.strictEqual(F.avatarTone("Budi"), F.avatarTone("Budi"));
    assert.ok(/^bg-/.test(F.avatarTone("x")));
  });
  await test("relativeAge: just now / minutes / hours / days (en + id)", () => {
    assert.strictEqual(F.relativeAge(10), "just now");
    assert.ok(/5 min/.test(F.relativeAge(300)), F.relativeAge(300));
    assert.ok(/2 hr/.test(F.relativeAge(7200)), F.relativeAge(7200));
    assert.ok(/3 days ago/.test(F.relativeAge(3 * 86400)), F.relativeAge(3 * 86400));
    M.setLocale("id");
    assert.strictEqual(F.relativeAge(0), "baru saja");
    assert.ok(/5 mnt/.test(F.relativeAge(300)), F.relativeAge(300));
    M.setLocale("en");
  });

  console.log("NotificationFeed.vue (social feed)");
  await test("every item: avatar with initials + coloured action icon per type", async () => {
    const html = await render(M.NotificationFeed, { notifications: NOTIFS });
    assert.strictEqual(count(html, "dr-notification"), 3);
    assert.strictEqual(count(html, "dr-avatar"), 3);
    assert.ok(/data-testid="dr-avatar"[^>]*>BS</.test(html), "initials BS");
    const icons = [...html.matchAll(/data-testid="dr-action-icon" data-icon="(\w+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(icons, ["request", "approved", "rejected"]);
    assert.ok(html.includes("bg-amber-500") && html.includes("bg-emerald-500") && html.includes("bg-rose-500"), "colours per action");
  });
  await test("actor and target are bold; note and relative time shown", async () => {
    const html = await render(M.NotificationFeed, { notifications: NOTIFS });
    assert.ok(/<strong[^>]*data-role="actor"[^>]*>Budi Santoso<\/strong> asked to delete <strong[^>]*data-role="target"[^>]*>Invoices 2026<\/strong>\./.test(html), "bold actor + target");
    assert.ok(html.includes("Masih dipakai"), "note");
    assert.ok(html.includes(">just now<") && /10 min/.test(html) && html.includes("2 days ago"), "relative times");
  });
  await test("unread vs read: highlight + dot + count + Mark all as read only when something is unread", async () => {
    const html = await render(M.NotificationFeed, { notifications: NOTIFS });
    assert.strictEqual(count(html, "dr-unread-dot"), 2);
    assert.strictEqual((html.match(/data-unread="true"/g) || []).length, 2);
    assert.ok(/data-testid="dr-unread-count"[^>]*>2</.test(html));
    assert.ok(html.includes("Mark all as read"));
    assert.ok(/bg-indigo-50\/70/.test(html), "unread background");
    const allRead = await render(M.NotificationFeed, { notifications: NOTIFS.map((n) => ({ ...n, read_at: "2026-11-30 11:00:00" })) });
    assert.strictEqual(count(allRead, "dr-unread-dot"), 0);
    assert.ok(!allRead.includes("Mark all as read") && !allRead.includes('data-testid="dr-unread-count"'));
  });

  console.log("DeleteRequestCard.vue (status badge right)");
  await test("title row is justify-between: name/path left, status badge last (right), not inside the name", async () => {
    const html = await render(M.DeleteRequestCard, { request: REQUEST, canDecide: false });
    const header = html.slice(html.indexOf('data-testid="dr-header"') - 60);
    assert.ok(/class="flex items-start justify-between gap-3" data-testid="dr-header"/.test(html), "justify-between header");
    const iName = header.indexOf('data-testid="dr-name"');
    const iStatus = header.indexOf('data-testid="dr-status"');
    assert.ok(iName > 0 && iStatus > iName, "badge after the name block");
    const nameP = header.slice(iName, header.indexOf("</p>", iName));
    assert.ok(!nameP.includes("dr-status"), "badge is not glued to the name");
    // The badge is a direct child of the header: right before it the left block closes (</div></div>).
    assert.ok(/<\/div><\/div><span class="shrink-0 whitespace-nowrap[^"]*"[^>]*data-testid="dr-status"/.test(header), "badge = last child of the header row");
    assert.ok(/data-testid="dr-status"[^>]*>Pending</.test(html));
  });
  await test("approved / rejected badges, decision line + note; ACC/Reject only for Super Admin on pending", async () => {
    const asStaff = await render(M.DeleteRequestCard, { request: REQUEST, canDecide: false });
    assert.strictEqual(count(asStaff, "dr-actions"), 0);
    const asSuper = await render(M.DeleteRequestCard, { request: REQUEST, canDecide: true });
    assert.strictEqual(count(asSuper, "dr-approve") + count(asSuper, "dr-reject"), 2);
    assert.ok(asSuper.includes("justify-end"), "actions right-aligned");
    const rejected = await render(M.DeleteRequestCard, { request: { ...REQUEST, status: "rejected", decided_by_name: "Super Admin", decided_at: "2026-11-30 11:00:00", decision_note: "Masih dipakai" }, canDecide: true });
    assert.ok(/data-testid="dr-status"[^>]*>Rejected</.test(rejected));
    assert.ok(rejected.includes("Decided by Super Admin") && rejected.includes("Note: Masih dipakai"));
    assert.strictEqual(count(rejected, "dr-actions"), 0, "no actions once decided");
    M.setLocale("id");
    const approvedId = await render(M.DeleteRequestCard, { request: { ...REQUEST, status: "approved" }, canDecide: false });
    assert.ok(/data-testid="dr-status"[^>]*>Disetujui</.test(approvedId));
    M.setLocale("en");
  });

  console.log("Header labels");
  await test("Notifikasi Permintaan Hapus + Delete Permission (id / en)", () => {
    M.setLocale("id");
    assert.deepStrictEqual([M.t("storage.deleteRequests"), M.t("storage.deletePermission")], ["Notifikasi Permintaan Hapus", "Delete Permission"]);
    M.setLocale("en");
    assert.deepStrictEqual([M.t("storage.deleteRequests"), M.t("storage.deletePermission")], ["Delete Request Notifications", "Delete Permission"]);
  });

  console.log("FolderTree: deep sub-folders");
  await test("indent grows 12 px per level, then 6 px", () => {
    assert.deepStrictEqual([0, 1, 2, 5, 6, 10].map(M.treeIndent), [0, 12, 24, 60, 66, 90]);
  });
  await test("8 levels: one row each, indent not accumulated, icons never shrink, full name as tooltip", async () => {
    const folders = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, parent_id: i || null, name: `Folder dengan nama panjang level ${i}` }));
    M.storageStore.state.folders = folders;
    M.storageStore.state.expanded = new Set(folders.map((f) => f.id));
    const html = await render(M.FolderTree, { folders: folders.slice(0, 1) });
    const rows = [...html.matchAll(/data-testid="tree-row" data-depth="(\d+)" style="padding-left:(\d+)px;/g)].map((m) => [Number(m[1]), Number(m[2])]);
    assert.deepStrictEqual(rows, folders.map((_, i) => [i, M.treeIndent(i)]));
    assert.strictEqual((html.match(/padding-left/g) || []).length, 8, "nested lists have no padding of their own");
    for (const f of folders) assert.ok(html.includes(`title="${f.name}"`), f.name);
    assert.strictEqual((html.match(/class="min-w-0 flex-1 truncate"/g) || []).length, 8);
    assert.strictEqual((html.match(/aria-expanded="true"/g) || []).length, 7, "chevron on every folder with children");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
