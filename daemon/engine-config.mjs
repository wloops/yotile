import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWrite, fail } from "./memory-store.mjs";

// Keep read and replace in one daemon turn so simultaneous PATCHes merge their changes.
export function updateEngineConfig(file, update, botsRoot = path.join(os.homedir(), ".yotile/bots")) {
  const stat = (name) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const unchanged = (a, b) => b && a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;
  const inside = (name, root) => {
    const relative = path.relative(root, name);
    return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep));
  };
  let raw, target, entry, parent;
  try {
    if (inside(file, botsRoot)) fail(409, "引擎配置必须位于 Bot 同步目录之外");
    target = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    entry = stat(target);
    if (!entry) fail(404, "本机尚未配置此引擎");
    parent = stat(path.dirname(target));
    const uid = BigInt(process.getuid());
    const canonicalRoot = fs.existsSync(botsRoot) ? fs.realpathSync(botsRoot) : botsRoot;
    if (!parent?.isDirectory() || parent.uid !== uid || (parent.mode & 0o022n) !== 0n ||
        !entry.isFile() || entry.nlink !== 1n || entry.uid !== uid ||
        (entry.mode & 0o022n) !== 0n || inside(target, canonicalRoot))
      fail(409, "引擎配置需要同步目录之外由本机用户维护的普通文件");
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!unchanged(entry, fs.fstatSync(fd, { bigint: true }))) fail(409, "引擎配置已变更，请重试");
      raw = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.status) throw error;
    if (error.code === "ENOENT") fail(404, "本机尚未配置此引擎");
    fail(409, "无法读取本机引擎配置");
  }
  update(raw);
  try {
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(target) ||
        !unchanged(parent, stat(path.dirname(target))) || !unchanged(entry, stat(target)))
      fail(409, "引擎配置已变更，请重试");
    atomicWrite(target, JSON.stringify(raw, null, 2) + "\n");
  } catch (error) {
    if (error.status) throw error;
    fail(409, "无法写入本机引擎配置");
  }
}
