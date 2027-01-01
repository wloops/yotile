import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { fail } from "../memory-store.mjs";

export const modulePath = (value) => typeof value === "string" && value.length <= 240 &&
  /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.mjs$/.test(value);

function safeEntry(file, directory) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) && !(stat.mode & 0o022) &&
    (!process.getuid || stat.uid === process.getuid());
}

export function checkedModule(home, module) {
  if (!modulePath(module)) fail(400, "前置触发器路径无效");
  const local = path.join(fs.realpathSync(home), ".yotile");
  const root = path.join(local, "routine-triggers");
  const file = path.join(root, module);
  const folders = [local, root];
  for (const segment of module.split("/").slice(0, -1)) folders.push(path.join(folders.at(-1), segment));
  if (!folders.every((entry) => safeEntry(entry, true)) || !safeEntry(file, false)) {
    fail(409, "前置触发器缺失，或路径、所有者、写权限无效");
  }
  return file;
}

export function listModules(home) {
  const local = path.join(fs.realpathSync(home), ".yotile");
  const root = path.join(local, "routine-triggers");
  const modules = [];
  if (!safeEntry(local, true) || !safeEntry(root, true)) return modules;
  function visit(dir, relative = "") {
    for (const { name } of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, name);
      const module = relative + name;
      if (module.length > 240) continue;
      if (modulePath(module) && safeEntry(file, false)) modules.push(module);
      else if (/^[a-zA-Z0-9_-]+$/.test(name) && safeEntry(file, true)) visit(file, module + "/");
    }
  }
  visit(root);
  return modules.sort();
}

export function precheck(home, { routine, state, now }, signal) {
  checkedModule(home, routine.precheck.module);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(new URL("./trigger-worker.mjs", import.meta.url), {
      execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let reply, failure;
    const stop = (error) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const errorOf = (message) => Object.assign(new Error(message), { status: 422 });
    const abort = () => stop(errorOf("daemon 正在关闭"));
    const timer = setTimeout(() => stop(errorOf("前置触发器超时")), 30_000).unref();
    signal.addEventListener("abort", abort, { once: true });
    child.once("message", (message) => { reply = message; });
    child.on("error", () => stop(errorOf("前置触发器启动失败")));
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failure || code !== 0 || !reply?.result) reject(failure ?? errorOf("前置触发器执行失败或返回值无效"));
      else resolve(reply.result);
    });
    child.send({ home, routine, state: state ?? null, now: now.toISOString() }, (error) => {
      if (error) stop(errorOf("前置触发器无法接收任务"));
    });
  });
}
