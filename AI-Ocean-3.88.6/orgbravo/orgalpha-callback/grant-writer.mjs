import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { publishBytes } from "./callback.mjs";

// Only this worker blocks on the disk. The HTTP event loop remains available.
const workerFiles = {
  open(path, flags, mode) {
    const fd = openSync(path, flags, mode);
    return { writeFile: bytes => writeFileSync(fd, bytes), sync: () => fsyncSync(fd), close: () => closeSync(fd) };
  },
  link: linkSync,
  unlink: unlinkSync,
};

let worker, pending;
let available = false;
const { promise: writerReady, resolve: signalReady } = Promise.withResolvers();
export { writerReady };
if (isMainThread) {
  try {
    worker = new Worker(new URL(import.meta.url), { workerData: "grant-writer", env: {}, execArgv: [] });
    function stopped(error) {
      available = false;
      pending?.reject(error);
      pending = undefined;
      signalReady(false);
    }
    worker.on("error", stopped);
    worker.on("exit", code => {
      if (code) console.error("oauth_writer_exit", code);
      stopped(new Error("Grant writer stopped"));
    });
    worker.on("message", result => {
      if (result === "ready") {
        available = true;
        signalReady(true);
      } else if (pending) {
        if (result) pending.reject(Object.assign(new Error("Grant write failed"), { code: result }));
        else pending.resolve();
        pending = undefined;
      }
      worker.unref();
    });
  } catch (error) {
    console.error("oauth_writer_unavailable", error.code || error.name);
    signalReady(false);
  }
} else if (workerData === "grant-writer") {
  parentPort.on("message", async ({ directory, target, bytes }) => {
    try {
      await publishBytes(directory, target, bytes, workerFiles);
      parentPort.postMessage(null);
    } catch (error) {
      parentPort.postMessage(error.code || "EIO");
    }
  });
  parentPort.postMessage("ready");
}

// A busy/unavailable worker leaves the buffer with the caller for its async path.
// Once accepted, an uncertain result is returned as an error and never resubmitted.
export function tryPublish(directory, target, bytes) {
  if (!available || pending) return;
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    worker.ref();
    try { worker.postMessage({ directory, target, bytes }, [bytes.buffer]); }
    catch (error) { pending = undefined; worker.unref(); reject(error); }
  });
}
