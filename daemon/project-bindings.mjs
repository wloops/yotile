import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fail, sha256 } from "./memory-store.mjs";
import { fields, text } from "./project-documents.mjs";

// Never use a display name or another device's path as proof of repository identity.
function originKey(dir) {
  const git = fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
  if (!git?.isDirectory() && !git?.isFile()) return null;
  const result = spawnSync("git", ["-C", dir, "config", "--local", "--no-includes", "--get", "remote.origin.url"],
    { encoding: "utf8", timeout: 1500, maxBuffer: 16_384 });
  if (result.status !== 0) return null;
  const url = result.stdout.trim();
  const parsed = URL.parse(url);
  const scp = /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(url);
  const key = parsed?.host && ["ssh:", "https:", "http:", "git:"].includes(parsed.protocol)
    ? parsed.host + parsed.pathname : scp ? scp[1] + "/" + scp[2] : null;
  return key?.replace(/\/+$/, "").replace(/\.git$/, "") ?? null;
}

function inspect(root, value, publicRoot = root) {
  fields(value, ["t3ProjectId", "workspaceRoot"]);
  const t3ProjectId = text(value.t3ProjectId, 256);
  const workspace = text(value.workspaceRoot, 4096);
  if (!path.isAbsolute(workspace) || t3ProjectId.startsWith("yotile-bot-project-"))
    fail(400, "需要本机业务项目和绝对路径");
  let workspaceRoot;
  try {
    workspaceRoot = fs.realpathSync(workspace);
    if (!fs.statSync(workspaceRoot).isDirectory()) return null;
  } catch {
    return null;
  }
  const data = fs.realpathSync(root);
  const visible = fs.realpathSync(publicRoot);
  if ([data, visible].some((base) => workspaceRoot === base || workspaceRoot.startsWith(base + path.sep))) fail(400, "请选择业务项目");
  return { binding: { t3ProjectId, workspaceRoot }, origin: originKey(workspaceRoot) };
}

export function projectBinding({ root, publicRoot, getLocal, saveLocal }, project, resourceId, method, body) {
  const resource = project.resources.find((r) => r.id === resourceId && r.type === "git");
  if (!resource) fail(404, "未知仓库资源");
  const local = getLocal();
  const saved = local.projectBindings?.[resourceId];
  const scope = local.projectBindingScopes?.[resourceId];
  const own = scope?.projectId === project.id && scope.key === resource.key;
  const current = own && saved ? inspect(root, saved, publicRoot) : null;
  const valid = current && current.origin === scope.origin && current.binding.workspaceRoot === saved.workspaceRoot;
  const result = {
    projectId: project.id, resourceId,
    revision: sha256(JSON.stringify([project.revision, resourceId, saved, scope, current])),
    binding: valid ? current.binding : null, status: valid ? "confirmed" : saved ? "stale" : "missing",
  };
  if (method === "GET") return result;
  if (method === "POST") {
    fields(body, ["botId", "candidates"]);
    if (!Array.isArray(body.candidates) || body.candidates.length > 100) fail(400, "本机候选列表无效");
    const candidates = body.candidates.map((item) => inspect(root, item, publicRoot)).filter(Boolean);
    const exact = candidates.filter((item) => item.origin === resource.key);
    const match = valid ? candidates.find((item) => item.binding.t3ProjectId === saved.t3ProjectId &&
      item.binding.workspaceRoot === saved.workspaceRoot) : exact.length === 1 ? exact[0] : null;
    return { ...result, match: match?.binding ?? null, candidates: candidates.map((item) => item.binding) };
  }
  fields(body, ["botId", "confirmed", "revision", "binding", "confirmMismatch"]);
  if (body.revision !== result.revision) fail(409, "本机绑定或仓库已变化");
  const next = structuredClone(local);
  next.projectBindings ??= {};
  next.projectBindingScopes ??= {};
  if (body.binding === null) {
    delete next.projectBindings[resourceId];
    delete next.projectBindingScopes[resourceId];
  } else {
    const item = inspect(root, body.binding, publicRoot);
    if (!item) fail(400, "本机工作区不存在");
    if (item.origin !== resource.key && body.confirmMismatch !== true)
      fail(409, "仓库身份不符或无远端，需要单独确认");
    next.projectBindings[resourceId] = item.binding;
    next.projectBindingScopes[resourceId] = { projectId: project.id, key: resource.key, origin: item.origin };
  }
  saveLocal(next);
  return projectBinding({ root, publicRoot, getLocal, saveLocal }, project, resourceId, "GET");
}
