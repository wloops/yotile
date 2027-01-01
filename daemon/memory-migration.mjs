// Offline rehearsal only. Never discover a home directory, daemon, Git remote or real Bot root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { atomicWrite, isValidDateKey, parseMemoryBullets, parseMemoryLineMeta, sha256 } from "./memory-store.mjs";
import { legacySourceIds } from "./legacy-source-ids.mjs";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = (value) => sha256(JSON.stringify(value));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const text = (value) => typeof value === "string" && value.trim() && !/[\0\r\n]/.test(value);

function read(file) {
  const info = stat(file);
  check(info?.isFile() && info.nlink === 1, `需要独立普通文件：${file}`);
  const data = fs.readFileSync(file);
  check(Buffer.from(data.toString()).equals(data) && !data.includes(0), `非 UTF-8 文本：${file}`);
  return data.toString();
}

function fixture(root) {
  check(typeof root === "string" && path.isAbsolute(root), "必须显式指定绝对演练路径");
  const temp = fs.realpathSync(os.tmpdir());
  check(stat(root)?.isDirectory(), "演练路径不是普通目录");
  const base = fs.realpathSync(root);
  check(path.dirname(base) === temp && path.basename(base).startsWith("yotile-v1-"), "仅允许隔离的临时演练目录");
  const marker = JSON.parse(read(path.join(base, "rehearsal.json")));
  check(marker.synthetic === true && text(marker.executorId), "缺少合成样本声明与唯一执行端");
  return { base, marker };
}

// Capture bytes, not mtimes. Refuse links or repository metadata even inside backups.
function snapshot(dir) {
  const files = Object.create(null);
  function visit(folder, prefix) {
    check(stat(folder)?.isDirectory(), "需要普通目录：" + folder);
    for (const name of fs.readdirSync(folder).sort()) {
      check(name !== ".git", "不接受真实 Git 工作区");
      const file = path.join(folder, name);
      if (stat(file).isDirectory()) visit(file, prefix + name + "/");
      else files[prefix + name] = read(file);
    }
  }
  visit(dir, "");
  return files;
}

const revisions = (files) => Object.fromEntries(Object.keys(files).sort().map((key) => [key, sha256(files[key])]));
const revision = (files) => digest(revisions(files));
const primary = (base) => snapshot(path.join(base, "bots"));
const peer = (base) => snapshot(path.join(base, "peer"));

