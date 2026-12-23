"use strict";

/**
 * AX Core identity — unit tests (no DB, no browser):
 *   - SVG masters in public/brand (paths only, readable mark)
 *   - generated PNGs have the declared sizes; favicon.ico holds 16 / 32 / 48 PNGs
 *   - site.webmanifest is valid JSON and points at files that exist, with their real sizes
 *   - index.html head links every icon + the manifest with ONE version (= src/lib/brand.ts)
 *   - sidebar header: AX Core + AntarXpress Internal Suite (i18n ID/EN), Data Warrior still first
 *   - nothing outside the display layer renamed (package, API, auth keep OneOps)
 *
 *   node tests/test-brand.js
 *   (optional, after `vite build`: BRAND_CHECK_DIST=1 node tests/test-brand.js also checks dist/)
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const exists = (f) => fs.existsSync(path.join(ROOT, f));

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

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** { width, height, colorType } of PNG bytes (IHDR), or throws. */
function pngInfo(buf, label) {
  assert.ok(buf.length > 33 && buf.subarray(0, 8).equals(PNG_SIG), `${label}: not a PNG`);
  assert.strictEqual(buf.toString("ascii", 12, 16), "IHDR", `${label}: no IHDR`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf.readUInt8(25) };
}
const VERSION = (() => {
  const m = /BRAND_ASSET_VERSION = '([^']+)'/.exec(read("src/lib/brand.ts"));
  if (!m) throw new Error("BRAND_ASSET_VERSION not found in src/lib/brand.ts");
  return m[1];
})();
const urlFile = (u) => u.split("?")[0].replace(/^\//, "public/");
const versionOf = (u) => (/[?&]v=([^&]+)/.exec(u) || [])[1];

const PNGS = {
  "public/brand/favicon-16.png": 16,
  "public/brand/favicon-32.png": 32,
  "public/brand/apple-touch-icon.png": 180,
  "public/brand/icon-192.png": 192,
  "public/brand/icon-512.png": 512,
  "public/brand/ax-core-mark.png": 128,
  "public/brand/ax-core-logo.png": 256,
};

/** Minimal PNG reader (8-bit RGBA, non-interlaced: what Chrome's canvas writes) → px(x, y) = [r, g, b, a]. */
function decodePng(buf) {
  const { width, height, colorType } = pngInfo(buf, "png");
  assert.strictEqual(colorType, 6, "RGBA expected");
  const idat = [];
  for (let o = 8; o < buf.length; ) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString("ascii", o + 4, o + 8);
    if (type === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = require("zlib").inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= 4 ? out[y * stride + x - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c;
      const pr = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + x] = (v + [0, a, b, (a + b) >> 1, pr][f]) & 255;
    }
  }
  return { width, height, px: (x, y) => [...out.subarray(y * stride + x * 4, y * stride + x * 4 + 4)] };
}

