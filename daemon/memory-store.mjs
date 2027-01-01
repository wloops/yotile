import fs from "node:fs";
import path from "node:path";
import { legacySourceIds } from "./legacy-source-ids.mjs";
import { createHash, randomUUID } from "node:crypto";

export const emptyMemory = "# Memory\n\n## Pinned\n\n## Learned\n";
export const NOTE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DAILY_MAX_CHARS = { today: 12_000, yesterday: 6_000 };
export const STATE_MAX_CHARS = 6_000;
const MAX_STATE_BYTES = 64_000;
const MAX_TEXT_BYTES = 512_000;
const MAX_NOTES_LISTED = 60;
const MAX_HIT_TEXT = 400;

export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function offsetDateKey(daysOffset, baseDate = new Date()) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + daysOffset);
  return localDateKey(d);
}

export function isValidDateKey(value) {
  if (typeof value !== "string" || !NOTE_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function daysBetweenDateKeys(fromKey, toKey) {
  if (!isValidDateKey(fromKey) || !isValidDateKey(toKey)) return NaN;
  const [fy, fm, fd] = fromKey.split("-").map(Number);
  const [ty, tm, td] = toKey.split("-").map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.floor((b - a) / 86_400_000);
}

export function assertValidDateKey(date) {
  if (!isValidDateKey(date)) fail(400, "日期格式必须为有效的 YYYY-MM-DD");
  return date;
}

export function assertValidPersonName(name) {
  if (typeof name !== "string") fail(400, "无效档案名称");
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > 120 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    trimmed.toLowerCase() === "readme" ||
    /[/\\\0\r\n]/.test(trimmed)
  )
    fail(400, "无效人物档案名称");
  return trimmed;
}

function assertNotSymlink(target, label) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) fail(403, "不允许访问软链接 " + label);
  return stat;
}

function ensureSafeSubdir(dir, sub) {
  const folder = path.join(dir, sub);
  const stat = assertNotSymlink(folder, sub);
  if (stat && !stat.isDirectory()) fail(409, "需要普通目录 " + sub);
  return { folder, exists: Boolean(stat) };
}

function assertTextContent(value, field = "content") {
  if (typeof value !== "string" || value.includes("\0")) fail(400, "无效文本字段 " + field);
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) fail(413, "文件内容超过 512 KB");
  return value;
}

export function parseMemory(md) {
  const headings = [];
  let learned = false;
  let latestLearned = null;
  let fence = "";
  for (const line of md.matchAll(/^[^\r\n]+/gm)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line[0]);
    if (marker) {
      if (!fence && (marker[1][0] === "~" || !marker[2].includes(marker[1][0]))) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    const title = line.index === 0 ? line[0].replace(/^\uFEFF/, "") : line[0];
    if (fence) continue;
    if (/^#{1,6}[ \t]/.test(title)) {
      if (/^#{1,2}[ \t]/.test(title)) learned = title.trimEnd() === "## Learned";
      headings.push({
        title: title.trimEnd(),
        start: line.index,
        end: line.index + line[0].length,
      });
    } else if (learned && title.startsWith("- ") && title.slice(2).trim()) {
      latestLearned = title.slice(2).trim();
    }
  }
  return { headings, latestLearned };
}

export function validMemory(value) {
  if (typeof value !== "string" || value.length > 256_000 || value.includes("\0"))
    fail(400, "无效字段 memory");
  const sections = parseMemory(value).headings.filter(
    (h) => h.title === "## Pinned" || h.title === "## Learned",
  );
  if (sections.map((h) => h.title).join() !== "## Pinned,## Learned")
    fail(400, "请按顺序保留 ## Pinned 和 ## Learned");
  return value;
}

export function parseMemoryLineMeta(text) {
  const raw = String(text ?? "");
  const expiresMatch = /\[(?:expires|expire|到期)\s*[:：]\s*(\d{4}-\d{2}-\d{2})\]/i.exec(raw);
  const expiresAt =
    expiresMatch && isValidDateKey(expiresMatch[1]) ? expiresMatch[1] : null;
  const sourceMatch = /\[(?:source|来源)\s*[:：]\s*([^\]]+)\]/i.exec(raw);
  const source = sourceMatch ? sourceMatch[1].trim() : null;
  const temporary =
    Boolean(expiresAt) || /\[(?:temp|temporary|临时)\]/i.test(raw);
  const withoutExpires = raw.replace(
    /\[(?:expires|expire|到期)\s*[:：]\s*\d{4}-\d{2}-\d{2}\]/gi,
    "",
  );
  const dateMatch = /\[(\d{4}-\d{2}-\d{2})\]/.exec(withoutExpires);
  const recordedDate =
    dateMatch && isValidDateKey(dateMatch[1]) ? dateMatch[1] : null;
  return { recordedDate, expiresAt, temporary, source };
}

