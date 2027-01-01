import { isDeepStrictEqual as equal } from "node:util";
import { isValidDateKey, parseMemory, validMemory } from "./memory-store.mjs";
import { SPACE_ID as UUID } from "./spaces-store.mjs";
import { normalizeDelivery } from "./delivery/policy.mjs";

export function conflict(file, reason) {
  return Object.assign(new Error(`${file}：${reason}。请在数据仓库核对本机和远端版本，确认合并后重试`), {
    conflict: { file, reason },
  });
}

const uuid = (value) => typeof value === "string" && UUID.test(value);
const space = (value) => value === null || uuid(value);
const text = (value) => typeof value === "string" && !value.includes("\0");
const nonempty = (value) => text(value) && !!value.trim();
const only = (obj, keys) => Object.keys(obj).every((key) => keys.includes(key));
const access = ["ownerBotId", "ownerSpaceId", "spaceId", "collaborators", "status", "delivery"];
const fields = ["schemaVersion", "id", "name", "slug", "description", "aliases", "resources", ...access];
const daily = /^memory\/(\d{4}-\d{2}-\d{2})\.md$/;
const archive = /^archive\/[^/]+\.jsonl$/;
const structured = (name) => name === "DECISIONS.md" || name === "STATE.md" || daily.test(name) || archive.test(name);

function json(file, raw) {
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch {
    // Do not surface JSON.parse excerpts containing private data in sync status.
  }
  throw conflict(file, "无法读取 JSON 对象");
}

function profile(file, raw) {
  const p = json(file, raw);
  if (p.schemaVersion !== 1 || !uuid(p.id) || file !== `_projects/${p.id}/project.json` ||
      !nonempty(p.name) || !text(p.slug) || !text(p.description) || !only(p, fields) ||
      !Array.isArray(p.aliases) || !p.aliases.every(nonempty) || !Array.isArray(p.resources) ||
      !space(p.spaceId) || !uuid(p.ownerBotId) || ("ownerSpaceId" in p && !space(p.ownerSpaceId)) ||
      !["active", "paused", "archived"].includes(p.status) || !Array.isArray(p.collaborators))
    throw conflict(file, "项目身份或配置无效");
  const members = new Set([p.ownerBotId]);
  for (const c of p.collaborators) {
    if (!uuid(c?.botId) || members.has(c.botId) || !only(c, ["botId", "permission", "spaceId"]) ||
        !["read", "contribute"].includes(c.permission) || ("spaceId" in c && !space(c.spaceId)))
      throw conflict(file, "协作者重复或授权无效");
    members.add(c.botId);
  }
  const resources = new Set();
  for (const r of p.resources) {
    if (!uuid(r?.id) || resources.has(r.id) || !only(r, ["id", "type", "key", "purpose"]) ||
        !["git", "link"].includes(r.type) || !nonempty(r.key) || !text(r.purpose))
      throw conflict(file, "资源 ID 或配置无效");
    resources.add(r.id);
  }
  if (Object.hasOwn(p, "delivery")) {
    try { normalizeDelivery(p.delivery); }
    catch { throw conflict(file, "项目交付策略无效"); }
  }
  return p;
}

function choose(file, base, remote, local, reason) {
  if (equal(remote, local) || equal(local, base)) return remote;
  if (equal(remote, base)) return local;
  throw conflict(file, reason);
}

function mergeProfile(file, versions) {
  const [base, remote, local] = versions.map((raw) => raw == null ? null : profile(file, raw));
  if (!base && !equal(remote, local)) throw conflict(file, "两端独立创建了不同的同 ID 项目");
  // Access is a single decision: never combine a transfer with an independent grant.
  const acl = (p) => access.map((key) => p?.[key]);
  choose(file, acl(base), acl(remote), acl(local), "两端同时修改了权限、归属、生命周期或交付策略");
  const merged = {};
  for (const key of fields)
    merged[key] = choose(file, base?.[key], remote[key], local[key], `两端同时修改了 ${key}`);
  return JSON.stringify(merged, null, 2) + "\n";
}

function records(file, name, raw) {
  const jsonl = archive.test(name);
  const date = daily.exec(name)?.[1];
  const rows = new Map();
  let title;
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    if (!jsonl && !rows.size && !title && /^#\s+\S/.test(value)) {
      title = value;
      continue;
    }
    if (!jsonl && !/^-\s+/.test(value)) throw conflict(file, "无法识别记录格式");
    const row = json(file, jsonl ? value : value.slice(1));
    if (!(jsonl ? nonempty(row.id) : uuid(row.id) && isValidDateKey(row.date)) || rows.has(row.id))
      throw conflict(file, "记录 ID 重复或日期无效");
    if (date && (date !== row.date || !nonempty(row.source) || !nonempty(row.text)))
      throw conflict(file, "日记日期、来源或内容无效");
    if (name === "STATE.md" && (!nonempty(row.title) || !text(row.detail) || !["active", "done"].includes(row.status)))
      throw conflict(file, "任务记录无效");
    if (name === "DECISIONS.md" && (!nonempty(row.conclusion) || !nonempty(row.basis) ||
        !["active", "superseded"].includes(row.status) || !Array.isArray(row.supersedes) || !row.supersedes.every(uuid)))
      throw conflict(file, "决策记录无效");
    rows.set(row.id, row);
  }
  return { rows, title };
}

function sameArchiveEntry(remote, local) {
  if (typeof remote?.archivedAt !== "string" || typeof local?.archivedAt !== "string") return false;
  return equal({ ...remote, archivedAt: local.archivedAt }, local);
}

