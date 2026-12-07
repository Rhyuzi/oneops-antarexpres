"use strict";

/**
 * Unit tests — Data Warrior upload size rules (server/uploadLimits.js):
 *   any size accepted up to the 5 GiB single-PUT ceiling, above the warning
 *   threshold (R2_MAX_FILE_SIZE, 50 MB) flagged largeFile instead of refused,
 *   and a finalize window long enough for slow uploads.
 *
 *   node tests/test-upload-limits.js
 */

const assert = require("assert");
const U = require("../server/uploadLimits");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok    ${name}`); } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const MB = 1024 * 1024;
const cfg = { maxFileSize: 50 * MB, presignExpirySeconds: 300 };

test("≤ 50 MB: accepted, no warning (exactly 50 MB included)", () => {
  assert.deepStrictEqual(U.checkUploadSize(10 * MB, cfg), { ok: true, largeFile: false, warnMb: 50 });
  assert.deepStrictEqual(U.checkUploadSize(50 * MB, cfg), { ok: true, largeFile: false, warnMb: 50 });
});
test("> 50 MB: still accepted, flagged largeFile (warning only)", () => {
  assert.deepStrictEqual(U.checkUploadSize(50 * MB + 1, cfg), { ok: true, largeFile: true, warnMb: 50 });
  assert.deepStrictEqual(U.checkUploadSize(800 * MB, cfg), { ok: true, largeFile: true, warnMb: 50 });
  assert.deepStrictEqual(U.checkUploadSize(U.SINGLE_PUT_MAX, cfg), { ok: true, largeFile: true, warnMb: 50 });
});
test("above the 5 GiB single-PUT ceiling: 413 with a clear message; R2_MAX_UPLOAD_SIZE can only lower it", () => {
  assert.deepStrictEqual(U.checkUploadSize(U.SINGLE_PUT_MAX + 1, cfg), { ok: false, status: 413, message: "File exceeds the 5120 MB limit." });
  assert.deepStrictEqual(U.checkUploadSize(300 * MB, { ...cfg, maxUploadSize: 200 * MB }), { ok: false, status: 413, message: "File exceeds the 200 MB limit." });
  assert.strictEqual(U.limitsOf({ maxUploadSize: 99 * 1024 * MB }).maxBytes, U.SINGLE_PUT_MAX, "never above 5 GiB");
});
test("invalid sizes refused (400); the warning threshold falls back to 50 MB", () => {
  for (const v of [0, -1, "abc", null, undefined, NaN]) assert.deepStrictEqual(U.checkUploadSize(v, cfg), { ok: false, status: 400, message: "Invalid file size." });
  assert.strictEqual(U.limitsOf({}).warnBytes, 50 * MB);
  assert.deepStrictEqual(U.checkUploadSize(30 * MB, { maxFileSize: 20 * MB }), { ok: true, largeFile: true, warnMb: 20 }, "configurable threshold");
});
test("finalize window = presign expiry + 12 h (a slow big upload can still complete)", () => {
  assert.strictEqual(U.completionDeadline(1000, cfg), 1000 + 300 * 1000 + 12 * 3600 * 1000);
  assert.strictEqual(U.completionDeadline(0, {}), 300 * 1000 + U.COMPLETE_GRACE_MS);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