export function normalizeMemoryText(text) {
  return String(text ?? "")
    .replace(/\[(?:expires|expire|到期)\s*[:：]\s*\d{4}-\d{2}-\d{2}\]/gi, " ")
    .replace(/\[(?:source|来源)\s*[:：]\s*[^\]]+\]/gi, " ")
    .replace(/\[(?:temp|temporary|临时)\]/gi, " ")
    .replace(/\[\d{4}-\d{2}-\d{2}\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。.;；!！]+$/u, "")
    .toLowerCase();
}

export function parseMemoryBullets(md) {
  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  const lines = md.split(/\r?\n/);
  const entries = [];
  let section = null;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = i === 0 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence && (marker[1][0] === "~" || !marker[2].includes(marker[1][0]))) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (fence) continue;
    if (/^#{1,2}[ \t]/.test(line)) {
      const trimmed = line.trimEnd();
      section = trimmed === "## Pinned" ? "Pinned" : trimmed === "## Learned" ? "Learned" : null;
      continue;
    }
    if (section && /^- /.test(line) && line.slice(2).trim()) {
      const text = line.slice(2).trim();
      entries.push({
        lineIndex: i,
        lineNumber: i + 1,
        section,
        rawLine,
        text,
        norm: normalizeMemoryText(text),
        meta: parseMemoryLineMeta(text),
      });
    }
  }
  return { eol, lines, entries };
}

export function insertBulletIntoMemory(md, section, text) {
  const valid = validMemory(md);
  const eol = valid.includes("\r\n") ? "\r\n" : "\n";
  const targetHeading = section === "Pinned" ? "## Pinned" : "## Learned";
  const { headings } = parseMemory(valid);
  const index = headings.findIndex((h) => h.title === targetHeading);
  if (index < 0) fail(400, "缺少标题 " + targetHeading);
  const insertAt = headings[index].end;
  const sectionSlice = valid.slice(insertAt, headings[index + 1]?.start);
  const bullet = "- " + text.replace(/\r?\n/g, " ").trim();
  const existing = sectionSlice.split(/\r?\n/).map((line) => line.trimEnd());
  if (existing.includes(bullet)) return { memory: valid, inserted: false };
  const rest = valid.slice(insertAt);
  const trailing = rest.startsWith(eol) ? "" : eol;
  const next = validMemory(valid.slice(0, insertAt) + eol + bullet + trailing + rest);
  return { memory: next, inserted: true };
}

/**
 * Mirrors Alma persona.go tailOfDailyNote: truncates from the start in UTF-16
 * units, snapping to a newline boundary without splitting surrogate pairs.
 */
export function tailOfDailyNote(content, maxChars, displayPath) {
  if (content.length <= maxChars) return content;
  let start = content.length - maxChars;
  const nl = content.indexOf("\n", start);
  if (nl >= 0 && nl < content.length - 1) start = nl + 1;
  const code = content.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < content.length) start += 1;
  const tail = content.slice(start);
  const dropped = content.length - tail.length;
  return (
    `[更早的记录（已省略 ${dropped} 字符）；需要完整历史时请读取 ${displayPath}，并将值得长期保留的事实沉淀到 MEMORY.md。]\n` +
    tail
  );
}

// ---------- Working State (STATE.md) ----------

export function readWorkingState(dir) {
  const relPath = "STATE.md";
  const file = path.join(dir, relPath);
  const stat = assertNotSymlink(file, relPath);
  if (!stat) {
    return { relPath, content: "", revision: null, size: 0, exists: false };
  }
  if (!stat.isFile()) fail(409, "需要普通文件 " + relPath);
  const content = fs.readFileSync(file, "utf8");
  return {
    relPath,
    content,
    revision: sha256(content),
    size: Buffer.byteLength(content, "utf8"),
    exists: true,
    updatedAt: stat.mtime.toISOString(),
  };
}

export function writeWorkingState(dir, content, expectedRevision) {
  assertTextContent(content, "content");
  if (Buffer.byteLength(content, "utf8") > MAX_STATE_BYTES)
    fail(413, "当前工作态 STATE.md 超过 64 KB，请精简旧进展");
  const current = readWorkingState(dir);
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "当前工作态已更新，请重新打开后再保存");
  const file = path.join(dir, "STATE.md");
  if (!content.trim()) {
    fs.rmSync(file, { force: true });
    return readWorkingState(dir);
  }
  atomicWrite(file, content);
  return readWorkingState(dir);
}

