"use strict";

/**
 * OPS sidebar — unit + component tests (no browser):
 *   - src/lib/navigation.ts: Data Warrior alone on top, domain sub-labels in
 *     order, every item gated by the same keys as its route, empty sections
 *     dropped, per role (super_admin, leader_hub, operational, finance-like,
 *     nothing granted)
 *   - SidebarNav.vue (compiled with @vue/compiler-sfc, rendered with
 *     @vue/server-renderer): no label above Data Warrior, labels for the
 *     other sections (ID / EN), no collapse toggles, dense rows, compact mode
 *   - OpsLayout.vue uses it; every nav route exists in the router with the
 *     same permission
 *
 *   node tests/test-navigation.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const { parse, compileScript } = require("@vue/compiler-sfc");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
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
        export { default as SidebarNav } from './src/components/SidebarNav.vue'
        export * as nav from './src/lib/navigation'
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
    external: ["vue", "@vue/server-renderer", "lucide-vue-next"],
    plugins: [vuePlugin],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
  }
}

const { createSSRApp, h } = require("vue");
const { renderToString } = require("@vue/server-renderer");
// <router-link> stand-in: an <a> carrying the target route name.
const RouterLinkStub = {
  props: ["to"],
  setup(props, { slots, attrs }) {
    return () => h("a", { ...attrs, href: `#${props.to.name}` }, slots.default ? slots.default() : []);
  },
};
async function render(Comp, props) {
  const app = createSSRApp({ render: () => h(Comp, props) });
  app.component("RouterLink", RouterLinkStub);
  return (await renderToString(app)).replace(/<!--[\s\S]*?-->/g, "");
}

/** Access of a role: super_admin has every key; others the listed ones. */
const access = (keys, isSuperAdmin = false) => ({ isSuperAdmin, can: (k) => isSuperAdmin || keys.includes(k) });
const shape = (sections) => sections.map((s) => [s.key, s.items.map((i) => i.name)]);

