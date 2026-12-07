"use strict";

/**
 * Data Warrior upload size rules (pure, unit-tested in tests/test-upload-limits.js).
 *
 *   - Any size is accepted up to the technical ceiling of ONE presigned PUT to
 *     R2 / S3: 5 GiB (R2_MAX_UPLOAD_SIZE may lower it, never raise it).
 *   - Files larger than the warning threshold (R2_MAX_FILE_SIZE, default 50 MB —
 *     formerly the hard limit) are NOT refused: the response flags them
 *     (largeFile) and the browser shows a warning toast while uploading.
 *   - Big files take long: the upload token that finalizes the upload stays
 *     valid for the presign expiry + COMPLETE_GRACE_MS, so a slow upload that
 *     started in time can still be completed (the presigned PUT itself only has
 *     to START before its own expiry).
 */

const SINGLE_PUT_MAX = 5 * 1024 * 1024 * 1024; // 5 GiB: largest object one S3/R2 PUT accepts
const DEFAULT_WARN = 50 * 1024 * 1024;
const COMPLETE_GRACE_MS = 12 * 60 * 60 * 1000; // 12 hours to finish a long upload

const mb = (bytes) => Math.round(bytes / 1048576);

/** @returns {{ warnBytes: number, maxBytes: number }} from config.r2 */
function limitsOf(r2cfg = {}) {
  const warnBytes = Number(r2cfg.maxFileSize) > 0 ? Number(r2cfg.maxFileSize) : DEFAULT_WARN;
  const maxBytes = Number(r2cfg.maxUploadSize) > 0 ? Math.min(Number(r2cfg.maxUploadSize), SINGLE_PUT_MAX) : SINGLE_PUT_MAX;
  return { warnBytes, maxBytes };
}

/**
 * @returns {{ ok: true, largeFile: boolean, warnMb: number } |
 *           { ok: false, status: number, message: string }}
 */
function checkUploadSize(size, r2cfg) {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, status: 400, message: "Invalid file size." };
  const { warnBytes, maxBytes } = limitsOf(r2cfg);
  if (n > maxBytes) return { ok: false, status: 413, message: `File exceeds the ${mb(maxBytes)} MB limit.` };
  return { ok: true, largeFile: n > warnBytes, warnMb: mb(warnBytes) };
}

/** Until when the finalize token of an upload started at `now` is accepted. */
function completionDeadline(now, r2cfg = {}) {
  const presign = (Number(r2cfg.presignExpirySeconds) > 0 ? Number(r2cfg.presignExpirySeconds) : 300) * 1000;
  return now + presign + COMPLETE_GRACE_MS;
}

module.exports = { SINGLE_PUT_MAX, DEFAULT_WARN, COMPLETE_GRACE_MS, limitsOf, checkUploadSize, completionDeadline };