export function deleteWorkingState(dir, expectedRevision) {
  const current = readWorkingState(dir);
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "当前工作态已更新，请重新打开后再清空");
  fs.rmSync(path.join(dir, "STATE.md"), { force: true });
  return { deleted: true };
}

export function formatWorkingStateForContext(state, { dir, portable = false } = {}) {
  const trimmed = state?.content?.trim() ?? "";
  if (!trimmed) return "";
  const displayPath = portable ? "STATE.md" : path.join(dir, "STATE.md");
  if (trimmed.length <= STATE_MAX_CHARS) return trimmed;
  return (
    trimmed.slice(0, STATE_MAX_CHARS) +
    `\n\n[STATE.md 超出 ${STATE_MAX_CHARS} 字符已截断；请读取 ${displayPath} 并覆写清理已完成事项。]`
  );
}

// ---------- Bundled memory-search Skill (.agents/skills/memory-search/SKILL.md) ----------

export const BUNDLED_MEMORY_SKILL_REL_PATH = ".agents/skills/memory-search/SKILL.md";

function renderMemorySearchSkill({ botId, port }) {
  const apiBase = `http://127.0.0.1:${Number(port) || 28426}/bots/${botId}`;
  return [
    "---",
    'name: "memory-search"',
    'description: "双层查证本 Bot 的分层记忆（STATE.md、MEMORY.md、memory/*.md、people/*.md、archive）与历史会话记录，支持中文双字检索与原生线程回读。"',
    "---",
    "",
    "# 分层记忆与历史会话双层查证",
    "",
    "当主人问及过去讨论过的决定、历史报价/方案、人物背景、或要求回溯旧账时，按以下**双层查证**顺序执行：",
    "",
    "## 第一层：检索本 Bot 分层记忆",
    "1. 优先调用本机守护进程统一搜索接口（支持中文双字切分与归档检索）：",
    "   ```bash",
    `   curl -fsSG "${apiBase}/memory/search" --data-urlencode "q=<关键词>" --data-urlencode "archive=1"`,
    "   ```",
    "2. 也可直接读取本目录文件核对完整上下文：",
    "   - `STATE.md`：当前工作态（进行中任务、卡点、最新拍板，覆写维护）",
    "   - `MEMORY.md`：长期核心记忆（`## Pinned` 仅主人可改，`## Learned` 存稳定长期事实）",
    "   - `memory/YYYY-MM-DD.md`：按天情景笔记",
    "   - `people/<名称>.md`：人物 / 供应商 / 协作者独立档案",
    "   - `archive/memory-archive.jsonl`：近 30 天已去重/过期的归档记录",
    "",
    "## 第二层：回读原生历史对话",
    "- 如果第一层未命中，或需要核对原话措辞与原始时间戳，调用 T3 原生 `t3_thread_list` 定位相关线程，再用 `t3_thread_read` 逐页回读原消息。",
    "",
    "## 写回纪律（Chronology & 分层）",
    "- 涉及日期时按**原消息发送时间**换算成 `[YYYY-MM-DD]` 绝对日期，区分计划、截止与已完成；临时事项加 `[temp]` 或 `[expires: YYYY-MM-DD]`。",
    "- 进度推进/任务完结时直接**覆盖更新** `STATE.md`，不要长期堆旧状态。",
    "- 绝不未经主人明确指示修改 `MEMORY.md` 的 `## Pinned`。",
    "",
  ].join("\n");
}

/**
 * Ensures the Bot has the bundled `memory-search` skill without overwriting
 * any user customization if the skill file already exists.
 */
export function ensureMemorySearchSkill(dir, { botId, port = 28426 } = {}) {
  const agentsDir = path.join(dir, ".agents");
  const skillsDir = path.join(agentsDir, "skills");
  const skillDir = path.join(skillsDir, "memory-search");
  const skillFile = path.join(skillDir, "SKILL.md");
  for (const [target, label] of [
    [agentsDir, ".agents"],
    [skillsDir, ".agents/skills"],
    [skillDir, ".agents/skills/memory-search"],
    [skillFile, BUNDLED_MEMORY_SKILL_REL_PATH],
  ]) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return false;
    if (target === skillFile && stat?.isFile()) return false;
  }
  atomicWrite(skillFile, renderMemorySearchSkill({ botId, port }));
  return true;
}

