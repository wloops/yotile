import { runDiskCheck } from "./disk-check.mjs";

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.once("disconnect", () => controller.abort());
process.once("message", async ({ now, checkAuthorization, ...options }) => {
  let reply;
  try {
    const authorize = checkAuthorization ? () => new Promise((resolve, reject) => {
      controller.signal.throwIfAborted();
      const abort = () => { process.off("message", onResponse); reject(controller.signal.reason); };
      function onResponse({ authorized }) {
        controller.signal.removeEventListener("abort", abort);
        if (authorized === true) resolve();
        else reject(new Error("磁盘巡检授权已撤回"));
      }
      controller.signal.addEventListener("abort", abort, { once: true });
      process.once("message", onResponse);
      process.send({ authorize: true }, (error) => { if (error) reject(error); });
    }) : undefined;
    const { report, ...result } = await runDiskCheck({ ...options, now: new Date(now), signal: controller.signal, authorize });
    reply = { result };
  } catch (error) {
    reply = { error: error.message };
  }
  if (process.connected) process.send(reply, () => process.disconnect());
});
