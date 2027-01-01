// Optional local disk audit for macOS and Linux.
//
// Safety invariants (see docs/maintenance.md):
// - Report-only by default. Only known T3 trace rotations in the default log directory
//   are eligible for opt-in cleanup.
// - A log is deleted only if the platform can positively confirm no process holds it open.
//   If `lsof` / `/proc` cannot answer, every candidate is skipped (fail closed).
// - Worktrees, Git repositories, sources, package caches and Bot data are measured, never touched.
// - Dry runs write nothing: no report, no trends, no state, no lock file.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanAuditField, DEFAULT_DISK_CHECK, OUTPUT_KEYS, expandHome, scanPathEntry, verifyScanPath } from "./config.mjs";

const ROTATED_TRACE_RE = /^(?:desktop|server)\.trace\.ndjson\.[1-9]\d*$/;
const KIB_PER_GIB = 1024 * 1024;
const DAY_MS = 86_400_000;
const SYSTEM_BINS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"];

export function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function realpathOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Closest existing ancestor realpath + remaining tail, so not-yet-created outputs are checked through symlinks. */
function realpathOfFuture(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
    return path.join(realpathOfFuture(path.dirname(file)), path.basename(file));
  }
}

export function commandEnv(base = process.env) {
  const merged = [];
  for (const dir of [...(base.PATH ?? "").split(":"), ...SYSTEM_BINS]) if (dir && !merged.includes(dir)) merged.push(dir);
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, PATH: merged.join(":"), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
}

/** Run a command without a shell. Never throws: `{ code, stdout, stderr }` (124 timeout, 127 not found). */
export function runCommand(cmd, args, { timeoutMs = 15_000, env, signal } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: env ?? commandEnv(), encoding: "utf8", signal },
      (error, stdout = "", stderr = "") => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        const code = error.code === "ENOENT" ? 127 : error.killed ? 124 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr: stderr || error.message });
      });
  });
}

export function parseDf(stdout) {
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error("df 输出无法解析");
  const row = lines.at(-1);
  const fields = /^(.*?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+%)\s+(.+)$/.exec(row);
  if (!fields) throw new Error("df 行无法解析: " + row);
  const [, filesystem, total, used, avail, capacity, mount] = fields;
  const ints = [total, used, avail].map(Number);
  if (!ints.every(Number.isSafeInteger)) throw new Error("df 数值无法解析: " + lines[lines.length - 1]);
  return { filesystem, totalKib: ints[0], usedKib: ints[1], availKib: ints[2], capacity, mount };
}

export async function dfVolume(target, { run = runCommand } = {}) {
  const result = await run("df", ["-kP", target], { timeoutMs: 10_000 });
  if (result.code !== 0) throw new Error(`df -kP ${target} 失败: ${(result.stderr || result.stdout).trim()}`);
  return parseDf(result.stdout);
}

export async function duKib(target, timeoutMs, { run = runCommand } = {}) {
  const result = await run("du", ["-Psk", target], { timeoutMs });
  const match = /^(\d+)\s/m.exec(result.stdout.trim().split("\n").pop() ?? "");
  if (result.code === 0 && match) return { kib: Number(match[1]) };
  if (result.code === 124) return { kib: null, error: `超时（>${Math.round(timeoutMs / 1000)}s）` };
  if (match) return { kib: Number(match[1]), warning: "部分子目录不可读，结果偏小" };
  return { kib: null, error: (result.stderr || `exit ${result.code}`).trim().split("\n")[0] };
}

export function fmtKib(kib) {
  if (kib === null || kib === undefined) return "N/A";
  if (Math.abs(kib) >= KIB_PER_GIB) return (kib / KIB_PER_GIB).toFixed(2) + " GiB";
  if (Math.abs(kib) >= 1024) return (kib / 1024).toFixed(1) + " MiB";
  return kib + " KiB";
}

const missing = (error) => error.code === "ENOENT" || error.code === "ESRCH";
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sameEntry = (a, b) => a && b && identity(a) === identity(b) && a.ctimeNs === b.ctimeNs;

function isPrivateDirectory(entry) {
  return entry?.isDirectory() && entry.uid === BigInt(process.getuid()) && (entry.mode & 0o022n) === 0n;
}

function resolveLogsDir(logsDir, home, protectedRoots) {
  const directory = stat(logsDir);
  if (!directory?.isDirectory()) throw new Error(`日志目录不存在或不是普通目录: ${logsDir}`);
  const realDir = fs.realpathSync.native(logsDir);
  const canonicalHome = fs.realpathSync.native(home);
  if (realDir === canonicalHome || !isInside(realDir, canonicalHome) || protectedRoots.some((root) =>
    isInside(realDir, root) || isInside(root, realDir))) throw new Error(`日志目录越界或与受保护目录重叠: ${logsDir}`);
  const relative = path.relative(path.resolve(home), logsDir);
  const canonical = path.join(canonicalHome, relative);
  const defaultDir = path.join(canonicalHome, ".t3/userdata/logs");
  const parents = [realDir, path.dirname(realDir), path.dirname(path.dirname(realDir))];
  const canClean = canonical === realDir && realDir === defaultDir && isPrivateDirectory(stat(canonicalHome)) && parents.every((dir) =>
    isPrivateDirectory(stat(dir)) && !stat(path.join(dir, ".git")));
  return { realDir, identity: identity(directory), canClean };
}

function candidate(file, { realDir, cutoffMs }) {
  if (path.dirname(file) !== realDir || !ROTATED_TRACE_RE.test(path.basename(file))) return null;
  const entry = stat(file);
  if (!entry?.isFile() || entry.nlink !== 1n || Number(entry.mtimeMs) >= cutoffMs) return null;
  return entry;
}

