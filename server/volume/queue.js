"use strict";

/**
 * Volume analyzer — upload job queue.
 *
 *   queued → processing → done | failed      (table volume_jobs, migration 032)
 *
 *  - At most `concurrency` jobs run at once (VOLUME_CONCURRENCY, default 1:
 *    big LPB files are parsed one after the other); at most `queueMax` wait.
 *  - Each job runs in a forked worker (server/volume/worker.js) with a capped
 *    heap, so a huge file can neither block the API nor exhaust its memory;
 *    a job running longer than VOLUME_JOB_TIMEOUT_MIN is killed (failed).
 *  - The uploaded temp file is ALWAYS deleted when the job ends (done,
 *    failed, timeout, crash) — and stale ones on startup.
 *  - Only counts + aggregates leave the worker; nothing of a row is logged.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { fork } = require("child_process");
const { query } = require("../db");
const { config } = require("../config");
const { logAudit } = require("../audit");
const store = require("./store");
const { perwakilanMismatch } = require("./rules");

const TEMP_PREFIX = "lpb-";
const PERSIST_EVERY_MS = 2000;
const MEMORY_TTL_MS = 60 * 60 * 1000;

const jobs = new Map(); // publicId → job
const waiting = [];
let running = 0;
let runner = defaultRunner; // replaced in tests

const newId = () => crypto.randomBytes(16).toString("hex");

function tmpDir() {
  const dir = config.volume.tmpDir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A new temp path for an upload (inside the volume temp dir only). */
function tempPath() {
  return path.join(tmpDir(), `${TEMP_PREFIX}${newId()}.upload`);
}

function removeFile(p) {
  if (!p) return false;
  try {
    fs.unlinkSync(p);
    return true;
  } catch (err) {
    if (err.code !== "ENOENT") console.error("[volume] could not delete a temp file:", err.code);
    return false;
  }
}

/** Startup: temp files of a previous process are orphans → delete. */
function cleanTempDir() {
  let removed = 0;
  try {
    for (const f of fs.readdirSync(tmpDir())) {
      if (f.startsWith(TEMP_PREFIX) && f.endsWith(".upload") && removeFile(path.join(config.volume.tmpDir, f))) removed++;
    }
  } catch (err) {
    console.error("[volume] temp dir cleanup failed:", err.code || err.message);
  }
  return removed;
}

/** Startup: jobs queued / processing in a stopped process can't continue. */
async function recoverJobs() {
  const removed = cleanTempDir();
  if (removed) console.warn(`[volume] deleted ${removed} orphan upload file(s).`);
  try {
    const r = await query(
      `UPDATE volume_jobs SET status = 'failed', error_code = 'SERVER_RESTART',
              error_message = 'The server restarted before the file was processed. Upload it again.', finished_at = NOW()
        WHERE status IN ('queued', 'processing')`
    );
    if (Number(r.affectedRows)) console.warn(`[volume] marked ${r.affectedRows} unfinished job(s) as failed.`);
  } catch (err) {
    if (!store.isMissingTable(err)) console.error("[volume] could not recover jobs:", err.dbMessage || err.message);
  }
}

function view(job) {
  return {
    id: job.publicId,
    status: job.status,
    fileName: job.fileName,
    fileSize: job.fileSize,
    wilayahId: job.wilayahId,
    wilayah: job.wilayahName,
    dateBasis: job.dateBasis,
    progress: job.progress,
    rowsRead: job.rowsRead,
    position: job.status === "queued" ? waiting.indexOf(job) + 1 : 0,
    summary: job.summary || null,
    error: job.error || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    mine: true,
  };
}

async function persist(job, final = false) {
  job.lastPersist = Date.now();
  try {
    await query(
      `UPDATE volume_jobs SET status = ?, progress_pct = ?, rows_read = ?, summary = ?, error_code = ?, error_message = ?,
              started_at = COALESCE(started_at, ?), finished_at = ${final ? "NOW()" : "finished_at"}
        WHERE public_id = ?`,
      [job.status, job.progress, job.rowsRead, job.summary ? JSON.stringify(job.summary).slice(0, 60000) : null,
        job.error ? job.error.code : null, job.error ? String(job.error.message).slice(0, 300) : null,
        job.startedAt ? new Date(job.startedAt) : null, job.publicId]
    );
  } catch (err) {
    if (!store.isMissingTable(err)) console.error("[volume] job update failed:", err.dbMessage || err.message);
  }
}

function queueFull() {
  return waiting.length >= config.volume.queueMax;
}

/**
 * Add an uploaded LPB file (already on disk at filePath) to the queue.
 * ctx: { userId, actor, ip, wilayah, fileName, fileSize, format, dateBasis }
 */
