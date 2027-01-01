import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail } from "../memory-store.mjs";

export const DEFAULT_DISK_CHECK = Object.freeze({
  enabled: false,
  schedule: Object.freeze({ type: "weekly", weekday: 0, hour: 4, minute: 0 }),
  volume: "~",
  thresholdGiB: 30,
  hysteresisGiB: 2,
  worktreeDirs: Object.freeze(["~/.t3/worktrees"]),
  extraWorktreeDirs: Object.freeze([]),
  defaultCaches: true,
  extraCachePaths: Object.freeze({}),
  t3LogsDir: "~/.t3/userdata/logs",
  logRetentionDays: 7,
  cleanClosedRotatedLogs: false,
  reportPath: "~/.local/state/yotile-disk-report.txt",
  trendsPath: "~/.local/state/yotile-disk-trends.jsonl",
  statePath: "~/.local/state/yotile-disk-state.json",
  duTimeoutSec: 15,
});
const KNOWN_KEYS = new Set([...Object.keys(DEFAULT_DISK_CHECK), "allowHttpApply"]);
export const OUTPUT_KEYS = ["reportPath", "trendsPath", "statePath"];
const BOOLEAN_SETTINGS = ["enabled", "cleanClosedRotatedLogs", "defaultCaches"];
const EDITABLE_SETTINGS = [...BOOLEAN_SETTINGS, "schedule", "thresholdGiB", "hysteresisGiB", "logRetentionDays",
  "extraWorktreeDirs", "extraCachePaths", "duTimeoutSec"];

const controlCharacters = /[\x00-\x1f\x7f-\x9f]/;
export const cleanAuditField = (value) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export function scanPathEntry(file) {
  const { root } = path.parse(file);
  let current = root;
  let entry = fs.lstatSync(root);
  for (const component of file.slice(root.length).split(path.sep).filter(Boolean)) {
    if (!entry.isDirectory()) return undefined;
    current = path.join(current, component);
    entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error("巡检路径包含符号链接");
    if (!entry) return undefined;
  }
  return entry;
}

export function verifyScanPath(file, original) {
  const entry = scanPathEntry(file);
  if (!entry || entry.dev !== original.dev || entry.ino !== original.ino) throw new Error("巡检路径已变更");
}

export function diskCheckSettings(config, home) {
  const portable = (value) => cleanAuditField(value === home || value.startsWith(home + path.sep) ? "~" + value.slice(home.length) : value);
  return {
    ...Object.fromEntries(EDITABLE_SETTINGS.map((key) => [key, config[key]])),
    extraWorktreeDirs: config.extraWorktreeDirs.map(portable),
    extraCachePaths: Object.fromEntries(Object.entries(config.extraCachePaths).map(([key, value]) => [key, portable(value)])),
  };
}

export function validateDiskCheckPatch(patch, raw, home) {
  const { schedule } = patch;
  const scheduleKeys = schedule?.type === "weekly" ? ["type", "weekday", "hour", "minute"] : ["type", "intervalHours"];
  if (Object.keys(patch).some((key) => !EDITABLE_SETTINGS.includes(key)) ||
      BOOLEAN_SETTINGS.some((key) => Object.hasOwn(patch, key) && typeof patch[key] !== "boolean") ||
      (Object.hasOwn(patch, "schedule") && (!schedule || typeof schedule !== "object" || Array.isArray(schedule) ||
        Object.keys(schedule).length !== scheduleKeys.length || scheduleKeys.some((key) => !Object.hasOwn(schedule, key) ||
          (key !== "type" && typeof schedule[key] !== "number"))))) fail(400, "磁盘巡检设置字段或格式无效");
  const next = normalizeDiskCheckConfig({ ...raw, ...patch }, { home });
  if (next.errors.length) fail(400, "磁盘巡检设置无效，请检查数值范围和目录路径");
  try {
    if (Object.hasOwn(patch, "extraWorktreeDirs")) next.extraWorktreeDirs.forEach(scanPathEntry);
    if (Object.hasOwn(patch, "extraCachePaths")) Object.values(next.extraCachePaths).forEach(scanPathEntry);
  } catch {
    fail(400, "额外巡检路径须可核对且不能经过符号链接");
  }
  return next;
}