/** A verified result requires process visibility. Disappearing processes and descriptors are expected. */
export async function detectOpenFiles(files, { platform = process.platform, run = runCommand, procRoot = "/proc" } = {}) {
  const open = new Set();
  if (!files.length) return { verified: true, open };
  const fail = (reason) => ({ verified: false, open, reason });
  try {
    const wanted = new Map();
    for (const file of files) {
      const entry = stat(file);
      if (!entry?.isFile() || entry.nlink !== 1n || wanted.has(identity(entry)))
        return fail("核验占用时日志文件已变更");
      wanted.set(identity(entry), file);
    }
    if (platform === "linux") {
      const mounts = fs.readFileSync(path.join(procRoot, "self", "mountinfo"), "utf8");
      const proc = mounts.split("\n").find((line) => line.split(" ")[4] === "/proc" && line.includes(" - proc "));
      const listedPids = proc && fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
      if (!listedPids?.includes(String(process.pid)) || /(?:[ ,])hidepid=(?!0(?:[,\s]|$)|off(?:[,\s]|$))/.test(proc))
        return fail("/proc 的进程可见性无法确认");
      for (const pid of listedPids) {
        const folder = path.join(procRoot, pid, "fd");
        let fds;
        try {
          fds = fs.readdirSync(folder);
        } catch (error) {
          if (missing(error)) continue;
          throw error;
        }
        for (const fd of fds) {
          try {
            const target = identity(fs.statSync(path.join(folder, fd), { bigint: true }));
            if (wanted.has(target)) open.add(wanted.get(target));
          } catch (error) {
            if (!missing(error)) throw error;
          }
        }
      }
    } else if (platform === "darwin") {
      const processes = await run("/bin/ps", ["-axo", "pid=,stat="], { timeoutMs: 10_000 });
      if (processes.code !== 0 || !processes.stdout.trim()) return fail("无法读取进程清单");
      const listing = await run("/usr/sbin/lsof", ["-n", "-P", "-F0pfDi"], { timeoutMs: 15_000 });
      if (listing.code !== 0 || listing.stderr.trim() || !listing.stdout.trim()) return fail("lsof 未能完整读取打开的文件");
      const seen = new Set();
      let device;
      if (!listing.stdout.endsWith("\0\n")) return fail("lsof 输出不完整");
      for (const field of listing.stdout.split("\0")) {
        if (field === "\n") continue;
        const value = field.replace(/^\n/, "");
        if (value === "fNOFD") return fail("lsof 无法读取进程文件描述符");
        if (value.startsWith("p")) seen.add(Number(value.slice(1)));
        if (value.startsWith("f")) device = undefined;
        if (/^D0x[\da-f]+$/i.test(value)) device = BigInt(value.slice(1));
        if (device !== undefined && /^i\d+$/.test(value)) {
          const target = `${device}:${value.slice(1)}`;
          if (wanted.has(target)) open.add(wanted.get(target));
        }
      }
      if (!seen.has(process.pid)) return fail("lsof 无法确认当前进程可见");
      for (const line of processes.stdout.trim().split("\n")) {
        const [pid, status] = line.trim().split(/\s+/);
        if (!/^\d+$/.test(pid) || !status) return fail("进程清单格式无效");
        if (status.startsWith("Z") || seen.has(Number(pid))) continue;
        try {
          process.kill(Number(pid), 0);
          return fail("lsof 无法查看所有仍在运行的进程");
        } catch (error) {
          if (!missing(error)) return fail("lsof 无法查看所有仍在运行的进程");
        }
      }
    } else return fail("当前平台无法确认打开的文件");
    return { verified: true, open };
  } catch (error) {
    return fail(error.message);
  }
}

