import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, fail, sha256 } from "./memory-store.mjs";

export const SPACE_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function readSpaceMembership(config) {
  if (!config || typeof config !== "object" || Array.isArray(config))
    fail(409, "需要成员配置对象");
  const id = config.spaceId ?? null;
  if (id !== null && (typeof id !== "string" || !SPACE_ID.test(id)))
    fail(409, "无效的领域归属");
  return id;
}

const DEFAULT_COLOR = "#6366f1";
const COLOR = /^#[0-9a-f]{6}$/i;
const MAX_CONTENT_BYTES = 256_000;
const jsonText = (config) => JSON.stringify(config, null, 2) + "\n";

function validName(value) {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && Array.from(trimmed).length <= 60;
}

function validContent(value) {
  return typeof value === "string" && !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= MAX_CONTENT_BYTES;
}

function buildConfig(id, { name, color = DEFAULT_COLOR, order }) {
  if (!validName(name)) fail(400, "领域名称需为 1 到 60 字");
  if (typeof color !== "string" || !COLOR.test(color)) fail(400, "领域颜色需为六位 HEX");
  if (!Number.isFinite(order)) fail(400, "领域顺序需为有限数值");
  return { id, name: name.trim(), color, order };
}

export function createSpacesStore(root) {
  const spacesRoot = path.join(root, "_spaces");
  const isDirectory = (dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  function resolveDir(id) {
    if (typeof id !== "string" || !SPACE_ID.test(id) || !isDirectory(spacesRoot)) return null;
    const dir = path.join(spacesRoot, id);
    return isDirectory(dir) ? dir : null;
  }

  function readConfig(id) {
    const dir = resolveDir(id);
    if (!dir) return null;
    const file = path.join(dir, "space.json");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 4096) return null;
    let config;
    try {
      config = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError || error.code === "ENOENT") return null;
      throw error;
    }
    if (config?.id !== id || !validName(config.name) || typeof config.color !== "string" ||
      !COLOR.test(config.color) || !Number.isFinite(config.order)) return null;
    return { id, name: config.name.trim(), color: config.color, order: config.order };
  }

  function list() {
    if (!isDirectory(spacesRoot)) return [];
    return fs.readdirSync(spacesRoot)
      .map(readConfig)
      .filter(Boolean)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  function readDoc(id, { strict = false } = {}) {
    const config = readConfig(id);
    if (!config) {
      if (strict) fail(404, "未知领域");
      return null;
    }
    const file = path.join(spacesRoot, id, "SHARED.md");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > MAX_CONTENT_BYTES)) {
      if (strict) fail(409, "领域共享记忆需为 256 KB 以内的普通文件");
      return null;
    }
    let content = "";
    try {
      if (stat) content = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!validContent(content)) {
      if (strict) fail(409, "领域共享记忆内容无效");
      return null;
    }
    return { ...config, path: file, content, revision: sha256(JSON.stringify([config, content])) };
  }

  function validateSpaceId(id) {
    if (id === null) return null;
    if (!readConfig(id)) fail(400, "所属领域无效或不存在");
    return id;
  }

  function create(body) {
    const id = randomUUID();
    const content = body.content === undefined ? "" : body.content;
    if (!validContent(content)) fail(400, "领域共享记忆内容无效或超过 256 KB");
    const last = list().at(-1);
    const order = body.order === undefined ? (last ? last.order + 1 : 0) : body.order;
    const config = buildConfig(id, { ...body, order });
    fs.mkdirSync(spacesRoot, { recursive: true, mode: 0o700 });
    if (!isDirectory(spacesRoot)) fail(409, "领域目录无效");
    const staging = fs.mkdtempSync(path.join(spacesRoot, ".create-"));
    try {
      atomicWrite(path.join(staging, "space.json"), jsonText(config));
      atomicWrite(path.join(staging, "SHARED.md"), content);
      fs.renameSync(staging, path.join(spacesRoot, id));
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    return readDoc(id, { strict: true });
  }

  function update(id, body) {
    const current = readDoc(id, { strict: true });
    if (body.revision !== current.revision) fail(409, "领域已更新，请重新打开后再保存");
    const content = body.content === undefined ? current.content : body.content;
    if (!validContent(content)) fail(400, "领域共享记忆内容无效或超过 256 KB");
    const { name, color, order } = current;
    const config = buildConfig(id, { name, color, order, ...body });
    const configFile = path.join(spacesRoot, id, "space.json");
    const changedContent = content !== current.content;
    const previousContentExists = fs.existsSync(current.path);
    if (changedContent) atomicWrite(current.path, content);
    try {
      if (config.name !== name || config.color !== color || config.order !== order)
        atomicWrite(configFile, jsonText(config));
    } catch (error) {
      if (changedContent) {
        if (previousContentExists) atomicWrite(current.path, current.content);
        else fs.rmSync(current.path, { force: true });
      }
      throw error;
    }
    return readDoc(id, { strict: true });
  }

  function remove(id) {
    const dir = resolveDir(id);
    if (!dir) fail(404, "未知领域");
    // Remove the visible directory in one rename before cleaning up its files.
    const staging = fs.mkdtempSync(path.join(spacesRoot, ".create-"));
    try {
      fs.renameSync(dir, path.join(staging, id));
    } finally {
      // Once the rename succeeds, cleanup cannot roll the visible deletion back.
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch (error) {
        console.error("[spaces]", staging, error.message);
      }
    }
  }

  return { list, readConfig, readDoc, validateSpaceId, create, update, remove };
}
