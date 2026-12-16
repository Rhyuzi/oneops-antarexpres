"use strict";

/**
 * Conversion jobs: one temp folder per job, one conversion at a time (CPU),
 * one job per user.
 *
 * Temp files: <os temp>/oneops-pdf-converter/<job id>/{input,output}.zip
 *   input.zip    deleted as soon as the conversion ends (also when it fails)
 *   output.zip   deleted right after a complete download, when the user discards
 *                the job or starts a new one, or after RESULT_TTL_MS
 *   left-overs   of a stopped process: deleted at the next start (cleanupStale)
 *
 * Jobs live in memory, like the 3PL Loader jobs: a restart forgets them.
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Worker } = require("worker_threads");

const ROOT = path.join(os.tmpdir(), "oneops-pdf-converter");
const RESULT_TTL_MS = 30 * 60 * 1000;
/** No page finished for this long: the PDF is stuck, the worker is stopped. */
const STALL_MS = 3 * 60 * 1000;
/** Longer than any job can live, so another running server's files are never touched. */
const STALE_MS = 6 * 60 * 60 * 1000;

const jobs = new Map(); // userId → job
const queue = [];
let running = null;

async function removeDir(dir) {
  try {
    // Files directly inside only (Node 14.0+: no fs.rm yet before 14.14).
    for (const f of await fs.promises.readdir(dir)) await fs.promises.unlink(path.join(dir, f));
    await fs.promises.rmdir(dir);
  } catch (err) {
    if (err.code !== "ENOENT") console.error("[pdf-converter] temp cleanup:", err.message);
  }
}

/** A new temp folder for an upload. */
async function createTempDir() {
  const dir = path.join(ROOT, crypto.randomBytes(16).toString("hex"));
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function cleanupStale(now = Date.now()) {
  let names = [];
  try { names = await fs.promises.readdir(ROOT); } catch (_) { return 0; }
  let removed = 0;
  for (const name of names) {
    const dir = path.join(ROOT, name);
    try {
      if (now - (await fs.promises.stat(dir)).mtimeMs < STALE_MS) continue;
    } catch (_) { continue; }
    await removeDir(dir);
    removed++;
  }
  return removed;
}

const isActive = (job) => job.status === "queued" || job.status === "running";
const outputPath = (job) => path.join(job.dir, "output.zip");

/** What the owner sees. */
function publicJob(job) {
  return {
    id: job.id,
    status: job.status, // queued | running | done | downloaded | failed | expired
    fileName: job.fileName,
    outputName: job.outputName,
    progress: job.progress,
    result: job.result,
    error: job.error,
    expiresAt: job.expiresAt ? new Date(job.expiresAt).toISOString() : null,
  };
}

function get(userId, id) {
  const job = jobs.get(userId);
  return job && (id === undefined || job.id === id) ? job : null;
}
const hasActive = (userId) => Boolean(jobs.get(userId) && isActive(jobs.get(userId)));

/** Queues an uploaded, already inspected archive. onFinish(job) runs once when it is done / failed. */
function start({ userId, dir, fileName, outputName, pdfs, locale, onFinish }) {
  void discard(userId); // the previous result, if any
  const job = {
    id: path.basename(dir), userId, dir, fileName, outputName, locale, onFinish,
    status: "queued", progress: { done: 0, total: pdfs, pages: 0 }, result: null, error: null, expiresAt: null, worker: null, timer: null, downloading: false,
  };
  jobs.set(userId, job);
  queue.push(job);
  next();
  return job;
}

function next() {
  if (running || !queue.length) return;
  const job = queue.shift();
  running = job;
  job.status = "running";
  const worker = new Worker(path.join(__dirname, "worker.js"), {
    workerData: { input: path.join(job.dir, "input.zip"), output: outputPath(job), locale: job.locale },
  });
  job.worker = worker;

  let outcome = null;
  const watch = () => {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      outcome = { error: { message: "The conversion took too long and was stopped.", code: "TIMEOUT" } };
      void worker.terminate();
    }, STALL_MS);
  };
  watch();
  worker.on("message", (m) => {
    if (m.type === "progress") {
      job.progress = m.progress;
      watch();
    } else if (m.type === "done") outcome = { result: m.result };
    else outcome = { error: { message: m.code ? m.message : "The conversion failed.", code: m.code || "FAILED" }, detail: m.message };
  });
  worker.on("error", (err) => {
    outcome = { error: { message: "The conversion failed.", code: "FAILED" }, detail: err.message };
  });
  // "exit" comes last in every case, with all files closed.
  worker.on("exit", () => {
    clearTimeout(job.timer);
    job.worker = null;
    running = null;
    void finish(job, outcome || { error: { message: "The conversion failed.", code: "FAILED" } }).then(next, next);
  });
}

async function finish(job, outcome) {
  if (job.discarded) return removeDir(job.dir);
  if (outcome.result) {
    try { await fs.promises.unlink(path.join(job.dir, "input.zip")); } catch (_) { /* removed with the folder later */ }
    job.result = outcome.result;
    job.status = "done";
    job.expiresAt = Date.now() + RESULT_TTL_MS;
    job.timer = setTimeout(() => void expire(job), RESULT_TTL_MS);
    job.timer.unref();
  } else {
    if (outcome.detail && outcome.error.code === "FAILED") console.error("[pdf-converter] job failed:", outcome.detail);
    await removeDir(job.dir);
    job.error = outcome.error;
    job.status = "failed";
  }
  try { await job.onFinish(job); } catch (err) { console.error("[pdf-converter] onFinish:", err.message); }
  return undefined;
}

async function expire(job) {
  if (job.status !== "done" || job.downloading) return;
  job.status = "expired";
  await removeDir(job.dir);
}

/** After a download: complete → the files go; interrupted → it can be downloaded again. */
async function downloadEnded(job, complete) {
  job.downloading = false;
  if (complete) {
    clearTimeout(job.timer);
    job.status = "downloaded";
    await removeDir(job.dir);
  } else if (job.discarded) await removeDir(job.dir);
  else if (Date.now() >= job.expiresAt) await expire(job);
}

/** Cancels a waiting / running job or throws its result away. */
async function discard(userId) {
  const job = jobs.get(userId);
  if (!job) return false;
  jobs.delete(userId);
  job.discarded = true;
  clearTimeout(job.timer);
  const waiting = queue.indexOf(job);
  if (waiting >= 0) queue.splice(waiting, 1);
  if (job.worker) void job.worker.terminate(); // "exit" removes the folder
  else if (running !== job && !job.downloading) await removeDir(job.dir);
  return true;
}

module.exports = { ROOT, RESULT_TTL_MS, STALE_MS, createTempDir, removeDir, cleanupStale, publicJob, outputPath, hasActive, get, start, downloadEnded, discard };