async function inspectLogs(config, { home, protectedRoots, now, mode, detect, platform, signal, authorize }) {
  const result = { mode, eligible: [], deleted: [], skipped: [], failed: [], cleanableLogs: { count: 0, bytes: 0 }, verified: false };
  const cutoffMs = now.getTime() - config.logRetentionDays * DAY_MS;
  let fd;
  try {
    const directory = resolveLogsDir(config.t3LogsDir, home, protectedRoots);
    const { realDir } = directory;
    fd = fs.openSync(realDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    if (identity(fs.fstatSync(fd, { bigint: true })) !== directory.identity) throw new Error("日志目录扫描前已变更");
    const candidates = fs.readdirSync(realDir).sort().flatMap((name) => {
      const file = path.join(realDir, name);
      const entry = candidate(file, { realDir, cutoffMs });
      return entry ? [{ file, entry }] : [];
    });
    if (!candidates.length) {
      result.verified = directory.canClean;
      return result;
    }
    if (!directory.canClean) {
      result.skipped.push("该目录仅供巡检，清理仅适用于安全校验通过的默认 T3 日志目录");
    }
    const detection = directory.canClean ? await detect(candidates.map(({ file }) => file)) : null;
    result.verified = detection?.verified === true;
    signal?.throwIfAborted();
    if (detection && mode !== "clean-logs") {
      const currentDir = resolveLogsDir(config.t3LogsDir, home, protectedRoots);
      if (!currentDir.canClean || currentDir.identity !== directory.identity) throw new Error("日志目录在检查期间变更");
    }
    for (const { file, entry } of candidates) {
      if (detection?.open.has(file)) {
        result.skipped.push(`${file}: 文件仍被进程打开`);
        continue;
      }
      if (detection && !detection.verified) {
        result.skipped.push(`${file}: 无法确认未被进程打开（${detection.reason}）`);
        continue;
      }
      const item = { path: file, bytes: Number(entry.size) };
      if (mode !== "clean-logs" || !detection) {
        result.eligible.push(item);
        if (detection?.verified && sameEntry(candidate(file, { realDir, cutoffMs }), entry)) {
          result.cleanableLogs.count++;
          result.cleanableLogs.bytes += item.bytes;
        }
        continue;
      }
      try {
        // Linux can bind the unlink to the opened directory, but neither platform can
        // make the process and inode checks atomic with unlink.
        const beforeCheck = candidate(file, { realDir, cutoffMs });
        if (!sameEntry(beforeCheck, entry)) {
          result.skipped.push(file + ": 日志文件在检查期间变更");
          continue;
        }
        const finalCheck = await detect([file]);
        signal?.throwIfAborted();
        if (finalCheck.open.has(file) || !finalCheck.verified) {
          result.skipped.push(file + (finalCheck.open.has(file) ? ": 删除前检测到文件仍被进程打开" :
            ": 删除前无法确认进程占用（" + finalCheck.reason + "）"));
          continue;
        }
        await authorize?.();
        const currentDir = resolveLogsDir(config.t3LogsDir, home, protectedRoots);
        const current = candidate(file, { realDir, cutoffMs });
        if (!currentDir.canClean || currentDir.identity !== directory.identity || !current ||
            !sameEntry(current, entry)) {
          result.skipped.push(`${file}: 日志文件或目录在检查期间变更`);
          continue;
        }
        const target = platform === "linux" ? path.join("/proc/self/fd", String(fd), path.basename(file)) : file;
        const targetEntry = stat(target);
        if (!sameEntry(targetEntry, entry)) {
          result.skipped.push(file + ": 日志文件在删除前变更");
          continue;
        }
        fs.unlinkSync(target);
        result.deleted.push(item);
      } catch (error) {
        signal?.throwIfAborted();
        result.failed.push(`${file}: ${error.message}`);
      }
    }
  } catch (error) {
    result.verified = false;
    result.skipped.push(error.message);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return result;
}

/** Current working directories of this user's processes, used to flag busy worktrees. */
export async function collectProcessCwds({ platform = process.platform, run = runCommand, procRoot = "/proc" } = {}) {
  const cwds = new Set();
  const warnings = [];
  if (platform === "linux") {
    try {
      for (const pid of fs.readdirSync(procRoot)) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          cwds.add(fs.readlinkSync(path.join(procRoot, pid, "cwd")));
        } catch {
          // not ours or exited
        }
      }
    } catch (error) {
      warnings.push(`/proc 不可读，无法标记占用中的 worktree: ${error.message}`);
    }
    return { cwds, warnings };
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null;
  const result = await run("lsof", ["-w", "-n", "-P", "-a", ...(uid ? ["-u", uid] : []), "-d", "cwd", "-F", "n"], { timeoutMs: 15_000 });
  if (result.code === 127) warnings.push("未找到 lsof，无法标记占用中的 worktree");
  else if (result.code !== 0 && result.stdout.trim() === "") warnings.push(`lsof cwd 检查失败: ${result.stderr.trim().split("\n")[0]}`);
  for (const line of result.stdout.split("\n")) if (line.startsWith("n/")) cwds.add(line.slice(1));
  return { cwds, warnings };
}

function parseStatusBranch(line) {
  // "## main...origin/main [ahead 1, behind 2]" | "## HEAD (no branch)" | "## No commits yet on main"
  const text = line.slice(3);
  if (text.startsWith("HEAD (no branch)")) return { branch: "(detached)", upstream: null, ahead: 0, behind: 0 };
  const initial = /^No commits yet on (.+)$/.exec(text);
  if (initial) return { branch: initial[1], upstream: null, ahead: 0, behind: 0 };
  const m = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(text);
  const info = m?.[3] ?? "";
  return {
    branch: m?.[1] ?? text,
    upstream: m?.[2] ?? null,
    ahead: Number(/ahead (\d+)/.exec(info)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(info)?.[1] ?? 0),
    upstreamGone: info.includes("gone"),
  };
}

async function inspectWorktree(dir, { duTimeoutMs, cwds, run }) {
  const failures = [];
  const realDir = realpathOr(dir);
  const info = {
    path: dir, project: path.basename(path.dirname(dir)), name: path.basename(dir), kind: "worktree",
    orphan: false, locked: false, busy: false, kib: null, branch: null, head: "", lastCommit: "",
    upstream: null, ahead: 0, behind: 0, dirtyCount: null,
  };
  const gitEntry = fs.lstatSync(path.join(dir, ".git"));
  if (!gitEntry.isDirectory() && !gitEntry.isFile()) throw new Error(".git 不是普通文件或目录");
  if (gitEntry?.isDirectory()) info.kind = "repo";
  else {
    const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"))?.[1]?.trim();
    const gitDir = pointer ? path.resolve(dir, pointer) : null;
    info.orphan = !gitDir || !fs.existsSync(gitDir);
    info.locked = Boolean(gitDir && fs.existsSync(path.join(gitDir, "locked")));
  }
  for (const cwd of cwds) if (isInside(cwd, realDir)) info.busy = true;
  const size = await duKib(dir, duTimeoutMs, { run });
  info.kib = size.kib;
  if (size.error || size.warning) failures.push(`du ${dir}: ${size.error ?? size.warning}`);
  if (info.orphan) return { info, failures };
  const env = { ...commandEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
  const gitArgs = ["--no-pager", "--no-optional-locks", "--no-lazy-fetch", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", "-C", dir];
  // Ask Git to resolve the effective config, including worktree config and conditional includes.
  const settings = await run("git", [...gitArgs, "config", "--null", "--name-only", "--list", "--includes"], { env, timeoutMs: 10_000 });
  if (settings.code !== 0) {
    failures.push(`git config ${dir}: 无法检查仓库配置，跳过工作区状态`);
    return { info, failures };
  }
  if (settings.stdout.split("\0").some((key) => /^(?:filter\.[\s\S]*\.(?:clean|smudge|process)|diff\.external|diff\.[\s\S]*\.(?:command|textconv))$/i.test(key))) {
    info.statusSkipped = "skipped_custom_filter";
    return { info, failures };
  }
  const status = await run("git", [...gitArgs, "status", "--porcelain=v1", "-b", "--untracked-files=normal", "--ignore-submodules=all"], { env, timeoutMs: 20_000 });
  if (status.code === 0) {
    const lines = status.stdout.split("\n").filter((l) => l.trim());
    if (lines[0]?.startsWith("## ")) Object.assign(info, parseStatusBranch(lines.shift()));
    info.dirtyCount = lines.length;
  } else failures.push(`git status ${dir}: ${status.stderr.trim().split("\n")[0]}`);
  const log = await run("git", [...gitArgs, "log", "-1", "--no-show-signature", "--format=%h %cs"], { env, timeoutMs: 10_000 });
  if (log.code === 0) [info.head = "", info.lastCommit = ""] = log.stdout.trim().split(" ");
  return { info, failures };
}

/** Read-only scan of `<root>/<project>/<worktree>` (or `<root>/<worktree>`) directories that contain `.git`. */
export async function scanWorktrees(roots, { duTimeoutMs = 15_000, cwds = new Set(), run = runCommand, extraRoots = [] } = {}) {
  const items = [];
  const failures = [];
  const skipped = [];
  const seen = new Set();
  const hasGit = (dir) => Boolean(fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false }));
  const childDirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => path.join(dir, e.name)).sort();
    } catch (error) {
      failures.push(`读取 ${dir} 失败: ${error.message}`);
      return [];
    }
  };
  for (const root of roots) {
    const checked = extraRoots.includes(root);
    const directory = (dir) => checked ? scanPathEntry(dir) : fs.statSync(dir, { throwIfNoEntry: false });
    let st;
    try {
      st = directory(root);
    } catch (error) {
      failures.push(`读取 ${root} 失败: ${error.message}`);
      continue;
    }
    if (!st?.isDirectory()) {
      skipped.push(`worktree 目录不存在: ${root}`);
      continue;
    }
    const found = [];
    const discover = (dir, depth) => {
      try {
        if (checked && !directory(dir)?.isDirectory()) return;
        if (hasGit(dir)) found.push(dir);
        else if (depth > 0) for (const child of childDirs(dir)) discover(child, depth - 1);
      } catch (error) {
        failures.push(`读取 ${dir} 失败: ${error.message}`);
      }
    };
    discover(root, 2);
    for (const dir of found) {
      try {
        const original = checked ? directory(dir) : null;
        if (checked && !original?.isDirectory()) throw new Error("巡检目录已变更");
        const key = realpathOr(dir);
        if (seen.has(key)) continue;
        const checkedRun = original ? async (...args) => {
          verifyScanPath(dir, original);
          const result = await run(...args);
          verifyScanPath(dir, original);
          return result;
        } : run;
        const { info, failures: f } = await inspectWorktree(dir, { duTimeoutMs, cwds, run: checkedRun });
        seen.add(key);
        items.push(info);
        failures.push(...f);
      } catch (error) {
        failures.push(`检查 ${dir} 失败: ${error.message}`);
      }
    }
  }
  return { items, failures, skipped };
}