export const BUNDLED_MEMORY_AUDIT_SKILL_REL_PATH = ".agents/skills/memory-audit/SKILL.md";

export function ensureMemoryAuditSkill(dir, { botId, port = 28426, sqlite = false } = {}) {
  // Never follow directory links or overwrite an existing user-owned target.
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  const parts = [".agents", "skills", "memory-audit", "SKILL.md"];
  let target = dir;
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (index === parts.length - 1 || !stat.isDirectory())) return false;
  }
  atomicWrite(target, renderMemoryAuditSkill({ botId, port, sqlite }));
  return true;
}

export function renderMemoryAuditSkill({ botId, port = 28426, sqlite = false } = {}) {
  const api = "GET http://127.0.0.1:" + port + "/bots/" + botId;
  return [
    "---",
    "name: \"memory-audit\"",
    "description: \"全量交叉巡检记忆与 Skill/人设冲突，安全整理 Learned 与工作态。\"",
    "---",
    "# 记忆巡检",
    "",
    "## 优先级与纪律",
    "当前对话明确要求 > 已启用 Skill 规则 / INSTRUCTIONS.md > MEMORY.md 的 ## Pinned > ## Learned / STATE.md / 历史笔记。",
    "日常交互优先处理主人本轮问题，不被 STATE.md 旧失败/卡住任务带偏；仅在主人明确询问进展时主动盘点待办与异常。",
    "delegate_task 子任务应收到相关 STATE.md / 记忆摘录；子 Agent 只读主记忆，严禁直接修改主 Bot 的 MEMORY.md、STATE.md、INSTRUCTIONS.md 或 archive/，只回报结论与建议，由主 Bot 裁决写回。",
    "",
    "## Phase 0：同步与交叉比对",
    sqlite ? "先读取 GET /bots/storage/status。离线或只读时仅汇报。用现有本机 Bot 或设备授权读取 " + api +
      "/memory/overview、/memory/search（需要时 archive=1）、/memory/archive 和分层文档接口。用 /files 列出 Skill，/file 读取正文。" :
      "先确认同步状态，若同步正在进行或有冲突则停止写回，报告后重试。重读 INSTRUCTIONS.md、MEMORY.md、STATE.md、近期 memory/YYYY-MM-DD.md、本目录 .agents/skills/*/SKILL.md（跳过 memory-audit 自身），必要时查 archive/memory-archive.jsonl。",
    "逐条排查 ## Learned 与人设、已启用 Skill、## Pinned 的明确冲突、已被吸收的内容、重复冗余与过期临时偏好；存疑保留并汇报。",
    "",
    "## 整理规范",
    "偏好、纠偏、踩坑教训用精简「触发场景 -> 做法 -> 原因」，保留 [YYYY-MM-DD] 绝对日期；临时偏好用 [temp] 或 [expires: YYYY-MM-DD]。客观事实保持精简单行，不把局部偏好升级为全局规则。",
    "STATE.md 参考 Task Ledger / Hypothesis Ledger，按滚动窗口仅保留进行中的活跃任务、待验证假设与卡点；结论沉淀后裁剪已完成/废弃事项。",
    "",
    "## Phase 6：PM-508 安全写回与汇报",
    "绝不未经主人明确确认修改或删除 ## Pinned；疑似与 Skill/人设冲突只在报告提示，由主人裁决。",
    sqlite ? "先用受控 Memory Sleep 预览整理，核对建议、归档数及 Pinned，再按现有确认流程运行。工作态只用带当前 revision 的 /memory/state 写入。手工整理先向主人汇报差异与归档安排。" :
      "删改 ## Learned 前，先将原条按 JSONL 追加写入 archive/memory-archive.jsonl，保留 id、content、rawLine、section: \"Learned\"、archivedAt、mergedInto、sourceDate；reason 使用 rule_conflict / skill_redundant / merged，mergedInto 说明来源或新条目。保留既有归档，不丢失写入。",
    !sqlite && "先持久化归档并读回确认，再校验新 MEMORY.md 的合法性、## Pinned 原文不变、## Pinned 和 ## Learned 顺序不变，确认源文件没有并发修改后原子替换 MEMORY.md；失败停止并报告，不静默丢失数据。",
    "完成后向主人汇报删改的冲突项、结构化改写条目、STATE.md 清理清单及需主人确认的疑似 Pinned 冲突。",
    "",
  ].filter((line) => line !== false).join("\n");
}

// ---------- Daily Notes (memory/YYYY-MM-DD.md) ----------