async function enqueue(ctx) {
  if (queueFull()) {
    removeFile(ctx.filePath);
    const err = new Error("The processing queue is full. Try again in a few minutes.");
    err.code = "VOLUME_QUEUE_FULL";
    err.status = 429;
    throw err;
  }
  const job = {
    publicId: newId(),
    status: "queued",
    userId: ctx.userId,
    actor: ctx.actor || null,
    ip: ctx.ip || null,
    wilayahId: ctx.wilayah.id,
    wilayahName: ctx.wilayah.name,
    destCode: ctx.wilayah.dest_code || null,
    fileName: ctx.fileName,
    fileSize: ctx.fileSize,
    format: ctx.format,
    dateBasis: ctx.dateBasis,
    filePath: ctx.filePath,
    progress: 0,
    rowsRead: 0,
    createdAt: new Date().toISOString(),
  };
  try {
    await query(
      `INSERT INTO volume_jobs (public_id, user_id, wilayah_id, status, file_name, file_size, date_basis)
       VALUES (?, ?, ?, 'queued', ?, ?, ?)`,
      [job.publicId, job.userId, job.wilayahId, String(job.fileName).slice(0, 255), job.fileSize, job.dateBasis]
    );
  } catch (err) {
    removeFile(ctx.filePath);
    throw err;
  }
  jobs.set(job.publicId, job);
  waiting.push(job);
  setImmediate(pump);
  return job;
}

function pump() {
  while (running < config.volume.concurrency && waiting.length) {
    const job = waiting.shift();
    running++;
    runJob(job)
      .catch((err) => console.error("[volume] job crashed:", err && err.message))
      .finally(() => {
        running--;
        removeFile(job.filePath); // the temp file never outlives its job
        job.filePath = null;
        setTimeout(() => {
          if (jobs.get(job.publicId) === job && (job.status === "done" || job.status === "failed")) jobs.delete(job.publicId);
        }, MEMORY_TTL_MS).unref();
        setImmediate(pump);
      });
  }
}

/** Fork the worker and resolve with its aggregated result. */
function defaultRunner(job, onProgress) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, "worker.js"), [], {
      execArgv: [`--max-old-space-size=${config.volume.workerHeapMb}`],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let settled = false;
    let stderr = "";
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      const err = new Error(`Processing took longer than ${config.volume.jobTimeoutMin} minutes and was stopped.`);
      err.code = "VOLUME_TIMEOUT";
      finish(reject, err);
    }, config.volume.jobTimeoutMin * 60000);
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-2000);
    });
    child.on("message", (m) => {
      if (!m || typeof m !== "object") return;
      if (m.type === "progress") onProgress(m);
      else if (m.type === "done") finish(resolve, m.result);
      else if (m.type === "error") {
        const err = new Error(m.message);
        err.code = m.code;
        err.details = m.details;
        finish(reject, err);
      }
    });
    child.on("error", (e) => finish(reject, e));
    child.on("exit", (code) => {
      if (settled) return;
      const oom = /heap out of memory|Allocation failed/i.test(stderr);
      const err = new Error(oom ? "The file is too large to process with the configured memory." : `The worker stopped unexpectedly (exit ${code}).`);
      err.code = oom ? "VOLUME_OUT_OF_MEMORY" : "VOLUME_WORKER_CRASHED";
      finish(reject, err);
    });
    child.send({ filePath: job.filePath, format: job.format, dateBasis: job.dateBasis, maxGroups: config.volume.maxGroups });
  });
}

const KNOWN_ERRORS = new Set([
  "COLUMNS_MISSING", "HEADER_NOT_FOUND", "TOO_MANY_GROUPS", "VOLUME_TIMEOUT", "VOLUME_OUT_OF_MEMORY",
  "VOLUME_WORKER_CRASHED", "VOLUME_WILAYAH_MISMATCH", "VOLUME_NO_ROWS",
]);

