import fs from "node:fs";
import path from "node:path";
import { atomicWrite, fail, sha256 } from "./memory-store.mjs";
import { readSpaceMembership } from "./spaces-store.mjs";
import { checkDirectory, fields, isId, projectDocument, readText, text } from "./project-documents.mjs";
import { projectBinding } from "./project-bindings.mjs";
import { normalizeDelivery } from "./delivery/policy.mjs";

const configKeys = ["schemaVersion", "id", "name", "slug", "description", "aliases", "status", "spaceId",
  "ownerBotId", "ownerSpaceId", "collaborators", "resources", "delivery"];
const access = (p) => JSON.stringify([p.spaceId, p.ownerBotId, p.ownerSpaceId, p.collaborators]);
const permission = (p, id) => p.ownerBotId === id ? "owner" : p.collaborators.find((c) => c.botId === id)?.permission;
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const memberSpace = (member, project) => Object.hasOwn(member, "spaceId") ? member.spaceId : project.spaceId;
const crossSpace = (p) => Object.hasOwn(p, "ownerSpaceId") || p.collaborators.some((c) => Object.hasOwn(c, "spaceId"));

// No default admin. Keep credentials out of the working tree, child processes and error messages.
export function projectAuthentication(raw, findLocalActor = () => undefined) {
  const actors = new Map();
  try {
    const tokens = JSON.parse(raw ?? "{}");
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) throw Error();
    for (const [id, token] of Object.entries(tokens)) {
      if (!isId(id) || typeof token !== "string" || !/^[A-Za-z0-9._~-]{32,256}$/.test(token) ||
          actors.has(sha256(token))) throw Error();
      actors.set(sha256(token), id);
    }
  } catch {
    actors.clear();
    console.error("[projects] 项目凭据配置无效，管理接口已禁用");
  }
  const authenticate = (authorization) => {
    const token = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(authorization ?? "")?.[1];
    const digest = token && sha256(token);
    const id = digest && (actors.get(digest) ?? findLocalActor(digest));
    if (!id) fail(401, "需要有效的本机项目凭据");
    return id;
  };
  authenticate.configured = raw !== undefined;
  return authenticate;
}

export function assertCurrentProjectAuthorization(sync) {
  if (sync.paused) fail(409, "迁移期间已暂停该操作");
  if (sync.conflict) fail(409, "同步冲突未解决，项目访问已暂停");
}

function list(value, max, convert) {
  if (!Array.isArray(value) || value.length > max) fail(400, "项目列表字段无效");
  return value.map(convert);
}
function resource(r) {
  fields(r, ["id", "type", "key", "purpose"]);
  if (!isId(r.id)) fail(400, "无效资源 ID");
  const key = text(r.key, 2048);
  if (r.type === "git") {
    if (!/^(?:[a-zA-Z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)*|name:[^/\\\r\n]+)$/.test(key) ||
        key.split("/").some((part) => part === ".." || part === ".")) fail(400, "仓库匹配键无效");
  } else if (r.type === "link") {
    const url = URL.parse(key);
    if (!url || url.protocol !== "https:" || !url.href.startsWith(url.origin + "/") || url.search || url.hash)
      fail(400, "需要无凭据、无参数的 HTTPS 链接");
  } else fail(400, "未知资源类型");
  return { id: r.id, type: r.type, key, purpose: text(r.purpose, 256, true) };
}

