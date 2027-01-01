import fs from "node:fs";
import path from "node:path";
import {
  assertValidDateKey, assertValidPersonName, atomicWrite, emptyMemory, fail,
  parseMemory, sha256, validMemory,
} from "./memory-store.mjs";

const MAX_BYTES = 512_000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isId = (id) => typeof id === "string" && uuid.test(id);
export function fields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) fail(400, "字段无效或包含未支持的字段");
}
export function text(value, max, optional = false) {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0") ||
      (!optional && !value.trim()) || value.length > max) fail(400, "项目文本字段无效或过长");
  return value;
}
export function checkDirectory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) fail(409, "需要普通目录");
  return !!stat;
}
export function readText(file, limit = MAX_BYTES) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail(409, "需要大小合规的普通文件");
  const bytes = fs.readFileSync(file);
  if (!isUtf8Text(bytes)) fail(409, "需要 UTF-8 文本");
  return bytes.toString("utf8");
}
function isUtf8Text(bytes) {
  return !bytes.includes(0) && bytes.equals(Buffer.from(bytes.toString("utf8")));
}

function location(type, key) {
  if (type === "daily") return { file: `memory/${assertValidDateKey(key)}.md`, title: key };
  if (type === "people") return { file: `people/${assertValidPersonName(key)}.md` };
  if (!key && type === "project") return { file: "PROJECT.md" };
  if (!key && type === "memory") return { file: "MEMORY.md" };
  if (!key && type === "decisions") return { file: "DECISIONS.md", title: "Decisions" };
  if (!key && type === "state") return { file: "STATE.md", title: "State" };
  fail(404, "未知项目文档");
}

function validateDecisions(entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const successor = new Map();
  for (const e of entries) {
    if (!Array.isArray(e.supersedes)) fail(400, "缺少决策替代关系");
    for (const before of e.supersedes) {
      if (!byId.has(before) || successor.has(before) || byId.get(before).date > e.date)
        fail(409, "决策前项缺失、晚于后继或存在竞争后继");
      successor.set(before, e.id);
    }
  }
  const checked = new Set();
  for (const e of entries) {
    if (e.status !== (successor.has(e.id) ? "superseded" : "active"))
      fail(409, "决策状态与替代关系不一致");
    const seen = new Set();
    for (let id = e.id; id && !checked.has(id); id = successor.get(id)) {
      if (seen.has(id)) fail(409, "决策替代关系成环");
      seen.add(id);
    }
    for (const id of seen) checked.add(id);
  }
}

function records(type, key, entries) {
  if (!Array.isArray(entries)) fail(400, "需要项目条目列表");
  const ids = new Set();
  const normalized = entries.map((e) => {
    if (!isId(e?.id) || ids.has(e.id)) fail(400, "无效或重复的项目条目 ID");
    ids.add(e.id);
    const base = { id: e.id, date: assertValidDateKey(e.date) };
    if (type === "daily") {
      fields(e, ["id", "date", "source", "text"]);
      if (e.date !== key) fail(400, "日志日期不符");
      return { ...base, source: text(e.source, 256), text: text(e.text, 16_000) };
    }
    if (type === "state") {
      fields(e, ["id", "date", "title", "detail", "status"]);
      if (!["active", "done"].includes(e.status)) fail(400, "无效任务状态");
      return { ...base, title: text(e.title, 512), detail: text(e.detail, 16_000, true), status: e.status };
    }
    fields(e, ["id", "date", "conclusion", "basis", "status", "supersedes"]);
    return { ...base, conclusion: text(e.conclusion, 8_000), basis: text(e.basis, 8_000),
      status: e.status, supersedes: e.supersedes };
  });
  if (type === "decisions") validateDecisions(normalized);
  return normalized;
}

function parseRecords(raw, title, type, key) {
  if (raw === null) return [];
  const [heading, blank, ...lines] = raw.split(/\r?\n/);
  if (heading !== `# ${title}` || blank !== "") fail(409, "项目记录标题无效");
  if (lines.at(-1) === "") lines.pop();
  return records(type, key, lines.map((line) => {
    if (!line.startsWith("- ")) fail(409, "项目记录格式无效");
    return JSON.parse(line.slice(2));
  }));
}

function checkChanges(type, before, after, botId) {
  const old = new Map(before.map((e) => [e.id, e]));
  for (const e of after) {
    const prev = old.get(e.id);
    old.delete(e.id);
    if (!prev) {
      if (type === "daily" && e.source !== botId) fail(403, "新增日志必须标注当前 Bot 为来源");
      continue;
    }
    if (type === "state" && prev.status === "active" && e.date >= prev.date) continue;
    // Decisions are corrected by a successor, not by rewriting their original basis.
    const expected = type === "decisions" && prev.status === "active" ? { ...prev, status: e.status } : prev;
    if (JSON.stringify(expected) !== JSON.stringify(e)) fail(409, "不得改写历史记录或复活已结束任务");
  }
  if (old.size) fail(409, "不得移除历史条目，请替代决策或标记任务结束");
}

function pinned(md) {
  const headings = parseMemory(validMemory(md)).headings;
  return md.slice(headings.find((h) => h.title === "## Pinned").start,
    headings.find((h) => h.title === "## Learned").start);
}

// Called only after re-reading the registration and authorizing the effective recipient(s).
export function projectDocument(dir, project, type, key, botId, body) {
  const { file, title } = location(type, key);
  const target = path.join(dir, file);
  checkDirectory(path.dirname(target));
  const raw = readText(target);
  let value;
  try {
    if (title) value = { entries: parseRecords(raw, title, type, key) };
    else value = { content: type === "memory" ? validMemory(raw ?? emptyMemory) : raw ?? "" };
  } catch {
    fail(409, "项目文档损坏或有未解决的冲突，请核对源文件");
  }
  const receipt = (data) => ({ projectId: project.id, type, path: `_projects/${project.id}/${file}`,
    revision: sha256(JSON.stringify([project.revision, file, data])), exists: data !== null });
  const current = receipt(raw);
  if (!body) return { ...current, ...value };
  if (body.revision !== current.revision) fail(409, "项目或文档已更新，请重新读取");
  fields(body, ["botId", "confirmed", "revision", ...(title ? ["entries"] : ["content"]),
    ...(type === "memory" ? ["confirmPinned"] : [])]);
  let next;
  if (title) {
    const entries = records(type, key, body.entries);
    checkChanges(type, value.entries, entries, botId);
    next = `# ${title}\n\n` + entries.map((e) => `- ${JSON.stringify(e)}\n`).join("");
    value = { entries };
  } else {
    next = text(body.content, MAX_BYTES, true);
    if (type === "memory" && pinned(value.content) !== pinned(next) && body.confirmPinned !== true)
      fail(403, "修改项目 Pinned 需要单独确认");
    value = { content: next };
  }
  if (Buffer.byteLength(next) > MAX_BYTES) fail(413, "项目文档超过 512 KB");
  if (next !== raw) atomicWrite(target, next);
  return { ...receipt(next), ...value };
}