console.log("Icons");
test("official logo is the source: scripts/assets/ax-core-source.webp (1024 WebP) feeds every icon; no redrawn SVG", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts/assets/ax-core-source.webp"));
  assert.strictEqual(src.toString("ascii", 0, 4) + src.toString("ascii", 8, 12), "RIFFWEBP", "WebP source");
  assert.ok(read("scripts/build-icons.mjs").includes("scripts', 'assets', 'ax-core-source.webp'"));
  assert.ok(!exists("public/brand/ax-core.svg") && !exists("public/brand/ax-core-mark.svg"), "the hand-drawn SVGs (not the official logo) are gone");
});
test("PNGs exist with the declared size, RGBA", () => {
  for (const [f, size] of Object.entries(PNGS)) {
    assert.ok(exists(f), `${f} missing — run node scripts/build-icons.mjs`);
    const info = pngInfo(fs.readFileSync(path.join(ROOT, f)), f);
    assert.deepStrictEqual([info.width, info.height], [size, size], f);
    assert.strictEqual(info.colorType, 6, `${f}: RGBA`);
  }
});
test("pixels: rounded icons have transparent corners + the logo's red and white; apple-touch is opaque (iOS rounds it)", () => {
  for (const f of Object.keys(PNGS)) {
    const img = decodePng(fs.readFileSync(path.join(ROOT, f)));
    const corner = img.px(0, 0);
    const center = img.px(img.width >> 1, img.height >> 1);
    let red = 0, white = 0;
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const [r, g, b, a] = img.px(x, y);
      if (a > 240 && r > 110 && r - g > 70 && r - b > 70) red++;
      if (a > 240 && r > 225 && g > 225 && b > 225) white++;
    }
    const n = img.width * img.height;
    assert.ok(red / n > 0.35, `${f}: mostly logo red (${Math.round((red / n) * 100)}%)`);
    assert.ok(white / n > 0.05, `${f}: the white mark is there (${Math.round((white / n) * 100)}%)`);
    if (f.endsWith("apple-touch-icon.png")) assert.strictEqual(corner[3], 255, `${f}: opaque corner`);
    else assert.strictEqual(corner[3], 0, `${f}: transparent corner (no dark background left)`);
    assert.strictEqual(center[3], 255, `${f}: opaque centre`);
  }
});
test("favicon.ico: ICO header, 3 PNG entries 16 / 32 / 48 whose bytes match the directory", () => {
  const buf = fs.readFileSync(path.join(ROOT, "public/favicon.ico"));
  assert.deepStrictEqual([buf.readUInt16LE(0), buf.readUInt16LE(2), buf.readUInt16LE(4)], [0, 1, 3], "reserved / type icon / count");
  const sizes = [];
  for (let i = 0; i < 3; i++) {
    const o = 6 + i * 16;
    const w = buf.readUInt8(o) || 256;
    const len = buf.readUInt32LE(o + 8);
    const at = buf.readUInt32LE(o + 12);
    assert.ok(at + len <= buf.length, `entry ${i} inside the file`);
    const info = pngInfo(buf.subarray(at, at + len), `ico entry ${i}`);
    assert.deepStrictEqual([info.width, info.height], [w, w], `entry ${i} size`);
    sizes.push(w);
  }
  assert.deepStrictEqual(sizes, [16, 32, 48]);
});