export function listDailyNotes(dir, { limit = MAX_NOTES_LISTED } = {}) {
  const { folder, exists } = ensureSafeSubdir(dir, "memory");
  if (!exists) return [];
  const notes = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".md")) continue;
    const date = entry.name.slice(0, -3);
    if (!isValidDateKey(date)) continue;
    const full = path.join(folder, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) continue;
    notes.push({
      date,
      relPath: `memory/${date}.md`,
      size: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  }
  notes.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return limit > 0 ? notes.slice(0, limit) : notes;
}

export function readDailyNote(dir, date, { allowMissing = false } = {}) {
  assertValidDateKey(date);
  const { folder, exists } = ensureSafeSubdir(dir, "memory");
  const relPath = `memory/${date}.md`;
  const file = path.join(folder, `${date}.md`);
  if (!exists) {
    if (allowMissing) {
      return { date, relPath, content: "", revision: null, size: 0, exists: false };
    }
    fail(404, "该日期暂无每日笔记");
  }
  const stat = assertNotSymlink(file, relPath);
  if (!stat) {
    if (allowMissing) {
      return { date, relPath, content: "", revision: null, size: 0, exists: false };
    }
    fail(404, "该日期暂无每日笔记");
  }
  if (!stat.isFile()) fail(409, "需要普通文件 " + relPath);
  const content = fs.readFileSync(file, "utf8");
  return {
    date,
    relPath,
    content,
    revision: sha256(content),
    size: Buffer.byteLength(content, "utf8"),
    exists: true,
    updatedAt: stat.mtime.toISOString(),
  };
}

export function writeDailyNote(dir, date, content, expectedRevision) {
  assertValidDateKey(date);
  assertTextContent(content, "content");
  const current = readDailyNote(dir, date, { allowMissing: true });
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "每日笔记已更新，请重新打开后再保存");
  const file = path.join(dir, "memory", `${date}.md`);
  atomicWrite(file, content);
  return readDailyNote(dir, date);
}

export function deleteDailyNote(dir, date, expectedRevision) {
  assertValidDateKey(date);
  const current = readDailyNote(dir, date);
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "每日笔记已更新，请重新打开后再删除");
  fs.rmSync(path.join(dir, "memory", `${date}.md`), { force: true });
  return { deleted: true, date };
}

export function loadRecentDailyNotesForContext(
  dir,
  { today = localDateKey(), yesterday = offsetDateKey(-1), portable = false } = {},
) {
  const specs = [
    { key: "today", label: "今日笔记", date: today, max: DAILY_MAX_CHARS.today },
    { key: "yesterday", label: "昨日笔记", date: yesterday, max: DAILY_MAX_CHARS.yesterday },
  ];
  const sections = [];
  for (const spec of specs) {
    const doc = readDailyNote(dir, spec.date, { allowMissing: true });
    const trimmed = doc.content.trim();
    if (!trimmed) continue;
    const displayPath = portable ? doc.relPath : path.join(dir, doc.relPath);
    sections.push({
      key: spec.key,
      label: spec.label,
      date: spec.date,
      relPath: doc.relPath,
      revision: doc.revision,
      tail: tailOfDailyNote(trimmed, spec.max, displayPath),
    });
  }
  const fingerprint = sections.length
    ? sha256(JSON.stringify(sections.map((s) => [s.key, s.date, s.revision])))
    : "";
  return { today, yesterday, sections, fingerprint };
}

// ---------- People Profiles (people/<name>.md) ----------

export function listPeople(dir) {
  const { folder, exists } = ensureSafeSubdir(dir, "people");
  if (!exists) return [];
  const people = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".md")) continue;
    const name = entry.name.slice(0, -3);
    if (!name || name.toLowerCase() === "readme" || name.startsWith(".")) continue;
    const full = path.join(folder, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) continue;
    people.push({
      name,
      relPath: `people/${name}.md`,
      size: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  }
  people.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { sensitivity: "base" }));
  return people;
}

export function readPerson(dir, name, { allowMissing = false } = {}) {
  const clean = assertValidPersonName(name);
  const { folder, exists } = ensureSafeSubdir(dir, "people");
  const relPath = `people/${clean}.md`;
  const file = path.join(folder, `${clean}.md`);
  if (!exists) {
    if (allowMissing) {
      return { name: clean, relPath, content: "", revision: null, size: 0, exists: false };
    }
    fail(404, "未找到人物档案");
  }
  const stat = assertNotSymlink(file, relPath);
  if (!stat) {
    if (allowMissing) {
      return { name: clean, relPath, content: "", revision: null, size: 0, exists: false };
    }
    fail(404, "未找到人物档案");
  }
  if (!stat.isFile()) fail(409, "需要普通文件 " + relPath);
  const content = fs.readFileSync(file, "utf8");
  return {
    name: clean,
    relPath,
    content,
    revision: sha256(content),
    size: Buffer.byteLength(content, "utf8"),
    exists: true,
    updatedAt: stat.mtime.toISOString(),
  };
}

