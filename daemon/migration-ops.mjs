import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { atomicWrite, isValidDateKey, parseMemoryBullets, parseMemoryLineMeta, sha256 } from "./memory-store.mjs";
import { readText, isId, fields, text } from "./project-documents.mjs";
import { readSpaceMembership } from "./spaces-store.mjs";
import { legacySourceIds } from "./legacy-source-ids.mjs";
import { validateProjects } from "./project-migration-validation.mjs";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const digest = (value) => sha256(JSON.stringify(value));
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const ordered = (files) => Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const revision = (entries) => digest(ordered(entries));
const botIdPattern = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const botFile = new RegExp("^" + botIdPattern + "/(.+)$");
const registeredFile = new RegExp("^_(projects|spaces)/" + botIdPattern + "/(.+)$");

function managedText(file) {
  const bot = botFile.exec(file);
  if (bot) return /^(?:bot\.json|MEMORY\.md|STATE\.md|memory\/\d{4}-\d{2}-\d{2}\.md)$/.test(bot[1]);
  const registry = registeredFile.exec(file);
  if (!registry) return false;
  if (registry[1] === "spaces") return registry[2] === "space.json";
  return /^(?:project\.json|MEMORY\.md|DECISIONS\.md|STATE\.md|memory\/\d{4}-\d{2}-\d{2}\.md|archive\/[^/]+\.jsonl)$/.test(registry[2]);
}

function blob(bytes, algorithm) {
  return createHash(algorithm).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

function entry(bytes, mode, algorithm) {
  return { hash: blob(bytes, algorithm), mode };
}

function outputEntries(output, algorithm) {
  return Object.fromEntries(Object.entries(output).map(([file, body]) => [file, entry(Buffer.from(body), "100644", algorithm)]));
}
const uuid = (seed) => digest(seed).slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-5$3-8$4-$5");
const rootLimit = 64 * 1024 * 1024;
const journalLimit = rootLimit * 4;

function check(ok, migrationMessage) {
  if (!ok) throw Object.assign(Error(migrationMessage), { migrationMessage });
}

function privateFile(file, limit = rootLimit) {
  const info = stat(file);
  check(info?.isFile() && info.nlink === 1 && info.uid === process.getuid() && !(info.mode & 0o077),
    "本机状态和迁移日志需要当前用户独占的普通文件（0600）");
  fs.accessSync(file, fs.constants.R_OK);
  return readText(file, limit);
}

function jsonFile(raw) {
  const value = JSON.parse(raw);
  check(value && typeof value === "object" && !Array.isArray(value), "需要 JSON 对象");
  return value;
}

function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args], {
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: rootLimit, timeout: 30_000,
  });
}

function within(parent, child) {
  return child === parent || child.startsWith(parent + path.sep);
}