async function runJob(job) {
  job.status = "processing";
  job.startedAt = new Date().toISOString();
  await persist(job);
  const audit = { userId: job.userId, actor: job.actor, ip: job.ip };
  try {
    const result = await runner(job, (m) => {
      job.rowsRead = Number(m.rows) || 0;
      job.progress = job.fileSize ? Math.min(99, Math.floor((Number(m.bytes) / job.fileSize) * 100)) : 0;
      if (Date.now() - (job.lastPersist || 0) > PERSIST_EVERY_MS) persist(job);
    });
    const mismatch = perwakilanMismatch(result.perwakilan, job.destCode);
    if (mismatch) {
      const err = new Error(`This LPB belongs to perwakilan ${mismatch.found}, not ${job.wilayahName} (${mismatch.expected}). Choose the right wilayah.`);
      err.code = "VOLUME_WILAYAH_MISMATCH";
      err.details = mismatch;
      throw err;
    }
    if (!result.periods.length) {
      const err = new Error("No row with a resi number and a valid date was found.");
      err.code = "VOLUME_NO_ROWS";
      throw err;
    }
    const saved = await store.saveLpbResult({
      wilayahId: job.wilayahId, result, fileName: job.fileName, dateBasis: job.dateBasis, jobId: null, userId: job.userId,
    });
    job.summary = {
      counts: result.counts,
      periods: result.periods.map((p) => ({ period: p.period, rows: p.rows, invalid: p.invalid, dateMin: p.dateMin, dateMax: p.dateMax, groups: p.groups.length })),
      replaced: saved.filter((s) => s.replaced).map((s) => ({ period: s.period, ...s.replaced })),
    };
    job.status = "done";
    job.progress = 100;
    await persist(job, true);
    const meta = {
      file_name: job.fileName,
      file_size: job.fileSize,
      wilayah: job.wilayahName,
      date_basis: job.dateBasis,
      periods: saved.map((s) => s.period),
      rows: result.counts.rows,
      invalid: result.counts.invalid,
      skipped_blank: result.counts.blank,
      skipped_duplicate: result.counts.duplicate,
      skipped_no_date: result.counts.noDate,
    };
    await logAudit({ ...audit, action: "volume.upload_processed", entityType: "volume_job", entityId: job.publicId, metadata: meta });
    for (const s of saved.filter((x) => x.replaced)) {
      await logAudit({
        ...audit,
        action: "volume.period_replaced",
        entityType: "volume_snapshot",
        entityId: `${job.wilayahId}:${s.period}`,
        metadata: { wilayah: job.wilayahName, period: s.period, file_name: job.fileName },
        before: { rows: s.replaced.rows, file_name: s.replaced.fileName || null },
        after: { rows: s.rows, file_name: job.fileName },
      });
    }
  } catch (err) {
    job.status = "failed";
    job.error = {
      code: KNOWN_ERRORS.has(err.code) ? err.code : "VOLUME_PROCESS_FAILED",
      message: KNOWN_ERRORS.has(err.code) ? err.message : "The file could not be processed.",
      ...(err.details ? { details: err.details } : {}),
    };
    if (!KNOWN_ERRORS.has(err.code)) console.error("[volume] job failed:", err.code || "", err.sqlMessage || err.message);
    await persist(job, true);
    await logAudit({
      ...audit,
      action: "volume.upload_failed",
      entityType: "volume_job",
      entityId: job.publicId,
      result: "failure",
      metadata: { file_name: job.fileName, wilayah: job.wilayahName, code: job.error.code },
    });
  }
}

/** Jobs for the jobs panel: live ones from memory + recent history rows. */
async function listJobs(userId, { all = false, limit = 20 } = {}) {
  let rows = [];
  try {
    rows = await query(
      `SELECT j.public_id, j.user_id, j.status, j.file_name, j.file_size, j.date_basis, j.progress_pct, j.rows_read,
              j.summary, j.error_code, j.error_message, j.created_at, j.started_at, j.finished_at,
              j.wilayah_id, w.name AS wilayah, u.username
         FROM volume_jobs j
         LEFT JOIN master_wilayah w ON w.id = j.wilayah_id
         LEFT JOIN users u ON u.id = j.user_id
        ${all ? "" : "WHERE j.user_id = ?"}
        ORDER BY j.id DESC LIMIT ?`,
      all ? [limit] : [userId, limit]
    );
  } catch (err) {
    if (!store.isMissingTable(err)) throw err;
  }
  return rows.map((r) => {
    const live = jobs.get(r.public_id);
    if (live) return { ...view(live), mine: Number(live.userId) === Number(userId), user: r.username };
    let summary = null;
    try {
      summary = r.summary ? JSON.parse(r.summary) : null;
    } catch (_) {
      summary = null;
    }
    return {
      id: r.public_id,
      status: r.status,
      fileName: r.file_name,
      fileSize: Number(r.file_size),
      wilayahId: r.wilayah_id === null ? null : Number(r.wilayah_id),
      wilayah: r.wilayah,
      dateBasis: r.date_basis,
      progress: Number(r.progress_pct),
      rowsRead: Number(r.rows_read),
      position: 0,
      summary,
      error: r.error_code ? { code: r.error_code, message: r.error_message } : null,
      createdAt: r.created_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      mine: Number(r.user_id) === Number(userId),
      user: r.username,
    };
  });
}

function getJob(publicId) {
  return jobs.get(String(publicId)) || null;
}

/** Tests: swap the worker runner / wait for the queue to drain. */
function _setRunner(fn) {
  runner = fn || defaultRunner;
}
async function _idle() {
  while (running > 0 || waiting.length) await new Promise((r) => setTimeout(r, 20));
}

module.exports = {
  TEMP_PREFIX,
  tempPath,
  removeFile,
  cleanTempDir,
  recoverJobs,
  enqueue,
  queueFull,
  listJobs,
  getJob,
  view,
  _setRunner,
  _idle,
};
