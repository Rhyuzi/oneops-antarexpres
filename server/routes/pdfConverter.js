"use strict";

/**
 * ZIP PDF → JPG. Mounted in server/index.js: /api/pdf-converter behind
 * requireAuth + requirePermission("pdf_converter.view").
 *
 *   GET    /                    { maxUploadBytes, job } (the caller's job or null)
 *   POST   /jobs?name=&locale=  body = the .zip itself (not JSON / multipart) → 202 { job }
 *   GET    /jobs/:id            progress / result
 *   GET    /jobs/:id/download   the new .zip; its temp files are deleted afterwards
 *   DELETE /jobs/:id            cancel / discard
 *
 * Jobs belong to the user who started them. Audit: pdf_converter.converted /
 * .failed / .downloaded.
 */

const express = require("express");
const fs = require("fs");
const path = require("path");
const { pipeline, Transform } = require("stream");
const { config } = require("../config");
const { logAudit, clientIp } = require("../audit");
const { sanitizeFilename } = require("../r2");
const { ConvertError, inspectZip } = require("../pdfConverter/convert");
const jobs = require("../pdfConverter/jobs");

const router = express.Router();
const ZIP_TYPES = ["application/zip", "application/x-zip-compressed", "application/x-zip", "application/octet-stream"];
const uploading = new Set(); // userIds with an upload in progress

function fail(res, err) {
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error("[pdf-converter]", err.message);
  return res.status(status).json({
    ok: false,
    code: status < 500 ? err.code : undefined,
    message: status >= 500 ? "The conversion failed." : err.message,
  });
}

const tooLarge = () =>
  new ConvertError(`The ZIP may be at most ${Math.round(config.pdfConverter.maxUploadBytes / 1048576)} MB.`, "UPLOAD_TOO_LARGE", 413);

/** Streams the request body to `file`, never more than the limit. */
function receive(req, file) {
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      cb(size > config.pdfConverter.maxUploadBytes ? tooLarge() : null, chunk);
    },
  });
  return new Promise((resolve, reject) => {
    // Not pipeline(req, …): it would destroy the connection before the error is answered.
    req.once("aborted", () => limit.destroy(new ConvertError("The upload was interrupted.", "UPLOAD_ABORTED")));
    req.pipe(limit);
    pipeline(limit, fs.createWriteStream(file), (err) => {
      if (!err) return resolve(size);
      req.unpipe(limit);
      req.resume();
      return reject(err);
    });
  });
}

/** Audit details: names and counts only. */
const details = (job) => ({
  file: job.fileName,
  output: job.outputName,
  pdfs: job.result ? job.result.pdfs : job.progress.total,
  ...(job.result ? { converted: job.result.converted, pages: job.result.pages, failed: job.result.failed.length, failed_files: job.result.failed.slice(0, 20).map((f) => f.name) } : {}),
  ...(job.error ? { error: job.error.message } : {}),
});

router.get("/", (req, res) => {
  const job = jobs.get(req.user.id);
  return res.json({ ok: true, maxUploadBytes: config.pdfConverter.maxUploadBytes, job: job ? jobs.publicJob(job) : null });
});

router.post("/jobs", async (req, res) => {
  const userId = req.user.id;
  let dir = null;
  let owner = false;
  try {
    const name = sanitizeFilename(req.query.name);
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!/\.zip$/i.test(name) || !ZIP_TYPES.includes(type)) throw new ConvertError("Only .zip files are supported.", "FILE_TYPE");
    if (Number(req.headers["content-length"]) > config.pdfConverter.maxUploadBytes) throw tooLarge();
    if (uploading.has(userId) || jobs.hasActive(userId)) {
      throw new ConvertError("A conversion is already running. Wait for it or cancel it first.", "BUSY", 409);
    }
    uploading.add(userId);
    owner = true;

    dir = await jobs.createTempDir();
    const input = path.join(dir, "input.zip");
    await receive(req, input);
    const { pdfs } = await inspectZip(input);

    const ip = clientIp(req);
    const job = jobs.start({
      userId,
      dir,
      fileName: name,
      outputName: `converted-${name.replace(/\.zip$/i, "")}.zip`,
      pdfs,
      locale: req.query.locale === "id" ? "id" : "en",
      onFinish: (j) =>
        logAudit({
          userId,
          ip,
          action: j.result ? "pdf_converter.converted" : "pdf_converter.failed",
          entityType: "pdf_converter",
          result: j.result ? "success" : "failure",
          metadata: details(j),
        }),
    });
    dir = null; // belongs to the job now
    return res.status(202).json({ ok: true, job: jobs.publicJob(job) });
  } catch (err) {
    if (dir) await jobs.removeDir(dir);
    if (!req.complete) req.resume(); // let the browser finish sending, so it can read the answer
    return fail(res, err);
  } finally {
    if (owner) uploading.delete(userId);
  }
});

function ownJob(req, res) {
  const job = jobs.get(req.user.id, req.params.id);
  if (!job) res.status(404).json({ ok: false, code: "JOB_NOT_FOUND", message: "Conversion not found." });
  return job;
}

router.get("/jobs/:id", (req, res) => {
  const job = ownJob(req, res);
  return job && res.json({ ok: true, job: jobs.publicJob(job) });
});

router.get("/jobs/:id/download", async (req, res) => {
  const job = ownJob(req, res);
  if (!job) return undefined;
  if (job.status !== "done" || job.downloading) {
    return job.downloading
      ? res.status(409).json({ ok: false, code: "DOWNLOADING", message: "The download is already running." })
      : res.status(410).json({ ok: false, code: "RESULT_GONE", message: "The result is no longer available. Convert the ZIP again." });
  }
  job.downloading = true;
  let stat;
  try {
    stat = await fs.promises.stat(jobs.outputPath(job));
  } catch (err) {
    job.downloading = false;
    return fail(res, err);
  }
  const ascii = job.outputName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(job.outputName)}`);
  res.setHeader("Content-Length", stat.size);
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "HEAD") {
    job.downloading = false;
    return res.end();
  }
  pipeline(fs.createReadStream(jobs.outputPath(job)), res, (err) => {
    void jobs.downloadEnded(job, !err);
    if (!err) {
      void logAudit({ userId: req.user.id, ip: clientIp(req), action: "pdf_converter.downloaded", entityType: "pdf_converter", metadata: details(job) });
    }
  });
  return undefined;
});

router.delete("/jobs/:id", async (req, res) => {
  if (!ownJob(req, res)) return undefined;
  await jobs.discard(req.user.id);
  return res.json({ ok: true });
});

module.exports = router;