export function defaultCacheTargets(home, platform = process.platform) {
  const common = [
    ["bun_install_cache", ".bun/install/cache"],
    ["npm_cacache", ".npm/_cacache"],
    ["npm_npx", ".npm/_npx"],
    ["uv_cache", ".cache/uv"],
    ["cargo_registry", ".cargo/registry"],
    ["t3_worktrees", ".t3/worktrees"],
    ["t3_userdata", ".t3/userdata"],
    ["t3_logs", ".t3/userdata/logs"],
  ];
  const specific = platform === "darwin"
    ? [["pnpm_store", "Library/pnpm/store"], ["pnpm_cache", "Library/Caches/pnpm"], ["bun_lib_cache", "Library/Caches/bun"],
      ["yarn_cache", "Library/Caches/Yarn"], ["homebrew_cache", "Library/Caches/Homebrew"], ["xcode_derived_data", "Library/Developer/Xcode/DerivedData"]]
    : [["pnpm_store", ".local/share/pnpm/store"], ["pnpm_cache", ".cache/pnpm"], ["yarn_cache", ".cache/yarn"]];
  return [...specific, ...common].map(([key, rel]) => ({ key, path: path.join(home, rel) }));
}

export async function measureCaches(targets, { duTimeoutMs = 15_000, run = runCommand } = {}) {
  const measured = [];
  const skipped = [];
  const failures = [];
  for (const { key, path: target, extra } of targets) {
    try {
      const original = extra ? scanPathEntry(target) : null;
      if (extra ? !original : !fs.existsSync(target)) {
        skipped.push(`${key}: 不存在 (${target})`);
        continue;
      }
      const timeout = key === "pnpm_store" ? Math.max(duTimeoutMs * 4, 60_000) : duTimeoutMs;
      const size = await duKib(target, timeout, { run });
      if (original) verifyScanPath(target, original);
      if (size.error || size.warning) failures.push(`${key} (${target}): ${size.error ?? size.warning}`);
      measured.push({ key, path: target, kib: size.kib });
    } catch (error) {
      failures.push(`${key} (${target}): ${error.message}`);
    }
  }
  return { measured, skipped, failures };
}

function readMonthlyTrends(text) {
  if (text === null) return [];
  const records = text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (!records.length || records.some((record) => !record || !/^\d{4}-\d{2}$/.test(record.month) ||
      !Number.isSafeInteger(record.availKib) || typeof record.mount !== "string"))
    throw new Error("月度趋势文件格式无效");
  return records;
}

/** Retain the low-space flag until the available space reaches the recovery threshold. */
export function computeAlert(previouslyAlerted, availKib, thresholdGiB, hysteresisGiB) {
  const availGiB = availKib / KIB_PER_GIB;
  const recovery = thresholdGiB + hysteresisGiB;
  if (availGiB < thresholdGiB) {
    return previouslyAlerted
      ? { alerted: true, event: `持续低于阈值（${availGiB.toFixed(2)} GiB < ${thresholdGiB} GiB）` }
      : { alerted: true, event: `首次跌破阈值（${availGiB.toFixed(2)} GiB < ${thresholdGiB} GiB）` };
  }
  if (previouslyAlerted && availGiB < recovery)
    return { alerted: true, event: `处于缓冲区间（${availGiB.toFixed(2)} GiB，恢复需 ≥ ${recovery} GiB）` };
  if (previouslyAlerted) return { alerted: false, event: `已恢复并重置告警（${availGiB.toFixed(2)} GiB ≥ ${recovery} GiB）` };
  return { alerted: false, event: "正常" };
}

