import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { legacySourceIds } from "./legacy-source-ids.mjs";
import { isValidDateKey, parseMemory, parseMemoryLineMeta, validMemory } from "./memory-store.mjs";
import { isId, readText } from "./project-documents.mjs";
import { createProjectsStore } from "./projects-store.mjs";
import { createSpacesStore } from "./spaces-store.mjs";

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const own = (object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined;

function absolute(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw Error("需要显式绝对路径");
  return path.resolve(value);
}

function directory(value) {
  const dir = absolute(value);
  let component = path.parse(dir).root;
  for (const name of dir.slice(component.length).split(path.sep).filter(Boolean)) {
    component = path.join(component, name);
    const info = stat(component);
    if (!info) return null;
    if (!info.isDirectory()) throw Error("拒绝链接或非普通目录");
  }
  return dir;
}

function json(file) {
  const raw = readText(file, 2_000_000);
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("配置格式无效");
  return value;
}

function origin(workspace) {
  const git = path.join(workspace, ".git");
  const info = stat(git);
  if (!info) return null;
  let dir = git;
  if (!info.isDirectory()) {
    const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readText(git, 8192));
    if (!pointer) return null;
    dir = directory(path.resolve(workspace, pointer[1]));
    if (!dir) return null;
  }
  const common = readText(path.join(dir, "commondir"), 8192);
  if (common !== null) {
    if (!/^[^\r\n]+\r?\n?$/.test(common)) return null;
    dir = directory(path.resolve(dir, common.trimEnd()));
    if (!dir) return null;
  }
  const config = readText(path.join(dir, "config"));
  if (config === null) return null;
  // Git parses only the checked bytes, without following includes or opening a repo.
  const result = spawnSync("git", ["config", "--file", "-", "--no-includes", "--null", "--get-all", "remote.origin.url"], {
    cwd: "/", input: config, encoding: "utf8", timeout: 1500, maxBuffer: 16_384,
    env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (result.error || result.status > 1 || result.signal) throw Error("无法只读核对 Git 配置");
  const parts = result.stdout.split("\0");
  if (result.status !== 0 || parts.length !== 2) return null;
  const url = URL.parse(parts[0]);
  const scp = /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(parts[0]);
  const key = url?.host && ["ssh:", "https:", "http:", "git:"].includes(url.protocol)
    ? url.host + url.pathname : scp ? scp[1] + "/" + scp[2] : null;
  return key?.replace(/\/+$/, "").replace(/\.git$/, "") ?? null;
}

function localWorkspaces(root, local) {
  const repos = new Map();
  const origins = new Map();
  const values = [...Object.values(local.projectPaths ?? {}).map((item) => item?.path),
    ...Object.values(local.projectBindings ?? {}).map((item) => item?.workspaceRoot)];
  for (const value of values) {
    if (typeof value !== "string" || !path.isAbsolute(value)) continue;
    const workspace = absolute(value);
    if (workspace === root || workspace.startsWith(root + path.sep) || repos.has(workspace)) continue;
    if (!directory(workspace)) continue;
    const key = origin(workspace);
    repos.set(workspace, { workspace, key });
    if (key) origins.set(key, (origins.get(key) ?? 0) + 1);
  }
  return { lookup: (value) => typeof value === "string" && repos.get(path.resolve(value)), origins };
}

function projectClues(visible, sourceRepos, local, { lookup, origins }) {
  return visible.filter((p) => p.status === "active" && p.permission !== "read").map((p) => {
    const evidence = new Set();
    let ambiguous = false;
    for (const r of p.resources.filter((r) => r.type === "git")) {
      const binding = own(local.projectBindings, r.id);
      const scope = own(local.projectBindingScopes, r.id);
      const saved = lookup(binding?.workspaceRoot);
      if (saved && scope?.projectId === p.id && scope.key === r.key && saved.key === scope.origin &&
          saved.workspace === binding.workspaceRoot && typeof binding.t3ProjectId === "string" &&
          binding.t3ProjectId.trim() && !binding.t3ProjectId.startsWith("yotile-bot-project-") &&
          sourceRepos.some((repo) => repo.workspace === saved.workspace)) evidence.add("confirmed-local-binding");
      if (sourceRepos.some((repo) => repo.key === r.key)) {
        if (origins.get(r.key) === 1) evidence.add("unique-repository-origin");
        else ambiguous = true;
      }
    }
    return { projectId: p.id, permission: p.permission, names: [p.name, p.slug, ...p.aliases], evidence: [...evidence], ambiguous };
  });
}

function legacyClues(bindings, line, origins) {
  return bindings.flatMap(({ index, name, repo }) => {
    const evidence = [];
    if (typeof name === "string" && name.trim() && line.includes(name.trim())) evidence.push("binding-name-mentioned");
    if (repo?.key && origins.get(repo.key) === 1 && repo.mention.test(line)) evidence.push("unique-repository-path-mentioned");
    if (!evidence.length && bindings.length === 1) evidence.push("only-legacy-binding");
    return evidence.length ? [{ bindingIndex: index, evidence }] : [];
  });
}

function workspaceMention(workspace) {
  const escaped = workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?:^|[\\s(\\[\"'\\x60])" + escaped + "(?=$|[/\\s)\\]\"'\\x60,，。])");
}

function entriesFor(botId, file, raw, projects, bindings, origins, useLegacy) {
  const day = file.startsWith("memory/") ? file.slice(7, -3) : null;
  const lines = raw.split(/\r?\n/);
  const scanned = legacySourceIds(botId + "/" + file, lines, false);
  const headings = file === "MEMORY.md" && raw.trim()
    ? parseMemory(validMemory(raw)).headings.filter(({ title }) => /^#{1,2}[ \t]/.test(title))
    : [];
  let headingIndex = 0;
  let offset = 0;
  let section = day ? "Daily" : file === "STATE.md" ? "State" : "other";
  const entries = [];
  for (const [index, line] of lines.entries()) {
    if (headings[headingIndex]?.start === offset) {
      const { title } = headings[headingIndex++];
      section = title === "## Pinned" ? "Pinned" : title === "## Learned" ? "Learned" : "other";
    }
    offset += line.length + (raw[offset + line.length] === "\r" ? 2 : 1);
    if (!scanned[index]) continue;
    const pinned = section === "Pinned";
    const content = line.replace(/^- /, "").trim();
    const recorded = parseMemoryLineMeta(content).recordedDate;
    let next = index + 1;
    while (next < lines.length && !lines[next].trim()) next++;
    const reasons = [];
    if (pinned) reasons.push("pinned-protected");
    else {
      if (section === "other" || !/^- \S/.test(line) ||
          (next < lines.length && !/^(?:- |#{1,6}[ \t])/.test(lines[next]))) reasons.push("protected-or-multiline");
      if (!day && !recorded) reasons.push("missing-date");
      if (day && recorded && day !== recorded) reasons.push("date-conflict");
    }
    const candidates = [];
    if (!reasons.length) {
      if (useLegacy) candidates.push(...legacyClues(bindings, content, origins));
      for (const project of useLegacy ? [] : projects) {
        if (project.permission === "contribute" && section !== "Daily") continue;
        const evidence = [...project.evidence];
        if (project.names.some((name) => line.includes(name))) evidence.push("project-text-mention");
        if (project.ambiguous) evidence.push("multiple-local-workspaces");
        if (evidence.length) candidates.push({ projectId: project.projectId, evidence });
      }
      if (!candidates.length) reasons.push(useLegacy ? "no-legacy-binding-evidence" : "no-project-evidence");
      if (candidates.length > 1) reasons.push(useLegacy ? "multiple-legacy-binding-candidates" : "multiple-project-candidates");
      if (candidates.some((p) => p.evidence.includes("multiple-local-workspaces") &&
          !p.evidence.includes("confirmed-local-binding"))) reasons.push("multiple-local-workspaces");
    }
    const suggestion = candidates.length === 1 && !reasons.length ? candidates[0] : null;
    const confidence = !suggestion ? null : useLegacy
      ? suggestion.evidence.includes("only-legacy-binding") ? "single-binding-weak" : "explicit-legacy-binding"
      : suggestion.evidence.includes("confirmed-local-binding") ? "confirmed-binding"
      : suggestion.evidence.includes("unique-repository-origin") ? "unique-origin" : "text-only";
    const mentionsLocalPath = bindings.some(({ mention }) => mention?.test(line)) ||
      /(?:^|[\s("'\x60])\/(?:Users|home|Volumes|mnt|tmp|private|var)\/\S+/.test(line);
    entries.push({ botId, file, line: index + 1, section, pinned,
      hasLocalBindingPath: bindings.some(({ workspace }) => Boolean(workspace)), mentionsLocalPath, candidates,
      ...(useLegacy ? { suggestedBindingIndex: suggestion?.bindingIndex ?? null }
        : { suggestedProjectId: suggestion?.projectId ?? null }), confidence, reasons });
  }
  return entries;
}

export function previewLiveMemory({ root, localState }) {
  root = directory(root);
  if (!root) throw Error("数据目录不存在");
  const localFile = absolute(localState);
  if (!directory(path.dirname(localFile))) throw Error("本机状态目录不存在");
  const local = json(localFile);
  if (!local) throw Error("本机状态文件不存在");
  const workspaces = localWorkspaces(root, local);
  const bots = new Map();
  for (const id of fs.readdirSync(root).filter(isId).sort()) {
    const dir = directory(path.join(root, id));
    const bot = json(path.join(dir, "bot.json"));
    if (bot === null) continue;
    if (bot.id !== id || !Array.isArray(bot.projects ?? [])) throw Error("Bot 注册记录无效");
    bots.set(id, bot);
  }
  // Preflight registry inputs before calling the read-only membership API.
  let registeredProjects = 0;
  for (const [parent, file] of [["_projects", "project.json"], ["_spaces", "space.json"]]) {
    const dir = directory(path.join(root, parent));
    for (const id of dir ? fs.readdirSync(dir).filter(isId).sort() : []) {
      const raw = readText(path.join(directory(path.join(dir, id)), file));
      if (parent === "_projects") {
        if (raw === null) throw Error("缺少项目注册");
        registeredProjects++;
      }
    }
  }
  const store = createProjectsStore({ root, spaceStore: createSpacesStore(root), getSyncStatus: () => local.sync ?? {} });
  const entries = [];
  for (const [id, bot] of bots) {
    const bindings = (bot.projects ?? []).map((ref, index) => {
      const value = own(local.projectPaths, ref?.key)?.path;
      const workspace = typeof value === "string" && path.isAbsolute(value) ? absolute(value) : null;
      const mention = workspace && workspaceMention(workspace);
      const repo = workspaces.lookup(workspace);
      return { index: index + 1, name: ref?.name, workspace, mention, repo: repo && { ...repo, mention } };
    });
    const projects = projectClues(store.visible(id), bindings.map(({ repo }) => repo).filter(Boolean), local, workspaces);
    const botDir = path.join(root, id);
    const daily = directory(path.join(botDir, "memory"));
    const files = ["MEMORY.md", "STATE.md"];
    if (daily) for (const name of fs.readdirSync(daily).sort()) {
      if (name.endsWith(".md") && isValidDateKey(name.slice(0, -3))) files.push("memory/" + name);
    }
    for (const file of files) {
      const body = readText(path.join(botDir, file));
      if (body !== null) entries.push(...entriesFor(id, file, body, projects, bindings, workspaces.origins, registeredProjects === 0));
    }
  }
  const suggested = entries.filter((entry) => entry.confidence !== null).length;
  return { stats: { bots: bots.size, entries: entries.length, suggested,
    unclassified: entries.length - suggested, pinnedProtected: entries.filter((entry) => entry.pinned).length }, entries };
}