export function expandHome(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function validWeekly(s) {
  return [["weekday", 0, 6], ["hour", 0, 23], ["minute", 0, 59]].every(([k, lo, hi]) =>
    Number.isInteger(s[k]) && s[k] >= lo && s[k] <= hi);
}

/**
 * Normalize the `diskCheck` section. Unsafe or malformed values become `errors` (the module
 * refuses to run), unknown keys become `warnings`. `enabled` is true only for literal `true`.
 */
export function normalizeDiskCheckConfig(raw, { home = os.homedir() } = {}) {
  const warnings = [];
  const errors = [];
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (raw !== undefined && input !== raw) errors.push("diskCheck 必须是对象");
  for (const key of Object.keys(input)) if (!KNOWN_KEYS.has(key)) warnings.push(`未知配置项已忽略: diskCheck.${key}`);
  const pick = (key) => (input[key] === undefined ? DEFAULT_DISK_CHECK[key] : input[key]);

  const absolute = (key, value) => {
    if (typeof value !== "string" || !value.trim() || controlCharacters.test(value)) {
      errors.push(`diskCheck.${key} 必须是非空路径字符串`);
      return null;
    }
    if (value.trim().split("/").includes("..")) {
      errors.push(`diskCheck.${key} 不允许 .. 路径段`);
      return null;
    }
    const expanded = expandHome(value.trim(), home);
    if (!path.isAbsolute(expanded)) {
      errors.push(`diskCheck.${key} 必须是绝对路径或以 ~/ 开头: ${value}`);
      return null;
    }
    return path.normalize(expanded);
  };
  const number = (key, { min, max, integer = false }) => {
    const value = pick(key);
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      errors.push(`diskCheck.${key} 超出范围 [${min}, ${max}]${integer ? "（整数）" : ""}`);
      return DEFAULT_DISK_CHECK[key];
    }
    return value;
  };

  let schedule = pick("schedule");
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    errors.push("diskCheck.schedule 必须是对象");
    schedule = { ...DEFAULT_DISK_CHECK.schedule };
  } else if (schedule.type === "weekly") {
    const s = { type: "weekly", weekday: schedule.weekday ?? 0, hour: schedule.hour ?? 4, minute: schedule.minute ?? 0 };
    if (!validWeekly(s)) errors.push("diskCheck.schedule weekly 需要 weekday 0-6、hour 0-23、minute 0-59 整数");
    schedule = s;
  } else if (schedule.type === "interval") {
    const hours = schedule.intervalHours;
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 1 || hours > 24 * 31)
      errors.push("diskCheck.schedule interval 需要 intervalHours ∈ [1, 744]");
    schedule = { type: "interval", intervalHours: hours };
  } else {
    errors.push("diskCheck.schedule.type 必须是 weekly 或 interval");
    schedule = { ...DEFAULT_DISK_CHECK.schedule };
  }

  const config = {
    enabled: input.enabled === true,
    schedule,
    volume: absolute("volume", pick("volume")),
    thresholdGiB: number("thresholdGiB", { min: 0, max: 1e6 }),
    hysteresisGiB: number("hysteresisGiB", { min: 0, max: 1e6 }),
    worktreeDirs: [],
    extraWorktreeDirs: [],
    defaultCaches: pick("defaultCaches") !== false,
    extraCachePaths: Object.create(null),
    t3LogsDir: absolute("t3LogsDir", pick("t3LogsDir")),
    logRetentionDays: number("logRetentionDays", { min: 1, max: 3650, integer: true }),
    cleanClosedRotatedLogs: input.cleanClosedRotatedLogs === true,
    reportPath: absolute("reportPath", pick("reportPath")),
    trendsPath: absolute("trendsPath", pick("trendsPath")),
    statePath: absolute("statePath", pick("statePath")),
    duTimeoutSec: number("duTimeoutSec", { min: 1, max: 600 }),
    warnings,
    errors,
  };

  for (const key of ["worktreeDirs", "extraWorktreeDirs"]) {
    const dirs = pick(key);
    if (!Array.isArray(dirs)) errors.push(`diskCheck.${key} 必须是路径数组`);
    else for (const [i, dir] of dirs.entries()) {
      const resolved = absolute(`${key}[${i}]`, dir);
      if (resolved && !config.worktreeDirs.includes(resolved)) config.worktreeDirs.push(resolved);
      if (key === "extraWorktreeDirs" && resolved && !config.extraWorktreeDirs.includes(resolved))
        config.extraWorktreeDirs.push(resolved);
    }
  }
  const extra = pick("extraCachePaths");
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) errors.push("diskCheck.extraCachePaths 必须是 { 名称: 路径 } 对象");
  else for (const [key, value] of Object.entries(extra)) {
    if (!/^[\w.-]{1,64}$/.test(key)) {
      errors.push(`diskCheck.extraCachePaths 名称无效: ${key}`);
      continue;
    }
    const resolved = absolute(`extraCachePaths.${key}`, value);
    if (resolved) config.extraCachePaths[key] = resolved;
  }

  return config;
}

export function maintenanceConfigPath(env = process.env, home = os.homedir()) {
  return path.resolve(env.YOTILE_BOTS_MAINTENANCE_CONFIG || path.join(home, ".yotile/maintenance.json"));
}

/** Read the settings once. A missing default file is normal; unreadable or invalid settings fail closed. */
export function readMaintenanceConfig(file, { required = false } = {}) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("维护配置必须是 JSON 对象");
    return parsed.diskCheck;
  } catch (error) {
    if (!required && error.code === "ENOENT") return undefined;
    throw new Error(`读取维护配置 ${file} 失败: ${error.message}`, { cause: error });
  }
}