/** The empty directory is the lease. Keep an abandoned lease for an operator to verify and remove. */
function acquireLock(file, stateTarget) {
  const created = new Map();
  for (const { dir, entry } of [...stateTarget.parents].reverse()) {
    if (entry) continue;
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST" || !isPrivateDirectory(stat(dir))) throw error;
    }
    created.set(dir, stat(dir));
  }
  if (!isPrivateDirectory(stat(path.dirname(file)))) throw new Error("巡检锁父目录不安全");
  try {
    fs.mkdirSync(file, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  const locked = identity(stat(file));
  return { created, release() {
    const current = stat(file);
    if (current?.isDirectory() && identity(current) === locked) fs.rmdirSync(file);
  } };
}

function checkOutput(file, protectedRoots) {
  const resolved = realpathOfFuture(file);
  if (protectedRoots.some((root) => isInside(file, root) || isInside(resolved, root)))
    throw new Error(`巡检输出不得写入受保护路径: ${file}`);
  for (const target of new Set([file, resolved])) {
    for (let parent = path.dirname(target); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (stat(path.join(parent, ".git"))) throw new Error(`巡检输出不得写入 Git 工作目录: ${file}`);
    }
  }
  const current = stat(file);
  if (current && (!current.isFile() || current.nlink !== 1n)) throw new Error(`巡检输出必须是无链接的普通文件: ${file}`);
  return resolved;
}

function snapshotOutput(file, protectedRoots) {
  const resolved = checkOutput(file, protectedRoots);
  const parents = [];
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const entry = stat(dir);
    if (entry && !isPrivateDirectory(entry)) {
      throw new Error(`巡检输出父目录须由当前用户独占写入且不能是符号链接: ${dir}`);
    }
    parents.push({ dir, entry });
    if (entry) break;
  }
  if (resolved !== path.join(fs.realpathSync.native(parents.at(-1).dir), path.relative(parents.at(-1).dir, file)))
    throw new Error(`巡检输出路径不一致: ${file}`);
  return { file, resolved, parents, entry: stat(file) };
}