function mergeRecords(file, name, versions) {
  const [base, remote, local] = versions.map((raw) => records(file, name, raw));
  const title = choose(file, base.title, remote.title, local.title, "标题冲突");
  const prefix = archive.test(name) ? "" : "- ";
  const lines = title ? [title, ""] : [];
  for (const id of new Set([...remote.rows.keys(), ...local.rows.keys()])) {
    const before = base.rows.get(id), theirs = remote.rows.get(id), ours = local.rows.get(id);
    // Independent Sleep runs can record the same entry at different times.
    const row = name === "archive/memory-archive.jsonl" && !equal(before, theirs) && !equal(before, ours) && sameArchiveEntry(theirs, ours)
      ? (theirs.archivedAt <= ours.archivedAt ? theirs : ours)
      : choose(file, before, theirs, ours, "同一 ID 的编辑或删除冲突");
    if (row) lines.push(prefix + JSON.stringify(row));
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

function validateDecisions(file, rows) {
  const successor = new Map();
  for (const row of rows.values()) {
    for (const id of row.supersedes) {
      if (!rows.has(id)) throw conflict(file, "被替代的决策不存在");
      if (successor.has(id)) throw conflict(file, "同一决策有竞争后继");
      successor.set(id, row.id);
    }
  }
  const checked = new Set();
  for (const [id, row] of rows) {
    if (successor.has(id) !== (row.status === "superseded")) throw conflict(file, "决策状态与替代关系不符");
    const chain = new Set();
    for (let cursor = id; cursor && !checked.has(cursor); cursor = successor.get(cursor)) {
      if (chain.has(cursor)) throw conflict(file, "决策替代关系存在循环");
      chain.add(cursor);
    }
    for (const visited of chain) checked.add(visited);
  }
}

async function validateMembers(tree, file, project) {
  const checkSpace = async (id) => {
    if (id !== null && json(file, await tree.read(`_spaces/${id}/space.json`)).id !== id)
      throw conflict(file, "引用了不存在或身份不符的领域");
  };
  await checkSpace(project.spaceId);
  for (const { botId, spaceId = project.spaceId } of [
    { botId: project.ownerBotId, spaceId: project.ownerSpaceId }, ...project.collaborators,
  ]) {
    const bot = json(file, await tree.read(`${botId}/bot.json`));
    if (bot.id !== botId || (bot.spaceId ?? null) !== spaceId)
      throw conflict(file, "负责人或协作者身份、授权领域与引用不符");
    if (spaceId !== project.spaceId) await checkSpace(spaceId);
  }
}

function pinned(file, raw) {
  if (raw == null) return null;
  try {
    validMemory(raw);
  } catch {
    throw conflict(file, "项目记忆章节无效");
  }
  const headings = parseMemory(raw).headings;
  const start = headings.find((h) => h.title === "## Pinned").start;
  const end = headings.find((h) => h.title === "## Learned").start;
  return raw.slice(start, end).replaceAll("\r\n", "\n");
}

// Build the semantic plan from the three committed trees, not just Git's unmerged stages.
export async function projectMerges(base, remote, local) {
  const plan = new Map();
  for (const file of new Set([...base.files.keys(), ...remote.files.keys(), ...local.files.keys()])) {
    if (!file.startsWith("_projects/")) continue;
    const [before, theirs, ours] = [base, remote, local].map((tree) => tree.files.get(file));
    if (before === theirs || before === ours || theirs === ours) continue;
    if (!theirs || !ours) throw conflict(file, "一端删除，另一端修改");
    const name = file.split("/").slice(2).join("/");
    if (name !== "project.json" && name !== "MEMORY.md" && !structured(name)) continue;
    const versions = await Promise.all([base, remote, local].map((tree) => tree.read(file)));
    if (name === "project.json") plan.set(file, mergeProfile(file, versions));
    else if (name === "MEMORY.md") {
      const versionsPinned = versions.map((raw) => pinned(file, raw));
      choose(file, ...versionsPinned, "两端同时修改了 Pinned");
    } else plan.set(file, mergeRecords(file, name, versions));
  }
  return plan;
}

// The candidate can be a fetched commit, local tip, or a not-yet-committed merge index.
export async function validateProjects(tree, parents = []) {
  const projects = new Set();
  const ids = new Set();
  for (const file of tree.files.keys()) {
    if (file !== "_projects" && !file.startsWith("_projects/")) continue;
    const [, id, ...parts] = file.split("/");
    const name = parts.join("/");
    if (!uuid(id) || !name) throw conflict(file, "项目路径无效");
    projects.add(id);
    const raw = await tree.read(file);
    if (name === "MEMORY.md") pinned(file, raw);
    if (!structured(name)) continue;
    const { rows } = records(file, name, raw);
    if (name === "DECISIONS.md") validateDecisions(file, rows);
    if (!archive.test(name)) {
      for (const key of rows.keys()) {
        if (ids.has(key)) throw conflict(file, "记录 ID 已在其他文件中使用");
        ids.add(key);
      }
    }
  }
  for (const id of projects) {
    const file = `_projects/${id}/project.json`;
    await validateMembers(tree, file, profile(file, await tree.read(file)));
  }
  for (const parent of parents) {
    for (const [file, hash] of parent.files) {
      if (!/^_projects\/[^/]+\/(?:project\.json|STATE\.md)$/.test(file) || hash === tree.files.get(file)) continue;
      if (file.endsWith("project.json")) {
        if (!tree.files.has(file)) throw conflict(file, "项目注册不能直接删除，请改为归档");
        continue;
      }
      const previous = records(file, "STATE.md", await parent.read(file)).rows;
      const current = records(file, "STATE.md", await tree.read(file)).rows;
      for (const [id, row] of previous) {
        if (!current.has(id) || (row.status === "done" && current.get(id).status !== "done"))
          throw conflict(file, "任务缺少结束标记或已结束任务被重新激活");
      }
    }
  }
}