export function writePerson(dir, name, content, expectedRevision) {
  const clean = assertValidPersonName(name);
  assertTextContent(content, "content");
  const current = readPerson(dir, clean, { allowMissing: true });
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "人物档案已更新，请重新打开后再保存");
  const file = path.join(dir, "people", `${clean}.md`);
  atomicWrite(file, content);
  return readPerson(dir, clean);
}

export function deletePerson(dir, name, expectedRevision) {
  const clean = assertValidPersonName(name);
  const current = readPerson(dir, clean);
  if (expectedRevision !== undefined && expectedRevision !== current.revision)
    fail(409, "人物档案已更新，请重新打开后再删除");
  fs.rmSync(path.join(dir, "people", `${clean}.md`), { force: true });
  return { deleted: true, name: clean };
}

// ---------- Memory Archive (archive/memory-archive.jsonl) ----------

export const ARCHIVE_REL_PATH = "archive/memory-archive.jsonl";

export function readArchive(dir) {
  const { folder, exists } = ensureSafeSubdir(dir, "archive");
  if (!exists) return [];
  const file = path.join(folder, "memory-archive.jsonl");
  const stat = assertNotSymlink(file, ARCHIVE_REL_PATH);
  if (!stat) return [];
  if (!stat.isFile()) fail(409, "需要普通文件 " + ARCHIVE_REL_PATH);
  const raw = fs.readFileSync(file, "utf8");
  const byId = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.id === "string" && typeof parsed.content === "string") {
        byId.set(parsed.id, {
          id: parsed.id,
          content: parsed.content,
          rawLine: typeof parsed.rawLine === "string" ? parsed.rawLine : "- " + parsed.content,
          section: parsed.section === "Pinned" ? "Pinned" : "Learned",
          archivedAt:
            typeof parsed.archivedAt === "string" ? parsed.archivedAt : new Date(0).toISOString(),
          reason: typeof parsed.reason === "string" ? parsed.reason : "manual",
          mergedInto: typeof parsed.mergedInto === "string" ? parsed.mergedInto : null,
          sourceDate: typeof parsed.sourceDate === "string" ? parsed.sourceDate : null,
        });
      }
    } catch {
      // Skip corrupted lines rather than failing all archive reads.
    }
  }
  return [...byId.values()].sort((a, b) =>
    a.archivedAt < b.archivedAt ? 1 : a.archivedAt > b.archivedAt ? -1 : 0,
  );
}

export function writeArchive(dir, entries) {
  const sorted = [...entries].sort((a, b) =>
    a.archivedAt < b.archivedAt ? 1 : a.archivedAt > b.archivedAt ? -1 : 0,
  );
  const file = path.join(dir, ARCHIVE_REL_PATH);
  if (sorted.length === 0 && !fs.existsSync(file)) return [];
  const body = sorted.length ? sorted.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
  atomicWrite(file, body);
  return sorted;
}

export function restoreArchiveEntry(dir, entryId) {
  if (typeof entryId !== "string" || !entryId.trim()) fail(400, "缺少归档 ID");
  const archive = readArchive(dir);
  const target = archive.find((e) => e.id === entryId);
  if (!target) fail(404, "未找到该归档记忆");
  const memoryFile = path.join(dir, "MEMORY.md");
  const currentMemory = validMemory(fs.readFileSync(memoryFile, "utf8"));
  const { memory: nextMemory, inserted } = insertBulletIntoMemory(
    currentMemory,
    target.section,
    target.content,
  );
  // PM-508: validate & write restored MEMORY.md BEFORE removing from archive.
  validMemory(nextMemory);
  if (nextMemory !== currentMemory) atomicWrite(memoryFile, nextMemory);
  const remaining = archive.filter((e) => e.id !== entryId);
  writeArchive(dir, remaining);
  return { restored: target, inserted, memory: nextMemory, archiveCount: remaining.length };
}

// ---------- Lexical + CJK Bigram Search & Pre-turn Recall ----------

const TRIVIAL_QUERY_RE =
  /^(?:你好|您好|嗨|哈喽|在吗|谢谢|好的|好|行|ok|okay|yes|no|hi|hello|thanks|继续|收到|明白|可以|没问题|开干)[!！。.?？~～\s]*$/i;

