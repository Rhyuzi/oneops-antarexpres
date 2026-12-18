"use strict";

/**
 * npm run sounds:check — which cabang (Master Data → Kota tiap wilayah) still
 * have no recorded voice in the scan sounds folder (config.scanSounds.dir,
 * default sounds/cabang/). Those cabang are spoken by the device voice until a
 * recording is added; see sounds/cabang/README.md.
 *
 * Prints: the folder, then per wilayah each cabang with ✓ (file) or ✗ and the
 * file name to record. Exit code 0 always (a report, not a check that fails).
 */

const { config } = require("../config");
const { pool } = require("../db");
const scan = require("../loader/scan");
const { scanFolder, branchKey } = require("../loader/scanSounds");

(async () => {
  const dir = config.scanSounds.dir;
  const files = scanFolder(dir);
  console.log(`Scan sounds folder: ${dir}`);
  console.log(`${files.size} recording(s)\n`);
  let missing = 0;
  let total = 0;
  for (const w of await scan.loadOptions()) {
    if (!w.cabang.length) continue;
    console.log(w.name);
    for (const c of w.cabang) {
      total++;
      const hit = files.get(branchKey(c.name));
      if (hit) console.log(`  ✓ ${c.name}  (${hit.file})`);
      else {
        missing++;
        console.log(`  ✗ ${c.name}  → record ${branchKey(c.name)}.mp3`);
      }
    }
  }
  console.log(`\n${total - missing} of ${total} cabang have a recording; ${missing} use the device voice.`);
})()
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(() => pool && pool.end().catch(() => {}));
