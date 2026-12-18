"use strict";

/**
 * npm run sounds:generate — make the cabang voice files for Scan resi 3PL with a
 * natural Indonesian neural voice (Microsoft "id-ID-ArdiNeural" via the edge-tts
 * tool), one mp3 per cabang of Master Data → Kota tiap wilayah, saved in the
 * scan sounds folder (config.scanSounds.dir, default sounds/cabang/) as
 * <branchKey>.mp3 — the name the Scan page looks for (kartini.mp3, …).
 *
 *   npm run sounds:generate                 only cabang without a file yet
 *   npm run sounds:generate -- --force      re-make every cabang (overwrites!)
 *   npm run sounds:generate -- --only Kartini,Kalijati
 *
 * Needs Python with edge-tts once:  pip install --user edge-tts
 * Only the cabang names are sent to the online voice service; the mp3 files
 * are then played offline. A recording made by a person (any file already in
 * the folder for that cabang) is never replaced unless --force.
 *
 * Settings (env): SCAN_TTS_VOICE (default id-ID-ArdiNeural), SCAN_TTS_RATE
 * (default -5%: a touch slower, easy to catch), SCAN_TTS_PYTHON (default python).
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { config } = require("../config");
const { pool } = require("../db");
const scan = require("../loader/scan");
const { scanFolder, branchKey } = require("../loader/scanSounds");

const VOICE = process.env.SCAN_TTS_VOICE || "id-ID-ArdiNeural";
const RATE = process.env.SCAN_TTS_RATE || "-5%";
const PYTHON = process.env.SCAN_TTS_PYTHON || "python";

/** What is said: the cabang name without "Kab." / "Kota", ending with "." (firm, falling tone). */
function speechText(name) {
  const n = String(name || "")
    .replace(/^\s*(kab\.?|kabupaten|kota)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return n ? `${n}.` : "";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One mp3; the online service sometimes drops a request (rate limit) → retry with a pause. */
async function synth(text, file, tries = 4) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(2000 * i);
    last = spawnSync(PYTHON, ["-m", "edge_tts", "--voice", VOICE, `--rate=${RATE}`, "--text", text, "--write-media", file], { encoding: "utf8" });
    if (last.status === 0 && fs.existsSync(file) && fs.statSync(file).size > 0) return { ok: true };
  }
  return { ok: false, error: String((last && (last.stderr || last.error)) || "failed").trim().split("\n").pop() };
}

function argList(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) return null;
  return process.argv[i + 1].split(",").map((s) => branchKey(s)).filter(Boolean);
}

async function main() {
  const force = process.argv.includes("--force");
  const only = argList("--only");
  const dir = config.scanSounds.dir;
  fs.mkdirSync(dir, { recursive: true });

  const check = spawnSync(PYTHON, ["-m", "edge_tts", "--version"], { encoding: "utf8" });
  if (check.status !== 0) {
    console.error(`edge-tts not found for "${PYTHON}". Install it once:  pip install --user edge-tts`);
    process.exitCode = 1;
    return;
  }

  const existing = scanFolder(dir);
  const seen = new Set();
  let made = 0;
  let skipped = 0;
  let failed = 0;
  console.log(`Voice ${VOICE} (rate ${RATE}) → ${dir}\n`);
  for (const w of await scan.loadOptions()) {
    for (const c of w.cabang) {
      const key = branchKey(c.name);
      if (!key || seen.has(key) || (only && !only.includes(key))) continue;
      seen.add(key);
      const have = existing.get(key);
      if (have && !force) {
        skipped++;
        console.log(`  = ${c.name}  (${have.file} already there)`);
        continue;
      }
      const out = path.join(dir, `${key}.mp3`);
      const tmp = `${out}.part`;
      if (made + failed) await sleep(700); // be gentle with the service
      const r = await synth(speechText(c.name), tmp);
      if (r.ok) {
        // A person's recording in another format would win over nothing — but with
        // --force the new mp3 must be the one played: remove the old file of this cabang.
        if (have && have.file !== `${key}.mp3`) fs.unlinkSync(path.join(dir, have.file));
        fs.renameSync(tmp, out);
        made++;
        console.log(`  ✓ ${c.name}  → ${key}.mp3`);
      } else {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        failed++;
        console.log(`  ✗ ${c.name}  (${r.error})`);
      }
    }
  }
  console.log(`\n${made} made, ${skipped} kept, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err.message || err);
      process.exitCode = 1;
    })
    .finally(() => pool && pool.end().catch(() => {}));
}

module.exports = { speechText };