(async () => {
  const { SidebarNav, nav, setLocale, t } = await load();

  console.log("structure (src/lib/navigation.ts)");
  await test("super_admin: Data Warrior alone on top (no label), then Operasional & Scan, SDM & Keuangan, Master Data, Manajemen Akses", async () => {
    const s = nav.buildNavSections(access([], true));
    assert.deepStrictEqual(shape(s), [
      ["pinned", ["data-warrior"]],
      ["operations", ["number-rechecking", "kodepos-loader", "loader-scan", "loader-scan-history", "volume-analyzer"]],
      ["hrFinance", ["incentive", "employees"]],
      ["masterData", ["master-data-hubs", "master-data-kota-wilayah", "master-data-kodepos", "master-data-wilayah", "master-data-cust-id", "master-data-wilayah-kota", "master-data-audit"]],
      ["access", ["access-management-roles", "access-management-accounts", "audit-trail"]],
    ]);
    assert.deepStrictEqual(s.map((x) => x.label), [null, "nav.groupOperations", "nav.groupHrFinance", "nav.masterData", "nav.accessManagement"]);
  });
  await test("every module of the old sidebar (commit 0525da9, before the regrouping) is still there exactly once, plus Riwayat scan resi and the Volume & Tier Analyzer", async () => {
    const names = nav.NAV_SECTIONS.flatMap((s) => s.items.map((i) => i.name));
    assert.strictEqual(new Set(names).size, names.length, "no item doubled");
    let old;
    try {
      old = require("child_process").execSync("git show 0525da9:src/layouts/OpsLayout.vue", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (_) {
      old = null; // not a git checkout / shallow clone (deploy copy): the count below still guards it
    }
    if (old) {
      const before = [...old.matchAll(/name: '([a-z-]+)', label: 'nav\./g)].map((m) => m[1]);
      assert.ok(before.length >= 16, `old sidebar parsed: ${before}`);
      assert.deepStrictEqual(before.filter((n) => !names.includes(n)), [], "nothing lost");
    }
    assert.strictEqual(names.length, 18);
  });
  await test("leader_hub (scan keys of migration 028, no history): only the scan entry — no Data Warrior, no history", async () => {
    const s = nav.buildNavSections(access(["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete"]));
    assert.deepStrictEqual(shape(s), [["operations", ["loader-scan"]]]);
  });
  await test("operational role: Data Warrior first on its own, then its scan + history; empty sections dropped", async () => {
    const s = nav.buildNavSections(access(["data_warrior.view", "loader.view", "scan_resi.view", "scan_resi.history"]));
    assert.deepStrictEqual(shape(s), [["pinned", ["data-warrior"]], ["operations", ["kodepos-loader", "loader-scan", "loader-scan-history"]]]);
  });
  await test("history needs view AND history (as the API); master data audit needs view AND audit; roles page is super admin only", async () => {
    assert.deepStrictEqual(shape(nav.buildNavSections(access(["scan_resi.history"]))), []);
    assert.deepStrictEqual(shape(nav.buildNavSections(access(["master_data.audit"]))), []);
    const md = nav.buildNavSections(access(["master_data.view"]));
    assert.ok(!md[0].items.some((i) => i.name === "master-data-audit"));
    const admin = nav.buildNavSections(access(["account_management.view", "audit_trail.view", "access_management.view"]));
    assert.deepStrictEqual(shape(admin), [["access", ["access-management-accounts", "audit-trail"]]]);
  });
  await test("finance-like role: Data Warrior on top, then SDM & Keuangan only", async () => {
    const s = nav.buildNavSections(access(["data_warrior.view", "incentive.view", "employee.view"]));
    assert.deepStrictEqual(shape(s), [["pinned", ["data-warrior"]], ["hrFinance", ["incentive", "employees"]]]);
  });
  await test("nothing granted → empty sidebar", async () => {
    assert.deepStrictEqual(nav.buildNavSections(access([])), []);
  });
  await test("every nav route exists in the router and checks one of the item's keys (no menu entry the route refuses)", async () => {
    const router = read("src/router/index.ts");
    for (const item of nav.NAV_SECTIONS.flatMap((s) => s.items)) {
      const at = router.indexOf(`name: '${item.name}'`);
      assert.ok(at >= 0, `route ${item.name}`);
      const meta = router.slice(at, router.indexOf("}", router.indexOf("meta:", at)) + 1);
      if (item.superAdminOnly) assert.ok(/superAdminOnly: true/.test(meta), `${item.name} super admin only`);
      else {
        const m = /permission: '([^']+)'/.exec(meta);
        assert.ok(m && item.requires.includes(m[1]), `${item.name}: route ${m && m[1]} vs ${item.requires}`);
      }
    }
  });

  console.log("component (SidebarNav.vue)");
  const sections = nav.buildNavSections(access([], true));
  await test("rendered order: Data Warrior is the first link and has no sub-label; four sub-labels in Indonesian", async () => {
    setLocale("id");
    const html = await render(SidebarNav, { sections, activeName: "loader-scan" });
    const links = [...html.matchAll(/data-nav="([^"]+)"/g)].map((m) => m[1]);
    assert.strictEqual(links[0], "data-warrior");
    assert.strictEqual(links.length, 18);
    const labels = [...html.matchAll(/data-testid="nav-section-label"[^>]*>\s*([^<]+?)\s*</g)].map((m) => m[1]);
    assert.deepStrictEqual(labels, ["OPERASIONAL &amp; SCAN", "SDM &amp; KEUANGAN", "MASTER DATA", "MANAJEMEN AKSES"]);
    const first = html.slice(html.indexOf('data-section="pinned"'), html.indexOf('data-section="operations"'));
    assert.ok(!first.includes("nav-section-label"), "no label above Data Warrior");
    assert.ok(html.indexOf('data-nav="data-warrior"') < html.indexOf("OPERASIONAL"), "Data Warrior above every label");
  });
  await test("English labels from the dictionary", async () => {
    setLocale("en");
    const html = await render(SidebarNav, { sections, activeName: null });
    for (const k of ["nav.groupOperations", "nav.groupHrFinance", "nav.dataWarrior", "nav.loaderScanHistory"]) {
      assert.ok(html.includes(t(k).replace(/&/g, "&amp;")), k);
    }
    assert.ok(html.includes("OPERATIONS &amp; SCAN") && html.includes("HR &amp; FINANCE"));
    setLocale("id");
  });
  await test("no accordion: no toggle buttons, every link rendered at once; active page marked", async () => {
    const html = await render(SidebarNav, { sections, activeName: "loader-scan" });
    assert.ok(!/<button/.test(html) && !/aria-expanded/.test(html), "no collapse toggles");
    const active = /<a[^>]*data-nav="loader-scan"[^>]*>/.exec(html)[0];
    assert.ok(active.includes('aria-current="page"') && active.includes("bg-brand-50"), active);
    assert.ok(!/<a[^>]*data-nav="data-warrior"[^>]*aria-current/.test(html));
  });
  await test("dense rows: py-1.5 links, space-y-0.5 lists (was py-2.5 / space-y-1)", async () => {
    const html = await render(SidebarNav, { sections, activeName: null });
    assert.strictEqual((html.match(/class="[^"]*\bpy-1\.5\b[^"]*"[^>]*data-nav=/g) || []).length, 18);
    assert.ok(!/py-2\.5/.test(html) && html.includes("space-y-0.5"));
  });
  await test("compact (collapsed sidebar): icons only — no labels, names as tooltips, dividers between sections", async () => {
    const html = await render(SidebarNav, { sections, activeName: null, compact: true });
    assert.ok(!html.includes("nav-section-label"));
    assert.ok(html.includes(`title="${t("nav.dataWarrior")}"`));
    assert.strictEqual((html.match(/border-t border-slate-100/g) || []).length, sections.length - 1);
  });
  await test("OpsLayout renders SidebarNav from buildNavSections with the auth store (permission + active role)", async () => {
    const layout = read("src/layouts/OpsLayout.vue");
    assert.ok(layout.includes("buildNavSections({ can: (k) => authStore.can(k), isSuperAdmin: authStore.isSuperAdmin })"));
    assert.ok(layout.includes('<SidebarNav :sections="navSections" :active-name="activeName" :compact="collapsed && isDesktop" />'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
