"use strict";

/**
 * Volume analyzer worker — a forked child process (server/volume/queue.js) so
 * a big LPB file never blocks the API process or its memory. Its heap is
 * capped with --max-old-space-size (VOLUME_WORKER_HEAP_MB).
 *
 * IPC in : { filePath, format, dateBasis, maxGroups }
 * IPC out: { type: "progress", bytes, rows }   (at most every 500 ms)
 *          { type: "done", result }            aggregates only, no row data
 *          { type: "error", code, message, details }
 */

const { readRows } = require("./reader");
const { VolumeAggregator } = require("./rules");

async function run(msg, send) {
  const agg = new VolumeAggregator({ dateBasis: msg.dateBasis, maxGroups: msg.maxGroups });
  let lastSent = 0;
  let bytes = 0;
  let seen = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - lastSent < 500) return;
    lastSent = now;
    send({ type: "progress", bytes, rows: seen });
  };
  await readRows(
    msg.filePath,
    msg.format,
    (values) => {
      seen++;
      agg.push(values);
    },
    (b) => {
      bytes = b;
      report(false);
    }
  );
  report(true);
  return agg.result();
}

if (require.main === module) {
  process.on("message", async (msg) => {
    const send = (m) => new Promise((resolve) => (process.send ? process.send(m, () => resolve()) : resolve()));
    try {
      const result = await run(msg, (m) => { if (process.send) process.send(m); });
      await send({ type: "done", result });
      process.exit(0);
    } catch (err) {
      await send({ type: "error", code: err.code || "PARSE_FAILED", message: String(err.message || err).slice(0, 300), details: err.details || null });
      process.exit(1);
    }
  });
}

module.exports = { run };