export function shouldRecall(query) {
  const text = String(query ?? "").trim();
  return text.length >= 2 && !text.startsWith("/") && !TRIVIAL_QUERY_RE.test(text);
}

export function tokenizeQuery(query) {
  const normalized = String(query ?? "")
    .toLowerCase()
    .trim();
  if (!normalized) return { raw: "", words: [], bigrams: [], allTerms: [] };
  const words = [];
  const seenWords = new Set();
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
    if (!seenWords.has(m[0])) {
      seenWords.add(m[0]);
      words.push(m[0]);
    }
  }
  const bigrams = [];
  const seenBigrams = new Set();
  for (const m of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const seq = m[0];
    if (seq.length === 1) {
      if (!seenBigrams.has(seq)) {
        seenBigrams.add(seq);
        bigrams.push(seq);
      }
      continue;
    }
    if (seq.length <= 4 && !seenWords.has(seq)) {
      seenWords.add(seq);
      words.push(seq);
    }
    for (let i = 0; i < seq.length - 1; i++) {
      const bg = seq.slice(i, i + 2);
      if (!seenBigrams.has(bg)) {
        seenBigrams.add(bg);
        bigrams.push(bg);
      }
    }
  }
  const allTerms = [...new Set([...words, ...bigrams])];
  return { raw: normalized, words, bigrams, allTerms };
}

export function scoreText(text, tokens) {
  if (!tokens.allTerms.length) return 0;
  const low = text.toLowerCase();
  let score = 0;
  if (tokens.raw.length >= 2 && low.includes(tokens.raw)) {
    score += 0.65;
  }
  if (tokens.words.length) {
    let matchedWords = 0;
    for (const w of tokens.words) {
      if (low.includes(w)) matchedWords++;
    }
    const wordRatio = matchedWords / tokens.words.length;
    const wordFloor =
      matchedWords >= 2 ? Math.min(0.55, 0.25 + matchedWords * 0.1) : 0;
    score += Math.max(wordRatio * 0.55, wordFloor);
    if (matchedWords === tokens.words.length && tokens.words.length > 1) score += 0.15;
  }
  if (tokens.bigrams.length) {
    let matchedBigrams = 0;
    for (const bg of tokens.bigrams) {
      if (low.includes(bg)) matchedBigrams++;
    }
    const bigramRatio = matchedBigrams / tokens.bigrams.length;
    const bigramFloor =
      matchedBigrams >= 3
        ? Math.min(0.65, 0.28 + matchedBigrams * 0.08)
        : matchedBigrams === 2
          ? 0.34
          : 0;
    score += Math.max(bigramRatio * (tokens.words.length ? 0.35 : 0.75), bigramFloor);
  }
  return Math.min(1, Number(score.toFixed(4)));
}

export function truncateText(text, max = MAX_HIT_TEXT) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

