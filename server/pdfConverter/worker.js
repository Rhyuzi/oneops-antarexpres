"use strict";

/** Worker thread of one conversion (started by jobs.js, which also stops it). */

const { parentPort, workerData } = require("worker_threads");
const { convertZip, ConvertError } = require("./convert");

convertZip({ ...workerData, onProgress: (progress) => parentPort.postMessage({ type: "progress", progress }) })
  .then((result) => parentPort.postMessage({ type: "done", result }))
  .catch((err) =>
    parentPort.postMessage({
      type: "error",
      message: err.message,
      code: err instanceof ConvertError ? err.code : undefined,
    })
  );
