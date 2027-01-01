import { Worker } from "node:worker_threads";
import { fail } from "../memory-store.mjs";
import { sqliteRevision } from "./cleanup-sqlite.mjs";

export function runCleanupTask(operation, input, { signal, timeoutMs = 10 * 60_000 } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./cleanup-task.mjs", import.meta.url), { workerData: { operation, input } });
    const stop = () => { void worker.terminate(); };
    const timer = setTimeout(stop, timeoutMs).unref();
    signal?.addEventListener("abort", stop, { once: true });
    worker.once("message", ({ value, error }) => {
      if (error) reject(Object.assign(new Error(error.message), { status: error.status }));
      else resolve(value);
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      reject(Object.assign(new Error("本机清理检查未完成"), { status: 409 }));
    });
  });
}

export function cleanupWorker(options) {
  const controller = new AbortController();
  const run = (operation, input) => runCleanupTask(operation, { options, ...input }, { signal: controller.signal });
  return {
    collect: () => run("collect"),
    async inspect(request) {
      const { projectionCheck, ...evidence } = await run("inspect", { request });
      if (!projectionCheck) return evidence;
      const { t3File } = projectionCheck;
      let revision = projectionCheck.projection.revision;
      const isCurrent = () => sqliteRevision(t3File) === revision;
      return { ...evidence, isCurrent, async refreshProjection() {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (isCurrent()) return;
          revision = await run("revision", { projectionCheck });
          if (revision === null) break;
        }
        if (!isCurrent()) fail(409, "本机投影或工作区授权已变化");
      } };
    },
    close: () => controller.abort(),
  };
}
