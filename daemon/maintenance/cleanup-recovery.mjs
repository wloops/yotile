import fs from "node:fs";
import path from "node:path";
import { SCHEMA_VERSION } from "../storage/schema.mjs";
import { isInside, runCommand } from "./disk-check.mjs";
import { canonical, entry, sqliteEvidence } from "./cleanup-sqlite.mjs";

const hotName = /^yotile-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z-[a-f0-9-]+\.db$/;

export function inspectDatabase(file) {
  const walFile = entry(file + "-wal");
  const wal = { mode: null, bytes: Number(walFile?.size ?? 0n), shmPresent: Boolean(entry(file + "-shm")) };
  try {
    return sqliteEvidence(file, (db, journal) => {
      const version = db.prepare("PRAGMA user_version").get().user_version;
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
      const healthy = db.prepare("PRAGMA quick_check").all().every(({ quick_check }) => quick_check === "ok");
      const usable = healthy && version >= 1 && version <= SCHEMA_VERSION &&
        ["meta", "documents", "revisions"].every((table) => tables.has(table));
      return { path: file, schema: usable ? "v" + version : null, version, wal: journal, usable };
    });
  } catch {
    return { path: file, schema: null, version: null, wal, usable: false };
  }
}

export function recoveryPoint(dir) {
  const info = entry(canonical(dir));
  const databases = ["yotile.db", "yotile/yotile.db", "yotile.sqlite", "yotile/yotile.sqlite"].map((name) => path.join(dir, name))
    .filter((file) => entry(file)).map(inspectDatabase);
  const containsSQLite = databases.some(({ path: file }) => entry(file).size > 0n || entry(file + "-wal")?.size > 0n);
  const legacy = ["bots", "yotile/bots"].some((name) => {
    const root = path.join(dir, name);
    if (!entry(root)?.isDirectory()) return false;
    return fs.readdirSync(canonical(root), { withFileTypes: true }).some((item) => item.isDirectory() &&
      entry(path.join(root, item.name, "bot.json"))?.isFile());
  });
  const usable = containsSQLite ? databases.every((db) => db.usable) : legacy;
  return { path: dir, at: Number(info.mtimeMs), schema: databases.find((db) => db.schema)?.schema ?? (legacy && !containsSQLite ? "pre-v2" : null),
    scope: legacy ? "legacy-tree" : "sqlite", usable, databases };
}

export function hotBackups(directory) {
  const keep = 14;
  const files = entry(directory) ? fs.readdirSync(canonical(directory), { withFileTypes: true })
    .filter(({ name }) => hotName.test(name)).sort((a, b) => b.name.localeCompare(a.name)) : [];
  const backups = files.map(({ name }) => {
    const [, day, hour, minute, second, fraction] = hotName.exec(name);
    const file = path.join(directory, name);
    return { ...inspectDatabase(file), at: Date.parse(day + "T" + hour + ":" + minute + ":" + second + "." + fraction + "Z") };
  });
  const usable = backups.filter((backup) => backup.usable && backup.version === SCHEMA_VERSION && Number.isFinite(backup.at));
  return { keep, count: files.length, usableCount: usable.length, latest: usable[0] ?? null, hotBackups: backups, points: [] };
}

function linuxProcessReferences() {
  const paths = [], commands = [];
  const disappeared = (error) => ["ENOENT", "ESRCH"].includes(error.code);
  let verified = true;
  try {
    const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8");
    const mount = mounts.split("\n").find((line) => line.split(" ")[4] === "/proc" && line.includes(" - proc "));
    if (!mount || /(?:[ ,])hidepid=(?!0(?:[,\s]|$)|off(?:[,\s]|$))/.test(mount)) verified = false;
    for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      const base = "/proc/" + pid;
      try {
        if (fs.statSync(base).uid !== process.getuid()) continue;
        const stat = fs.readFileSync(base + "/stat", "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) continue;
        const links = ["cwd", "exe", ...fs.readdirSync(base + "/fd").map((fd) => "fd/" + fd)];
        for (const link of links) {
          try {
            const target = fs.readlinkSync(base + "/" + link).replace(/ \(deleted\)$/, "");
            if (target.startsWith("/")) paths.push(target);
          } catch (error) { if (!disappeared(error)) verified = false; }
        }
        const maps = fs.readFileSync(base + "/maps", "utf8");
        for (const line of maps.split("\n")) {
          const target = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1];
          if (target) paths.push(target.replace(/ \(deleted\)$/, ""));
        }
        if (Number(pid) !== process.pid) commands.push(fs.readFileSync(base + "/cmdline", "utf8"));
      } catch (error) { if (!disappeared(error)) verified = false; }
    }
  } catch { verified = false; }
  return { verified, paths: [...new Set(paths)], commands };
}

// lsof field mode exposes the local owner's working directories, executables, mapped files and descriptors.
export async function processReferences() {
  if (process.platform === "linux") return linuxProcessReferences();
  if (process.platform !== "darwin" || !process.getuid) return { verified: false, paths: [], commands: [] };
  const [files, processes] = await Promise.all([
    runCommand("lsof", ["-n", "-P", "-a", "-u", String(process.getuid()), "-F0pfn"]),
    runCommand("ps", ["-ww", "-U", String(process.getuid()), "-o", "pid=,args="]),
  ]);
  const records = files.stdout.split("\0").map((value) => value.replace(/^\n/, ""));
  const visible = new Set(records.filter((field) => /^p\d+$/.test(field)).map((field) => Number(field.slice(1))));
  const verified = files.code === 0 && processes.code === 0 && !files.stderr.trim() && !processes.stderr.trim() &&
    !records.includes("fNOFD") && visible.has(process.pid);
  const paths = records.filter((field) => field.startsWith("n/")).map((field) => {
    const value = field.slice(1).replace(/ \(deleted\)$/, "");
    try { return fs.realpathSync.native(value); } catch { return value; }
  });
  const commands = processes.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    return match && Number(match[1]) !== process.pid ? [match[2]] : [];
  });
  return { verified, paths, commands };
}

export function processUses(root, processInfo) {
  return processInfo.paths.some((file) => isInside(file, root)) || processInfo.commands.some((command) => command.includes(root));
}
