"use strict";

/**
 * Scan resi 3PL → cabang voices made with a natural Indonesian neural voice
 * (Microsoft id-ID-ArdiNeural through the edge-tts tool; only the cabang name
 * is sent, the mp3 then plays offline). Used by:
 *   - npm run sounds:generate (server/scripts/scan-sounds-generate.js), and
 *   - Master Data → Kota tiap wilayah (server/masterData/service.js): a new or
 *     renamed cabang gets its voice in the background (onCabangSaved), and the
 *     machine-made file of a name no cabang uses any more is removed
 *     (onCabangRemoved) — "Subang Barat" renamed to "Cipeundeuy" → cipeundeuy.mp3
 *     is made and subang-barat.mp3 goes.
 *
 * Files this module makes are listed in <dir>/.generated.json; only those are
 * ever deleted or replaced automatically. A recording made by a person (any
 * other file) is never touched.
 *
 * Settings: config.scanSounds.tts { voice, rate, python, auto } — env
 * SCAN_TTS_VOICE, SCAN_TTS_RATE, SCAN_TTS_PYTHON, SCAN_TTS_AUTO (0 = off).
 * Everything here is best-effort: no Python / edge-tts / network → nothing
 * happens (the Scan page then speaks the name with the device voice).
 */

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { config } = require("../config");
const { query } = require("../db");
const { scanFolder, branchKey } = require("./scanSounds");

const MANIFEST = ".generated.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What is said: the cabang name without "Kab." / "Kota", ending with "." (firm, falling tone). */
function speechText(name) {
  const n = String(name || "")
    .replace(/^\s*(kab\.?|kabupaten|kota)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return n ? `${n}.` : "";
}

function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
    return m && typeof m === "object" && !Array.isArray(m) ? m : {};
  } catch (_) {
    return {};
  }
}
function writeManifest(dir, m) {
  fs.writeFileSync(path.join(dir, MANIFEST), `${JSON.stringify(m, null, 2)}\n`);
}

function run(python, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(python, args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      resolve({ ok: !err, error: err ? String(stderr || err.message || "failed").trim().split("\n").pop() : null });
    });
  });
}

/** Python + edge-tts usable? */
async function available(tts = config.scanSounds.tts) {
  return (await run(tts.python, ["-m", "edge_tts", "--version"], 15000)).ok;
}

/**
 * Make <branchKey>.mp3 for one cabang name.
 * @returns {Promise<{ status: "made"|"kept"|"failed"|"skipped", key: string, file?: string, error?: string }>}
 *   kept = a file for that cabang is already there (and force is off).
 */
async function synthesize(name, { dir = config.scanSounds.dir, force = false, tries = 4, tts = config.scanSounds.tts } = {}) {
  const key = branchKey(name);
  const text = speechText(name);
  if (!key || !text) return { status: "skipped", key };
  fs.mkdirSync(dir, { recursive: true });
  const have = scanFolder(dir).get(key);
  if (have && !force) return { status: "kept", key, file: have.file };
  const file = `${key}.mp3`;
  const out = path.join(dir, file);
  const tmp = `${out}.part`;
  let last = null;
  for (let i = 0; i < tries; i++) {
    // The online service sometimes drops a request (rate limit): retry with a pause.
    if (i) await sleep(2000 * i);
    last = await run(tts.python, ["-m", "edge_tts", "--voice", tts.voice, `--rate=${tts.rate}`, "--text", text, "--write-media", tmp], 30000);
    if (last.ok && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
      if (have && have.file !== file) fs.unlinkSync(path.join(dir, have.file));
      fs.renameSync(tmp, out);
      const m = readManifest(dir);
      m[file] = { text, voice: tts.voice, rate: tts.rate, at: new Date().toISOString() };
      writeManifest(dir, m);
      return { status: "made", key, file };
    }
  }
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  return { status: "failed", key, error: (last && last.error) || "failed" };
}

/** branchKeys still used by a cabang in Master Data. */
async function usedKeys() {
  const rows = await query("SELECT kota FROM master_wilayah_kota");
  return new Set(rows.map((r) => branchKey(r.kota)).filter(Boolean));
}

/**
 * Remove machine-made files (listed in .generated.json) whose cabang name no
 * cabang uses any more. A person's recording is never removed.
 * @returns {string[]} removed file names
 */
function pruneGenerated(dir, used) {
  const m = readManifest(dir);
  const removed = [];
  for (const file of Object.keys(m)) {
    const key = branchKey(path.basename(file, path.extname(file)));
    if (used.has(key)) continue;
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch (err) {
      if (err.code !== "ENOENT") continue;
    }
    delete m[file];
    removed.push(file);
  }
  if (removed.length) writeManifest(dir, m);
  return removed;
}

// -- Master Data hooks (background, never throw, one job at a time) ----------------------
let chain = Promise.resolve();
function background(job) {
  chain = chain.then(job).catch((err) => console.warn(`[scan sounds] ${err.message || err}`));
  return chain;
}

/** A cabang was added or renamed: make its voice (if missing) and drop the old machine-made one. */
function onCabangSaved(name, previousName = null) {
  const tts = config.scanSounds.tts;
  if (!tts.auto) return Promise.resolve();
  return background(async () => {
    const dir = config.scanSounds.dir;
    if (previousName && branchKey(previousName) !== branchKey(name)) {
      const gone = pruneGenerated(dir, await usedKeys());
      if (gone.length) console.log(`[scan sounds] removed ${gone.join(", ")} (no cabang uses that name any more)`);
    }
    if (scanFolder(dir).has(branchKey(name))) return;
    if (!(await available(tts))) return;
    const r = await synthesize(name, { dir, tts });
    console.log(`[scan sounds] ${name}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
  });
}

/** A cabang was deleted: drop its machine-made voice when no other cabang has that name. */
function onCabangRemoved() {
  if (!config.scanSounds.tts.auto) return Promise.resolve();
  return background(async () => {
    const gone = pruneGenerated(config.scanSounds.dir, await usedKeys());
    if (gone.length) console.log(`[scan sounds] removed ${gone.join(", ")} (no cabang uses that name any more)`);
  });
}

/** Resolves when the background voice jobs queued so far are done (tests, scripts). */
function idle() {
  return chain;
}

module.exports = { speechText, synthesize, available, pruneGenerated, usedKeys, readManifest, onCabangSaved, onCabangRemoved, idle, MANIFEST };