function readOutput({ file, entry }) {
  if (!entry) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameEntry(entry, fs.fstatSync(fd, { bigint: true }))) throw new Error(`巡检输出在读取前变更: ${file}`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function verifyOutput({ file, resolved, parents, entry }, protectedRoots) {
  if (snapshotOutput(file, protectedRoots).resolved !== resolved) throw new Error(`巡检输出路径在扫描期间变更: ${file}`);
  for (const original of parents) {
    const parent = stat(original.dir);
    if (original.entry ? !isPrivateDirectory(parent) || identity(original.entry) !== identity(parent) : parent)
      throw new Error(`巡检输出父目录在扫描期间变更: ${original.dir}`);
  }
  const current = stat(file);
  if (entry ? !sameEntry(entry, current) : current) throw new Error(`巡检输出在扫描期间变更: ${file}`);
}

function writeOutputs(outputs, contents, protectedRoots) {
  for (const target of outputs) verifyOutput(target, protectedRoots);
  // Create only paths that were absent throughout the scan, from the nearest existing parent down.
  const created = new Map();
  for (const { parents } of outputs) {
    for (const { dir, entry } of [...parents].reverse()) {
      if (entry || created.has(dir)) continue;
      fs.mkdirSync(dir, { mode: 0o700 });
      created.set(dir, stat(dir));
    }
  }
  for (const [i, target] of outputs.entries()) {
    const { file, resolved, entry } = target;
    const ready = { ...target, parents: target.parents.map((parent) => ({ ...parent, entry: parent.entry ?? created.get(parent.dir) })) };
    const tmp = path.join(path.dirname(resolved), "." + path.basename(file) + "." + randomUUID() + ".tmp");
    verifyOutput(ready, protectedRoots);
    const fd = fs.openSync(tmp, "wx", 0o600);
    const tempIdentity = identity(fs.fstatSync(fd, { bigint: true }));
    try {
      fs.writeFileSync(fd, contents[i]);
      verifyOutput(ready, protectedRoots);
      if (entry) fs.renameSync(tmp, resolved);
      else fs.linkSync(tmp, resolved);
    } finally {
      fs.closeSync(fd);
      const remaining = stat(tmp);
      if (remaining && identity(remaining) === tempIdentity) fs.unlinkSync(tmp);
    }
  }
}

const REPORT_HEADER = "# Yotile 磁盘巡检与待确认清单";
const MAX_REPORT_BYTES = 256 * 1024;
const reportVersionPattern = /^[a-f0-9-]{36}$/;
const reportDigest = (text, truncated) => createHash("sha256").update(truncated ? "1" : "0").update(text).digest("hex");
export const emptyDiskCheckReport = Object.freeze({ report: null, reportVersion: null, reportScan: null, generatedAt: null });

function auditPaths(config, home, platform, protectedRoots) {
  const defaultTargets = defaultCacheTargets(home, platform);
  const roots = [expandHome("~/.yotile/bots", home), expandHome(DEFAULT_DISK_CHECK.worktreeDirs[0], home),
    ...config.worktreeDirs, ...defaultTargets.filter(({ key }) => !key.startsWith("t3_")).map((target) => target.path),
    ...Object.values(config.extraCachePaths), ...protectedRoots];
  const protectedPaths = roots.flatMap((root) => [root, realpathOr(root)]);
  const outputProtected = [...protectedPaths, config.t3LogsDir, expandHome(DEFAULT_DISK_CHECK.t3LogsDir, home),
    ...defaultTargets.map((target) => target.path)]
    .flatMap((root) => [root, realpathOr(root)]);
  return { defaultTargets, protectedPaths, outputProtected };
}

function readAuditOutput(config, key, { home = os.homedir(), platform = process.platform, protectedRoots = [] }, limit) {
  const { outputProtected } = auditPaths(config, home, platform, protectedRoots);
  const target = snapshotOutput(config[key], outputProtected);
  const { entry, resolved } = target;
  if (!entry) return null;
  if (entry.uid !== BigInt(process.getuid()) || (entry.mode & 0o022n) !== 0n)
    throw new Error("巡检输出权限不安全");
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameEntry(entry, fs.fstatSync(fd, { bigint: true }))) throw new Error("巡检输出在读取前变更");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    verifyOutput(target, outputProtected);
    const truncated = length > limit;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.min(length, limit)), { stream: truncated });
    return { text, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

export function readDiskCheckReport(config, options = {}) {
  try { return pairedReport(config, options); }
  catch (error) {
    if (error.code === "REPORT_CHANGED") return pairedReport(config, options);
    throw error;
  }
}

function pairedReport(config, options) {
  const saved = readDiskCheckState(config, options);
  const report = readAuditOutput(config, "reportPath", options, MAX_REPORT_BYTES);
  if (report && report.text.split("\n", 1)[0] !== REPORT_HEADER) throw new Error("报告格式无效");
  if (!report || !saved?.reportVersion || !saved.reportScan.reportReference) return emptyDiskCheckReport;
  // The worker and CLI publish report and state in separate renames. Pair by version and content.
  if (report.text.split("\n", 2)[1] !== "- 报告版本: " + saved.reportVersion ||
      reportDigest(report.text, report.truncated) !== saved.reportDigest)
    throw Object.assign(new Error("报告版本已变更，请重试"), { code: "REPORT_CHANGED" });
  return { report: report.text, reportVersion: saved.reportVersion, reportScan: saved.reportScan, generatedAt: saved.generatedAt };
}

export function readDiskCheckState(config, options = {}) {
  const state = readAuditOutput(config, "statePath", options, 2 * 1024 * 1024);
  if (!state) return null;
  if (state.truncated) throw new Error("巡检状态超过大小上限");
  const { lastRunAt, alerted, lastSummary, reportVersion, reportDigest, generatedAt } = JSON.parse(state.text);
  // Older state files only have the alert and timestamp.
  if (typeof lastRunAt !== "string" || !Number.isFinite(Date.parse(lastRunAt)) || typeof alerted !== "boolean" ||
      (reportVersion !== undefined && (typeof reportVersion !== "string" || !reportVersionPattern.test(reportVersion) ||
        !/^[a-f0-9]{64}$/.test(reportDigest ?? "") || typeof generatedAt !== "string" || !Number.isFinite(Date.parse(generatedAt)))))
    throw new Error("巡检状态文件格式无效");
  const { availKib, capacity } = lastSummary ?? {};
  const home = options.home ?? os.homedir();
  const storedReport = lastSummary?.reportPath === undefined || lastSummary.reportPath === config.reportPath;
  const reportScan = { startedAt: new Date(lastRunAt).toISOString(), dryRun: false, lowSpace: alerted,
    availKib: Number.isSafeInteger(availKib) ? availKib : null,
    capacity: typeof capacity === "string" && /^\d{1,4}%$/.test(capacity) ? capacity : null,
    ...diskScanDetails(lastSummary, home), reportReference: !storedReport || !lastSummary?.reportMetadataNumbered ? null :
      config.reportPath === expandHome(DEFAULT_DISK_CHECK.reportPath, home) ? "default" : "configured" };
  return { reportScan, reportVersion: storedReport ? reportVersion ?? null : null,
    reportDigest, generatedAt: generatedAt ?? null };
}

export function readLastDiskScan(config, options) {
  return readDiskCheckState(config, options)?.reportScan ?? null;
}

const MAX_SUMMARY_ITEMS = 100;
const nat = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const byAuditSize = (a, b) => (nat(b.kib) ?? -1) - (nat(a.kib) ?? -1);

function numberedItems(items) {
  return [...items].sort(byAuditSize).map((item, index) => ({ ...item, number: index + 1 }));
}

function summaryText(value, home) {
  if (typeof value !== "string" || !value || value.length > 1024) return null;
  const relative = value === home || value.startsWith(home + path.sep) ? "~" + value.slice(home.length) : value;
  return cleanAuditField(relative);
}

export function diskScanDetails(summary, home) {
  const { cleanableLogs, logOccupancyVerified, advisory, thresholdGiB, mode } = summary ?? {};
  const list = (items, project) => (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item.path === "string")
    .sort(byAuditSize)
    .slice(0, MAX_SUMMARY_ITEMS).map((item) => ({ number: nat(item.number), path: summaryText(item.path, home) ?? "[路径已省略]",
      kib: nat(item.kib), ...project(item) }));
  return {
    mode: ["dry-run", "report", "clean-logs"].includes(mode) ? mode : null,
    thresholdGiB: Number.isFinite(thresholdGiB) && thresholdGiB >= 0 ? thresholdGiB : null,
    cleanableLogs: nat(cleanableLogs?.count) !== null && nat(cleanableLogs?.bytes) !== null
      ? { count: cleanableLogs.count, bytes: cleanableLogs.bytes } : null,
    logOccupancyVerified: typeof logOccupancyVerified === "boolean" ? logOccupancyVerified : null,
    advisory: advisory ? {
      worktrees: list(advisory.worktrees, (item) => ({ branch: summaryText(item.branch, home), dirtyCount: nat(item.dirtyCount),
        ahead: nat(item.ahead), behind: nat(item.behind), hasUpstream: item.hasUpstream === true || Boolean(item.upstream),
        upstreamGone: item.upstreamGone === true, busy: item.busy === true, locked: item.locked === true,
        orphan: item.orphan === true, kind: item.kind === "repo" ? "repo" : "worktree" })),
      caches: list(advisory.caches, (item) => ({ key: summaryText(item.key, home) })),
      worktreeCount: nat(advisory.worktreeCount) ?? 0,
      cacheCount: nat(advisory.cacheCount) ?? 0,
    } : null,
  };
}

function localIso(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (n) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(offset / 60)}:${pad(offset % 60)}`;
}

export function renderReport(r) {
  const lines = [];
  const mode = r.dryRun ? "DRY-RUN（只读演练：零删除，未写报告/趋势/状态）"
    : r.logs.mode === "clean-logs" ? "RUN（仅清理过期且未打开的 T3 轮转日志）" : "RUN（只读巡检，刷新报告）";
  lines.push(REPORT_HEADER);
  if (r.reportVersion) lines.push("- 报告版本: " + r.reportVersion);
  lines.push(`- 完成时间: ${localIso(r.now)}`);
  lines.push(`- 主机/平台: ${r.hostname} (${r.platform})`);
  lines.push(`- 运行模式: ${mode}`);
  lines.push(`- 目标卷: ${r.dfAfter.mount} (${r.dfAfter.filesystem})`);
  const diff = r.dfAfter.availKib - r.dfBefore.availKib;
  lines.push(`- 卷可用空间: ${fmtKib(r.dfAfter.availKib)}（已用 ${r.dfAfter.capacity}）` +
    (r.logs.deleted.length ? `，清理前 ${fmtKib(r.dfBefore.availKib)}，净变化 ${diff >= 0 ? "+" : ""}${fmtKib(diff)}` : ""));
  lines.push(`- 低空间告警（阈值 ${r.config.thresholdGiB} GiB）: ${r.alert.event}`);

  lines.push("", `## 1. T3 轮转日志（>${r.config.logRetentionDays} 天）`);
  const listed = r.logs.deleted.length ? r.logs.deleted : r.logs.eligible;
  const verb = r.logs.deleted.length ? "已删除" : "过期候选";
  lines.push(`- 已核验可清理（尚未删除）：${r.logs.cleanableLogs.count} 个，${fmtKib(Math.round(r.logs.cleanableLogs.bytes / 1024))}`);
  if (listed.length) {
    const bytes = listed.reduce((sum, item) => sum + item.bytes, 0);
    lines.push(`- ${verb} ${listed.length} 个文件，合计 ${fmtKib(Math.round(bytes / 1024))}：`);
    for (const item of listed) lines.push(`  - ${item.path} (${fmtKib(Math.round(item.bytes / 1024))})`);
  } else lines.push(`- 无${r.logs.mode === "clean-logs" ? "可清理" : "符合条件的"}文件。`);

  lines.push("", "## 2. 开发缓存与大目录快照（只读，绝不自动删除）");
  for (const c of r.caches.measured)
    lines.push(`- cache #${c.number} | ${fmtKib(c.kib).padStart(10)} | ${c.key} | ${c.path}`);
  if (!r.caches.measured.length) lines.push("- 无已存在的缓存目录。");
  if (r.trends.length) {
    lines.push("", "### 月度趋势（最近 6 个月）");
    for (const t of r.trends.slice(-6))
      lines.push(`- ${t.month} (${t.date}): 可用 ${fmtKib(t.availKib)} (${t.capacity}) | pnpm_store=${fmtKib(t.pnpmStoreKib)} | t3_worktrees=${fmtKib(t.t3WorktreesKib)} | t3_userdata=${fmtKib(t.t3UserdataKib)} | worktrees=${t.worktreeCount ?? "N/A"}`);
  }

  lines.push("", "## 3. Worktree 待确认清单（绝不自动删除）");
  lines.push("> 删除任意项前请实时复查 `git status`、忽略文件（如 .env*）、未推送提交与对应 T3 线程是否已结案。");
  const wts = r.worktrees.items;
  const isProtected = (w) => w.busy || w.locked || w.orphan || w.dirtyCount === null;
  const groups = [
    ["3.1 未发现进程占用，存在未提交改动", wts.filter((w) => !isProtected(w) && w.dirtyCount > 0)],
    ["3.2 未发现进程占用，工作区干净", wts.filter((w) => !isProtected(w) && w.dirtyCount === 0)],
    ["3.3 保护/跳过项（进程占用、已锁定、gitdir 丢失或状态未知）", wts.filter(isProtected)],
  ];
  const format = (w) => {
    const flags = [];
    if (w.busy) flags.push("BUSY");
    if (w.locked) flags.push("LOCKED");
    if (w.orphan) flags.push("ORPHAN(gitdir 丢失)");
    flags.push(w.statusSkipped ?? (w.dirtyCount === null ? "状态未知" : w.dirtyCount ? `dirty=${w.dirtyCount}` : "clean"));
    if (w.ahead) flags.push(`未推送 ${w.ahead}`);
    if (w.upstreamGone) flags.push("上游分支已删除");
    else if (!w.upstream && !w.orphan) flags.push("无上游");
    if (w.kind === "repo") flags.push("主仓库");
    return `- worktree #${w.number} | ${fmtKib(w.kib).padStart(10)} | ${w.project}/${w.name} (${w.branch ?? "?"} @ ${w.head || "?"} ${w.lastCommit}) | ${flags.join(", ")} | ${w.path}`;
  };
  for (const [title, list] of groups) {
    lines.push("", `### ${title}（共 ${list.length} 个）`);
    if (list.length) for (const w of list) lines.push(format(w));
    else lines.push("- 无");
  }

  lines.push("", "## 4. 警告、跳过与失败记录");
  const sections = [["警告", r.warnings], ["跳过项", [...r.logs.skipped, ...r.worktrees.skipped, ...r.caches.skipped]],
    ["失败/超时项", [...r.logs.failed, ...r.worktrees.failures, ...r.caches.failures]]];
  let any = false;
  for (const [title, list] of sections) {
    if (!list.length) continue;
    any = true;
    lines.push(`### ${title}`, ...list.map((s) => `- ${s}`));
  }
  if (!any) lines.push("- 无。");
  return lines.map(cleanAuditField).join("\n") + "\n";
}