export function createProjectsStore(options) {
  const { root, spaceStore, getSyncStatus, scheduleSync, writesEnabled = false } = options;
  const projectsRoot = path.join(root, "_projects");
  const projectDir = (id) => path.join(projectsRoot, id);
  const projectFile = (id) => path.join(projectDir(id), "project.json");
  function botSpace(id) {
    if (!isId(id) || !checkDirectory(path.join(root, id))) fail(409, "项目成员不存在");
    let config;
    try { config = JSON.parse(readText(path.join(root, id, "bot.json"), 2_000_000)); }
    catch { fail(409, "无法核对项目成员"); }
    if (config?.id !== id) fail(409, "项目成员 ID 不符");
    const space = readSpaceMembership(config);
    if (space !== null && !spaceStore.readConfig(space)) fail(409, "成员所属领域不存在");
    return space;
  }
  function normalize(p, id, editing = false) {
    fields(p, configKeys);
    if (!isId(id) || p.id !== id || p.schemaVersion !== 1) fail(400, "项目 ID 或版本无效");
    if (!["active", "paused", "archived"].includes(p.status)) fail(400, "项目状态无效");
    const spaceId = spaceStore.validateSpaceId(p.spaceId);
    const ownerSpaceId = botSpace(p.ownerBotId);
    if (!editing && (Object.hasOwn(p, "ownerSpaceId") ? p.ownerSpaceId : spaceId) !== ownerSpaceId)
      fail(409, "主责领域已变化");
    const members = new Set([p.ownerBotId]);
    const collaborators = list(p.collaborators, 200, (c) => {
      fields(c, ["botId", "permission", "spaceId"]);
      if (members.has(c.botId) || !["read", "contribute"].includes(c.permission))
        fail(400, "项目成员重复或权限无效");
      members.add(c.botId);
      const actual = botSpace(c.botId);
      if (!editing && actual !== memberSpace(c, p)) fail(409, "协作者领域已变化");
      return { botId: c.botId, permission: c.permission, ...(actual === spaceId ? {} : { spaceId: actual }) };
    });
    const resources = list(p.resources, 100, resource);
    if (new Set(resources.map((r) => r.id)).size !== resources.length) fail(400, "项目资源 ID 重复");
    return { schemaVersion: 1, id, name: text(p.name, 120), slug: text(p.slug, 120),
      aliases: list(p.aliases, 64, (a) => text(a, 120)), description: text(p.description, 4096, true),
      spaceId, ownerBotId: p.ownerBotId, ...(ownerSpaceId === spaceId ? {} : { ownerSpaceId }),
      collaborators, status: p.status, resources,
      ...(p.delivery !== undefined && { delivery: normalizeDelivery(p.delivery) }) };
  }
  function read(id) {
    if (!isId(id) || !checkDirectory(projectsRoot) || !checkDirectory(projectDir(id))) fail(404, "未知项目");
    const raw = readText(projectFile(id));
    try { return { ...normalize(JSON.parse(raw), id), revision: sha256(raw) }; }
    catch { fail(409, "无法核对项目注册及成员关系"); }
  }
  function ids() {
    return checkDirectory(projectsRoot) ? fs.readdirSync(projectsRoot).filter(isId).sort() : [];
  }
  function assertUnreferenced({ botId, spaceId }) {
    for (const id of ids()) {
      const p = read(id);
      if ((botId && permission(p, botId)) || (spaceId && (p.spaceId === spaceId || p.ownerSpaceId === spaceId ||
          p.collaborators.some((c) => c.spaceId === spaceId))))
        fail(409, "仍有项目关联该成员或领域，请先显式移交或解除授权");
    }
  }
  function syncInfo() {
    const { enabled, state, lastSyncAt, conflict, paused, degraded } = getSyncStatus();
    return { enabled, state, lastSyncAt, conflict: !!conflict, paused: !!paused, degraded: !!degraded };
  }
  function allowed(id, botId, recipients = []) {
    const p = read(id);
    const role = permission(p, botId);
    if (!role || !recipients.every((recipient) => permission(p, recipient))) fail(403, "未获项目授权");
    return { ...p, permission: role };
  }
  function visible(botId, { recipients = [], includeArchived = false } = {}) {
    if (syncInfo().conflict) fail(409, "同步冲突未解决，项目访问已暂停");
    botSpace(botId);
    const projects = [];
    for (const id of ids()) {
      const p = read(id);
      if ((!includeArchived && p.status === "archived") || !permission(p, botId) ||
          !recipients.every((recipient) => permission(p, recipient))) continue;
      projects.push({ ...p, permission: permission(p, botId) });
    }
    return projects;
  }
  function sleepTargets() {
    return ids().map(read).filter((p) => p.status === "active").map(({ id }) => ({ id, dir: projectDir(id) }));
  }
  function visibleTo(botIds, projectId) {
    const scope = new Set(botIds);
    const candidates = projectId ? [projectId] : ids();
    return candidates.filter((id) => {
      let p;
      try { p = read(id); }
      catch (error) { if (error.status === 404) return false; throw error; }
      return scope.has(p.ownerBotId) || p.collaborators.some(({ botId }) => scope.has(botId));
    });
  }
  function register(botId, body, previous) {
    fields(body, ["botId", "confirmed", "project", "confirmAccess", "confirmCrossSpace", ...(previous ? ["revision"] : [])]);
    fields(body.project, configKeys);
    let base;
    if (previous) {
      if (previous.permission !== "owner") fail(403, "仅主责可管理项目");
      if (previous.revision !== body.revision) fail(409, "项目已更新，请重新打开");
      const { permission: _, revision: __, ...config } = previous;
      base = config;
    } else {
      base = { schemaVersion: 1, slug: body.project.name, description: "", aliases: [], status: "active",
        collaborators: [], resources: [], ownerBotId: botId, spaceId: botSpace(botId) };
      if (body.project.ownerBotId !== undefined && body.project.ownerBotId !== botId) fail(403, "只能以当前主责身份创建项目");
    }
    const p = normalize({ ...base, ...body.project }, previous?.id ?? body.project.id, true);
    const changesAccess = previous ? access(previous) !== access(p) : p.collaborators.length > 0 || crossSpace(p);
    if (changesAccess && body.confirmAccess !== true) fail(403, "授权变更需要单独确认");
    if (changesAccess && crossSpace(p) && body.confirmCrossSpace !== true) fail(403, "跨域共享需要单独确认");
    const raw = json(p);
    if (Buffer.byteLength(raw) > 512_000) fail(413, "项目注册数据过大");
    const resources = new Set(p.resources.map((r) => r.id));
    for (const other of ids()) {
      if (other === p.id) {
        if (!previous) {
          if (readText(projectFileAfterCheck(other)) !== raw) fail(409, "项目 ID 已被使用");
          return allowed(p.id, botId);
        }
      } else if (resources.size && read(other).resources.some((r) => resources.has(r.id))) {
        fail(409, "资源 ID 已在其他项目使用，请为关联生成独立 ID");
      }
    }
    if (previous) atomicWrite(projectFile(p.id), raw);
    else {
      fs.mkdirSync(projectsRoot, { recursive: true, mode: 0o700 });
      const staging = fs.mkdtempSync(path.join(projectsRoot, ".create-"));
      try {
        atomicWrite(path.join(staging, "project.json"), raw);
        fs.renameSync(staging, projectDir(p.id));
      } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    }
    scheduleSync?.();
    const role = permission(p, botId);
    return role ? { ...p, revision: sha256(raw), permission: role } : { id: p.id, transferred: true };
  }
  function projectFileAfterCheck(id) {
    if (!checkDirectory(projectDir(id))) fail(409, "项目目录无效");
    return projectFile(id);
  }
  function request(botId, method, url, body) {
    const parts = url.pathname.split("/").slice(3);
    const [id, section, type, encodedKey] = parts;
    const binding = section === "bindings";
    const match = binding && method === "POST";
    if ((method === "GET" ? url.searchParams.get("botId") : body?.botId) !== botId)
      fail(403, "项目凭据与 Bot 身份不匹配");
    const sync = syncInfo();
    if (sync.conflict) fail(409, "同步冲突未解决，项目访问已暂停");
    if (method !== "GET" && !match) {
      if (!writesEnabled || body.confirmed !== true) fail(403, "未开启项目写入或未经确认");
      assertCurrentProjectAuthorization(sync);
    }
    if (!parts.length) {
      if (method === "GET") return { writesEnabled, sync, projects: visible(botId, {
        includeArchived: url.searchParams.get("includeArchived") === "1",
      }) };
      if (method === "POST") return register(botId, body);
    } else {
      const p = allowed(id, botId);
      if (parts.length === 1) {
        if (method === "GET") return p;
        if (method === "PATCH") return register(botId, body, p);
      }
      if (method === "PUT" && p.status === "archived") fail(409, "已归档项目只读");
      if (binding && parts.length === 3 && ["GET", "PUT", "POST"].includes(method)) {
        if (p.permission !== "owner") fail(403, "仅主责可核对本机绑定");
        return projectBinding(options, p, type, method, body);
      }
      if (section === "documents" && [3, 4].includes(parts.length) && ["GET", "PUT"].includes(method)) {
        if (method === "PUT" && p.permission !== "owner" && !(type === "daily" && p.permission === "contribute"))
          fail(403, "无权修改该项目文档");
        let key;
        try { key = encodedKey && decodeURIComponent(encodedKey); }
        catch { fail(400, "无效项目文档路径"); }
        const result = projectDocument(projectDir(id), p, type, key, botId, body);
        if (method === "PUT") scheduleSync?.();
        return result;
      }
    }
    fail(405, "不支持该项目操作");
  }
  return { request, read, visible, visibleTo, assertUnreferenced, sleepTargets, allowed };
}