function inventory(files) {
  const bots = new Map(), projects = new Map(), bindings = [], entries = [];
  for (const [file, raw] of Object.entries(files)) {
    const [id, name, extra] = file.split("/");
    if (UUID.test(id) && name === "bot.json" && !extra) {
      const bot = JSON.parse(raw);
      check(bot.id === id && Array.isArray(bot.projects ?? []), `Bot 配置错误：${file}`);
      bots.set(id, bot);
      for (const ref of bot.projects ?? []) bindings.push({ botId: id, key: ref.key, name: ref.name });
    }
  }
  const spaceExists = (id) => id === null || (UUID.test(id) && JSON.parse(files[`_spaces/${id}/space.json`] ?? "null")?.id === id);
  for (const [file, raw] of Object.entries(files)) {
    const match = /^_projects\/([^/]+)\/project\.json$/.exec(file);
    if (!match) continue;
    const p = JSON.parse(raw);
    check(UUID.test(p.id) && p.id === match[1] && p.schemaVersion === 1 && text(p.name) && text(p.slug) && typeof p.description === "string" &&
      ["active", "paused", "archived"].includes(p.status) && bots.has(p.ownerBotId) &&
      spaceExists(p.spaceId) && Array.isArray(p.collaborators) && Array.isArray(p.resources) &&
      Array.isArray(p.aliases) && p.aliases.every(text), `项目配置或引用错误：${file}`);
    const ownerSpaceId = bots.get(p.ownerBotId).spaceId ?? null;
    check(spaceExists(ownerSpaceId) && (Object.hasOwn(p, "ownerSpaceId") ? p.ownerSpaceId : p.spaceId) === ownerSpaceId,
      `负责人领域不符：${file}`);
    const members = new Set([p.ownerBotId]);
    for (const c of p.collaborators) {
      check(bots.has(c.botId) && !members.has(c.botId) && ["read", "contribute"].includes(c.permission), `协作者引用错误：${file}`);
      const actual = bots.get(c.botId).spaceId ?? null;
      check(spaceExists(actual) && (Object.hasOwn(c, "spaceId") ? c.spaceId : p.spaceId) === actual,
        "协作者领域不符：" + file);
      members.add(c.botId);
    }
    const resources = new Set();
    for (const r of p.resources) {
      check(typeof r.purpose === "string" && UUID.test(r.id) && !resources.has(r.id) && ["git", "link"].includes(r.type) && text(r.key), `资源引用错误：${file}`);
      resources.add(r.id);
    }
    const visibility = { spaceId: p.spaceId, ownerBotId: p.ownerBotId, ownerSpaceId, collaborators: p.collaborators };
    projects.set(p.id, { id: p.id, name: p.name, status: p.status, visibility,
      visibilityRevision: digest(visibility), aliases: [p.name, p.slug, ...p.aliases].filter(Boolean) });
  }
  for (const [file, raw] of Object.entries(files)) {
    const [botId, ...parts] = file.split("/");
    if (!bots.has(botId)) continue;
    const rel = parts.join("/");
    const day = /^memory\/(\d{4}-\d{2}-\d{2})\.md$/.exec(rel)?.[1];
    if (!day && !["MEMORY.md", "STATE.md"].includes(rel)) continue;
    const lines = raw.split(/\r?\n/);
    const sections = new Map(parseMemoryBullets(raw).entries.map((e) => [e.lineIndex, e.section]));
    const ids = legacySourceIds(file, lines);
    for (const [index, line] of lines.entries()) {
      if (!ids[index]) continue;
      const content = line.replace(/^- /, "").trim();
      const section = rel === "MEMORY.md" ? sections.get(index) : day ? "Daily" : "State";
      const recorded = parseMemoryLineMeta(content).recordedDate;
      const date = day ?? recorded;
      const candidates = [...projects.values()].filter((p) => p.aliases.some((name) => content.includes(name)));
      const conflicts = [];
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (!section || section === "Pinned" || !/^- \S/.test(line) ||
          (next < lines.length && !/^(?:- |#{1,6}[ \t])/.test(lines[next]))) conflicts.push("protected-or-multiline");
      if (day && recorded && day !== recorded) conflicts.push("date-conflict");
      if (!isValidDateKey(date)) conflicts.push("missing-date");
      if (candidates.length > 1) conflicts.push("ambiguous");
      entries.push({ sourceId: ids[index], sourceRevision: sha256(raw),
        botId, file, line: index + 1, section: section ?? "other", date, content,
        suggestedProjectId: candidates.length === 1 ? candidates[0].id : null,
        candidates: candidates.map((p) => ({ id: p.id, visibility: p.visibility })),
        conflicts, unclassified: !candidates.length });
    }
  }
  return { revision: revision(files), bindings, projects: [...projects.values()], entries };
}

export function previewMigration(root) {
  const { base } = fixture(root);
  return inventory(primary(base));
}

// Each explicit mapping names a previously reviewed entry and audience. Do not infer
// an ACL, distribute Pinned, or promote a recollection to a decision by default.
function prepare(files, mapping, marker) {
  const scan = inventory(files);
  check(mapping?.revision === scan.revision, "源版本变化，请重新预览");
  check(mapping.executorId === marker.executorId && Array.isArray(mapping.entries) && mapping.entries.length, "缺少执行端或映射");
  const sources = new Map(scan.entries.map((e) => [e.sourceId, e]));
  const targets = new Map(scan.projects.map((p) => [p.id, p]));
  const after = { ...files }, ledger = [];
  const used = new Set();
  for (const [file, raw] of Object.entries(files)) {
    const match = /^_projects\/[^/]+\/(?:(DECISIONS|STATE)|memory\/([^/]+))\.md$/.exec(file);
    if (!match) continue;
    const [, kind, day] = match;
    const title = kind === "DECISIONS" ? "Decisions" : kind === "STATE" ? "State" : day;
    const [heading, separator, ...lines] = raw.split(/\r?\n/);
    check(heading === "# " + title && separator === "" && (!day || isValidDateKey(day)), "目标标题或日期错误：" + file);
    for (const [index, line] of lines.entries()) {
      if (!line && index === lines.length - 1) continue;
      check(line.startsWith("- "), "目标记录格式错误：" + file);
      const row = JSON.parse(line.slice(2));
      check(UUID.test(row?.id) && !used.has(row.id) && isValidDateKey(row.date), "目标 ID 或日期冲突：" + file);
      if (kind === "DECISIONS") {
        check(text(row.conclusion) && text(row.basis) && ["active", "superseded"].includes(row.status) &&
          Array.isArray(row.supersedes) && row.supersedes.every((id) => UUID.test(id)), "决定格式错误：" + file);
      } else if (kind === "STATE") {
        check(text(row.title) && text(row.detail) && ["active", "done"].includes(row.status), "任务格式错误：" + file);
      } else {
        check(row.date === day && text(row.source) && text(row.text), "事件格式错误：" + file);
      }
      used.add(row.id);
    }
  }
  for (const item of mapping.entries) {
    const src = sources.get(item.sourceId), project = targets.get(item.projectId);
    check(src && !src.conflicts.some((c) => c !== "ambiguous"), "来源重复、受保护或无法安全拆分");
    sources.delete(item.sourceId);
    check(src.candidates.some((candidate) => candidate.id === item.projectId), "目标不在已审核候选中");
    check(project?.status === "active" && item.visibilityRevision === project.visibilityRevision, "目标或可见范围已变化");
    const access = project.visibility;
    check(access.ownerBotId === src.botId || (item.kind === "daily" && access.collaborators.some(
      (c) => c.botId === src.botId && c.permission === "contribute")), "来源 Bot 无目标写入权限");
    check(["daily", "decision", "state"].includes(item.kind), "需要明确指定目标类型");
    const id = item.sourceId.slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-5$3-8$4-$5");
    check(!used.has(id), "目标 ID 已存在，请核对迁移台账");
    used.add(id);
    const { date } = src;
    const row = { id, date };
    let rel, title;
    if (item.kind === "decision") {
      check(text(item.basis), "决定缺少确认依据");
      rel = "DECISIONS.md";
      title = "Decisions";
      Object.assign(row, { conclusion: src.content, basis: item.basis, status: "active", supersedes: [] });
    } else if (item.kind === "state") {
      check(text(item.title) && ["active", "done"].includes(item.status), "任务缺少标题或状态");
      rel = "STATE.md";
      title = "State";
      Object.assign(row, { title: item.title, detail: src.content, status: item.status });
    } else {
      rel = `memory/${date}.md`;
      title = date;
      Object.assign(row, { source: `migration:${item.sourceId}`, text: src.content });
    }
    const file = `_projects/${project.id}/${rel}`;
    const body = after[file] ?? `# ${title}\n\n`;
    after[file] = body + (body.endsWith("\n") ? "" : "\n") + "- " + JSON.stringify(row) + "\n";
    ledger.push({ sourceId: src.sourceId, sourceRevision: src.sourceRevision, sourceFile: src.file, botId: src.botId,
      projectId: project.id, visibilityRevision: project.visibilityRevision, targetId: id,
      targetRevision: digest(row), file, date });
  }
  return { ledger, after, confirmation: digest([mapping, ledger, revision(after)]) };
}

export function planMigration(root, mapping) {
  const { base, marker } = fixture(root);
  const { ledger, confirmation } = prepare(primary(base), mapping, marker);
  return { ledger, confirmation };
}

function backup(base, name, files) {
  const folder = path.join(base, name);
  if (!stat(folder)) {
    const staging = fs.mkdtempSync(path.join(base, ".backup-"));
    for (const [file, data] of Object.entries(files)) atomicWrite(path.join(staging, file), data);
    check(revision(snapshot(staging)) === revision(files), "备份恢复演练校验失败");
    fs.renameSync(staging, folder);
  }
  check(revision(snapshot(folder)) === revision(files), "备份恢复演练校验失败");
}

function stateOf(base) {
  const file = path.join(base, "migration.json");
  return stat(file) ? JSON.parse(read(file)) : null;
}

function save(base, state) {
  atomicWrite(path.join(base, "migration.json"), json(state));
  return state;
}

// The state file is a local integration contract, never a claim to have stopped a daemon.
export function migrationPolicy(root) {
  const state = stateOf(fixture(root).base);
  return { readMode: state?.readMode ?? "legacy", paused: state?.paused ?? true,
    suppressLegacySourceIds: state?.readMode === "project" ? state.ledger.map((l) => l.sourceId) : [] };
}

export function executeMigration(root, action, mapping, confirmation) {
  const { base, marker } = fixture(root);
  check(["apply", "cutover", "rollback"].includes(action) && text(confirmation), "需要显式操作和确认摘要");
  check(marker.writesPaused === true && marker.sleepPaused === true && marker.publishPaused === true,
    "演练双方须先暂停并发写入、整理和同步发布");
  // Process exit releases the SQLite lock, including after SIGKILL.
  const lock = path.join(base, ".migration-lock.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const info = stat(lock + suffix);
    if (info) check(info.isFile() && info.nlink === 1, "无效演练锁");
  }
  const db = new DatabaseSync(lock, { timeout: 0 });
  try {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (error.errcode === 5) throw new Error("已有迁移写操作在途");
      throw error;
    }
    let state = stateOf(base);
    check(digest(fixture(root).marker) === digest(marker), "执行端或暂停状态变化");
    const current = primary(base), other = peer(base);
    const original = state ? snapshot(path.join(base, "before")) : current;
    const plan = prepare(original, mapping, marker);
    check(plan.confirmation === confirmation && (!state || state.confirmation === confirmation), "确认摘要不匹配");
    if (state) {
      check(state.sourceRevision === mapping.revision && state.afterRevision === revision(plan.after) &&
        digest(state.ledger) === digest(plan.ledger), "迁移台账与已确认映射不符");
    }
    if (action === "rollback") {
      check(state, "无可回退的迁移");
      if (state.phase === "rolled-back") return state;
      const suffix = state.phase === "rolling-back" ? state.delta : randomUUID();
      check(UUID.test(suffix), "回退批次无效");
      save(base, { ...state, paused: true, phase: "rolling-back", delta: suffix });
      backup(base, "delta-local-" + suffix, current);
      backup(base, "delta-peer-" + suffix, other);
      check(revision(primary(base)) === revision(current) && revision(peer(base)) === revision(other), "回退期间发生并发写入");
      return save(base, { ...state, phase: "rolled-back", readMode: "legacy", paused: true, delta: suffix });
    }
    check(!state || ["applying", "staged", "active"].includes(state.phase), "回退中或已回退，禁止继续写入");
    const afterRevision = revision(plan.after);
    if (action === "cutover") {
      check(state && ["staged", "active"].includes(state.phase) && revision(current) === afterRevision &&
        revision(other) === afterRevision, "请先核对迁移结果并完成双机一致性校验");
      if (state.phase === "active") return state;
      return save(base, { ...state, phase: "active", readMode: "project", paused: false });
    }
    if (!state) {
      check(revision(other) === mapping.revision, "两端尚未同步");
      backup(base, "before", original);
      state = save(base, { phase: "applying", paused: true, readMode: "legacy", confirmation,
        sourceRevision: mapping.revision, afterRevision, ledger: plan.ledger });
    }
    if (state.phase !== "applying") {
      check(revision(current) === afterRevision, "迁移后存在增量，禁止覆盖，请重新预览");
      return state;
    }
    // A crash can leave a mixture of exact pre- and post-images. Never resume
    // over a third version, a new source, a deletion or a divergent peer.
    const wanted = new Set(plan.ledger.map((row) => row.file));
    const before = { ...current };
    for (const file of wanted) {
      if (current[file] === plan.after[file]) {
        if (original[file] === undefined) delete before[file];
        else before[file] = original[file];
      }
    }
    check(revision(before) === mapping.revision && revision(other) === mapping.revision, "源版本变化，请重新预览");
    for (const file of wanted) {
      if (current[file] === plan.after[file]) continue;
      // Keep interrupted staging files outside the replicated tree.
      const staged = path.join(base, ".record-" + randomUUID());
      const target = path.join(base, "bots", file);
      fs.writeFileSync(staged, plan.after[file], { flag: "wx", mode: 0o600 });
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        check(revision(primary(base)) === revision(current) && revision(peer(base)) === mapping.revision &&
          digest(fixture(root).marker) === digest(marker), "迁移期间发生并发写入或暂停状态变化");
        fs.renameSync(staged, target);
      } finally {
        fs.rmSync(staged, { force: true });
      }
      current[file] = plan.after[file];
    }
    check(revision(primary(base)) === afterRevision && revision(peer(base)) === mapping.revision, "迁移内容核对失败");
    return save(base, { ...state, phase: "staged" });
  } finally {
    db.close();
  }
}