console.log("Manifest + head");
test("site.webmanifest: valid JSON, AX Core names, theme colour, icons exist with their real sizes and the asset version", () => {
  const m = JSON.parse(read("public/site.webmanifest"));
  assert.deepStrictEqual([m.name, m.short_name, m.start_url, m.display], ["AX Core — AntarXpress Internal Suite", "AX Core", "/", "standalone"]);
  assert.ok(/^#[0-9A-F]{6}$/i.test(m.theme_color) && /^#[0-9A-F]{6}$/i.test(m.background_color));
  assert.ok(m.icons.some((i) => i.sizes === "192x192") && m.icons.some((i) => i.sizes === "512x512"), "192 + 512 (installable)");
  for (const icon of m.icons) {
    const f = urlFile(icon.src);
    assert.ok(exists(f), `${icon.src} → ${f} missing`);
    assert.strictEqual(versionOf(icon.src), VERSION, `${icon.src} version`);
    if (icon.type === "image/png") {
      const info = pngInfo(fs.readFileSync(path.join(ROOT, f)), f);
      assert.strictEqual(icon.sizes, `${info.width}x${info.height}`, `${icon.src} sizes`);
    } else assert.fail(`${icon.src}: PNG icons only`);
  }
});
test("index.html: title, theme colour, favicon (ico / 16 / 32), apple-touch, manifest — every file exists, one version", () => {
  const html = read("index.html");
  assert.ok(html.includes("<title>AX Core — AntarXpress</title>"));
  assert.ok(html.includes('<meta name="theme-color" content="#B71C1C" />'));
  const links = [...html.matchAll(/<link rel="([^"]+)"[^>]*href="([^"]+)"/g)].map((m) => ({ rel: m[1], href: m[2] }));
  const hrefs = links.map((l) => l.href.split("?")[0]);
  for (const want of ["/favicon.ico", "/brand/favicon-32.png", "/brand/favicon-16.png", "/brand/apple-touch-icon.png", "/site.webmanifest"]) {
    assert.ok(hrefs.includes(want), `${want} linked`);
  }
  for (const l of links) {
    assert.ok(exists(urlFile(l.href)), `${l.href} exists`);
    assert.strictEqual(versionOf(l.href), VERSION, `${l.href}: ?v= must be BRAND_ASSET_VERSION (${VERSION}) so Brave reloads it`);
  }
  assert.ok(links.some((l) => l.rel === "manifest") && links.some((l) => l.rel === "apple-touch-icon"));
});

console.log("Sidebar + i18n");
test("sidebar header: AX Core mark (versioned URL) + appName / appSuite; mobile bar shows the mark; no hard-coded name", () => {
  const view = read("src/layouts/OpsLayout.vue");
  assert.ok(view.includes("import { BRAND_MARK_URL } from '../lib/brand'"));
  assert.strictEqual((view.match(/:src="BRAND_MARK_URL"/g) || []).length, 2, "sidebar + mobile top bar");
  assert.ok(view.includes("{{ t('common.appName') }}") && view.includes("{{ t('common.appSuite') }}"));
  assert.ok(!/AX Core|AntarXpress/.test(view.replace(/<!--[\s\S]*?-->/g, "")), "texts come from i18n only");
  assert.ok(read("src/lib/brand.ts").includes("export const BRAND_MARK_URL = `/brand/ax-core-mark.png?v=${BRAND_ASSET_VERSION}`"));
  assert.ok(read("src/lib/brand.ts").includes("export const BRAND_LOGO_URL = `/brand/ax-core-logo.png?v=${BRAND_ASSET_VERSION}`"));
});
test("Data Warrior stays the first, standalone sidebar entry (navigation untouched)", () => {
  const nav = read("src/lib/navigation.ts");
  const first = nav.indexOf("name: 'data-warrior'");
  assert.ok(first > 0 && first < nav.indexOf("name: 'number-rechecking'"), "Data Warrior before every other module");
});
test("i18n ID/EN: AX Core, AntarXpress Internal Suite, footer; the old company key is gone", () => {
  const out = esbuild.buildSync({
    stdin: { contents: "export * from './src/i18n/index'", resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const { setLocale, t, hasKey } = mod.exports;
  for (const loc of ["id", "en"]) {
    setLocale(loc);
    assert.deepStrictEqual([t("common.appName"), t("common.appSuite"), t("common.brandFooter")], ["AX Core", "AntarXpress Internal Suite", "AX Core — AntarXpress"], loc);
    assert.ok(!hasKey("common.company"), `${loc}: common.company replaced by common.appSuite`);
  }
});
test("no user-facing 'OneOps' left: i18n (ID/EN), emails, sender name, Excel creator; login shows the AX Core mark", () => {
  const out = esbuild.buildSync({
    stdin: { contents: "export { en } from './src/i18n/locales/en'\nexport { id } from './src/i18n/locales/id'", resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const leaves = (o, p = "", acc = []) => {
    for (const [k, v] of Object.entries(o)) typeof v === "string" ? acc.push([p + k, v]) : leaves(v, `${p}${k}.`, acc);
    return acc;
  };
  for (const loc of ["en", "id"]) {
    const left = leaves(mod.exports[loc]).filter(([, v]) => /OneOps/.test(v)).map(([k]) => k);
    assert.deepStrictEqual(left, [], `${loc}: texts still saying OneOps`);
  }
  const mail = require("../server/emailService")._internal;
  const inv = mail.invitationEmail({ fullName: "A", activationUrl: "https://x/a", expiryMinutes: 60 });
  const rst = mail.passwordResetEmail({ fullName: "A", resetUrl: "https://x/r", expiryMinutes: 30 });
  for (const tpl of [inv, rst]) {
    assert.ok(!/OneOps/.test(tpl.subject + tpl.html + tpl.text), `email "${tpl.subject}" still says OneOps`);
    assert.ok(tpl.subject.includes("AX Core") && tpl.html.includes("AX Core") && tpl.html.includes("#B71C1C"), "AX Core header in the brand red");
  }
  const src = (f) => read(f).split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join("\n");
  for (const f of ["server/emailService.js", "server/deleteApproval.js", "server/loader/excel.js", "server/incentive/workbook.js", "server/employees/paymentHold.js"]) {
    assert.ok(!/OneOps/.test(src(f)), `${f}: user-facing text still says OneOps`);
  }
  assert.ok(read("server/config.js").includes('fromName: env.SMTP_FROM_NAME || "AX Core"'), "default sender name");
  const login = read("src/views/LoginView.vue");
  assert.ok(login.includes(':src="BRAND_LOGO_URL"') && login.includes("import { BRAND_LOGO_URL } from '../lib/brand'"), "login shows the full official logo");
});
test("theme: brand palette = logo red (brand-600 #B71C1C); primary button / input focus use it; no indigo accent left", () => {
  const tw = require("../tailwind.config.js");
  const brand = tw.theme.extend.colors.brand;
  assert.strictEqual(brand[600], "#B71C1C", "brand-600 = logo tile + theme-color");
  assert.ok([50, 100, 200, 300, 400, 500, 600, 700, 800, 900].every((k) => /^#[0-9A-F]{6}$/i.test(brand[k])), "full scale");
  const css = read("src/style.css");
  assert.ok(/\.btn-primary \{\s*@apply bg-brand-600 text-white hover:bg-brand-700 focus:ring-brand-500;/.test(css), "primary button");
  assert.ok(css.includes("focus:ring-brand-500 focus:border-brand-500"), "input focus");
  assert.ok(/\.btn-danger \{\s*@apply bg-rose-600/.test(css), "danger stays rose (not the brand red)");
  const files = [];
  const walk = (d) => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(vue|ts|css)$/.test(e.name) && files.push(`${d}/${e.name}`)));
  walk("src");
  const left = files.filter((f) => f !== "src/lib/notificationFeed.ts" && /indigo-/.test(read(f)));
  assert.deepStrictEqual(left, [], "indigo accents replaced by brand (notification avatar tones are categorical and stay)");
  assert.strictEqual(read("index.html").match(/theme-color" content="([^"]+)"/)[1], brand[600]);
});
test("info notices use sky, not the brand red (red reads as an error next to rose)", () => {
  assert.ok(read("src/layouts/OpsLayout.vue").includes("border border-sky-200 bg-sky-50 px-4 py-2.5 text-sm text-sky-800"), "role switch banner");
  assert.ok(read("src/views/LoaderScanView.vue").includes("rounded-xl border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900"), "finish-scan confirmation");
  assert.ok(read("src/components/storage/MoveDialog.vue").includes("'border-sky-200 bg-sky-50 text-sky-800'"));
  const scanView = read("src/views/LoaderScanView.vue");
  assert.ok(!/'border-brand-\d00 text-brand-900'/.test(scanView) && scanView.includes("'border-emerald-400 text-slate-900'"), "a chosen wilayah / cabang select is green, never a red (error-looking) border");
  assert.ok(scanView.includes("border-sky-300 bg-sky-50") && read("src/views/LoaderScanHistoryView.vue").includes("bg-sky-50 font-semibold text-sky-900"), "leader hub's locked wilayah = info");
});
test("display only: package name, API mount paths and auth cookie keep the OneOps names", () => {
  assert.strictEqual(JSON.parse(read("package.json")).name, "oneops-antarexpres");
  const server = read("server/index.js");
  assert.ok(server.includes('app.use("/api/loader-scan"') && !/AX Core|ax-core/i.test(server), "server untouched");
  assert.ok(read("server/config.js").includes('cookieName: "oneops_session"'), "session cookie keeps its name (nobody is signed out)");
});

if (process.env.BRAND_CHECK_DIST) {
  console.log("Build output (dist/)");
  test("dist: every icon + manifest copied; dist/index.html keeps the versioned links", () => {
    const html = fs.readFileSync(path.join(ROOT, "dist/index.html"), "utf8");
    for (const f of ["favicon.ico", "site.webmanifest", ...Object.keys(PNGS).map((p) => p.replace("public/", ""))]) {
      assert.ok(fs.existsSync(path.join(ROOT, "dist", f)), `dist/${f}`);
    }
    JSON.parse(fs.readFileSync(path.join(ROOT, "dist/site.webmanifest"), "utf8"));
    assert.ok(html.includes(`/favicon.ico?v=${VERSION}`) && html.includes(`/site.webmanifest?v=${VERSION}`), "versioned links survive the build");
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
