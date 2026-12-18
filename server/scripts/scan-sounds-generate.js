"use strict";

/**
 * npm run sounds:generate — make the cabang voice files for Scan resi 3PL with a
 * natural Indonesian neural voice (Microsoft "id-ID-ArdiNeural" via the edge-tts
 * tool), one mp3 per cabang of Master Data → Kota tiap wilayah, saved in the
 * scan sounds folder (config.scanSounds.dir, default sounds/cabang/) as
 * <branchKey>.mp3 — the name the Scan page looks for (kartini.mp3, …).
 * Machine-made files no cabang uses any more (a renamed / deleted cabang) are
 * removed. The server does the same by itself when a cabang is added, renamed
 * or deleted in Master Data (server/loader/scanSoundsTts.js).
 *
 *   npm run sounds:generate                 only cabang without a file yet
 *   npm run sounds:generate -- --force      re-make every cabang (a person's recording too!)
 *   npm run sounds:generate -- --only Kartini,Kalijati
 *
 * Needs Python with edge-tts once:  pip install --user edge-tts
 * Only the cabang names are sent to the online voice service; the mp3 files
 * are then played offline. A recording made by a person (any file not listed
 * in .generated.json) is never replaced or removed unless --force.
 *
 * Settings (env): SCAN_TTS_VOICE (default id-ID-ArdiNeural), SCAN_TTS_RATE
 * (default -5%: a touch slower, easy to catch), SCAN_TTS_PYTHON (default python).
 */

const { config } = require("../config");
const { pool } = require("../db");
const scan = require("../loader/scan");
const { branchKey } = require("../loader/scanSounds");
const tts = require("../loader/scanSoundsTts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function argList(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) return null;
  return process.argv[i + 1].split(",").map((s) => branchKey(s)).filter(Boolean);
}

async function main() {
  const force = process.argv.includes("--force");
  const only = argList("--only");
  const dir = config.scanSounds.dir;
  const settings = config.scanSounds.tts;

  if (!(await tts.available(settings))) {
    console.error(`edge-tts not found for "${settings.python}". Install it once:  pip install --user edge-tts`);
    process.exitCode = 1;
    return;
  }

  const removed = tts.pruneGenerated(dir, await tts.usedKeys());
  for (const f of removed) console.log(`  - ${f}  (no cabang uses that name any more)`);

  const seen = new Set();
  const count = { made: 0, kept: 0, failed: 0 };
  console.log(`Voice ${settings.voice} (rate ${settings.rate}) → ${dir}\n`);
  for (const w of await scan.loadOptions()) {
    for (const c of w.cabang) {
      const key = branchKey(c.name);
      if (!key || seen.has(key) || (only && !only.includes(key))) continue;
      seen.add(key);
      if (count.made + count.failed) await sleep(700); // be gentle with the service
      const r = await tts.synthesize(c.name, { dir, force, tts: settings });
      if (r.status === "made") console.log(`  ✓ ${c.name}  → ${r.file}`);
      else if (r.status === "kept") console.log(`  = ${c.name}  (${r.file} already there)`);
      else if (r.status === "failed") console.log(`  ✗ ${c.name}  (${r.error})`);
      if (count[r.status] !== undefined) count[r.status]++;
    }
  }
  console.log(`\n${count.made} made, ${count.kept} kept, ${count.failed} failed, ${removed.length} removed.`);
  if (count.failed) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(() => pool && pool.end().catch(() => {}));
