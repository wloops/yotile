import { validateSchedule } from "../kernel/cron.mjs";
import { executionScope } from "../kernel/scope.mjs";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, fail } from "../memory-store.mjs";
import { fields, isId, readText, text } from "../project-documents.mjs";
import { modulePath } from "./precheck.mjs";

const limit = 2_000_000;
const keys = ["name", "enabled", "schedule", "schedulerDeviceId", "projectScope", "prompt", "execution", "precheck"];
export const deviceId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const optionId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9/_.:+-]{0,255}$/.test(value);
const time = (value) => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const iso = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
  Number.isFinite(Date.parse(value));
const boolean = (value, field) => typeof value === "boolean" ? value : fail(400, "无效字段 " + field);

function scheduleOf(value) {
  switch (value?.type) {
    case "cron": fields(value, ["type", "expression", "timeZone"]); return validateSchedule(value);
    case "once": fields(value, ["type", "at"]); return validateSchedule(value);
    case "manual":
      fields(value, ["type"]);
      return { type: value.type };
    case "interval":
      fields(value, ["type", "intervalMinutes"]);
      if (Number.isInteger(value.intervalMinutes) && value.intervalMinutes >= 5 && value.intervalMinutes <= 10080)
        return { type: value.type, intervalMinutes: value.intervalMinutes };
      break;
    case "daily":
      fields(value, ["type", "time"]);
      if (time(value.time)) return { type: value.type, time: value.time };
      break;
    case "weekly":
      fields(value, ["type", "weekday", "time"]);
      if (time(value.time) && Number.isInteger(value.weekday) && value.weekday >= 0 && value.weekday <= 6)
        return { type: value.type, weekday: value.weekday, time: value.time };
      break;
  }
  fail(400, "排程无效");
}

function executionOf(value) {
  fields(value, ["provider", "model", "reasoningEffort", "freshSession", "silentWhenNoChange"]);
  const reasoningEffort = value.reasoningEffort ?? null;
  if (!optionId(value.provider) || !optionId(value.model) ||
      (reasoningEffort !== null && !optionId(reasoningEffort))) fail(400, "模型或推理配置无效");
  return { provider: value.provider, model: value.model, reasoningEffort,
    freshSession: boolean(value.freshSession, "freshSession"), silentWhenNoChange: boolean(value.silentWhenNoChange, "silentWhenNoChange") };
}

function definition(value) {
  const name = text(value.name, 100).trim();
  if (/[\x00-\x1f\x7f]/.test(name)) fail(400, "任务名称无效");
  const schedule = scheduleOf(value.schedule);
  const { schedulerDeviceId, projectScope, precheck } = value;
  if (schedulerDeviceId !== null && !deviceId(schedulerDeviceId)) fail(400, "调度主机 ID 无效");
  if (projectScope !== null) {
    const scopeFields = { single_project: ["type", "yotileProjectId", "resourceId"], project_set: ["type", "projectIds"], space_read: ["type", "spaceId"] };
    fields(projectScope, scopeFields[projectScope.type ?? "single_project"] ?? []);
    executionScope(projectScope);
  }
  if (precheck !== null) {
    fields(precheck, ["module"]);
    if (!modulePath(precheck.module)) fail(400, "前置触发器须为受控目录内的 .mjs 相对路径");
  }
  return { name, enabled: boolean(value.enabled, "enabled"), schedule, schedulerDeviceId,
    projectScope: projectScope && executionScope(projectScope),
    prompt: text(value.prompt, 32_000).trim(), execution: executionOf(value.execution), precheck: precheck && { module: precheck.module } };
}

const defaults = { enabled: true, schedule: { type: "manual" }, schedulerDeviceId: null, projectScope: null, precheck: null };
const executionDefaults = { provider: "codex", model: "gpt-5.4", reasoningEffort: null, freshSession: true, silentWhenNoChange: true };

export function editRoutine(body, previous, now) {
  fields(body, keys);
  if (!Object.keys(body).length) fail(400, "缺少任务字段");
  if (body.execution !== undefined) fields(body.execution, Object.keys(executionDefaults));
  const execution = { ...(previous?.execution ?? executionDefaults), ...body.execution };
  return { id: previous?.id ?? randomUUID(), ...definition({ ...defaults, ...previous, ...body, execution }),
    createdAt: previous?.createdAt ?? now.toISOString(), updatedAt: now.toISOString() };
}

export function readRoutines(dir) {
  const raw = readText(path.join(dir, "routines.json"), limit);
  if (raw === null) return [];
  try {
    const file = JSON.parse(raw);
    fields(file, ["version", "routines"]);
    if (file.version !== 1 || !Array.isArray(file.routines) || file.routines.length > 100) throw Error();
    const ids = new Set();
    return file.routines.map((row) => {
      fields(row, [...keys, "id", "createdAt", "updatedAt"]);
      if (!isId(row.id) || ids.has(row.id) || !iso(row.createdAt) || !iso(row.updatedAt)) throw Error();
      ids.add(row.id);
      return { id: row.id, ...definition(row), createdAt: row.createdAt, updatedAt: row.updatedAt };
    });
  } catch {
    fail(409, "routines.json 格式无效，请修复定义后重试");
  }
}

export function writeRoutines(dir, routines) {
  const content = JSON.stringify({ version: 1, routines }, null, 2) + "\n";
  if (routines.length > 100 || Buffer.byteLength(content) > limit) fail(413, "Bot 定时任务定义超过容量上限");
  atomicWrite(path.join(dir, "routines.json"), content);
}

const empty = () => ({ version: 1, bots: {} });
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

export function createRunStore(file, root) {
  function validatePath() {
    // Resolve existing ancestors as well, so a local path alias cannot write into the sync tree.
    let parent = path.dirname(file);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    const real = path.resolve(fs.realpathSync(parent), path.relative(parent, file));
    const relative = path.relative(fs.realpathSync(root), real);
    if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
      fail(409, "定时任务运行态须保存在同步树外");
  }

  function read() {
    validatePath();
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return empty();
    if (!info.isFile() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()))
      fail(409, "定时任务运行态须为本机用户的私有文件");
    try {
      const value = JSON.parse(readText(file, 32_000_000));
      if (value?.version !== 1 || !isObject(value.bots)) throw Error();
      return value;
    } catch {
      fail(409, "无法读取定时任务运行态");
    }
  }

  function update(botId, id, change) {
    validatePath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = file + ".lock";
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code === "EEXIST") fail(409, "定时任务运行态正在写入或有待核对的写入锁");
      throw error;
    }
    try {
      const state = read();
      const bot = state.bots[botId] ?? {};
      const record = change(bot[id] ?? {});
      if (record) bot[id] = record;
      else delete bot[id];
      if (Object.keys(bot).length) state.bots[botId] = bot;
      else delete state.bots[botId];
      const content = JSON.stringify(state) + "\n";
      if (Buffer.byteLength(content) > 32_000_000) fail(413, "定时任务运行态超过容量上限");
      atomicWrite(file, content);
    } finally {
      fs.rmdirSync(lock);
    }
  }

  return { read, update };
}