export async function searchBotMemory(
  dir,
  query,
  {
    limit = 20,
    includeArchive = false,
    excludeMemoryMd = false,
    excludeState = false,
    excludeDates = null,
    suppressedSources = null,
    minScore = 0.2,
    semanticProvider = null,
  } = {},
) {
  const q = String(query ?? "").trim();
  const tokens = tokenizeQuery(q);
  if (!tokens.allTerms.length) return { hits: [], mode: "lexical" };
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const candidates = [];

  const scanFile = (source, filePath, relPath, extra = {}) => {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return;
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const hidden = suppressedSources?.get(relPath);
    const sourceIds = hidden && legacySourceIds(path.basename(dir) + "/" + relPath, lines);
    for (let i = 0; i < lines.length; i++) {
      if (hidden?.has(sourceIds[i])) continue;
      const lineText = lines[i].trim();
      if (!lineText || /^#{1,6}\s*$/.test(lineText) || /^```|^~~~/.test(lineText)) continue;
      const score = scoreText(lineText, tokens);
      if (score < minScore) continue;
      candidates.push({
        source,
        relPath,
        line: i + 1,
        text: truncateText(lineText),
        score,
        ...extra,
      });
    }
  };

  if (!excludeState) {
    scanFile("state", path.join(dir, "STATE.md"), "STATE.md");
  }
  if (!excludeMemoryMd) {
    scanFile("memory", path.join(dir, "MEMORY.md"), "MEMORY.md");
  }
  for (const note of listDailyNotes(dir, { limit: 120 })) {
    if (excludeDates?.has(note.date)) continue;
    scanFile("note", path.join(dir, note.relPath), note.relPath, { date: note.date });
  }
  for (const person of listPeople(dir)) {
    const filePath = path.join(dir, person.relPath);
    const personNameLow = person.name.toLowerCase();
    const mentionedInQuery =
      personNameLow.length >= 2 && tokens.raw.includes(personNameLow);
    const nameBoost = Math.max(
      scoreText(person.name, tokens),
      mentionedInQuery ? 0.68 : 0,
    );
    if (nameBoost >= minScore) {
      const preview = fs
        .readFileSync(filePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(" / ");
      candidates.push({
        source: "person",
        relPath: person.relPath,
        name: person.name,
        line: 1,
        text: truncateText(`${person.name}: ${preview || "（空白档案）"}`),
        score: Math.min(1, nameBoost + 0.1),
      });
    }
    scanFile("person", filePath, person.relPath, { name: person.name });
  }
  if (includeArchive) {
    for (const entry of readArchive(dir)) {
      const score = scoreText(entry.content, tokens);
      if (score < minScore) continue;
      candidates.push({
        source: "archive",
        relPath: ARCHIVE_REL_PATH,
        id: entry.id,
        reason: entry.reason,
        archivedAt: entry.archivedAt,
        text: truncateText(entry.content),
        score: Number((score * 0.9).toFixed(4)),
      });
    }
  }

  // Optional 1B semantic search slot; degrades transparently to lexical on absence or error (PM-474).
  let mode = "lexical";
  let degradedReason = null;
  if (semanticProvider && typeof semanticProvider.search === "function") {
    try {
      const extraHits = await semanticProvider.search({ dir, query: q, limit: cap });
      if (Array.isArray(extraHits) && extraHits.length) {
        candidates.push(...extraHits);
        mode = "hybrid";
      }
    } catch (error) {
      degradedReason = error?.message || "语义检索不可用，已降级为词法检索";
    }
  }

  // Deduplicate exact same (relPath, line, id) keeping highest score.
  const best = new Map();
  for (const hit of candidates) {
    const key = `${hit.source}:${hit.relPath}:${hit.line ?? ""}:${hit.id ?? ""}`;
    const prev = best.get(key);
    if (!prev || hit.score > prev.score) best.set(key, hit);
  }
  const sourceOrder = { state: 0, memory: 1, person: 2, note: 3, archive: 4 };
  const hits = [...best.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const sa = sourceOrder[a.source] ?? 9;
      const sb = sourceOrder[b.source] ?? 9;
      if (sa !== sb) return sa - sb;
      if (a.date && b.date && a.date !== b.date) return a.date < b.date ? 1 : -1;
      return (a.line ?? 0) - (b.line ?? 0);
    })
    .slice(0, cap);

  return { hits, mode, ...(degradedReason ? { degradedReason } : {}) };
}

/**
 * Pre-turn on-demand recall: retrieves only non-resident Bot memory
 * (older daily notes before yesterday + matching people profiles).
 */
export async function buildTurnRecall(
  dir,
  query,
  {
    today = localDateKey(),
    yesterday = offsetDateKey(-1),
    limit = 6,
    maxChars = 3000,
    semanticProvider = null,
    search = searchBotMemory,
  } = {},
) {
  const cleaned = String(query ?? "").trim();
  if (!shouldRecall(cleaned)) {
    return { text: "", hits: [], mode: "lexical" };
  }
  const result = await search(dir, cleaned, {
    limit,
    includeArchive: false,
    excludeMemoryMd: true,
    excludeState: true,
    excludeDates: new Set([today, yesterday]),
    minScore: 0.35,
    semanticProvider,
  });
  if (!result.hits.length) return { text: "", hits: [], mode: result.mode };
  const lines = [
    "## 本轮按需召回的历史记忆与档案",
    "以下片段根据当前问题从历史每日笔记与人物档案中自动检索（未默认常驻注入），仅供本轮核对参考；如需完整上下文请直接读取对应文件：",
  ];
  let total = lines.join("\n").length;
  const kept = [];
  for (const hit of result.hits) {
    const loc = hit.line ? `${hit.relPath}:${hit.line}` : hit.relPath;
    const row = `- [${loc}] ${hit.text}`;
    if (total + row.length + 1 > maxChars) break;
    lines.push(row);
    total += row.length + 1;
    kept.push(hit);
  }
  if (!kept.length) return { text: "", hits: [], mode: result.mode };
  return {
    text: lines.join("\n"),
    hits: kept,
    mode: result.mode,
    ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
  };
}