/**
 * Run one audit. Tests can inject system commands and process inspection.
 * Returns `{ ok, skipped?, dryRun, report, summary }`.
 */
export async function runDiskCheck({
  config, mode, dryRun = false, home = os.homedir(), platform = process.platform, now = new Date(),
  hostname = os.hostname(), protectedRoots = [], deps = {}, signal, authorize, runId = randomUUID(),
}) {
  mode ??= dryRun ? "dry-run" : config.cleanClosedRotatedLogs ? "clean-logs" : "report";
  if (!["dry-run", "report", "clean-logs"].includes(mode)) throw new Error("磁盘巡检模式无效");
  dryRun = mode === "dry-run";
  if (config.errors?.length) throw Object.assign(new Error("磁盘巡检配置无效: " + config.errors.join("; ")), { status: 400 });
  signal?.throwIfAborted();
  const run = async (cmd, args, options) => {
    signal?.throwIfAborted();
    const result = await (deps.run ?? runCommand)(cmd, args, { ...options, signal });
    signal?.throwIfAborted();
    return result;
  };
  const detect = deps.detect ?? ((files) => detectOpenFiles(files, { platform, run }));
  const collectCwds = deps.collectCwds ?? (() => collectProcessCwds({ platform, run }));
  const { defaultTargets, protectedPaths, outputProtected } = auditPaths(config, home, platform, protectedRoots);
  const cacheTargets = new Map((config.defaultCaches ? defaultTargets : [])
    .map((target) => [target.key, target]));
  for (const [key, target] of Object.entries(config.extraCachePaths)) cacheTargets.set(key, { key, path: target, extra: true });
  const outputs = OUTPUT_KEYS.map((key) => snapshotOutput(config[key], outputProtected));
  const lock = config.statePath + ".lock";
  const lockPath = realpathOfFuture(lock);
  if (outputProtected.some((root) => isInside(lock, root) || isInside(lockPath, root)))
    throw new Error("巡检锁不得位于受保护路径");
  const destinations = [...outputs.map(({ resolved }) => resolved), lockPath];
  if (destinations.some((file, i) => destinations.some((other, j) => i !== j && isInside(file, other))))
    throw new Error("巡检输出和锁路径不得重叠");
  const lease = dryRun ? null : acquireLock(lock, outputs[2]);
  if (!dryRun && !lease) return { ok: false, skipped: true, dryRun, reason: "巡检锁已存在" };
  try {
    // Lock setup may create the state parent and any output directories it contains.
    for (const target of outputs) {
      for (const parent of target.parents) parent.entry ??= lease?.created.get(parent.dir);
      verifyOutput(target, outputProtected);
    }
    const [priorReport, trendFile, state] = outputs.map(readOutput);
    if (priorReport !== null && priorReport.split("\n", 1)[0] !== REPORT_HEADER)
      throw new Error("报告路径已被其他文件占用");
    const history = readMonthlyTrends(trendFile);
    const previous = state === null ? {} : JSON.parse(state);
    if (state !== null && (typeof previous?.alerted !== "boolean" || typeof previous.lastRunAt !== "string"))
      throw new Error("巡检状态文件格式无效");
    const warnings = [...config.warnings];
    const dfBefore = await dfVolume(config.volume, { run });
    const logs = await inspectLogs(config, { home, protectedRoots: protectedPaths, now, mode, detect, platform, signal, authorize });
    signal?.throwIfAborted();
    const dfAfter = logs.deleted.length ? await dfVolume(config.volume, { run }) : dfBefore;

    const proc = await collectCwds();
    warnings.push(...proc.warnings);
    const duTimeoutMs = config.duTimeoutSec * 1000;
    const worktrees = await scanWorktrees(config.worktreeDirs, { duTimeoutMs, cwds: proc.cwds, run, extraRoots: config.extraWorktreeDirs });
    const caches = await measureCaches(cacheTargets.values(), { duTimeoutMs, run });
    worktrees.items = numberedItems(worktrees.items);
    caches.measured = numberedItems(caches.measured);
    signal?.throwIfAborted();

    const cacheKib = Object.fromEntries(caches.measured.map((c) => [c.key, c.kib]));
    const month = localIso(now).slice(0, 7);
    const record = {
      month, date: localIso(now).slice(0, 10), host: hostname, mount: dfAfter.mount, availKib: dfAfter.availKib,
      capacity: dfAfter.capacity, pnpmStoreKib: cacheKib.pnpm_store ?? null, t3WorktreesKib: cacheKib.t3_worktrees ?? null,
      t3UserdataKib: cacheKib.t3_userdata ?? null, worktreeCount: worktrees.items.length,
    };
    const trends = history.filter((entry) => entry.month !== month).concat(record).sort((a, b) => a.month.localeCompare(b.month));
    const alert = computeAlert(previous.alerted === true, dfAfter.availKib, config.thresholdGiB, config.hysteresisGiB);
    const generatedAt = new Date().toISOString();
    const report = renderReport({
      now, hostname, platform, dryRun, config, dfBefore, dfAfter, logs, caches, trends, worktrees, alert, warnings,
      reportVersion: dryRun ? null : runId,
    });
    const summary = {
      ...diskScanDetails({ mode, thresholdGiB: config.thresholdGiB, cleanableLogs: logs.cleanableLogs,
        logOccupancyVerified: logs.verified,
        advisory: { worktrees: worktrees.items, caches: caches.measured,
          worktreeCount: worktrees.items.length, cacheCount: caches.measured.length } }, home),
      at: now.toISOString(), dryRun, mount: dfAfter.mount, availKib: dfAfter.availKib, capacity: dfAfter.capacity,
      lowSpace: alert.alerted, cleanupMode: mode === "clean-logs" ? "clean" : mode === "report" ? "report-only" : mode, deletedLogs: logs.deleted.length,
      eligibleLogs: logs.eligible.length, skippedLogs: logs.skipped.length,
      worktrees: worktrees.items.length,
      dirtyIdleWorktrees: worktrees.items.filter((w) => !w.busy && !w.locked && !w.orphan && w.dirtyCount > 0).length,
      caches: caches.measured.length,
      reportPath: dryRun ? null : config.reportPath,
      reportMetadataNumbered: !dryRun,
      warnings: warnings.length, failures: logs.failed.length + worktrees.failures.length + caches.failures.length,
    };
    if (!dryRun) {
      await authorize?.();
      signal?.throwIfAborted();
      const bytes = Buffer.from(report);
      const truncated = bytes.length > MAX_REPORT_BYTES;
      const reportText = new TextDecoder("utf-8").decode(bytes.subarray(0, MAX_REPORT_BYTES), { stream: truncated });
      writeOutputs(outputs, [report, trends.map((record) => JSON.stringify(record)).join("\n") + "\n", JSON.stringify({
        alerted: alert.alerted,
        alertedAt: alert.alerted ? (previous.alerted ? previous.alertedAt ?? null : now.toISOString()) : null,
        lastRunAt: now.toISOString(), lastSummary: summary, reportVersion: runId, generatedAt,
        reportDigest: reportDigest(reportText, truncated),
      }, null, 2) + "\n"], outputProtected);
    }
    return { ok: true, dryRun, report, summary };
  } finally {
    lease?.release();
  }
}