function validateLocations(root, state, journal) {
  check(path.isAbsolute(root) && fs.realpathSync(root) === root && stat(root)?.isDirectory() &&
    stat(path.join(root, ".git"))?.isDirectory() && git(root, "rev-parse", "--show-toplevel").trim() === root,
    "需要绝对路径下的普通 Git 工作区");
  check(path.isAbsolute(state) && fs.realpathSync(state) === state && !within(root, state),
    "本机状态必须在 Git 工作区外");
  if (!journal) return;
  const info = stat(journal);
  check(path.isAbsolute(journal) && fs.realpathSync(journal) === journal && info?.isDirectory() &&
    info.uid === process.getuid() && !(info.mode & 0o077) && !within(root, journal) && !within(journal, state),
    "日志目录必须独立且仅当前操作员可访问（0700）");
  fs.accessSync(journal, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
}

function snapshot(root, { rollbackDelta = false } = {}) {
  const head = git(root, "rev-parse", "HEAD").trim();
  const branch = git(root, "symbolic-ref", "-q", "HEAD").trim();
  check(branch.startsWith("refs/heads/"), "需要本地分支");
  const tracking = git(root, "for-each-ref", "--format=%(upstream)", branch).trim();
  let upstream;
  try {
    upstream = git(root, "rev-parse", "--verify", (tracking || "refs/remotes/origin/main") + "^{commit}").trim();
  } catch {
    check(false, "缺少上游引用。请在停机前刷新当前上游或明确的 origin/main");
  }
  for (const name of ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"])
    check(!stat(path.join(root, ".git", name)), "存在未结束的 Git 操作");
  check(!git(root, "ls-files", "--unmerged", "-z"), "索引存在冲突");
  check(!git(root, "diff-index", "--cached", "--name-only", "-z", head, "--"), "索引存在暂存改动");
  const tracked = new Map();
  for (const line of git(root, "ls-tree", "-r", "-z", head).split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    check(/^100(?:644|755) blob /.test(line.slice(0, tab)), "工作区包含不受支持的 Git 文件类型");
    const [, mode, hash] = /^([0-9]+) blob ([0-9a-f]+)$/.exec(line.slice(0, tab));
    tracked.set(line.slice(tab + 1), { hash, mode });
  }
  const algorithm = git(root, "rev-parse", "--show-object-format").trim();
  check(algorithm === "sha1" || algorithm === "sha256", "不支持的 Git 对象格式");
  const entries = Object.create(null);
  const texts = Object.create(null);
  const bodies = Object.create(null);
  const dailyOwners = new Set();
  let bytes = 0;
  function walk(dir, prefix = "") {
    for (const name of fs.readdirSync(dir)) {
      if (!prefix && name === ".git") continue;
      const rel = prefix + name;
      const target = path.join(dir, name);
      check(!/[\u0000-\u001f\u007f\ufffd]/u.test(rel), "工作区包含非法文件名");
      const info = stat(target);
      if (!tracked.has(rel)) {
        const bot = botFile.exec(rel);
        if ((name === ".DS_Store" || bot?.[1] === "AGENTS.md" || bot?.[1] === "CLAUDE.md") &&
          info.isFile() && info.nlink === 1) continue;
        if (bot?.[1] === "CLAUDE.md" && info.isSymbolicLink() && fs.readlinkSync(target) === "AGENTS.md") continue;
      }
      if (info.isDirectory()) {
        check(name !== ".git", "不支持嵌套 Git 工作区");
        walk(target, rel + "/");
      } else {
        check(info.isFile() && info.nlink === 1, "工作区包含链接或特殊文件");
        if (!tracked.has(rel) && !(rel.startsWith("_projects/") && managedText(rel))) {
          const daily = botFile.exec(rel);
          const date = daily && /^memory\/(\d{4}-\d{2}-\d{2})\.md$/.exec(daily[1])?.[1];
          const owner = rel.split("/")[0];
          check(rollbackDelta && date && isValidDateKey(date) && tracked.has(owner + "/bot.json"),
            "工作区包含未追踪的未知文件");
          dailyOwners.add(owner);
        }
        bytes += info.size;
        check(bytes <= rootLimit, "工作区超过备份容量");
        const body = fs.readFileSync(target);
        check(body.length === info.size, "读取期间文件变化");
        const mode = info.mode & 0o100 ? "100755" : "100644";
        check(!(info.mode & 0o7000), "工作区含有 Git 无法保全的特殊权限位");
        entries[rel] = entry(body, mode, algorithm);
        bodies[rel] = body.toString("base64");
        if (managedText(rel)) {
          const raw = body.toString("utf8");
          check(!body.includes(0) && Buffer.from(raw).equals(body), "受管文件需要 UTF-8 文本");
          check(!/^(?:<{7}|={7}|>{7})(?:[ \t]|$)/m.test(raw), "工作区包含未解决的冲突标记");
          texts[rel] = raw;
        }
      }
    }
  }
  walk(root);
  for (const owner of dailyOwners) {
    const profile = texts[owner + "/bot.json"];
    check(profile && jsonFile(profile).id === owner, "新增 Daily 的 Bot 注册无效");
  }
  const clean = Object.keys(entries).length === tracked.size && Object.entries(entries).every(([file, value]) => {
    const recorded = tracked.get(file);
    return recorded?.hash === value.hash && recorded.mode === value.mode;
  });
  return { head, upstream, algorithm, clean, byteLength: bytes, entries, texts, bodies, revision: revision(entries) };
}

function backupImage({ texts, ...image }) {
  return image;
}

function requireClean(image) {
  check(image.clean && image.head === image.upstream, "需要干净 Git 工作区与已刷新且一致的上游");
}

function planFor(files, entries, mapping) {
  fields(mapping, ["projects", "entries"]);
  check(Array.isArray(mapping.projects) && mapping.projects.length > 0 && mapping.projects.length <= 100 &&
    Array.isArray(mapping.entries) && mapping.entries.length <= 10000,
  "需要显式的项目和条目映射");
  const projects = new Map();
  const output = Object.create(null);
  const ledger = [];
  const ids = new Set();
  for (const item of mapping.projects) {
    fields(item, ["botId", "bindingKey"]);
    check(isId(item.botId) && typeof item.bindingKey === "string" && item.bindingKey.length <= 2048 &&
      /^(?:[a-zA-Z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)*|name:[^/\\\r\n]+)$/.test(item.bindingKey) &&
      !item.bindingKey.split("/").some((part) => part === "." || part === ".."), "无效的旧绑定键");
    const botFile = item.botId + "/bot.json";
    const bot = jsonFile(files[botFile]);
    check(bot.id === item.botId && Array.isArray(bot.projects), "来源 Bot 或绑定无效");
    const matches = bot.projects.filter((binding) => binding.key === item.bindingKey);
    check(matches.length === 1, "旧绑定不存在或重复");
    const [binding] = matches;
    const spaceId = readSpaceMembership(bot);
    if (spaceId !== null) check(jsonFile(files["_spaces/" + spaceId + "/space.json"]).id === spaceId, "旧领域不存在");
    const id = uuid(["project", item.botId, item.bindingKey]);
    const resourceId = uuid(["resource", id, item.bindingKey]);
    const prefix = "_projects/" + id + "/";
    check(!projects.has(id) && !Object.keys(entries).some((file) => file.startsWith(prefix)), "项目已存在或重复映射");
    for (const [file, raw] of Object.entries(files)) {
      if (!/^_projects\/[^/]+\/project\.json$/.test(file)) continue;
      const current = jsonFile(raw);
      check(!current.resources.some((resource) => resource.id === resourceId ||
        (current.ownerBotId === bot.id && resource.type === "git" && resource.key === binding.key)), "旧绑定已注册或资源标识冲突");
    }
    const name = text(binding.name, 120).trim();
    const project = { schemaVersion: 1, id, name, slug: name, aliases: [], description: "", spaceId,
      ownerBotId: bot.id, collaborators: [], status: "active",
      resources: [{ id: resourceId, type: "git", key: binding.key, purpose: "" }] };
    const profile = json(project);
    projects.set(id, { ...project, bindingKey: binding.key, revision: sha256(profile),
      visibilityRevision: digest({ spaceId, ownerBotId: bot.id, ownerSpaceId: spaceId, collaborators: [] }) });
    output[prefix + "project.json"] = profile;
  }
  for (const item of mapping.entries) {
    fields(item, ["botId", "bindingKey", "kind", "date", "line", "title", "status"]);
    const project = projects.get(uuid(["project", item.botId, item.bindingKey]));
    const kind = item.kind ?? "daily";
    check(project && ["daily", "learned", "state"].includes(kind) && isValidDateKey(item.date) &&
      Number.isSafeInteger(item.line) && item.line > 0, "需要明确的来源、目标、日期及原始行");
    const rel = kind === "daily" ? "memory/" + item.date + ".md" : kind === "learned" ? "MEMORY.md" : "STATE.md";
    const sourceFile = item.botId + "/" + rel;
    const raw = files[sourceFile];
    check(typeof raw === "string", "来源文件不存在");
    const lines = raw.split(/\r?\n/);
    const index = item.line - 1;
    const sourceId = legacySourceIds(sourceFile, lines)[index];
    const next = lines.slice(index + 1).find((line) => line.trim());
    check(sourceId && /^- \S/.test(lines[index]) && (!next || /^(?:- |#{1,6}[ \t])/.test(next)) && !ids.has(sourceId),
      "来源重复、受保护或无法安全拆成单行");
    if (kind === "learned") check(parseMemoryBullets(raw).entries.some((entry) => entry.lineIndex === index && entry.section === "Learned"),
      "只接受 Learned 区段，Pinned 保留原处");
    const content = text(lines[index].slice(2).trim(), 16_000);
    const bot = jsonFile(files[item.botId + "/bot.json"]);
    const namedBindings = bot.projects.filter(({ name }) => typeof name === "string" && name.trim() && content.includes(name.trim()));
    check(namedBindings.length === 1 && namedBindings[0].key === item.bindingKey,
      "仅接受正文唯一明确提及所选旧绑定名称的条目");
    const { recordedDate: recorded, temporary } = parseMemoryLineMeta(content);
    check(!temporary, "临时或过时内容留在旧结构");
    check((kind === "daily" && !recorded) || recorded === item.date, "来源日期缺失或冲突");
    ids.add(sourceId);
    const targetId = uuid([kind, sourceId]);
    let row, file, heading;
    if (kind === "state") {
      check(["active", "done"].includes(item.status), "State 必须显式确认状态");
      row = { id: targetId, date: item.date, title: text(item.title, 256), detail: text(content, 4096), status: item.status };
      file = "_projects/" + project.id + "/STATE.md";
      heading = "State";
    } else {
      check(item.title === undefined && item.status === undefined, "只有 State 接受任务字段");
      row = { id: targetId, date: item.date, source: "migration:" + sourceId, text: content };
      file = "_projects/" + project.id + "/memory/" + item.date + ".md";
      heading = item.date;
    }
    output[file] = (output[file] ?? "# " + heading + "\n\n") + "- " + JSON.stringify(row) + "\n";
    ledger.push({ kind, botId: item.botId, sourceFile, sourceId, sourceRevision: sha256(raw), line: item.line, date: item.date,
      projectId: project.id, projectRevision: project.revision, visibilityRevision: project.visibilityRevision,
      targetId, targetRevision: digest(row), file });
  }
  return { projects: [...projects.values()], ledger, output };
}

function stateAt(file) {
  const raw = privateFile(file);
  const state = jsonFile(raw);
  check(!state.sync?.conflict, "本机状态记录了同步冲突");
  return { raw, state };
}

function policy(batch, readMode, paused) {
  return { migrationBatch: batch.confirmation, readMode, paused, ledger: batch.ledger };
}

function stateImage(raw, expected) {
  return json({ ...jsonFile(raw), memoryV1: expected });
}

function saveBackup(journal, name, value) {
  const file = path.join(journal, name);
  const expected = json(value);
  check(Buffer.byteLength(expected) <= rootLimit * 4, "备份超出试点容量");
  if (!stat(file)) atomicWrite(file, expected);
  check(privateFile(file, rootLimit * 4) === expected, "已存在的备份与待核对版本不一致");
}

function checkCapacity(value, limit, message) {
  check(Buffer.byteLength(json(value)) <= limit, message);
}

function appliedReceipt(confirmation, handoff) {
  const { primaryWindow, peerWindow, sourceCommit, sourceRevision, targetRevision } = handoff;
  return receipt("applied", "primary", { confirmation, primaryWindow, peerWindow, sourceCommit, sourceRevision, targetRevision });
}

function checkPlanCapacity(plan, batch, localStateBytes, peer) {
  const { confirmation, handoff, output } = plan;
  check(Number.isSafeInteger(peer.localStateBytes) && peer.localStateBytes >= 2 && peer.localStateBytes <= rootLimit,
    "对端缺少有效的本机状态容量回执");
  checkCapacity(appliedReceipt(confirmation, handoff), 4096, "APPLIED 回执超出交接容量");
  const policyBytes = Math.max(...[true, false].flatMap((paused) => ["legacy", "project"].map((readMode) =>
    Buffer.byteLength(stateImage("{}", policy({ confirmation, ledger: handoff.ledger }, readMode, paused))))));
  const stateBytes = Math.max(localStateBytes, peer.localStateBytes) + policyBytes;
  check(stateBytes <= rootLimit, "台账加入后本机状态超出容量");
  checkCapacity({ ...batch, confirmation, handoff, output, phase: "rollback-backed-up", targetCommit: "0".repeat(64),
    deltaRevision: "0".repeat(64) }, journalLimit, "迁移日志超出容量");
  // A normalized JSON state is escaped again inside the private backup image.
  // Reserve two bytes per byte of state and space for the backup envelope.
  check(plan.targetBackupBytes + stateBytes * 2 + 4096 <= journalLimit, "迁移后本机备份超出容量");
}

function verifyRestore(journal, backup) {
  const directory = fs.mkdtempSync(path.join(journal, "restore-check-"));
  try {
    const entries = Object.create(null);
    for (const [file, data] of ordered(backup.image.bodies)) {
      check(!path.isAbsolute(file) && file.split("/").every((part) => part && part !== "." && part !== ".."), "备份包含非法路径");
      const target = path.join(directory, "tree", file);
      const saved = backup.image.entries[file];
      check(saved && ["100644", "100755"].includes(saved.mode), "备份缺少 Git 文件模式");
      const bytes = Buffer.from(data, "base64");
      check(bytes.toString("base64") === data, "备份字节编码无效");
      atomicWrite(target, bytes);
      if (saved.mode === "100755") fs.chmodSync(target, 0o700);
      const mode = stat(target).mode & 0o100 ? "100755" : "100644";
      entries[file] = entry(fs.readFileSync(target), mode, backup.image.algorithm);
    }
    check(revision(entries) === backup.image.revision && revision(backup.image.entries) === backup.image.revision,
      "备份字节或 Git 文件模式恢复失败");
    const state = path.join(directory, "local.json");
    atomicWrite(state, backup.raw);
    check(privateFile(state) === backup.raw, "本机状态恢复演练失败");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function localLocks(paths) {
  const held = [];
  try {
    for (const file of paths.sort()) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        const info = stat(file + suffix);
        check(!info || (info.isFile() && info.nlink === 1 && info.uid === process.getuid()), "迁移锁路径无效");
      }
      const lock = new DatabaseSync(file, { timeout: 0 });
      held.push(lock);
      fs.chmodSync(file, 0o600);
      lock.exec("BEGIN IMMEDIATE");
    }
    return () => held.reverse().forEach((lock) => lock.close());
  } catch (error) {
    held.reverse().forEach((lock) => lock.close());
    throw error;
  }
}


const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function receipt(phase, role, extra) {
  return { version: 1, phase, role, ...extra };
}

function validateReceipt(other, phase, role) {
  check(other?.version === 1 && other.phase === phase && other.role === role, "缺少正确的对端回执");
}

function agree(image, evidence, kind) {
  check(image.head === evidence[kind + "Commit"] && image.revision === evidence[kind + "Revision"], "Git 提交或内容与回执不一致");
}

async function buildPlan(image, mapping, primaryWindow, prepared) {
  requireClean(image);
  validateReceipt(prepared, "prepared", "peer");
  agree(image, prepared, "source");
  check(isId(primaryWindow) && isId(prepared.window) && primaryWindow !== prepared.window, "两端维护窗口无效");
  const { projects, ledger, output } = planFor(image.texts, image.entries, mapping);
  const after = { ...image.entries, ...outputEntries(output, image.algorithm) };
  check(Object.values(output).every((body) => Buffer.byteLength(body) <= 512_000), "目标文档超过产品限制");
  await validateProjects({ files: new Map(Object.entries(after)), read: (file) => output[file] ?? image.texts[file] ?? null });
  const outputBytes = Object.values(output).reduce((total, body) => total + Buffer.byteLength(body), 0);
  check(image.byteLength + outputBytes <= rootLimit, "迁移结果超过工作区快照容量");
  const targetBackup = { ...backupImage(image), entries: after,
    bodies: { ...image.bodies, ...Object.fromEntries(Object.entries(output).map(([file, body]) => [file, Buffer.from(body).toString("base64")])) },
    revision: revision(after) };
  const handoff = { primaryWindow, peerWindow: prepared.window, sourceCommit: image.head, sourceRevision: image.revision,
    targetRevision: revision(after), projectRevisions: projects.map(({ id, revision }) => ({ id, revision })), ledger };
  return { handoff, confirmation: digest(handoff), projects, output, targetBackupBytes: Buffer.byteLength(json(targetBackup)) };
}

function installState(file, before, after) {
  const raw = privateFile(file);
  check(raw === before || raw === after, "本机状态变化，请停止并核对本机日志");
  if (raw !== after) atomicWrite(file, after);
}

function verifyTargets(image, handoff) {
  check(image.revision === handoff.targetRevision, "Git 内容与计划产物不一致");
  for (const { id, revision } of handoff.projectRevisions) {
    check(isId(id) && typeof image.texts["_projects/" + id + "/project.json"] === "string" &&
      sha256(image.texts["_projects/" + id + "/project.json"]) === revision, "项目版本不一致");
  }
  for (const row of handoff.ledger) {
    const raw = image.texts[row.sourceFile];
    check(typeof raw === "string" && sha256(raw) === row.sourceRevision &&
      legacySourceIds(row.sourceFile, raw.split(/\r?\n/))[row.line - 1] === row.sourceId, "来源版本或条目 ID 变化");
    const target = image.texts[row.file]?.split(/\r?\n/).filter((line) => line.startsWith("- "))
      .map((line) => jsonFile(line.slice(2))).find((record) => record.id === row.targetId);
    check(target && digest(target) === row.targetRevision, "目标条目版本变化");
  }
}

export async function runMigration(action, { root, state, role, mapping, journal, incoming, confirmation, exclusive }) {
  check(["preflight", "prepare", "plan", "apply", "cutover", "resume", "backup-rollback", "rollback"].includes(action), "未知迁移操作");
  check(["primary", "peer"].includes(role), "需要指定本机角色 primary 或 peer");
  validateLocations(root, state, journal);
  if (action !== "plan") {
    for (const folder of [root, path.join(root, ".git"), path.dirname(state)]) {
      fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
    }
  }
  if (action === "preflight") {
    const image = snapshot(root);
    requireClean(image);
    const { raw, state: local } = stateAt(state);
    check(!Object.hasOwn(local, "memoryV1"), "发现已有迁移状态，需人工核对");
    checkCapacity({ image: backupImage(image), raw }, journalLimit, "本机备份超出容量");
    return receipt("preflight", role, { sourceCommit: image.head, sourceRevision: image.revision });
  }
  const other = incoming && jsonFile(readText(incoming, 4096));
  if (action === "plan") {
    check(role === "primary" && mapping && journal, "计划需要已准备的主端和显式映射");
    const prepared = jsonFile(privateFile(path.join(journal, "batch.json")));
    check(prepared.phase === "prepared" && prepared.role === role && prepared.root === root && prepared.state === state,
      "主端未在当前维护窗口准备");
    const image = snapshot(root);
    agree(image, prepared, "source");
    const backup = jsonFile(privateFile(path.join(journal, "before.json"), rootLimit * 4));
    check(digest(backup) === prepared.backupRevision && privateFile(state) ===
      stateImage(backup.raw, { readMode: "legacy", paused: true, ledger: [] }), "主端本机状态或备份已变化");
    const built = await buildPlan(image, jsonFile(readText(mapping, rootLimit)), prepared.window, other);
    checkPlanCapacity(built, prepared, Buffer.byteLength(json(jsonFile(backup.raw))), other);
    const { output, targetBackupBytes, ...plan } = built;
    return plan;
  }
  check(exclusive === true && journal, "写操作需要已核实的本机停机独占和独立日志目录");
  const unlock = localLocks([path.join(root, ".git", "yotile-migration.sqlite"), path.join(journal, "lock.sqlite")]);
  try {
    const log = path.join(journal, "batch.json");
    const before = path.join(journal, "before.json");
    const current = () => snapshot(root);
    let batch = stat(log) ? jsonFile(privateFile(log, rootLimit * 4)) : null;
    const save = (phase) => {
      batch.phase = phase;
      checkCapacity(batch, journalLimit, "迁移日志超出容量");
      atomicWrite(log, json(batch));
    };
    if (!batch) {
      check(action === "prepare", "先在本机执行 prepare");
      const image = current();
      requireClean(image);
      const { raw, state: local } = stateAt(state);
      check(!Object.hasOwn(local, "memoryV1"), "发现已有迁移状态，需人工核对");
      const backup = { image: backupImage(image), raw };
      saveBackup(journal, "before.json", backup);
      verifyRestore(journal, jsonFile(privateFile(before, rootLimit * 4)));
      batch = { role, root, state, window: randomUUID(), sourceCommit: image.head, sourceRevision: image.revision,
        backupRevision: digest(backup) };
      save("prepared");
    }
    check(batch.role === role && batch.root === root && batch.state === state, "本机角色或路径与日志不符");
    const base = jsonFile(privateFile(before, rootLimit * 4));
    check(digest(base) === batch.backupRevision && revision(base.image.entries) === batch.sourceRevision, "本机备份损坏");
    const frozen = stateImage(base.raw, { readMode: "legacy", paused: true, ledger: [] });
    if (action === "prepare") {
      check(batch.phase === "prepared", "已有批次，请使用对应恢复命令");
      const image = current();
      requireClean(image);
      agree(image, batch, "source");
      installState(state, base.raw, frozen);
      return receipt("prepared", role, { window: batch.window, sourceCommit: batch.sourceCommit, sourceRevision: batch.sourceRevision,
        localStateBytes: Buffer.byteLength(json(jsonFile(base.raw))) });
    }
    check(hex(confirmation), "需要经审核的确认摘要");
    if (batch.confirmation) check(batch.confirmation === confirmation && digest(batch.handoff) === confirmation, "批次或台账不符");
    if (action === "apply") {
      check(role === "primary" && ["prepared", "applying", "applied"].includes(batch.phase), "仅主端可应用已准备的批次");
      check(privateFile(state) === frozen, "本机停写状态与日志不一致");
      if (batch.phase === "prepared") {
        const image = current();
        agree(image, batch, "source");
        const plan = await buildPlan(image, jsonFile(readText(mapping, rootLimit)), batch.window, other);
        checkPlanCapacity(plan, batch, Buffer.byteLength(json(jsonFile(base.raw))), other);
        check(plan.confirmation === confirmation, "源版本、权限或映射变化，请重做计划");
        Object.assign(batch, { confirmation, handoff: plan.handoff, output: plan.output });
        save("applying");
      }
      const image = current();
      const outputs = outputEntries(batch.output, image.algorithm);
      const baseline = { ...image.entries };
      for (const [file, expected] of Object.entries(outputs)) {
        if (baseline[file]?.hash === expected.hash && baseline[file].mode === expected.mode) delete baseline[file];
      }
      check(revision(baseline) === batch.sourceRevision && revision({ ...baseline, ...outputs }) === batch.handoff.targetRevision,
        "源或目标出现第三版本，拒绝覆盖");
      if (image.revision !== batch.handoff.targetRevision) {
        check(image.head === batch.sourceCommit && image.upstream === batch.sourceCommit, "基线已变，拒绝补写");
        for (const [file, body] of Object.entries(batch.output)) {
          if (image.texts[file] === body) continue;
          const target = path.join(root, file);
          check(!stat(target), "目标已存在");
          atomicWrite(target, body);
        }
      }
      verifyTargets(current(), batch.handoff);
      save("applied");
      return appliedReceipt(confirmation, batch.handoff);
    }
    if (action === "cutover") {
      validateReceipt(other, "applied", "primary");
      check(other.confirmation === confirmation, "对端计划与确认不符");
      check([role === "primary" ? "applied" : "prepared", "cutting-over", "cutover"].includes(batch.phase), "当前阶段不可切换");
      const image = current();
      requireClean(image);
      check(other.sourceCommit === batch.sourceCommit && other.sourceRevision === batch.sourceRevision &&
        other[role + "Window"] === batch.window &&
        image.head !== batch.sourceCommit && git(root, "merge-base", "--is-ancestor", batch.sourceCommit, image.head) === "",
        "迁移提交或对端维护窗口不符");
      let handoff = batch.handoff;
      if (!handoff) {
        check(mapping, "对端切换需要主端审核的同源映射文件");
        const texts = Object.fromEntries(Object.entries(image.texts).filter(([file]) => Object.hasOwn(base.image.entries, file)));
        const prepared = receipt("prepared", "peer", { window: batch.window, sourceCommit: batch.sourceCommit, sourceRevision: batch.sourceRevision });
        const rebuilt = await buildPlan({ ...base.image, texts }, jsonFile(readText(mapping, rootLimit)), other.primaryWindow, prepared);
        check(rebuilt.confirmation === confirmation, "对端从同源映射重算的台账与确认摘要不符");
        const localStateBytes = Buffer.byteLength(json(jsonFile(base.raw)));
        checkPlanCapacity(rebuilt, batch, localStateBytes, { localStateBytes });
        handoff = rebuilt.handoff;
      }
      check(digest(handoff) === confirmation && digest(other) === digest(appliedReceipt(confirmation, handoff)), "应用回执与台账不符");
      verifyTargets(image, handoff);
      if (batch.targetCommit) check(batch.targetCommit === image.head, "迁移提交已变化");
      Object.assign(batch, { confirmation, handoff, targetCommit: image.head });
      save("cutting-over");
      installState(state, frozen, stateImage(base.raw, policy({ ...batch, ledger: batch.handoff.ledger }, "project", true)));
      save("cutover");
      return receipt("cutover", role, { confirmation, targetCommit: image.head, targetRevision: image.revision });
    }
    check(batch.confirmation === confirmation, "本机尚未切换此批次");
    const ledger = { confirmation, ledger: batch.handoff.ledger };
    const target = { targetCommit: batch.targetCommit, targetRevision: batch.handoff.targetRevision };
    const opposite = role === "primary" ? "peer" : "primary";
    if (action === "resume") {
      validateReceipt(other, "cutover", opposite);
      check(other.confirmation === confirmation && other.targetCommit === target.targetCommit && other.targetRevision === target.targetRevision,
        "两端切换回执未指向同一提交及版本");
      check(["cutover", "resuming", "active"].includes(batch.phase), "本机尚未完成切换");
      const image = current();
      requireClean(image);
      agree(image, target, "target");
      save("resuming");
      installState(state, stateImage(base.raw, policy(ledger, "project", true)), stateImage(base.raw, policy(ledger, "project", false)));
      save("active");
      return receipt("active", role, { confirmation, ...target });
    }
    check(["active", "cutover", "rollback-backed-up", "rolling-back", "rolled-back"].includes(batch.phase), "当前阶段不可回退");
    const deltaFile = path.join(journal, "rollback-delta.json");
    if (action === "backup-rollback") {
      check(["active", "cutover", "rollback-backed-up"].includes(batch.phase), "回退已开始");
      const image = snapshot(root, { rollbackDelta: true });
      const { state: local, raw } = stateAt(state);
      check([true, false].some((paused) => digest(local.memoryV1) === digest(policy(ledger, "project", paused))), "本机台账与批次不符");
      const delta = { image: backupImage(image), raw };
      saveBackup(journal, "rollback-delta.json", delta);
      verifyRestore(journal, jsonFile(privateFile(deltaFile, rootLimit * 4)));
      batch.deltaRevision = digest(delta);
      save("rollback-backed-up");
      return receipt("rollback-backed-up", role, { confirmation, ...target, deltaRevision: image.revision });
    }
    validateReceipt(other, "rollback-backed-up", opposite);
    check(other.confirmation === confirmation && other.targetCommit === target.targetCommit &&
      other.targetRevision === target.targetRevision && hex(other.deltaRevision), "需要同一批次的对端回退备份回执");
    check(["rollback-backed-up", "rolling-back", "rolled-back"].includes(batch.phase), "本机尚未备份回退增量");
    const delta = jsonFile(privateFile(deltaFile, rootLimit * 4));
    const image = snapshot(root, { rollbackDelta: true });
    check(digest(delta) === batch.deltaRevision && delta.image.revision === image.revision && delta.image.head === image.head,
      "回退备份损坏或本机已产生新增内容");
    save("rolling-back");
    installState(state, delta.raw, stateImage(delta.raw, policy(ledger, "legacy", true)));
    save("rolled-back");
    return receipt("rolled-back", role, { confirmation, deltaRevision: image.revision });
  } finally {
    unlock();
  }
}
