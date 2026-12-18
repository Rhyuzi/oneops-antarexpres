"use strict";

/**
 * Scan resi 3PL → recorded cabang voices (unit-tested in tests/test-loader-scan.js,
 * served by server/routes/loaderScan.js: GET /api/loader-scan/sounds[/:file]).
 *
 * One audio file per cabang in config.scanSounds.dir (default sounds/cabang/):
 *   kartini.mp3, "Subang Barat.wav", kab-garut.ogg …
 * The file name is matched to the cabang name with branchKey() (lower case,
 * "Kab." / "Kota" dropped, everything else → "-"), the same function as
 * src/lib/scanSound.ts. Optional aliases.json maps other names / codes to a
 * file key: { "KRT": "kartini", "Kota Garut": "garut" }.
 *
 * The folder is read on every request: adding a cabang = dropping a file in,
 * no rebuild, no restart. Only files found by the listing are ever served
 * (never a path from the request), so "../" cannot leave the folder.
 */

const fs = require("fs");
const path = require("path");

const MIME = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav" };
/** Several files for one cabang: the first extension here wins. */
const EXT_ORDER = [".mp3", ".m4a", ".ogg", ".wav"];
const MAX_BYTES = 2 * 1024 * 1024; // a name is a second or two — anything bigger is a mistake

/** "Kab. Kartini" / "KARTINI" / " kartini " → "kartini" (same as src/lib/scanSound.ts). */
function branchKey(name) {
  return String(name === null || name === undefined ? "" : name)
    .toLowerCase()
    .replace(/^\s*(kab\.?|kabupaten|kota)\s+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function readAliases(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "aliases.json"), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch (_) {
    return {};
  }
}

/**
 * Folder → Map(branchKey → { file, mime, size, mtimeMs }). A missing folder is
 * an empty list (every cabang then gets the success chime).
 */
function scanFolder(dir) {
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return out;
  }
  for (const file of names) {
    const ext = path.extname(file).toLowerCase();
    if (!MIME[ext]) continue;
    const key = branchKey(path.basename(file, path.extname(file)));
    if (!key) continue;
    let st;
    try {
      st = fs.statSync(path.join(dir, file));
    } catch (_) {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_BYTES) continue;
    const prev = out.get(key);
    if (prev && EXT_ORDER.indexOf(path.extname(prev.file).toLowerCase()) <= EXT_ORDER.indexOf(ext)) continue;
    out.set(key, { file, mime: MIME[ext], size: st.size, mtimeMs: Math.round(st.mtimeMs) });
  }
  for (const [alias, target] of Object.entries(readAliases(dir))) {
    const a = branchKey(alias);
    const hit = out.get(branchKey(target));
    if (a && hit && !out.has(a)) out.set(a, hit);
  }
  return out;
}

/** branchKey → URL for the browser ({ kartini: "/api/loader-scan/sounds/kartini.mp3?v=…" }). */
function listBranchSounds(dir, base = "/api/loader-scan/sounds") {
  const sounds = {};
  for (const [key, f] of scanFolder(dir)) sounds[key] = `${base}/${encodeURIComponent(f.file)}?v=${f.mtimeMs}`;
  return sounds;
}

/** File name from the URL → { abs, mime } when it is one of the listed files, else null. */
function soundFile(dir, file) {
  const name = String(file || "");
  for (const f of scanFolder(dir).values()) {
    if (f.file === name) return { abs: path.join(dir, f.file), mime: f.mime };
  }
  return null;
}

module.exports = { branchKey, scanFolder, listBranchSounds, soundFile, MAX_BYTES };
