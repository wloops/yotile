import { execFile, spawnSync } from "node:child_process";
import http from "node:http";
import { Readable } from "node:stream";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";

import { createDeviceIdentity } from "./device-identity.mjs";
import { mergeHostContext } from "./host-context-mirror.mjs";
import { botModelOptions } from "./bot-model-options.mjs";
import { emptyDiskCheckReport } from "./maintenance/disk-check.mjs";
import { SPACE_ID, createSpacesStore, readSpaceMembership } from "./spaces-store.mjs";
import { createRoomStore } from "./rooms-store.mjs";
import { createContextV1, scheduleDeferred } from "./context-v1.mjs";
import { assertCurrentProjectAuthorization, createProjectsStore, projectAuthentication } from "./projects-store.mjs";
import { fields } from "./project-documents.mjs";
import { storageError } from "./storage/errors.mjs";
import { createDeliveryService } from "./delivery/service.mjs";
import { createDeliveryTrackerResolver } from "./delivery/trackers.mjs";
import {
  emptyMemory,
  fail,
  atomicWrite as atomic,
  parseMemory,
  validMemory,
  sha256,
  localDateKey,
  offsetDateKey,
  readWorkingState,
  formatWorkingStateForContext,
  loadRecentDailyNotesForContext,
  buildTurnRecall,
  writeWorkingState,
  deleteWorkingState,
  ensureMemorySearchSkill,
  ensureMemoryAuditSkill,
  renderMemoryAuditSkill,
  listDailyNotes,
  readDailyNote,
  writeDailyNote,
  deleteDailyNote,
  listPeople,
  readPerson,
  writePerson,
  deletePerson,
  readArchive,
  restoreArchiveEntry,
  searchBotMemory,
} from "./memory-store.mjs";
import { DEFAULT_SLEEP_CONFIG, createMemorySleepScheduler } from "./memory-sleep.mjs";
import { searchFromUrl } from "./search-store.mjs";
import { maintenanceConfigPath } from "./maintenance/config.mjs";
import { startDiskCheckScheduler } from "./maintenance/scheduler.mjs";
import { t3DatabasePath } from "./kernel/t3-receipt-observer.mjs";
import { cleanupRoute, localCleanupHost, startCleanupService } from "./maintenance/cleanup-service.mjs";
import { createRoutinesService } from "./routines/service.mjs";
import { createRunStore } from "./routines/store.mjs";
import { createT3Runner } from "./routines/runner.mjs";

const configuredProjectTokens = process.env.YOTILE_BOTS_PROJECT_TOKENS;
const verifyProjectCredential = projectAuthentication(configuredProjectTokens,
  (digest) => {
    const provisioned = readLocalCredentials();
    return Object.entries(provisioned).find(([, saved]) => saved === digest)?.[0] ??
      Object.entries(currentLocal().botCredentials ?? {}).find(([id, saved]) => !Object.hasOwn(provisioned, id) && saved === digest)?.[0];
  });
const authenticateProject = Object.assign((authorization) => {
  const actor = verifyProjectCredential(authorization);
  protectCredential(authorization.slice("Bearer ".length));
  return actor;
}, { configured: verifyProjectCredential.configured });
delete process.env.YOTILE_BOTS_PROJECT_TOKENS;
const legacyPrivateApi = !authenticateProject.configured && process.env.YOTILE_BOTS_LEGACY_PRIVATE_API === "1";
const projectWrites = process.env.YOTILE_BOTS_PROJECT_WRITES === "1";
const requirePairingCode = process.env.YOTILE_BOTS_REQUIRE_PAIRING_CODE === "1";
const ruleEditors = new Set(
  (process.env.YOTILE_BOTS_RULE_EDITORS ?? "").split(",").map((id) => id.trim()).filter(Boolean),
);
const v1Sleep = process.env.YOTILE_BOTS_MEMORY_V1 === "1";
const memoryPaused = () => currentLocal().memoryV1?.paused === true;
const projectSyncStatus = () => {
  const sync = syncEngine.status();
  return { ...sync, paused: memoryPaused(), ...(storage.replica && sync.degraded ? { offline: true } : {}) };
};
const activeMigrationLedger = () => currentLocal().memoryV1?.readMode === "project" && Array.isArray(currentLocal().memoryV1.ledger)
  ? currentLocal().memoryV1.ledger : [];
function suppressedMigrationSources() {
  const bots = new Map();
  for (const { botId, sourceFile, sourceId } of activeMigrationLedger()) {
    if (typeof sourceFile !== "string" || !sourceFile.startsWith(botId + "/")) continue;
    const files = bots.get(botId) ?? new Map();
    bots.set(botId, files);
    const file = sourceFile.slice(botId.length + 1);
    const ids = files.get(file) ?? new Set();
    files.set(file, ids);
    ids.add(sourceId);
  }
  return bots;
}
function assertLegacyWritable(botId, file) {
  if (activeMigrationLedger().some((entry) => entry.botId === botId && (!file || entry.sourceFile === botId + "/" + file)))
    fail(409, "该记忆已切换到项目写入，请更新项目文档");
}
const port = Number(process.env.YOTILE_BOTS_PORT ?? 28426);
const publicRoot = path.resolve(process.env.YOTILE_BOTS_DIR ?? path.join(os.homedir(), ".yotile/bots"));
const localStateFile = path.resolve(
  process.env.YOTILE_BOTS_LOCAL_STATE ?? path.join(path.dirname(publicRoot), "local.json"),
);
const runtimeModule = await import("./storage/runtime.mjs");
const storageContract = await import("./storage/repository.mjs");
const { protectCredential } = storageContract;
if (configuredProjectTokens) {
  try { for (const token of Object.values(JSON.parse(configuredProjectTokens))) protectCredential(token); }
  catch { /* The existing project credential parser reports invalid configuration. */ }
}
const storage = runtimeModule.createStorageRuntime({ publicRoot, localStateFile, canPublish: () => !memoryPaused() });
const syncEngine = storage.syncEngine;
delete process.env.YOTILE_BOTS_HUB_TOKEN;
const storageSearch = await import("./storage/search.mjs");
const hubProtocol = await import("./hub-server.mjs");
const scheduleOwnership = await import("./storage/schedule-ownership.mjs");
const receiptModule = await import("./kernel/t3-receipt-observer.mjs");
const observer = new receiptModule.T3ReceiptObserver(receiptModule.t3DatabasePath(os.homedir()));
const { ControlledExecutionKernel } = !storage.replica ? await import("./kernel/execution-kernel.mjs") : {};
const kernel = ControlledExecutionKernel && new ControlledExecutionKernel({ repo: storage.repo, observer });
const { createLocalT3Rpc } = await import("./kernel/t3-rpc.mjs");
const t3 = storage.mode !== "snapshot-follower"
  ? createLocalT3Rpc({ home: os.homedir(), filename: observer.filename }) : undefined;
const root = storage.root;
const sharedFile = path.join(root, "SHARED.md");
const mediaRoot = path.join(root, "_rooms");
const visiblePath = (file) => !file.startsWith(root + path.sep) ? file : publicRoot + file.slice(root.length);
// An operator can provision an existing Bot without restarting the daemon or opening private HTTP APIs.
function readLocalCredentials() {
  const file = localStateFile + ".identities";
  const relativeToRoot = path.relative(publicRoot, file);
  if (!relativeToRoot.startsWith(".." + path.sep)) return {};
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || (stat.mode & 0o077) || stat.size > 1_000_000 ||
      (process.getuid && stat.uid !== process.getuid())) return {};
  try {
    const hashes = JSON.parse(fs.readFileSync(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
    return Object.fromEntries(Object.entries(hashes).filter(([id, hash]) => uuid.test(id) && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)));
  } catch { return {}; }
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const botWorkspacePattern =
  /(?:^|[\\/])\.yotile[\\/]bots[\\/]([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})[\\/]?$/i;
const botIdFromWorkspaceRoot = (workspaceRoot) =>
  typeof workspaceRoot === "string"
    ? (botWorkspacePattern.exec(workspaceRoot)?.[1]?.toLowerCase() ?? null)
    : null;
const spaceStore = createSpacesStore(root);
const internalDir = Symbol("storage directory");
const managed = ["bot.json", "INSTRUCTIONS.md", "MEMORY.md"];
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
function directory(id) {
  if (!uuid.test(id)) fail(404, "未知 Bot");
  const dir = path.join(root, id);
  if (
    !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.existsSync(path.join(dir, "bot.json"))
  )
    fail(404, "未知 Bot");
  return dir;
}
function read(dir, filename) {
  const file = path.join(dir, filename);
  if (!fs.lstatSync(file).isFile()) fail(409, "需要普通文件 " + filename);
  return fs.readFileSync(file, "utf8");
}
function readShared() {
  const stat = fs.lstatSync(sharedFile, { throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isFile()) fail(409, "需要普通文件 SHARED.md");
  return fs.readFileSync(sharedFile, "utf8");
}
function sharedDoc() {
  const content = readShared();
  return {
    path: visiblePath(sharedFile),
    content,
    revision: createHash("sha256").update(content).digest("hex"),
  };
}
const jsonText = (value) => JSON.stringify(value, null, 2) + "\n";
let local = fs.existsSync(localStateFile)
  ? JSON.parse(fs.readFileSync(localStateFile, "utf8"))
  : {
      version: 1,
      bots: {},
      projectPaths: {},
    };
const localEdits = new AsyncLocalStorage();
const currentLocal = () => localEdits.getStore()?.active ? localEdits.getStore().value : local;
const localBindingKey = "host:" + sha256(localStateFile);
const projectHost = () => hostView()?.deviceId ?? localBindingKey;
const hubDeviceId = () => currentLocal().deviceId ?? localBindingKey;
const contextLedgerKey = localBindingKey + ":context";
const bindingFields = ["bots", "projectPaths", "projectBindings", "projectBindingScopes", "rooms", "devices", "devicePairingEnabled", "hubHosts", "botCredentials", "roomRounds"];
if (!storage.replica) {
  const persisted = storage.repo.readRuntime("host_bindings", localBindingKey);
  if (persisted) local = { ...local, ...persisted };
  const contextV1 = storage.repo.readRuntime("context_deliveries", contextLedgerKey);
  if (contextV1) local = { ...local, contextV1 };
}
// A connected client can read the directory map without fetching local.json's other settings.
const projectPathsFile = publicRoot + ".project-paths.json";
let publishedPaths;
function publishProjectPaths(paths) {
  if (publishedPaths === paths) return;
  const content = jsonText(Object.fromEntries(Object.entries(paths).map(([key, p]) => [key, p.path])));
  if (!fs.existsSync(projectPathsFile) || fs.readFileSync(projectPathsFile, "utf8") !== content)
    atomic(projectPathsFile, content);
  publishedPaths = paths;
}
publishProjectPaths(local.projectPaths);
function persistLocal(next) {
  if (JSON.stringify(next) !== JSON.stringify(local) || !fs.existsSync(localStateFile)) {
    fs.mkdirSync(path.dirname(localStateFile), { recursive: true });
    atomic(localStateFile, jsonText(next));
    local = next;
  }
  publishProjectPaths(local.projectPaths);
}
function saveLocal(next) {
  const edit = localEdits.getStore();
  if (edit?.active) { edit.value = next; return; }
  if (!storage.replica) {
    const before = Object.fromEntries(runtimeState(local));
    const after = Object.fromEntries(runtimeState(next));
    if (JSON.stringify(before) !== JSON.stringify(after))
      storage.repo.updateRuntime("host_bindings", localBindingKey, "daemon:host", () => after, { hostId: localBindingKey });
  }
  persistLocal(next);
}
const hostContext = new AsyncLocalStorage();
const hostView = () => hostContext.getStore();
function botBinding(id) { return hostView() ? hostView().state.bots?.[id] : currentLocal().bots[id]; }
function hostState(deviceId, request) {
  const existing = currentLocal().hubHosts?.[deviceId] ?? {};
  const change = request.binding;
  const state = { ...existing, bots: { ...existing.bots } };
  if (change && state.bots[change.id] === undefined) {
    // A legacy Agent binding needs local workspace verification before it can seed the Hub.
    if ((!change.binding.projectId && !change.binding.threadId) || request.nativeBindingVerified === true)
      state.bots[change.id] = change.binding;
  }
  return { deviceId, existing, state, projectKeys: request.projectKeys,
    nativeBindingVerified: request.nativeBindingVerified === true, threadFocusTarget: request.threadFocusTarget,
    binding: change, nativeTurnTarget: request.nativeTurnTarget, nativeTurnError: request.nativeTurnError,
    previousContext: request.previousContext,
    nativeEnvironmentId: request.nativeEnvironmentId ?? existing.nativeEnvironmentId,
    observesDelivery: request.observesDelivery === true };
}
function saveHostState(view) {
  const { deviceId, existing, state } = view;
  if (JSON.stringify(existing) !== JSON.stringify(state)) saveLocal({ ...currentLocal(), hubHosts: { ...currentLocal().hubHosts, [deviceId]: state } });
}

const contextKey = (environmentId, threadId) => sha256(JSON.stringify([environmentId, threadId]));
function hostContextSnapshot(deviceId, target) {
  const revision = storage.repo.latestRevision();
  const ledger = currentLocal().hubHosts?.[deviceId]?.contextV1 ?? { version: 1, threads: {}, scopes: {} };
  if (!target) return { complete: true, revision, contextV1: ledger, threadFocuses: storage.repo.hostThreadFocuses(deviceId) };
  const key = contextKey(target.environmentId, target.threadId);
  const threads = Object.hasOwn(ledger.threads ?? {}, key) ? { [key]: ledger.threads[key] } : {};
  const scopes = Object.hasOwn(ledger.scopes ?? {}, key) ? { [key]: ledger.scopes[key] } : {};
  return { complete: false, revision, key, contextV1: { version: 1, threads, scopes },
    focusTarget: { bot_id: target.botId, environment_id: target.environmentId },
    threadFocuses: storage.repo.threadFocuses(deviceId, target.botId, target.environmentId) };
}
function localContextBoundary(environmentId, threadId) {
  const ledger = currentLocal().contextV1;
  const key = contextKey(environmentId, threadId);
  const row = ledger?.threads?.[key], scope = ledger?.scopes?.[key];
  if (row === undefined && scope === undefined) return undefined;
  return { version: 1, threads: row?.blocked ? { [key]: { blocked: true } } : {}, scopes: { [key]: scope } };
}
function mirrorHostContext(snapshot) {
  const next = mergeHostContext(currentLocal(), snapshot);
  if (!next) return;
  saveLocal({ ...next, hubContextHostId: storage.status().hostId ?? null,
    hubContextConfigId: storage.status().hostConfigId ?? null });
}
if (storage.client) storage.client.onHostContext = mirrorHostContext;

const bindings = { environmentId: null, projectId: null, threadId: null };
function projectKey(project, cache) {
  if (!cache.has(project.path)) {
    const url = spawnSync("git", ["-C", project.path, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
    }).stdout?.trim();
    let key;
    if (url?.includes("://")) {
      const parsed = URL.parse(url);
      if (parsed?.host) key = parsed.host + parsed.pathname;
    } else if (url) {
      const match = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(url);
      if (match) key = match[1] + "/" + match[2];
    }
    cache.set(
      project.path,
      key
        ?.toLowerCase()
        .replace(/\/+$/, "")
        .replace(/\.git$/, ""),
    );
  }
  return cache.get(project.path) || "name:" + project.name.toLowerCase();
}
function localProject(p) {
  const cwd = required(p?.path, 4096, "path");
  if (
    !path.isAbsolute(cwd) ||
    [root, publicRoot].some((base) => path.resolve(cwd) === base || path.resolve(cwd).startsWith(base + path.sep))
  )
    fail(400, "请选择业务项目");
  return {
    id: required(p.id, 256, "project id"),
    name: required(p.name, 256, "project name"),
    path: cwd,
  };
}
function resolveProject({ key, name }) {
  const p = Object.hasOwn(currentLocal().projectPaths, key) && currentLocal().projectPaths[key];
  if (p && fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory())
    return { ...p, key, name };
  return { key, name, id: "", path: "", missing: true };
}
function fileDigest(dir, file) {
  const target = path.join(dir, file);
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() ? sha256(fs.readFileSync(target)) : null;
}
function load(dir) {
  const [raw, instructions, memory] = managed.map((file) => read(dir, file));
  let config = JSON.parse(raw);
  if (Object.keys(bindings).some((k) => k in config) || config.projects.some((p) => p.path)) {
    const next = structuredClone(currentLocal());
    const binding = { ...bindings, ...next.bots[config.id] };
    for (const k of Object.keys(bindings)) binding[k] ??= config[k] ?? null;
    next.bots[config.id] = binding;
    config = { id: config.id, ...profile(config, next), spaceId: config.spaceId };
    saveLocal(next);
  }
  const summary = {
    icon: "🤖",
    pinned: false,
    defaultModel: null,
    defaultRuntimeMode: null,
    ...config,
    defaultModel: config.defaultModel == null ? null : {
      ...config.defaultModel,
      options: botModelOptions(config.defaultModel.options),
    },
    ...bindings,
    ...botBinding(config.id),
    spaceId: spaceStore.readConfig(config.spaceId)?.id ?? null,
    projects: config.projects.map(resolveProject),
  };
  delete summary.defaultProjectId;
  delete summary.defaultProjectOwnerId;
  return {
    ...summary,
    dir: visiblePath(dir),
    [internalDir]: dir,
    instructions,
    memory,
    memoryHash: createHash("sha256").update(memory).digest("hex").slice(0, 12),
    latestLearned: parseMemory(memory).latestLearned,
    latestSleepNotice: sleepScheduler?.latestScheduledNotice(summary.id) ?? null,
    revision: createHash("sha256")
      .update(JSON.stringify([raw, instructions, memory, fileDigest(dir, "t3.json"), fileDigest(dir, "avatar.png"), fileDigest(dir, "avatar.svg")]))
      .digest("hex"),
  };
}
function compose(dir, bot = load(dir)) {
  return writeAgents(dir, contextV1.stableCore({ bot }));
}
function writeAgents(dir, content) {
  const agents = path.join(dir, "AGENTS.md");
  if (
    !fs.lstatSync(agents, { throwIfNoEntry: false })?.isFile() ||
    read(dir, "AGENTS.md") !== content
  )
    atomic(agents, content);
  const link = path.join(dir, "CLAUDE.md");
  if (
    fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() &&
    fs.readlinkSync(link) === "AGENTS.md"
  )
    return content;
  const tmp = path.join(dir, "." + randomUUID() + ".tmp");
  try {
    fs.symlinkSync("AGENTS.md", tmp);
    fs.renameSync(tmp, link);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return content;
}
function string(value, max, field) {
  if (typeof value !== "string" || value.length > max || value.includes("\0"))
    fail(400, "无效字段 " + field);
  return value;
}
function required(value, max, field) {
  const result = string(value, max, field).trim();
  if (!result) fail(400, "缺少字段 " + field);
  return result;
}
function avatarAppearance(value) {
  if (value == null) return undefined;
  const choices = {
    material: ["plush", "sticker"],
    expression: ["auto", "natural", "focus", "smile", "curious"],
    view: ["auto", "center", "up", "side"],
  };
  if (typeof value !== "object" || Array.isArray(value)) fail(400, "无效字段 avatarAppearance");
  for (const [key, option] of Object.entries(value)) {
    if (!Object.hasOwn(choices, key) || !choices[key].includes(option))
      fail(400, "无效字段 avatarAppearance." + key);
  }
  const options = {
    ...(value.material === "sticker" ? { material: "sticker" } : {}),
    ...(value.expression && value.expression !== "auto" ? { expression: value.expression } : {}),
    ...(value.material === "sticker" && value.view && value.view !== "auto" ? { view: value.view } : {}),
  };
  return Object.keys(options).length ? options : undefined;
}
function profile(body, next) {
  const name = required(body.name, 100, "name");
  const color = body.color ?? "#6366f1";
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) fail(400, "颜色格式无效");
  const projects = body.projects ?? [];
  if (!Array.isArray(projects) || projects.length > 200) fail(400, "项目列表无效");
  const cache = new Map();
  const model = body.defaultModel;
  const defaultRuntimeMode = body.defaultRuntimeMode ?? null;
  if (
    defaultRuntimeMode !== null &&
    !["approval-required", "auto-accept-edits", "auto", "full-access"].includes(defaultRuntimeMode)
  )
    fail(400, "无效字段 defaultRuntimeMode");
  const pinned = body.pinned ?? false;
  if (typeof pinned !== "boolean") fail(400, "无效字段 pinned");
  const delegatedProjects = hostView()?.projectKeys;
  return {
    name,
    pinned,
    defaultModel:
      model == null
        ? null
        : {
            instanceId: required(model.instanceId, 256, "defaultModel.instanceId"),
            model: required(model.model, 1024, "defaultModel.model"),
            options: botModelOptions(model.options, { validate: true }),
          },
    defaultRuntimeMode,
    color,
    icon: required(body.icon ?? "🤖", 128, "icon"),
    avatarAppearance: avatarAppearance(body.avatarAppearance),
    projects: projects.map((p, index) => {
      if (!p?.path)
        return {
          key: required(p?.key, 4096, "project key"),
          name: required(p.name, 256, "project name"),
        };
      if (hostView()) {
        const delegated = delegatedProjects?.[index];
        if (!delegated) fail(409, "Agent workspace has no validated project key");
        return { key: required(delegated.key, 4096, "project key"), name: required(p.name, 256, "project name") };
      }
      const project = localProject(p);
      const key = projectKey(project, cache);
      // A name-based cross-machine match may use a different repository URL here.
      const linkedKey = p.key && next.projectPaths[p.key]?.path === project.path ? p.key : key;
      next.projectPaths[linkedKey] = project;
      return { key: linkedKey, name: project.name };
    }),
  };
}
function avatar(dir, image) {
  if (image === undefined) return;
  const ext = image?.mime === "image/png" ? "png" : image?.mime === "image/svg+xml" ? "svg" : null;
  if (
    !ext ||
    typeof image.data !== "string" ||
    !image.data.length ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(image.data)
  )
    fail(400, "无效头像");
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.length > 512 * 1024) fail(413, "头像超过 512 KB");
  if (bytes.toString("base64").replace(/=+$/, "") !== image.data.replace(/=+$/, ""))
    fail(400, "无效头像");
  const meta = path.join(dir, "t3.json");
  const config = fs.existsSync(meta) ? JSON.parse(read(dir, "t3.json")) : {};
  config.iconPath = "avatar." + ext;
  atomic(path.join(dir, config.iconPath), bytes);
  atomic(meta, jsonText(config));
  fs.rmSync(path.join(dir, ext === "png" ? "avatar.svg" : "avatar.png"), { force: true });
}
function create(body, deviceId) {
  const id = randomUUID();
  const next = structuredClone(currentLocal());
  if (deviceId) next.devices[deviceId].botIds.push(id);
  const config = {
    id,
    ...profile(body, next),
    spaceId: spaceStore.validateSpaceId(body.spaceId === undefined ? null : body.spaceId),
  };
  const initial = { ...bindings, environmentId: required(body.environmentId, 256, "environmentId") };
  if (hostView()) hostView().state.bots[id] = initial;
  else next.bots[id] = initial;
  const instructions = string(body.instructions ?? "", 256_000, "instructions");
  const staging = fs.mkdtempSync(path.join(root, ".create-"));
  const dir = path.join(root, id);
  try {
    atomic(path.join(staging, "bot.json"), jsonText(config));
    atomic(path.join(staging, "INSTRUCTIONS.md"), instructions);
    atomic(path.join(staging, "MEMORY.md"), validMemory(body.memory ?? emptyMemory));
    ensureMemorySearchSkill(staging, { botId: id, port });
    ensureMemoryAuditSkill(staging, { botId: id, port, sqlite: true });
    avatar(staging, body.avatarImage);
    saveLocal(next);
    fs.renameSync(staging, dir);
    compose(dir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return load(dir);
}
function update(dir, body, controlled) {
  const previous = load(dir);
  if (body.revision !== previous.revision) fail(409, "内容已更新，请重新打开设置后再保存");
  const next = structuredClone(currentLocal());
  const binding = { ...bindings, ...botBinding(previous.id) };
  for (const key of Object.keys(bindings)) {
    if (body[key] === undefined) continue;
    const id = required(body[key], 256, key);
    if (binding[key] && binding[key] !== id) fail(409, "已绑定其他原生会话");
    binding[key] = id;
  }
  if (needsNativeBindingVerification(body, binding)) {
    if (hostView()) {
      if (!hostView().nativeBindingVerified || hostView().nativeEnvironmentId !== binding.environmentId)
        fail(409, "Agent 未核验本机 T3 工作区");
      if (binding.projectId) assertUniqueNativeBinding(previous.id, binding, hostView().state.bots);
      hostView().state.nativeEnvironmentId = binding.environmentId;
    } else verifyNativeBinding(previous.id, binding, body);
  }
  if (hostView()) hostView().state.bots[previous.id] = binding;
  else next.bots[previous.id] = binding;
  const saved = JSON.parse(read(dir, "bot.json"));
  const config = {
    id: saved.id,
    ...profile({ ...saved, defaultModel: previous.defaultModel, ...body }, next),
    spaceId: body.spaceId === undefined ? saved.spaceId : spaceStore.validateSpaceId(body.spaceId),
  };
  if ((saved.spaceId ?? null) !== (config.spaceId ?? null)) projectStore.assertUnreferenced({ botId: saved.id });
  if (body.projects) {
    for (const p of previous.projects) {
      if (p.missing && !config.projects.some((item) => item.key === p.key))
        config.projects.push({ key: p.key, name: p.name });
    }
  }
  const instructions = string(body.instructions ?? previous.instructions, 256_000, "instructions");
  const memory = body.memory === undefined ? previous.memory : validMemory(body.memory);
  if (memory !== previous.memory) {
    assertLegacyWritable(previous.id, "MEMORY.md");
    if (controlled) {
      if (!projectWrites || body.confirmed !== true) fail(403, "修改记忆需要开启写入并明确确认");
      assertCurrentProjectAuthorization(projectSyncStatus());
      const pinned = (value) => value.slice(0, parseMemory(validMemory(value)).headings.find((h) => h.title === "## Learned").start);
      if (pinned(previous.memory) !== pinned(memory) && body.confirmPinned !== true)
        fail(403, "修改 Bot Pinned 需要单独确认");
    }
  }
  avatar(dir, body.avatarImage);
  saveLocal(next);
  if (instructions !== previous.instructions)
    atomic(path.join(dir, "INSTRUCTIONS.md"), instructions);
  if (memory !== previous.memory) atomic(path.join(dir, "MEMORY.md"), memory);
  const json = jsonText(config);
  if (json !== read(dir, "bot.json")) atomic(path.join(dir, "bot.json"), json);
  compose(dir);
  return load(dir);
}
const deviceRequest = Symbol("device request");
const requestBody = Symbol("signed body");
const relayed = Symbol("relayed Hub request");
const cachedLocalTurn = Symbol("cached local turn");
const deliverySync = Symbol("delivery Tracker writeback");
const deviceIdentity = createDeviceIdentity({
  load: () => currentLocal().devices ?? {}, save: (devices) => saveLocal({ ...currentLocal(), devices, devicePairingEnabled: true }),
  listBotIds: () => listDirs().map((entry) => entry.name),
  consumePairing(hash) {
    const file = localStateFile + ".pair";
    if (!path.relative(publicRoot, file).startsWith(".." + path.sep)) fail(403, "配对状态须在同步树外");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || (stat.mode & 0o077) || stat.size > 1024 || (process.getuid && stat.uid !== process.getuid()))
      fail(401, "需要本机一次性配对码");
    const entry = JSON.parse(fs.readFileSync(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
    if (entry.expires <= Date.now() || entry.hash !== hash) fail(401, "配对码错误或已过期");
    fs.unlinkSync(file);
  },
});
function actorFor(req, botId, roomId, options) {
  if (!req[deviceRequest]) return authenticateProject(req.headers.authorization);
  const ids = deviceIdentity.scope(req[deviceRequest], options);
  const actor = botId ?? ids.find((id) => !roomId || roomStore.hasMember(roomId, id));
  if (!actor || !ids.includes(actor)) fail(403, "设备未获此 Bot 授权");
  return actor;
}
function assertHostManager(req) {
  if (!req[relayed] && deviceIdentity.canManageHost(req[deviceRequest])) return;
  if (req.headers.authorization?.startsWith("Bearer ")) {
    authenticateProject(req.headers.authorization);
    fail(403, "此设置需要本机管理权限");
  }
  fail(401, "请先配对本机客户端");
}
function assertStorageOperator(req) {
  if (req[relayed] && currentLocal().devices?.[req[deviceRequest]]?.allBots === true &&
      storage.repo.devices().some(({ id, revoked_at, can_write }) => id === req[relayed] && revoked_at === null && can_write)) return;
  assertHostManager(req);
}
function auditActor(req, botId) {
  return req[relayed] ? "hub:" + req[relayed] + ":" + (req[deviceRequest] ?? botId) :
    req[deviceRequest] ? "device:" + req[deviceRequest] : "bot:" + botId;
}
function nativeEnvironmentId() {
  try { return required(t3.environmentId(), 256, "environmentId"); }
  catch { fail(503, "本机 T3 环境不可用"); }
}

function currentNativeEnvironment() {
  try { return nativeEnvironmentId(); }
  catch { return null; }
}

function hasNativeBinding(binding) {
  return Boolean(binding.projectId || binding.threadId);
}

function hasEnvironmentBinding(bots, environmentId) {
  return Object.values(bots ?? {}).some((binding) => binding.environmentId === environmentId && hasNativeBinding(binding));
}

function registeredThreadDevices(environmentId) {
  if (!environmentId) return [];
  const hostStates = currentLocal().hubHosts ?? {};
  return storage.repo.devices().filter(({ id }) => {
    const state = hostStates[id];
    return state?.nativeEnvironmentId === environmentId || hasEnvironmentBinding(state?.bots, environmentId);
  });
}

function assertAgentEnvironment(deviceId, environmentId) {
  if (environmentId === undefined) return;
  const state = currentLocal().hubHosts?.[deviceId];
  const devices = registeredThreadDevices(environmentId);
  const registered = devices.some(({ id }) => id === deviceId);
  if ((state?.nativeEnvironmentId && state.nativeEnvironmentId !== environmentId) ||
      (!registered && Object.values(state?.bots ?? {}).some(hasNativeBinding)) ||
      devices.some(({ id }) => id !== deviceId) ||
      (!registered && (currentNativeEnvironment() === environmentId || hasEnvironmentBinding(currentLocal().bots, environmentId))))
    fail(409, "Agent 环境与 Hub 登记不一致");
}

function resolveThreadHost(environmentId, remote = false, allowUnknownLocal = false) {
  const source = hostView();
  const localEnvironment = currentNativeEnvironment();
  const sourceEnvironment = source ? source.nativeEnvironmentId : localEnvironment;
  // A legacy turn can prepare locally before the first binding. Focus needs a registered owner.
  if (!remote && (!source || allowUnknownLocal) && sourceEnvironment === environmentId) return projectHost();
  const candidates = registeredThreadDevices(environmentId);
  const onHub = Boolean(environmentId) && (localEnvironment === environmentId ||
    (storage.mode === "hub" && hasEnvironmentBinding(currentLocal().bots, environmentId)));
  if (allowUnknownLocal && !remote && !sourceEnvironment && !onHub && !candidates.some(({ id }) => id !== source?.deviceId))
    return projectHost();
  if (storage.mode === "hub") {
    if (onHub && candidates.length === 0 && sourceEnvironment !== environmentId) return localBindingKey;
    if (candidates.length === 1) {
      const [owner] = candidates;
      const onSource = owner.id === source?.deviceId;
      // A previously registered Agent can share an ID with the Hub's local T3.
      if (!onHub || onSource) {
        if (owner.revoked_at !== null) throw storageError(503, "会话所属设备已撤销", "THREAD_FOCUS_HOST_REVOKED");
        if (!remote || (!onSource && sourceEnvironment !== environmentId)) return owner.id;
      }
    }
  }
  throw storageError(503, "无法核验会话所属主机的项目焦点与授权", "THREAD_FOCUS_HOST_UNVERIFIED");
}

// The source authenticates the request. The thread's host owns its focus and delivery boundary.
async function withThreadHost(environmentId, remote, action) {
  const hostId = resolveThreadHost(environmentId, remote, true);
  if (hostId === projectHost()) return action(false, false);
  const source = hostView();
  const previousContext = source ? source.state.contextV1 : currentLocal().contextV1;
  // Normalize the receiver to how the owner records it so the V1 scope hash stays stable.
  if (hostId === localBindingKey) return hostContext.run(undefined, () => action(false, true, previousContext));

  const target = hostState(hostId, {});
  try {
    const result = await hostContext.run(target, () => action(false, true, previousContext));
    saveHostState(target);
    return result;
  } catch (error) {
    if (error.status === 409 && target.state.contextV1 !== target.existing.contextV1) saveHostState(target);
    throw error;
  }
}

function focusReceiverId(value, field) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)) fail(400, "无效字段 " + field);
  return value;
}

function isRetiredProjectChat({ threadId, projectId }) {
  return [threadId, projectId].some((id) => typeof id === "string" && id.startsWith("yotile-project-chat-"));
}

function assertActiveThread(target) {
  if (isRetiredProjectChat(target)) fail(409, "旧项目主聊已退役，仅可查看");
}

function threadFocusInput(body) {
  fields(body, ["environmentId", "threadId", "mode", "projectId", "expectedVersion"]);
  assertActiveThread(body);
  const { mode, projectId = null, expectedVersion } = body;
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0))
    fail(400, "无效会话焦点版本");
  if (!["auto", "none", "project"].includes(mode)) fail(400, "无效会话焦点模式");
  if (mode === "project" ? typeof projectId !== "string" || !uuid.test(projectId) : projectId !== null)
    fail(400, "无效会话焦点项目 ID");
  return { environmentId: focusReceiverId(body.environmentId, "environmentId"),
    threadId: focusReceiverId(body.threadId, "threadId"), mode, projectId, expectedVersion };
}

function nativeBotThreadTarget(botId, { environmentId, threadId }) {
  if (nativeEnvironmentId() !== environmentId) fail(409, "会话环境不属于本机");
  let thread;
  try {
    thread = observer.read((db) => db.prepare("SELECT project_id FROM orchestration_v2_projection_threads " +
      "WHERE thread_id = ? AND deleted_at IS NULL AND archived_at IS NULL").get(threadId));
  } catch { fail(503, "本机 T3 会话投影不可用"); }
  if (!thread || !thread.project_id) fail(409, "本机无可用的会话");
  const target = { environmentId, threadId, projectId: required(thread.project_id, 256, "T3 projectId") };
  assertActiveThread(target);
  assertNativeBotWorkspace(botId, target);
  return target;
}

function needsNativeBindingVerification(body, binding) {
  return body.projectId !== undefined || body.threadId !== undefined ||
    (body.environmentId !== undefined && Boolean(binding.projectId || binding.threadId));
}

function verifyNativeBinding(botId, binding, body) {
  const threadOnly = binding.threadId && body.projectId === undefined &&
    (body.threadId !== undefined || !binding.projectId);
  const target = threadOnly ? nativeBotThreadTarget(botId, binding) : binding;
  assertUniqueNativeBinding(botId, target, currentLocal().bots);
  if (!threadOnly) assertNativeBotWorkspace(botId, target);
  else if (binding.projectId && target.projectId !== binding.projectId) fail(409, "会话绑定不一致");
}

function verifyNativeTurnThread(bot, receiver) {
  const { environmentId, threadId } = receiver;
  const source = hostView();
  const target = source ? source.nativeTurnTarget : nativeBotThreadTarget(bot.id, receiver);
  if (target) assertActiveThread(target);
  if (!target || target.environmentId !== environmentId || target.threadId !== threadId ||
      (bot.projectId && target.projectId !== bot.projectId))
    fail(409, "无法核验会话所属主机的 Bot 工作区");
}

function adoptNativeTurnBinding(botId, data) {
  const host = hostView();
  const target = host?.nativeTurnTarget;
  const change = host?.binding;
  if (!target || target.botId !== botId || change?.id !== botId) return;
  const { binding } = change;
  const { environmentId, threadId, projectId } = target;
  const existing = host.state.bots[botId];
  if (binding.projectId || binding.threadId !== threadId || binding.environmentId !== environmentId ||
      data.threadId !== threadId || (data.environmentId ?? environmentId) !== environmentId ||
      existing?.projectId || existing?.threadId ||
      (existing?.environmentId && existing.environmentId !== environmentId) ||
      (host.existing.nativeEnvironmentId && host.existing.nativeEnvironmentId !== environmentId)) return;
  assertUniqueNativeBinding(botId, target, host.state.bots);
  if (Object.entries(host.state.bots).some(([id, other]) => id !== botId &&
      other.environmentId === environmentId && other.threadId === threadId)) fail(409, "本机会话已绑定其他 Bot");
  host.state.bots[botId] = { environmentId, threadId, projectId: null };
  host.state.nativeEnvironmentId = environmentId;
}

function assertNativeBotWorkspace(botId, { environmentId, projectId }) {
  if (nativeEnvironmentId() !== environmentId) fail(409, "会话环境不属于本机");
  let project;
  try {
    project = observer.read((db) => db.prepare("SELECT workspace_root FROM projection_projects " +
      "WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL").get(projectId));
  } catch { fail(503, "本机 T3 工作区投影不可用"); }
  const realDirectory = (name) => {
    try { return fs.statSync(name).isDirectory() ? fs.realpathSync(name) : null; }
    catch { return null; }
  };
  const home = realDirectory(path.join(publicRoot, botId));
  if (!home || home !== realDirectory(project?.workspace_root)) fail(409, "本机 T3 工作区与 Bot 家目录不一致");
}

function assertUniqueNativeBinding(botId, { environmentId, projectId }, bots) {
  if (Object.entries(bots ?? {}).some(([id, binding]) => id !== botId &&
      binding.projectId === projectId && binding.environmentId === environmentId))
    fail(409, "本机 T3 工作区已绑定其他 Bot");
}

async function storageManagement(req, url, json) {
  const pathname = url.pathname;
  const method = req.method;
  const { requestNumber } = hubProtocol;
  if (pathname === "/bots/storage/status") {
    if (method !== "GET") fail(405, "不支持该操作");
    if (!req[deviceRequest] && req.headers.authorization !== undefined) {
      directory(authenticateProject(req.headers.authorization));
    }
    const { storage: kind, mode, sqliteVersion, fts5, degraded, readOnly, latestRevision, hubDeviceId: connectedHub } = storage.status();
    const schedules = await storageScheduleStatus();
    return json(200, { storage: kind, mode, sqliteVersion, fts5, degraded, readOnly, latestRevision,
      orphanedScheduleCount: schedules.orphanedSchedules.length, blockedScheduleCount: schedules.blockedSchedules.length,
      scheduleScanErrors: schedules.scheduleScanErrors, hubDeviceId: connectedHub ?? schedules.hubDeviceId ?? (mode === "hub" ? hubDeviceId() : null) });
  }
  if (pathname === "/bots/storage/overview") {
    if (method !== "GET") fail(405, "不支持该操作");
    assertHostManager(req);
    const current = storage.managementStatus();
    return json(200, { ...current, ...await storageScheduleStatus(), hostId: current.hostId ?? projectHost(),
      hubDeviceId: current.hubDeviceId ?? (storage.mode === "hub" ? hubDeviceId() : process.env.YOTILE_BOTS_HUB_DEVICE_ID ?? null),
      hubUrl: current.hubUrl ?? (storage.mode === "hub" ? "http://127.0.0.1:" + server.address()?.port : null),
      sseOnline: current.sseOnline ?? storage.mode === "hub" });
  }
  if (pathname === "/bots/storage/snapshot") {
    if (method !== "POST") fail(405, "不支持该操作");
    assertHostManager(req);
    const body = await payload(req, 1024);
    fields(body, ["confirmed"]);
    if (body.confirmed !== true) fail(403, "请明确确认备份或刷新");
    assertHostManager(req);
    if (memoryPaused()) fail(409, "迁移期间已暂停发布");
    if (storage.mode === "standalone") fail(409, "单机模式未配置快照服务");
    if (!storage.replica) storage.repo.recordOperation(auditActor(req), "storage:snapshot");
    await storage.syncEngine.sync();
    return json(200, storage.managementStatus());
  }
  const devices = /^\/bots\/storage\/devices(?:\/([a-f0-9-]{36})\/revoke)?$/.exec(pathname);
  if (devices) {
    assertHostManager(req);
    if (storage.mode !== "hub") fail(404, "请在 Hub 管理设备凭据");
    if (!devices[1] && method === "GET") return json(200, { devices: storage.repo.devices() });
    if (!devices[1] || method !== "POST") fail(405, "不支持该操作");
    const body = await payload(req, 1024);
    fields(body, ["confirmed", "version"]);
    if (body.confirmed !== true) fail(403, "请明确确认吊销设备");
    if (!Number.isSafeInteger(body.version) || body.version < 1) fail(400, "无效设备版本");
    assertHostManager(req);
    storage.repo.revokeDevice(devices[1], { actor: auditActor(req), version: body.version });
    hub?.notify();
    return json(200, { revoked: true });
  }
  const revision = runtimeModule.textRevisionRoute.exec(pathname);
  if (revision || pathname === "/bots/revisions") {
    assertStorageOperator(req);
    if (storage.replica) throw runtimeModule.replicaOffline();
    if (!revision && method === "GET") {
      if (url.searchParams.has("after")) return json(200, { revisions: storage.repo.revisions({
        after: requestNumber(url.searchParams.get("after"), 0), limit: requestNumber(url.searchParams.get("limit"), 100, 1000),
      }), latestRevision: storage.repo.latestRevision() });
      return json(200, { ...storage.repo.revisionPage({ before: requestNumber(url.searchParams.get("before"), undefined),
        limit: Math.max(1, requestNumber(url.searchParams.get("limit"), 50, 100)),
        contentOnly: url.searchParams.get("contentOnly") === "1" }), latestRevision: storage.repo.latestRevision() });
    }
    if (revision?.[2] === "preview" && method === "GET") return json(200, storage.repo.previewTextRollback(revision[1]));
    if (revision?.[2] !== "rollback" || method !== "POST") fail(405, "不支持该操作");
    const body = await payload(req, 1024);
    fields(body, ["confirmed", "expectedRevision"]);
    if (body.confirmed !== true) fail(403, "请先预览并明确确认回滚");
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) fail(400, "无效修订版本");
    assertStorageOperator(req);
    assertCurrentProjectAuthorization(projectSyncStatus());
    return json(200, storage.repo.rollbackText(revision[1], { actor: auditActor(req), expectedRevision: body.expectedRevision,
      authorizationRevision: storage.authorizationRevision(), validate({ path, previous }) {
        if (path.endsWith("/MEMORY.md") && previous !== null) validMemory(previous);
      } }));
  }
  return false;
}

function threadFocusResponse(row, projects) {
  const { bot_id, host_id, environment_id, thread_id, mode, project_id, version, updated_at, updated_by } = row;
  const project = projects.get(project_id);
  return { botId: bot_id, hostId: host_id, environmentId: environment_id, threadId: thread_id, mode,
    projectId: project_id, version, updatedAt: updated_at, updatedBy: updated_by,
    ...(mode === "project" && { accessible: Boolean(project), projectName: project?.name ?? null }) };
}

function verifyAgentThreadFocus({ botId, environmentId, threadId }) {
  try {
    if (!uuid.test(botId)) fail(409, "无效 Bot");
    const target = nativeBotThreadTarget(botId, { environmentId: focusReceiverId(environmentId, "environmentId"),
      threadId: focusReceiverId(threadId, "threadId") });
    assertUniqueNativeBinding(botId, target, currentLocal().bots);
    return { projectId: target.projectId };
  } catch (error) {
    if (error.status === 409) return { status: 409, error: error.message };
    return { status: 503, error: "无法核验会话所属设备的 T3 工作区" };
  }
}

async function threadFocusRequest(req, url, json, botId) {
  if (!turnIdentity(req, botId, { interactive: true })) fail(401, "请先配对本机客户端或连接 Bot 凭据");
  const dir = directory(botId);
  if (storage.replica) throw runtimeModule.replicaOffline();
  assertCurrentProjectAuthorization(projectSyncStatus());
  const requestedHost = url.searchParams.get("hostId");
  const localHost = projectHost();
  if (requestedHost !== null && requestedHost !== localHost) fail(403, "会话焦点仅接受当前主机的 hostId");
  if (req.method === "GET") {
    for (const [field, value] of url.searchParams) {
      if (field === "threadId" || field === "projectId") assertActiveThread({ [field]: value });
    }
    const filter = url.searchParams.get("environmentId");
    const environmentId = filter === null ? null : focusReceiverId(filter, "environmentId");
    const hostId = environmentId === null ? localHost : resolveThreadHost(environmentId);
    if (requestedHost !== null && hostId !== localHost) fail(403, "会话焦点主机与环境不匹配");
    const rows = storage.repo.threadFocuses(hostId, botId, environmentId)
      .filter((row) => !isRetiredProjectChat({ threadId: row.thread_id, projectId: row.project_id }));
    const projects = new Map(rows.some((row) => row.mode === "project") ? projectStore.visible(botId).map((p) => [p.id, p]) : []);
    storage.assertFreshAuthorization();
    return json(200, { hostId, focuses: rows.map((row) => threadFocusResponse(row, projects)) });
  }
  if (req.method !== "PUT") fail(405, "不支持该操作");
  const { environmentId, threadId, mode, projectId, expectedVersion } = threadFocusInput(await payload(req, 4096));
  const sourceTarget = hostView()?.threadFocusTarget;
  if (sourceTarget && (sourceTarget.environmentId !== environmentId || sourceTarget.threadId !== threadId))
    fail(400, "Agent 会话核验与目标不一致");
  if (threadId.startsWith("yotile-room-lane-") || roomStore.isLane(environmentId, threadId))
    fail(409, "仅普通 Bot 会话可设置项目焦点");
  if (storage.mode !== "hub" && nativeEnvironmentId() !== environmentId) fail(409, "会话环境不属于本机");
  const hostId = resolveThreadHost(environmentId);
  const crossHost = hostId !== localHost;
  if (crossHost && requestedHost !== null) fail(403, "会话焦点主机与环境不匹配");
  const owner = crossHost ? (hostId === localBindingKey ? undefined : hostState(hostId, {})) : hostView();
  const projects = new Map(mode === "project" ? projectStore.visible(botId).map((p) => [p.id, p]) : []);
  if (mode === "project" && !projects.has(projectId)) fail(403, "未获项目授权");
  let target;
  if (crossHost && owner) {
    if (!storage.repo.devices().find((device) => device.id === hostId)?.can_write)
      throw storageError(403, "会话所属设备只读", "THREAD_FOCUS_READ_ONLY");
    target = await hub.verifyThreadFocus(hostId, { botId, environmentId, threadId });
  } else if (owner) {
    target = sourceTarget;
  } else {
    target = nativeBotThreadTarget(botId, { environmentId, threadId });
  }
  if (!target || target.environmentId !== environmentId || target.threadId !== threadId)
    fail(409, "仅普通 Bot 会话可设置项目焦点");
  const verifyBinding = () => {
    if (resolveThreadHost(environmentId) !== hostId) fail(503, "会话所属设备已变化");
    if (req[relayed] && !storage.repo.devices().some((device) =>
        device.id === req[relayed] && device.revoked_at === null && device.can_write)) fail(403, "发起设备已撤销");
    if (crossHost) {
      if (owner && !storage.repo.devices().some((device) => device.id === hostId && device.can_write))
        throw storageError(403, "会话所属设备只读", "THREAD_FOCUS_READ_ONLY");
    }
    const bot = hostContext.run(owner, () => load(dir));
    if (crossHost && (bot.environmentId !== environmentId || !bot.projectId))
      fail(503, "无法核验会话所属主机的 Bot 工作区");
    assertOrdinaryTurnBinding(bot, { ...target, remote: false });
    assertUniqueNativeBinding(botId, target, owner?.state.bots ?? currentLocal().bots);
  };
  const row = storage.repo.setThreadFocus({ hostId, environmentId, threadId, botId, mode, projectId, expectedVersion,
    actor: auditActor(req, botId), authorizationRevision: storage.authorizationRevision(), verifyBinding });
  return json(200, threadFocusResponse(row, projects));
}

async function rawPayload(req, maxBytes) {
  if (req[requestBody]) {
    if (req[requestBody].length > maxBytes) fail(413, "请求过大");
    return req[requestBody];
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) fail(413, "请求过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function payload(req, maxBytes = 2_000_000) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    fail(415, "需要 application/json");
  const raw = await rawPayload(req, maxBytes);
  let value;
  try {
    value = JSON.parse(raw.toString());
  } catch {
    fail(400, "JSON 无效");
  }
  if (!value || Array.isArray(value) || typeof value !== "object") fail(400, "需要 JSON 对象");
  return value;
}
function botFiles(input) {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "python3",
      ["-I", path.join(import.meta.dirname, "bot-files.py")],
      { timeout: 4500, maxBuffer: 8_000_000 },
      (error, out) => {
        if (error)
          return reject(
            Object.assign(new Error("文件接口需要 Python 3 和可访问的 Bot 目录"), { status: 503 }),
          );
        try {
          const result = JSON.parse(out);
          if (result.error) fail(result.status, result.error);
          resolve(result);
        } catch (e) {
          reject(e);
        }
      },
    );
    proc.stdin.on("error", reject);
    proc.stdin.end(JSON.stringify(input));
  });
}
const listDirs = ({ strict = false } = {}) =>
  fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => {
      if (!uuid.test(e.name)) return false;
      if (strict && !e.isDirectory()) fail(409, "需要普通 Bot 目录 " + e.name);
      return e.isDirectory() && (strict || fs.existsSync(path.join(root, e.name, "bot.json")));
    });
const botResidueFiles = new Set(["AGENTS.md", "CLAUDE.md", ".DS_Store"]);
function hasOnlyBotResidue(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).every((entry) =>
    entry.isDirectory()
      ? hasOnlyBotResidue(path.join(dir, entry.name))
      : botResidueFiles.has(entry.name) && (entry.isFile() || entry.isSymbolicLink()),
  );
}
function* botProfiles({ strict = false } = {}) {
  for (const entry of listDirs({ strict })) {
    const dir = path.join(root, entry.name);
    try {
      if (strict && !fs.lstatSync(path.join(dir, "bot.json"), { throwIfNoEntry: false }) &&
          hasOnlyBotResidue(dir)) continue;
      const raw = read(dir, "bot.json");
      const config = JSON.parse(raw);
      if (strict) {
        readSpaceMembership(config);
        if (config.id !== entry.name) fail(409, "Bot ID 与目录不符");
      }
      yield { dir, config, raw };
    } catch (error) {
      if (strict) fail(409, entry.name + "/bot.json：" + error.message);
      if (error.code !== "ENOENT") reportComposeError(entry.name, error);
    }
  }
}

const reportComposeError = (id, error) => console.error("[bots]", id, error.message);
function matchProjects(body) {
  if (!Array.isArray(body.projects)) fail(400, "项目列表无效");
  const cache = new Map();
  const candidates = body.projects
    .filter(
      (p) =>
        p?.path &&
        path.isAbsolute(p.path) &&
        ![root, publicRoot].some((base) => path.resolve(p.path) === base || path.resolve(p.path).startsWith(base + path.sep)),
    )
    .map(localProject)
    .filter((p) => fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory());
  const byKey = new Map(candidates.map((p) => [projectKey(p, cache), p]));
  const found = new Map();
  const affected = new Set();
  for (const e of listDirs()) {
    const dir = directory(e.name);
    for (const { key, name, missing } of load(dir).projects) {
      if (!missing) continue;
      let match = byKey.get(key);
      if (!match) {
        const same = candidates.filter((p) => p.name.toLowerCase() === name.toLowerCase());
        if (key.startsWith("name:") || same.length === 1) match = same[0];
      }
      if (match) {
        found.set(key, match);
        affected.add(dir);
      }
    }
  }
  if (found.size) {
    saveLocal({ ...currentLocal(), projectPaths: { ...currentLocal().projectPaths, ...Object.fromEntries(found) } });
  }
  return { matched: found.size, updated: affected.size };
}
let sleepScheduler;
let routines;
const projectStore = createProjectsStore({
  root, publicRoot, spaceStore, getLocal: () => currentLocal(), saveLocal,
  getSyncStatus: projectSyncStatus,
  writesEnabled: projectWrites,
});
const deliveryService = !storage.replica && createDeliveryService({
  storage, projectStore, getSyncStatus: projectSyncStatus, writesEnabled: projectWrites,
  resolveTracker: createDeliveryTrackerResolver({ publicRoot, home: os.homedir(),
    filename: path.resolve(process.env.YOTILE_BOTS_DELIVERY_TRACKERS ?? path.join(path.dirname(localStateFile), "delivery-trackers.json")) }),
});

async function deliveryRequest(req, url, json, [, projectId, id, action]) {
  if (!deliveryService) throw runtimeModule.replicaOffline();
  const device = req[deviceRequest], hubDeviceId = req[relayed];
  const botId = device ? null : authenticateProject(req.headers.authorization);
  const identity = {
    actor: device ? "device:" + device : "bot:" + botId, hubDeviceId,
    scope() {
      if (hubDeviceId && !storage.repo.devices().some((entry) => entry.id === hubDeviceId && entry.revoked_at === null &&
          (req.method === "GET" || entry.can_write))) fail(403, "Hub 设备授权已撤回");
      if (device) {
        if ((currentLocal().devices[device]?.hubDeviceId ?? null) !== (hubDeviceId ?? null)) fail(403, "设备绑定已变更");
        return deviceIdentity.scope(device);
      }
      if (authenticateProject(req.headers.authorization) !== botId || storage.repo.get("bots", botId)?.status !== "active")
        fail(403, "Bot 授权已失效");
      return [botId];
    },
  };
  if (req.method === "GET" && !projectId && !action) {
    if (id) return json(200, deliveryService.get(id, identity));
    const query = url.searchParams;
    return json(200, deliveryService.list(identity, { projectId: query.get("projectId"), botId: query.get("botId"), stage: query.get("stage") }));
  }
  if (req.method !== "POST" || (!projectId && !action)) fail(405, "不支持该交付操作");
  const body = await payload(req, 256_000);
  if (body.botId !== undefined) {
    const requestedBotId = body.botId;
    if (!identity.scope().includes(requestedBotId)) fail(403, "凭据与 Bot 身份不匹配");
    const scope = identity.scope;
    identity.scope = () => scope().filter((id) => id === requestedBotId);
    delete body.botId;
  }
  if (projectId) return json(201, deliveryService.create(projectId, identity, body));
  const run = deliveryService.update(id, action, identity, body);
  if (action === "sync-tracker") {
    req[deliverySync] = () => deliveryService.sync(id, identity, body);
  } else if (action === "approve-fix" || action === "complete") {
    req[deliverySync] = async () => {
      try { return await deliveryService.sync(id, identity); }
      catch { return run; } // The gate and its pending receipt were already committed.
    };
  }
  return json(200, run);
}
const routineStateFile = path.resolve(process.env.YOTILE_ROUTINES_STATE_FILE ?? path.join(os.homedir(), ".local/state/yotile-routines/state.json"));
const routineStateKey = localBindingKey + ":routines";
function sqliteRoutineRuns() {
  const legacy = createRunStore(routineStateFile, publicRoot);
  const initial = () => legacy.read();
  return {
    read: () => storage.repo.readRuntime("job_runs", routineStateKey) ?? initial(),
    update(botId, id, change) {
      if (storage.activeWrite()) return storage.deferAfterCommit(() => this.update(botId, id, change));
      storage.repo.updateRuntime("job_runs", routineStateKey, "daemon:routines", (previous) => {
        const state = previous ?? initial();
        const bot = state.bots[botId] ?? {};
        const next = change(bot[id] ?? {});
        if (next) bot[id] = next;
        else delete bot[id];
        if (Object.keys(bot).length) state.bots[botId] = bot;
        else delete state.bots[botId];
        if (Buffer.byteLength(JSON.stringify(state)) > 32_000_000) fail(413, "Bot 定时任务运行态超过容量上限");
        return state;
      }, { related: (state) => [{ table: "job_watermarks", key: routineStateKey,
        data: Object.fromEntries(Object.entries(state.bots).flatMap(([botId, jobs]) => Object.entries(jobs)
          .filter(([, job]) => job.scheduledAt != null).map(([id, job]) => [botId + "/" + id, job.scheduledAt]))) }] });
    },
  };
}
routines = createRoutinesService({
  root, home: os.homedir(), stateFile: routineStateFile,
  runStore: !storage.replica ? sqliteRoutineRuns() : undefined,
  kernel, spaceStore,
  authorizeRun: (botId, authorization) => {
    if (authorization?.device && !deviceIdentity.scope(authorization.device).includes(botId)) fail(403, "定时任务授权已撤回");
  },
  runner: kernel ? createT3Runner({ home: os.homedir(), scopedRpc: t3 }) : undefined,
  verifyConnectivity: storage.verifyConnectivity,
  directory, workspaceFor: visiblePath, listBotIds: () => listDirs().map(({ name }) => name), getDeviceId: () => currentLocal().deviceId,
  projectStore, getLocal: () => currentLocal(), getSyncStatus: projectSyncStatus, migrationLedger: activeMigrationLedger,
  stable: syncEngine.withStableWorktree, detach: storage.detach,
  disabled: Boolean(storage.replica) || process.env.YOTILE_ROUTINES_DISABLE_TIMER === "1",
});
const sleepJob = (field, id) => ({ kind: field === "projectId" ? "project_sleep" : "memory_sleep", ownerId: id, id });
sleepScheduler = createMemorySleepScheduler({
  ...(v1Sleep ? {
    getDeviceId: () => currentLocal().deviceId,
    listProjects: () => projectWrites && !memoryPaused() && !syncEngine.status().conflict ? projectStore.sleepTargets() : [],
    getSyncStatus: projectSyncStatus,
  } : {}),
  listBots: () => {
    if (memoryPaused()) return [];
    const protectedBots = new Set(activeMigrationLedger().filter((entry) => entry.sourceFile === entry.botId + "/MEMORY.md").map((entry) => entry.botId));
    return listDirs().filter((e) => !protectedBots.has(e.name)).map((e) => ({ id: e.name, dir: path.join(root, e.name) }));
  },
  getConfig: () => currentLocal().memorySleep ?? DEFAULT_SLEEP_CONFIG,
  setConfig: (memorySleep) => saveLocal({ ...currentLocal(), memorySleep }),
  getRuns: () => currentLocal().sleepRuns ?? [],
  setRuns: (sleepRuns) => saveLocal({ ...currentLocal(), sleepRuns }),
  onBotChanged: (_id, dir) => {
    try {
      compose(dir);
    } catch (error) {
      if (error.status !== 404 && error.code !== "ENOENT") console.error(error.message);
    }
  },
  commit: (work) => storage.commit(work, "daemon:memory-sleep"),
  control: kernel && ((field, id, slot, authorize, work) => kernel.runLocal(sleepJob(field, id), { slot, authorize, work })),
  retryPending: kernel ? (field, id) => kernel.retryPending(sleepJob(field, id)) : undefined,
  disableTimers: Boolean(storage.replica) || process.env.YOTILE_BOTS_DISABLE_SLEEP_TIMER === "1",
});
const pipelinesConfigFile = path.resolve(
  process.env.YOTILE_BOTS_PIPELINES_CONFIG?.replace(/^~(?=\/)/, os.homedir()) ?? path.join(os.homedir(), ".yotile/pipelines.json"),
);
const legacyScheduleRoot = process.env.YOTILE_BOTS_LEGACY_SCHEDULE_BOTS_DIR ?
  path.resolve(process.env.YOTILE_BOTS_LEGACY_SCHEDULE_BOTS_DIR) : path.join(path.dirname(localStateFile), "bots");
function storageScheduleStatus() {
  const localDeviceId = currentLocal().deviceId;
  const legacyBotsDir = storage.replica && legacyScheduleRoot !== publicRoot ? legacyScheduleRoot : undefined;
  return scheduleOwnership.scanScheduleOwnership({ repo: storage.repo, home: os.homedir(), pipelineFile: pipelinesConfigFile,
    hubDeviceId: storage.replica ? process.env.YOTILE_BOTS_HUB_DEVICE_ID : localDeviceId,
    replicaDeviceId: storage.replica ? localDeviceId : undefined, legacyBotsDir });
}
let pipelineService;
if (fs.existsSync(pipelinesConfigFile)) {
  try {
    const [{ createPipelineService, createLocalPipelineHandoff }, { createWorkspaceReader }, pipelineState] = await Promise.all([
      import("./pipelines/service.mjs"), import("./pipelines/workspace.mjs"), import("./pipelines/state.mjs"),
    ]);
    const workspace = createWorkspaceReader({ root, home: os.homedir(), getLocal: () => currentLocal(), projectStore,
      publicRoot, stable: syncEngine.withStableWorktree, assertFresh: storage.assertFreshAuthorization, checkAccess: () => assertCurrentProjectAuthorization(projectSyncStatus()) });
    const pipelineKey = (dir) => localBindingKey + ":pipelines:" + sha256(dir);
    const stateStore = !storage.replica ? {
      read: (dir) => storage.repo.readRuntime("job_runs", pipelineKey(dir)) ?? pipelineState.readState(dir),
      save(dir, state) {
        storage.repo.updateRuntime("job_runs", pipelineKey(dir), "daemon:pipelines", () => state,
          { related: (value) => [{ table: "job_watermarks", key: pipelineKey(dir), data: Object.fromEntries(
            Object.entries(value.pipelines).map(([id, pipeline]) => [id, { lastSeenAt: pipeline.lastSeenAt ?? null }])) }] });
      },
    } : undefined;
    const { T3ReceiptObserver } = await import("./kernel/t3-receipt-observer.mjs");
    const pipelineDatabase = (pipeline) => path.join(pipeline.t3.baseDir.replace(/^~(?=\/)/, os.homedir()), "userdata/statev2.sqlite");
    const handoffObserver = observer ?? new T3ReceiptObserver(path.join(os.homedir(), ".t3/userdata/statev2.sqlite"));
    const handoffRpc = t3 ?? createLocalT3Rpc({ home: os.homedir(), filename: handoffObserver.filename });
    const notify = createLocalPipelineHandoff({ observer: handoffObserver, rpc: handoffRpc, publicRoot, projectStore,
      botBinding, projectSessions: (id) => storage.repo.projectSessions(id, projectHost()) });
    pipelineService = await createPipelineService({ path: pipelinesConfigFile, home: os.homedir(), root: publicRoot, workspace, stateStore, kernel,
      observerFor: (pipeline) => new T3ReceiptObserver(pipelineDatabase(pipeline)),
      rpcFor: (pipeline) => createLocalT3Rpc({ home: os.homedir(), filename: pipelineDatabase(pipeline),
        env: { ...process.env, YOTILE_ROUTINES_T3_EXECUTABLE: pipeline.t3.executable.replace(/^~(?=\/)/, os.homedir()) } }),
      notify, keepDisabled: true, passive: Boolean(storage.replica),
      getDeviceId: () => currentLocal().deviceId });
  } catch {
    console.error("[pipelines] 配置无法读取或无效，流水线未启动");
  }
}
const roomStore = createRoomStore({
  root,
  spaceStore,
  mediaRoot, nestedMedia: true,
  getLocalRooms: () => hostView() ? hostView().state.rooms ?? {} : currentLocal().rooms ?? {},
  setLocalRooms: (rooms) => {
    if (hostView()) hostView().state.rooms = rooms;
    else saveLocal({ ...currentLocal(), rooms });
  },
  mayReadReply: canReadRoomReply,
  getBotMap: () =>
    new Map(
      listDirs().map((e) => {
        const b = load(directory(e.name));
        return [b.id, b];
      }),
    ),
});

// Only an unconfigured installation can use the original single-owner private scope.
function legacyInstallation() {
  return !storage.replica && !authenticateProject.configured && !projectWrites && !v1Sleep &&
    !currentLocal().devicePairingEnabled && !Object.keys(currentLocal().botCredentials ?? {}).length && !fs.existsSync(localStateFile + ".identities") &&
    !currentLocal().memoryV1 && !currentLocal().contextV1?.scopes && !currentLocal().contextV1?.threads &&
    !fs.lstatSync(path.join(root, "_projects"), { throwIfNoEntry: false });
}
function roomActor(req, roomId, members) {
  if (req.headers.authorization === undefined && legacyInstallation()) return null;
  const actor = actorFor(req, req[deviceRequest] && Array.isArray(members) ? deviceIdentity.scope(req[deviceRequest]).find((id) => members.includes(id)) : undefined, roomId);
  directory(actor);
  if (roomId && !roomStore.hasMember(roomId, actor)) fail(403, "需要当前群聊成员凭据");
  return actor;
}
function assertOrdinaryTurnBinding(bot, { environmentId, threadId, projectId, remote }) {
  assertActiveThread({ threadId, projectId: projectId ?? bot.projectId });
  if (roomStore.isLane(environmentId, threadId) || threadId.startsWith("yotile-room-lane-"))
    fail(409, "群聊线程须使用群聊准备接口");
  const canonicalProject = "yotile-bot-project-" + bot.id;
  const localScope = (bot.environmentId === environmentId || (!bot.environmentId && !bot.projectId && projectId === canonicalProject)) && (projectId === null
    ? bot.threadId === threadId : projectId === (bot.projectId ?? canonicalProject));
  const remoteScope = remote && environmentId !== bot.environmentId && projectId === canonicalProject;
  if ((!localScope && !remoteScope) || (remote && !remoteScope)) fail(409, "会话绑定不一致");
}

function authorizeTurn(who, { history = false, ignoreTopic = false, onRoomLaneMismatch } = {}) {
  const { channel, environmentId, threadId, projectId, remote, authenticated, roomId } = who;
  if (channel === "schedule") fail(403, scheduleDeferred);
  if (authenticated) storage.assertFreshAuthorization();
  const bot = load(directory(who.botId));
  const room = channel === "room" ? roomStore.contextAudience(roomId, bot.id) : null;
  if (room) {
    if (!history && (!room.lane || room.threadId !== threadId || room.lane.environmentId !== environmentId ||
        room.lane.threadId !== threadId || room.lane.projectId !== projectId)) {
      onRoomLaneMismatch?.();
      fail(409, "CONTEXT_ISOLATION_REQUIRED");
    }
  } else assertOrdinaryTurnBinding(bot, who);

  const sync = projectSyncStatus();
  if (authenticated) assertCurrentProjectAuthorization(sync);
  else if (sync.conflict) fail(409, "同步冲突待确认");
  const recipients = room?.memberBotIds ?? [];
  const legacyPrivate = channel === "private" && !authenticated && legacyPrivateApi && legacyInstallation() &&
    !Object.hasOwn(currentLocal().botCredentials ?? {}, bot.id);
  const requestedSpace = room ? room.spaceId : bot.spaceId;
  const spaceVisible = authenticated && requestedSpace && bot.spaceId === requestedSpace &&
    recipients.every((id) => load(directory(id)).spaceId === requestedSpace);
  const threadFocus = authenticated && channel === "private" ? storage.replica && !hostView()
    ? (currentLocal().hubThreadFocuses ?? []).find((row) => row.bot_id === bot.id && row.environment_id === environmentId && row.thread_id === threadId) ?? null
    : storage.repo.threadFocus(projectHost(), environmentId, threadId) : null;
  if (threadFocus && threadFocus.bot_id !== bot.id) fail(409, "会话绑定不一致");
  return {
    bot, accessScope: JSON.stringify([authenticated, room?.spaceId, ignoreTopic ? null : room?.topicId, room?.audienceEpoch, [...recipients].sort()]),
    ...(threadFocus && { threadFocus }),
    publicSnapshot: !authenticated,
    legacyPrivate,
    privateAccess: authenticated && channel === "private",
    space: spaceVisible ? spaceStore.readDoc(requestedSpace, { strict: true }) : null,
    projects: authenticated ? projectStore.visible(bot.id, { recipients, includeArchived: true }) : [],
    legacyLedger: authenticated && channel === "private" ? activeMigrationLedger().filter((row) => row.botId === bot.id) : undefined,
  };
}

function indexedMemoryFiles(query, options) {
  try { return storageSearch.candidateFiles(storage.repo, query ?? "", options); }
  catch { return null; }
}

async function indexedBotMemory(id, query, options) {
  try { return storageSearch.searchBot(storage.repo, id, query, { ...options, dir: directory(id) }); }
  catch {
    const result = await searchBotMemory(directory(id), query, options);
    return { ...result, degradedReason: "SQLite FTS unavailable" };
  }
}

async function legacyPrivateSnapshot(bot, query, remote) {
  const recent = loadRecentDailyNotesForContext(bot[internalDir] ?? bot.dir, { portable: remote });
  const working = formatWorkingStateForContext(readWorkingState(bot[internalDir] ?? bot.dir), { dir: bot[internalDir] ?? bot.dir, portable: remote });
  const instructions = [
    contextV1.stableCore({ bot, space: bot.spaceId ? spaceStore.readDoc(bot.spaceId, { strict: true }) : null }),
    bot.instructions, "## 长期记忆", bot.memory,
    working && "## 当前工作态（STATE.md）\n" + working,
    ...recent.sections.map(({ label, date, tail }) => "### " + label + " (" + date + ")\n" + tail),
    bot.projects.length && "## 关联项目\n" + bot.projects.map((project) =>
      "- " + project.name + (!remote && project.path ? " · " + project.path : "")).join("\n"),
    remote && "当前在远端设备执行，请在目标设备核对工作区和分支。",
  ].filter(Boolean).join("\n\n");
  const recall = await buildTurnRecall(bot[internalDir] ?? bot.dir, typeof query === "string" ? query.slice(0, 2000) : "", {
    ...recent, search: (_dir, q, options) => indexedBotMemory(bot.id, q, options),
  });
  return { instructions, revision: sha256(instructions), recall: recall.text || null, recallHits: recall.hits.length, recallMode: recall.mode };
}

const contextV1 = createContextV1({
  root, authorize: authorizeTurn,
  canObserveDelivery: (who) => !who.remote && (hostView()?.observesDelivery ?? Boolean(deliveryQueue)),
  candidateFiles: (scope, query) => {
    const prefix = scope.role === "bot" ? scope.id : "_projects/" + scope.id;
    const files = indexedMemoryFiles(query, { scope: scope.role === "bot" ? "bot" : "project", scopeIds: [scope.id] });
    return files && new Set([...files].map((key) => key.slice(prefix.length + 1)));
  },
  load: () => hostView() ? hostView().state.contextV1 : currentLocal().contextV1,
  save: (contextV1) => {
    if (hostView()) hostView().state.contextV1 = contextV1;
    else {
      if (!storage.replica && !localEdits.getStore()?.active)
        storage.repo.updateRuntime("context_deliveries", contextLedgerKey, "daemon:context", () => contextV1);
      saveLocal({ ...currentLocal(), contextV1 });
    }
  },
  onScopeChange(who) {
    if (who.channel === "room") invalidateRoomReplies(who);
    else invalidateMemoryIntents(who);
  },
});
const deliveryQueue = observer && storage.mode !== "snapshot-follower" ? receiptModule.createDeliveryQueue({
  observer, load: () => currentLocal().t3DeliveryQueue ?? {},
  save: (t3DeliveryQueue) => saveLocal({ ...currentLocal(), t3DeliveryQueue }),
  acknowledge: storage.client ? (delivery) => storage.client.acknowledge(delivery) :
    (delivery) => storage.transact(() => contextV1.ackObserved(delivery)),
}) : null;
function pollDeliveries() {
  if (!deliveryQueue) return;
  try {
    if (!storage.replica) for (const delivery of contextV1.pendingDeliveries()) deliveryQueue.track(delivery);
    void deliveryQueue.tick().catch(() => console.warn("[kernel] 本机 T3 回执队列暂不可用"));
  } catch { console.warn("[kernel] 无法读取本机 T3 回执队列"); }
}
const roomReplies = new Map();
function invalidateRoomReplies({ environmentId, threadId }) {
  for (const [id, { receiver }] of roomReplies) {
    if (receiver.environmentId === environmentId && receiver.threadId === threadId) roomReplies.delete(id);
  }
}
function canReadRoomReply(roomId, message) {
  try {
    const source = message.sourceThread;
    return Boolean(source && message.contextScope && (message.sourceAuthenticated || legacyInstallation()) &&
      message.contextScope === contextV1.currentScope({ channel: "room", roomId, botId: message.botId,
        ...source, projectId: message.sourceProjectId, remote: message.sourceRemote,
        authenticated: message.sourceAuthenticated }, { history: true, ignoreTopic: true }));
  } catch { return false; }
}
function rememberRoomReply(receiver, scope, messageId, deliveryId) {
  if (receiver.authenticated && !deliveryId) return undefined;
  invalidateRoomReplies(receiver);
  const receipt = randomUUID();
  roomReplies.set(receipt, { receiver, scope, messageId, deliveryId });
  if (roomReplies.size > 512) roomReplies.delete(roomReplies.keys().next().value);
  return receipt;
}
function validateRoomReply(req, roomId, body) {
  const reply = roomReplies.get(body.replyReceipt);
  if (!reply) fail(409, "群聊回复缺少有效交付凭据");
  const { receiver, scope, messageId, deliveryId } = reply;
  if (receiver.roomId !== roomId || receiver.botId !== body.botId || messageId !== body.userMessageId ||
      receiver.environmentId !== body.sourceThread?.environmentId || receiver.threadId !== body.sourceThread?.threadId ||
      typeof body.dedupeKey !== "string" || !body.dedupeKey.startsWith("lane-run:")) fail(403, "群聊回复与准备轮次不匹配");
  if (turnIdentity(req, body.botId) !== receiver.authenticated || (!receiver.authenticated && !legacyInstallation()))
    fail(409, "CONTEXT_ISOLATION_REQUIRED");
  contextV1.validateRoomDelivery(receiver, scope, deliveryId);
  if (reply.dedupeKey && reply.dedupeKey !== body.dedupeKey) fail(409, "群聊回复已发布");
  reply.dedupeKey = body.dedupeKey;
  return { contextScope: contextV1.currentScope(receiver, { history: true, ignoreTopic: true }),
    sourceProjectId: receiver.projectId, sourceRemote: receiver.remote, sourceAuthenticated: receiver.authenticated };
}
const { createRoomOrchestrator } = kernel ? await import("./room-orchestrator.mjs") : {};
function interruptNativeRun({ threadId, runId }) {
  return t3.call("orchestration.dispatchCommand", { type: "run.interrupt", commandId: randomUUID(), threadId, runId, holdQueue: true });
}
function roomAuthorizationProof(receiver) {
  const grants = authorizeTurn(receiver);
  return JSON.stringify([contextV1.currentScope(receiver), grants.projects.map(({ id, collaborators }) => [id, collaborators]).sort()]);
}
function commitRoom(action, writeAutomation) {
  let edit, result;
  return storage.transact(() => {
    edit = { before: local, value: local, active: true };
    return localEdits.run(edit, async () => {
      try { return result = await action(); } finally { edit.active = false; }
    });
  }, { writes: true, automation: true, actor: "daemon:room", runtime: () => localRuntime(edit),
    ...(writeAutomation && { writeAutomation: () => writeAutomation(result) }),
    afterCommit: () => { if (edit.value !== edit.before) persistLocal({ ...local, ...localDelta(edit) }); } });
}
const roomOrchestrator = kernel && createRoomOrchestrator({
  kernel, rooms: roomStore, botFor: (id) => load(directory(id)),
  load: (id) => currentLocal().roomRounds?.[id], allRounds: () => Object.entries(currentLocal().roomRounds ?? {}),
  save: (id, round) => saveLocal({ ...currentLocal(), roomRounds: { ...currentLocal().roomRounds, [id]: round } }),
  read: storage.transact, commit: commitRoom,
  authorizeActor: (roomId, round) => {
    const { device, hubDevice } = round.identity ?? {};
    if (device && (!deviceIdentity.scope(device).includes(round.actor) || (currentLocal().devices[device]?.hubDeviceId ?? null) !== hubDevice))
      fail(403, "群聊发言设备授权已撤回");
    if (hubDevice && !storage.repo.devices().some(({ id, revoked_at, can_write }) => id === hubDevice && revoked_at === null && can_write))
      fail(403, "Hub 群聊设备授权已撤回");
  },
  proof: roomAuthorizationProof,
  async prepare(roomId, botId) {
    const bot = load(directory(botId));
    const audience = roomStore.contextAudience(roomId, botId);
    const environmentId = t3.environmentId();
    const projectId = currentLocal().bots[botId]?.projectId ?? "yotile-bot-project-" + botId;
    const workspace = fs.realpathSync(path.join(publicRoot, botId));
    const project = observer.read((db) => db.prepare("SELECT workspace_root FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL").get(projectId));
    if (project && fs.realpathSync(project.workspace_root) !== workspace) fail(409, "群聊成员的本机 T3 项目绑定待核对");
    const lane = roomStore.updateLane(roomId, botId, { environmentId, projectId, threadId: audience.threadId });
    const receiver = { botId, roomId, channel: "room", authenticated: true, remote: false, ...lane };
    const scope = contextV1.currentScope(receiver);
    const authProof = roomAuthorizationProof(receiver);
    const built = roomStore.buildRoomContext({ roomId, botId, includeNativeAttachments: true, addressedBy: "群聊", triggerReason: "仅在职责相关时回复。需要协作时 @ 群成员。",
      mayReadReply: (message) => canReadRoomReply(roomId, message) });
    const snapshot = await prepareContext({ contextVersion: 1, contextEpoch: randomUUID() }, receiver, built.queryForRecall, built.userPrompt);
    const messageId = randomUUID();
    const text = built.userPrompt.slice(-78_000);
    const nativeContext = [built.roomContext, snapshot.instructions, snapshot.recall].filter(Boolean).join("\n\n");
    const contextText = nativeContext.slice(0, 70_000);
    const records = [];
    for (let offset = 0; offset < contextText.length; offset += 8000) records.push({ version: 1, kind: "yotile-room-context",
      contextId: randomUUID(), label: "群聊上下文", payload: contextText.slice(offset, offset + 8000) });
    const references = records.map(({ contextId }) => "[群聊上下文](t3-context://v1/yotile-room-context/" + contextId + ")").join(" ");
    const attachments = built.nativeAttachments.filter(({ mimeType }) => /^image\/(?:gif|jpeg|png|webp)$/.test(mimeType)).map((attachment) => {
      const media = roomStore.readMedia(roomId, attachment.mediaFile);
      return { type: "image", name: attachment.name, mimeType: media.mimeType, sizeBytes: media.bytes.length,
        dataUrl: "data:" + media.mimeType + ";base64," + media.bytes.toString("base64") };
    });
    return { metadata: { receiver, scope, authProof, historyScope: contextV1.currentScope(receiver, { history: true, ignoreTopic: true }),
      latestSeq: built.latestSeq, messageId, deliveryId: snapshot.context.deliveryId },
    target: { workspace, title: bot.name, attachments },
    payload: { commandId: randomUUID(), threadId: lane.threadId, reuseExistingThread: true, projectId, title: "[群聊] " + built.room.name,
      modelSelection: bot.defaultModel ?? { instanceId: "codex", model: "gpt-5.4" }, runtimeMode: "approval-required", interactionMode: "default",
      workspaceStrategy: { type: "root" }, initialMessage: { messageId, text: [text, references].filter(Boolean).join("\n\n"),
        ...(records.length && { context: { version: 1, records } }), attachments: [] } } };
  },
  transport: {
    async dispatch({ payload, target }, beforeSend, verify) {
      const lookup = () => observer.read((db) => db.prepare("SELECT workspace_root FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL").get(payload.projectId));
      if (!lookup()) await t3.call("projects.mutate", { type: "project.create", commandId: randomUUID(), title: target.title,
        workspaceRoot: target.workspace, projectId: payload.projectId, createWorkspaceRootIfMissing: false, defaultModelSelection: null }, verify);
      if (!lookup() || fs.realpathSync(lookup().workspace_root) !== target.workspace) fail(409, "群聊成员的本机 T3 项目绑定待核对");
      const existing = observer.read((db) => db.prepare("SELECT project_id, archived_at, deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(payload.threadId));
      if (existing && (existing.project_id !== payload.projectId || existing.archived_at || existing.deleted_at)) fail(409, "群聊 lane 已失效");
      const attachments = target.attachments.length ? (await t3.call("assets.persistChatAttachments", {
        threadId: payload.threadId, messageId: payload.initialMessage.messageId, attachments: target.attachments,
      }, verify)).attachments : [];
      const response = await t3.call("orchestration.launchThread", { ...payload, reuseExistingThread: Boolean(existing),
        initialMessage: { ...payload.initialMessage, attachments } }, beforeSend);
      if (response.threadId !== payload.threadId) fail(502, "T3 群聊回执与 lane 不匹配");
      const runId = response.projection?.runs?.find(({ userMessageId }) => userMessageId === payload.initialMessage.messageId)?.id;
      return runId ? { runId, threadId: payload.threadId, projectId: payload.projectId } : null;
    },
    stop: interruptNativeRun,
  },
  confirm: ({ deliveryId, receiver, scope }) => {
    contextV1.ack(deliveryId, receiver.botId);
    contextV1.validateRoomDelivery(receiver, scope, deliveryId);
  },
});
function freezeScope(req) {
  return (job) => {
    const ids = req[deviceRequest] ? deviceIdentity.scope(req[deviceRequest]) : [actorFor(req)];
    if (job.kind === "room") return ids.some((id) => { try { return roomStore.hasMember(job.ownerId, id); } catch { return false; } });
    if (job.kind === "disk") return deviceIdentity.canManageHost(req[deviceRequest]);
    if (job.kind === "project_sleep") return ids.some((id) => { try { return projectStore.allowed(job.ownerId, id).permission === "owner"; } catch { return false; } });
    return ids.includes(job.ownerId);
  };
}
function upgradedAuditSkill(id, previous) {
  if (!previous || previous === renderMemoryAuditSkill({ botId: id, port }) ||
      (previous.includes("PM-508 安全写回与汇报") && previous.includes("先确认同步状态，若同步正在进行或有冲突则停止写回")))
    return renderMemoryAuditSkill({ botId: id, port, sqlite: true });
  return previous;
}

storage.setProjection((id) => contextV1.stableCore({ bot: load(directory(id)) }), () => {
  const result = [];
  for (const { name: id } of listDirs()) {
    const dir = directory(id);
    for (const relative of [".agents/skills/memory-search/SKILL.md"]) {
      const filename = path.join(dir, relative);
      if (fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile())
        result.push({ key: id + "/" + relative, kind: "text", content: fs.readFileSync(filename) });
    }
    const audit = id + "/.agents/skills/memory-audit/SKILL.md";
    const custom = storage.repo.getDocument(audit);
    const previous = custom ? Buffer.from(custom.content).toString() : "";
    const content = upgradedAuditSkill(id, previous);
    if (content !== previous) result.push({ key: audit, kind: "text", content });
  }
  return result;
});

function turnIdentity(req, botId, options) {
  if (req.headers.authorization === undefined) return false;
  if (actorFor(req, botId, undefined, options) !== botId) fail(403, "凭据与 Bot 身份不匹配");
  return true;
}

const memoryIntents = new Map();
function invalidateMemoryIntents({ channel, botId, environmentId, threadId }) {
  if (channel !== "private") return;
  const hostId = projectHost();
  for (const [key, intent] of memoryIntents) {
    if (intent.hostId === hostId && intent.botId === botId && intent.environmentId === environmentId && intent.threadId === threadId)
      memoryIntents.set(key, { deviceId: intent.deviceId, invalidated: true });
  }
}
function rememberFromChat(req, id, body) {
  if (!req[deviceRequest]) fail(401, "聊天记忆须由已配对的本机客户端发起");
  if (!turnIdentity(req, id)) fail(401, "请先配对本机客户端或连接 Bot 凭据");
  const { environmentId, threadId, projectId, remote } = body;
  const who = { botId: id, environmentId: required(environmentId, 256, "environmentId"),
    threadId: required(threadId, 256, "threadId"), projectId: projectId ?? null,
    remote: remote === true, authenticated: true, channel: "private" };
  if (!projectWrites) fail(403, "未开启受控记忆写入");
  const access = contextV1.checkScope(who);
  const { scope } = access;
  const requestId = required(body.requestId, 128, "requestId");
  const hostId = projectHost();
  const { focusVersion } = access;
  const key = JSON.stringify([hostId, req[deviceRequest] ?? null, id, environmentId, threadId, requestId]);
  const fact = required(body.fact, 8000, "fact").replace(/\s+/g, " ").trim();
  let intent = memoryIntents.get(key);
  if (intent?.invalidated) fail(409, "本轮记忆内容或授权已变化，请重新发起");
  if (intent && intent.scope !== scope) {
    invalidateMemoryIntents(who);
    fail(409, "本轮记忆内容或授权已变化，请重新发起");
  }
  if (intent && intent.focusVersion !== focusVersion) fail(409, "会话焦点已变化，请重新发起记忆确认");
  if (intent && intent.fact !== fact) fail(409, "本轮记忆内容或授权已变化，请重新发起");
  // Only description metadata is returned. Membership and document versions stay authoritative here.
  const botName = (botId) => load(directory(botId)).name;
  const botOption = { id: "bot", name: access.bot.name, path: "MEMORY.md", readers: [{ id, name: access.bot.name }] };
  const projectOptions = access.projects.filter((project) => project.status === "active" && project.permission === "owner");
  if (/(?:所有\s*Bot|全体\s*Bot|工作域|全局|全员|跨域|公开|\ball bots\b|\bworkspace-wide\b|\bglobal\b)/i.test(fact))
    fail(403, "此入口只写入明确的 Bot 或项目。请先明确广域记忆的接收范围");
  const explicit = /^(?:本\s*Bot|此\s*Bot|我个人|Bot)\s*[:：]\s*(.+)$/i.exec(fact);
  const named = /^项目\s*(.+?)\s*[:：]\s*(.+)$/.exec(fact);
  const projectOnly = Boolean(named) || (!explicit && /(?:项目|\bproject\b)/i.test(fact));
  const matching = named ? access.projects.filter((project) => [project.name, project.slug, ...project.aliases].includes(named[1].trim())) : null;
  const eligible = projectOptions.filter((project) => !matching || matching.includes(project));
  if (projectOnly && !eligible.length) fail(403, "项目不在当前可写范围");
  const options = [...(projectOnly ? [] : [botOption]), ...eligible.map((project) => ({
    id: project.id, name: project.name, slug: project.slug, path: "_projects/" + project.id + "/MEMORY.md",
    readers: [{ id: project.ownerBotId, name: botName(project.ownerBotId), permission: "owner", spaceId: project.ownerSpaceId ?? project.spaceId },
      ...project.collaborators.map((member) => ({ id: member.botId, name: botName(member.botId), permission: member.permission,
        spaceId: Object.hasOwn(member, "spaceId") ? member.spaceId : project.spaceId }))],
  }))];
  const doc = (target, change) => projectStore.request(id, change ? "PUT" : "GET",
    new URL("/bots/projects/" + target + "/documents/memory?botId=" + id, "http://localhost"), change);
  const memFile = path.join((access.bot[internalDir] ?? access.bot.dir), "MEMORY.md");
  const version = (target) => target === "bot" ? sha256(read((access.bot[internalDir] ?? access.bot.dir), "MEMORY.md")) : doc(target).revision;
  if (intent?.receipt) return intent.receipt;
  let target;
  const content = explicit?.[1] ?? named?.[2] ?? fact;
  const requestConfirmation = (conflict = false) => {
    access.recordBoundary();
    if (!intent.confirmation || conflict) intent.confirmation = randomUUID();
    return { status: "confirm", options, text: content, confirmation: intent.confirmation, ...(conflict ? { conflict: true } : {}) };
  };
  if (body.scope !== undefined) {
    if (!intent) fail(409, "记忆确认已过期，请重新发起");
    if (body.confirmed !== true || !intent.versions.has(body.scope)) fail(409, "请先核对记忆归属再确认");
    if (body.confirmation !== intent.confirmation || !intent.confirmation) return requestConfirmation();
    target = body.scope;
  } else if (!intent) {
    if (explicit || (!projectOnly && !access.projects.length && !/(?:共享|团队|群聊)/.test(fact))) target = "bot";
    else if (matching?.length === 1 && eligible.length === 1 && !eligible[0].collaborators.length && !Object.hasOwn(eligible[0], "ownerSpaceId")) target = eligible[0].id;
    intent = { hostId, deviceId: req[deviceRequest], botId: id, environmentId, threadId, scope, focusVersion, fact, options,
      versions: new Map(options.map((entry) => [entry.id, version(entry.id)])) };
    memoryIntents.set(key, intent);
    if (memoryIntents.size > 256) memoryIntents.delete(memoryIntents.keys().next().value);
  }
  if (JSON.stringify(intent.options) !== JSON.stringify(options)) {
    intent.options = options;
    intent.versions = new Map(options.map((entry) => [entry.id, version(entry.id)]));
    return requestConfirmation(true);
  }
  if (!target) return requestConfirmation();
  if (!options.some((option) => option.id === target)) fail(403, "记忆目标已退出可写范围");
  const snapshot = target === "bot" ? { content: read((access.bot[internalDir] ?? access.bot.dir), "MEMORY.md"), revision: version(target) } : doc(target);
  const md = validMemory(snapshot.content);
  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  const section = parseMemory(md).headings;
  const index = section.findIndex((h) => h.title === "## Pinned");
  const start = section[index].end;
  const exists = md.slice(start, section[index + 1]?.start).split(/\r?\n/).includes("- " + content);
  if (!exists) {
    if (intent.versions.get(target) !== snapshot.revision) {
      intent.versions.set(target, snapshot.revision);
      return requestConfirmation(true);
    }
    const next = validMemory(md.slice(0, start) + eol + "- " + content + eol + md.slice(start));
    if (target === "bot") atomic(memFile, next);
    else doc(target, { botId: id, revision: snapshot.revision, content: next, confirmed: true, confirmPinned: true });
  }
  const name = options.find((entry) => entry.id === target)?.name;
  return intent.receipt = { status: "saved", scope: target === "bot" ? "bot" : "project", id: target === "bot" ? id : target,
    name, path: target === "bot" ? "MEMORY.md" : snapshot.path, added: !exists };
}

function prepareContext(data, receiver, query, providedText, crossHost = false, previousContext, observeDelivery = true) {
  if (data.contextVersion != null && data.contextVersion !== 1) fail(400, "不支持的 contextVersion");
  const signals = data.signals ?? {};
  if (typeof signals !== "object" || Array.isArray(signals)) fail(400, "无效 signals");
  const ids = [signals.primaryProjectId, signals.referencedProjectId, signals.taskId];
  const related = signals.relatedProjectIds ?? [];
  if (!Array.isArray(related) || related.length > 32 ||
      [...ids, ...related].some((id) => id != null && (typeof id !== "string" || !uuid.test(id))))
    fail(400, "无效项目或任务 UUID");
  return contextV1.prepare({ ...receiver, contextVersion: receiver.authenticated ? data.contextVersion : undefined,
    contextEpoch: data.contextEpoch,
    ...(receiver.channel === "private" && { messageId: data.messageId }), query: typeof query === "string" ? query.slice(0, 2000) : "",
    ...((crossHost || !observeDelivery) && { observeDelivery: false }),
    runtime: receiver.remote || crossHost ? "当前在远端设备执行。通过目标设备核对工作区和分支，再执行任务。" : "",
    signals: { primaryProjectId: signals.primaryProjectId, referencedProjectId: signals.referencedProjectId,
      taskId: signals.taskId, relatedProjectIds: related, continuation: signals.continuation === true,
      newTopic: signals.newTopic === true, history: signals.history === true, providedText },
  }, { previousContext });
}

function authorizeRuleWrite(req) {
  if (!projectWrites) fail(403, "守护进程尚未启用写入");
  const restricted = ruleEditors.size > 0;
  const botId = req[deviceRequest]
    ? deviceIdentity.scope(req[deviceRequest]).find((id) => !restricted || ruleEditors.has(id))
    : authenticateProject(req.headers.authorization);
  if (!botId) fail(403, "需要已配置的全局规则编辑权限");
  directory(botId);
  if (restricted && !ruleEditors.has(botId)) fail(403, "需要已配置的全局规则编辑权限");
  assertCurrentProjectAuthorization(projectSyncStatus());
}
function spaceCounts() {
  const counts = new Map();
  const add = (id, field) => {
    if (!id) return;
    if (!counts.has(id)) counts.set(id, { botCount: 0, roomCount: 0 });
    counts.get(id)[field]++;
  };
  for (const { config } of botProfiles()) add(config?.spaceId, "botCount");
  for (const { config } of roomStore.roomProfiles()) add(config?.spaceId, "roomCount");
  return counts;
}
const withSpaceCounts = (doc, counts) => ({
  ...doc, ...(doc.path ? { path: visiblePath(doc.path) } : {}), ...(counts?.get(doc.id) ?? { botCount: 0, roomCount: 0 }),
});

function deleteSpace(id, body) {
  if (body && spaceStore.readDoc(id, { strict: true }).revision !== body.revision)
    fail(409, "领域已更新，请重新打开后再删除");
  if (!spaceStore.readConfig(id)) fail(404, "未知领域");
  projectStore.assertUnreferenced({ spaceId: id });
  const bots = [...botProfiles({ strict: true })].filter(({ config }) => config.spaceId === id);
  const rooms = [...roomStore.roomProfiles({ strict: true })].filter(
    ({ config }) => config.spaceId === id,
  );
  const contextWrites = [];
  const profileWrites = [];
  for (const { dir, config, raw } of bots) {
    try {
      const next = { ...config, spaceId: null };
      const agents = path.join(dir, "AGENTS.md");
      const previousAgents = fs.lstatSync(agents, { throwIfNoEntry: false })
        ? read(dir, "AGENTS.md") : null;
      read(dir, "INSTRUCTIONS.md");
      const content = contextV1.stableCore({ bot: next });
      profileWrites.push({ file: path.join(dir, "bot.json"), before: raw, after: jsonText(next) });
      if (previousAgents !== content)
        contextWrites.push({ file: agents, before: previousAgents, after: content });
    } catch (error) {
      fail(409, "无法为 Bot " + config.id + " 重写上下文：" + error.message);
    }
  }
  for (const { dir, config, raw } of rooms) {
    profileWrites.push({
      file: path.join(dir, "room.json"),
      before: raw,
      after: jsonText({ ...config, spaceId: null }),
    });
  }

  const applied = [];
  try {
    for (const change of [...contextWrites, ...profileWrites]) {
      atomic(change.file, change.after);
      applied.push(change);
    }
    spaceStore.remove(id);
  } catch (error) {
    const failures = [];
    const detachedBots = new Set();
    for (const { file, before } of applied.reverse()) {
      const dir = path.dirname(file);
      // A failed profile rollback leaves the Bot detached. Keep its cleared context.
      if (detachedBots.has(dir)) continue;
      try {
        if (before === null) fs.rmSync(file, { force: true });
        else atomic(file, before);
      } catch (rollbackError) {
        if (path.basename(file) === "bot.json") detachedBots.add(dir);
        failures.push(path.relative(root, file) + "：" + rollbackError.message);
      }
    }
    if (failures.length) fail(500, error.message + "。以下文件回滚失败：" + failures.join("；"));
    throw error;
  }
}

const diskCheck = startDiskCheckScheduler(maintenanceConfigPath(), { protectedRoots: [publicRoot, root, storage.filename], keepDisabled: true,
  passive: Boolean(storage.replica), control: kernel && ((trigger, start, authorize, work) => kernel.runLocal(
    { kind: "disk", ownerId: localBindingKey, id: "disk-check" }, { slot: trigger === "scheduled" ? start.getTime() : null, authorize, work })),
});
const cleanupOwner = process.env.YOTILE_BOTS_CLEANUP_OWNER_DEVICE_ID;
const isCleanupOwner = (id) => Boolean(id && (!cleanupOwner || id === cleanupOwner) && deviceIdentity.canManageHost(id) &&
  !currentLocal().devices?.[id]?.hubDeviceId);
function cleanupActor(req) {
  const origin = req.headers.origin;
  if (!req[relayed] && (!origin || /^t3code(?:-[a-z0-9-]+)?:\/\/app$/i.test(origin)) && isCleanupOwner(req[deviceRequest]))
    return req[deviceRequest];
  return null;
}
async function initializeCleanup() {
  if (storage.mode === "snapshot-follower" || (cleanupOwner && !/^[a-f0-9-]{36}$/.test(cleanupOwner))) return null;
  const home = fs.realpathSync(os.homedir());
  const host = localCleanupHost(home);
  if (!host) return null;
  const evidenceUrl = new URL("./maintenance/cleanup-evidence.mjs", import.meta.url);
  const evidence = fs.existsSync(evidenceUrl) ? await import(evidenceUrl.href) : {};
  const worker = evidence.collectCleanupEvidence && (await import("./maintenance/cleanup-worker.mjs")).cleanupWorker({ home, host });
  return startCleanupService({ home, host,
    worktreesRoot: path.join(path.dirname(path.dirname(t3DatabasePath(home))), "worktrees"),
    inspect: worker?.inspect, collect: worker?.collect, closeEvidence: worker?.close,
    authorizeOwner: isCleanupOwner, authorizeAutomation: () => !cleanupOwner || isCleanupOwner(cleanupOwner),
    protectedRoots: [publicRoot, root, storage.filename],
  });
}
const cleanup = await initializeCleanup().catch((error) => {
  console.warn("[cleanup] 本机清理初始化失败", error.message);
  return null;
});
const unavailableCleanup = startCleanupService({});
const emptyDiskCheckStatus = { enabled: false, running: false, nextRunAt: null, lastRun: null,
  canCleanLogs: true, activeRunId: null, reportVersion: null, reportScan: null, stateError: null };

async function confirmedSettings(req, maxBytes = 65_536) {
  const { confirmed, ...patch } = await payload(req, maxBytes);
  if (confirmed !== true || !Object.keys(patch).length) fail(400, "保存设置需要明确确认 confirmed: true");
  return patch;
}

async function engineStatus(req) {
  const scope = () => deviceIdentity.scope(req[deviceRequest]);
  const botIds = new Set(scope());
  const pipelines = pipelineService ? await pipelineService.overview(botIds) : [];
  const current = new Set(scope());
  const projectReads = new Map();
  const botNameFor = (id) => {
    if (!id) return null;
    try {
      const { name } = JSON.parse(read(directory(id), "bot.json"));
      if (typeof name === "string" && name.trim()) return name;
    } catch { /* The Bot profile can be temporarily unavailable during a sync. */ }
    return id.slice(0, 8);
  };
  function projectNameFor(projectId) {
    if (!v1Sleep || !projectWrites || memoryPaused() || syncEngine.status().conflict) return null;
    for (const botId of current) {
      try {
        const project = projectStore.allowed(projectId, botId);
        if (project.permission === "owner" && project.status === "active") return project.name;
      } catch { /* This Bot cannot inspect this project. */ }
    }
    return null;
  }
  const sleep = sleepScheduler.overview(({ botId, projectId }) => {
    if (!projectId) return current.has(botId);
    if (!projectReads.has(projectId)) projectReads.set(projectId, projectNameFor(projectId));
    return projectReads.get(projectId) !== null;
  }, ({ botId, projectId }) => ({ botName: current.has(botId) ? botNameFor(botId) : null,
    projectName: projectReads.get(projectId) ?? null }));
  return {
    deviceId: typeof currentLocal().deviceId === "string" ? currentLocal().deviceId : null,
    canManageHost: deviceIdentity.canManageHost(req[deviceRequest]),
    ...(kernel && { freezes: kernel.freezes(freezeScope(req)) }),
    pipelinesEnabled: pipelineService?.enabled ?? false,
    pipelinesGlobal: pipelineService?.globalStatus() ?? null,
    pipelines: pipelines.filter(({ botId }) => current.has(botId)).map((pipeline) => ({ ...pipeline, botName: botNameFor(pipeline.botId) })),
    ...await syncEngine.withStableWorktree(() => routines.overview(new Set(scope()), botNameFor))
      .catch((error) => ({ routines: [], routinesError: error.message })),
    diskCheck: diskCheck?.overview() ?? null,
    memorySleep: sleep,
  };
}

function validateLocalHeaders(req, res) {
  if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(req.headers.host ?? ""))
    fail(403, "Host 无效");
  const origin = req.headers.origin;
  const fetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
  const fetchMode = String(req.headers["sec-fetch-mode"] ?? "").toLowerCase();
  res.setHeader("Vary", "Origin");
  if (origin) {
    if (
      !/^t3code(?:-[a-z0-9-]+)?:\/\/app$/i.test(origin) &&
      !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)
    )
      fail(403, "Origin 无效");
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    // Production T3 Code Desktop strips BOTH Origin and Sec-Fetch-* headers (RemoteRequestHeaders.ts).
    // A browser request without Origin that carries Sec-Fetch-Site: cross-site comes from a third-party site.
    if (fetchSite === "cross-site") fail(403, "禁止跨站访问本地守护进程");
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  if (
    fetchMode === "no-cors" &&
    !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "")
  ) {
    fail(403, "禁止 no-cors 写操作");
  }
}

async function handleRequest(req, res) {
  const json = (status, value) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  };
  try {
    validateLocalHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Private-Network": "true",
      });
      return res.end();
    }
    if (req.method === "GET" && req.url.split("?", 1)[0] === "/bots/device/challenge")
      return json(200, { nonce: deviceIdentity.nonce(undefined, req[relayed] ?? null) });
    if (req.url === "/bots/device/pair" && req.method === "POST") {
      const body = await payload(req, 4096);
      return json(201, await syncEngine.withStableWorktree(() => deviceIdentity.pair(body)));
    }
    if (req.url === "/bots/device/auto-pair" && req.method === "POST") {
      if (requirePairingCode) fail(403, "当前守护进程要求使用本机一次性配对码");
      const body = await payload(req, 4096);
      return json(201, await syncEngine.withStableWorktree(() => deviceIdentity.autoPair(body)));
    }
    if (req.headers.authorization?.startsWith("YotileDevice ")) {
      req[requestBody] = await rawPayload(req, req.url?.endsWith("/media") ? 16_000_000 : 2_000_000);
      req[deviceRequest] = deviceIdentity.authenticate(req.headers.authorization, req.method, req.url, req[requestBody], req[relayed] ?? null);
      if ((currentLocal().devices[req[deviceRequest]]?.hubDeviceId ?? null) !== (req[relayed] ?? null)) fail(403, "Device is not paired to this Hub connection");
    }
    if (req.url === "/bots/device/session") {
      if (!req[deviceRequest]) fail(401, "请先配对本机客户端");
      if (req.method === "GET") return json(200, { botIds: deviceIdentity.scope(req[deviceRequest], { interactive: true }) });
      if (req.method === "DELETE") {
        deviceIdentity.revoke(req[deviceRequest]);
        for (const [key, intent] of memoryIntents) if (intent.deviceId === req[deviceRequest]) memoryIntents.delete(key);
        return json(200, { revoked: true });
      }
      fail(405, "不支持该操作");
    }
    if (req.url === "/bots/engines/status") {
      if (!req[deviceRequest]) fail(401, "请先配对本机客户端");
      if (req.method !== "GET") fail(405, "不支持该操作");
      return json(200, await engineStatus(req));
    }
    if (req.url === "/bots/engines/memory-sleep") {
      assertHostManager(req);
      if (req.method !== "PATCH") fail(405, "不支持该操作");
      const patch = await confirmedSettings(req, 256);
      if (Object.keys(patch).some((key) => key !== "dailyTime")) fail(400, "此设置仅接受每日整理时间");
      assertHostManager(req);
      const { dailyTime } = sleepScheduler.configure(patch);
      return json(200, { dailyTime });
    }
    if (req.url === "/bots/engines/pipelines/global") {
      assertHostManager(req);
      if (req.method !== "PATCH") fail(405, "不支持该操作");
      const patch = await confirmedSettings(req, 4096);
      assertHostManager(req);
      if (!pipelineService) fail(404, "流水线未配置");
      return json(200, pipelineService.updateGlobalSettings(patch));
    }
    const routineRoute = /^\/bots\/([a-f0-9-]{36})\/routines(?:\/([a-f0-9-]{36})(\/run)?)?$/.exec(req.url ?? "");
    if (routineRoute) {
      const [, botId, id, run] = routineRoute;
      const guard = () => {
        if (actorFor(req, botId) !== botId) fail(403, "凭据与 Bot 身份不匹配");
        directory(botId);
      };
      guard();
      const method = req.method;
      if (!id && method === "GET") return json(200, await syncEngine.withStableWorktree(() => routines.list(botId, guard)));
      if (id && !run && method === "DELETE") {
        await syncEngine.withStableWorktree(() => routines.change(botId, id, null, guard));
        res.writeHead(204);
        return res.end();
      }
      if ((!id && method === "POST") || (id && !run && method === "PATCH")) {
        const body = await payload(req, 200_000);
        return json(id ? 200 : 201, await syncEngine.withStableWorktree(() => routines.change(botId, id, body, guard)));
      }
      if (run && method === "POST") {
        const body = req[requestBody]?.length || Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"]
          ? await payload(req, 4096) : {};
        if (Object.keys(body).some((key) => key !== "skipPrecheck") ||
            (body.skipPrecheck !== undefined && typeof body.skipPrecheck !== "boolean")) fail(400, "任务运行参数无效");
        return json(202, await syncEngine.withStableWorktree(() => routines.run(botId, id, { skipPrecheck: body.skipPrecheck, guard, authorization: req[deviceRequest] ? { device: req[deviceRequest] } : null })));
      }
      fail(405, "不支持该操作");
    }
    const pipelineRoute = /^\/bots\/([a-f0-9-]{36})\/pipelines\/([a-zA-Z0-9_-]{1,64})(?:\/(status|run))?$/.exec(req.url ?? "");
    if (pipelineRoute) {
      const [, botId, pipelineId, operation] = pipelineRoute;
      if (!req[deviceRequest]) fail(401, "流水线需要已配对设备签名");
      const guard = () => {
        storage.assertFreshAuthorization();
        actorFor(req, botId);
        directory(botId);
      };
      guard();
      if (!operation && req.method === "PATCH") {
        const patch = await confirmedSettings(req);
        guard();
        if (!pipelineService) fail(404, "流水线未配置");
        return json(200, await pipelineService.updateSettings(botId, pipelineId, patch, { assertBot: guard }));
      }
      if (!pipelineService?.enabled) fail(404, "流水线未启用");
      if (operation === "status" && req.method === "GET") {
        const status = await pipelineService.status(botId, pipelineId);
        guard();
        return json(200, status);
      }
      if (operation === "run" && req.method === "POST") {
        const body = req[requestBody].length ? await payload(req, 4096) : {};
        if (Object.keys(body).some((key) => !["dryRun", "lookbackHours"].includes(key))) fail(400, "流水线运行参数无效");
        guard();
        const result = await pipelineService.runOnce(botId, pipelineId, body, guard);
        guard();
        return json(200, result);
      }
      fail(405, "不支持该操作");
    }
    const cleanupMatch = cleanupRoute.exec(req.url);
    if (cleanupMatch) {
      if (req[relayed]) fail(403, "仅本机桌面客户端可访问清理服务");
      if (!req[deviceRequest]) fail(401, "请先配对本机客户端");
      const operation = cleanupMatch[1];
      const actor = cleanupActor(req);
      if (!operation && req.method === "GET") return json(200, (cleanup ?? unavailableCleanup).status(Boolean(actor)));
      if (!operation || req.method !== "POST") fail(405, "不支持该操作");
      if (!actor) fail(403, "此操作需要本机 Owner");
      if (!cleanup) fail(503, "本机资产生命周期证据未就绪");
      return json(200, await cleanup.action(operation, await payload(req, 8192), actor));
    }
    if (req.url === "/bots/maintenance/disk-check" || req.url === "/bots/maintenance/disk-check/report") {
      if (req.url.endsWith("/report") && req.method === "GET") {
        if (!req[deviceRequest]) fail(401, "请先配对本机客户端");
        return json(200, diskCheck?.report() ?? emptyDiskCheckReport);
      }
      if (!req.url.endsWith("/report") && req.method === "PATCH") {
        assertHostManager(req);
        const patch = await confirmedSettings(req);
        assertHostManager(req);
        if (!diskCheck) fail(404, "本机尚未配置可用的磁盘巡检");
        return json(200, diskCheck.updateSettings(patch));
      }
      fail(405, "不支持该操作");
    }
    if (req.url === "/bots/maintenance/disk-check/status" || req.url === "/bots/maintenance/disk-check/run") {
      if (req.url.endsWith("/status")) {
        if (!req[deviceRequest]) fail(401, "请先配对本机客户端");
        if (req.method !== "GET") fail(405, "不支持该操作");
        return json(200, diskCheck?.overview() ?? emptyDiskCheckStatus);
      }
      assertHostManager(req);
      if (req.method !== "POST") fail(405, "不支持该操作");
      const body = req[requestBody].length ? await payload(req, 256) : {};
      if (Object.entries(body).some(([key, value]) =>
        key === "mode" ? !["dry-run", "report", "clean-logs"].includes(value) :
          !["dryRun", "confirmed"].includes(key) || typeof value !== "boolean") ||
          (body.mode !== undefined && body.dryRun !== undefined && body.dryRun !== (body.mode === "dry-run")))
        fail(400, "磁盘巡检运行参数无效");
      if (!diskCheck || (!diskCheck.status().enabled && body.mode !== "report")) fail(409, "磁盘巡检未启用");
      const mode = body.mode ?? (body.dryRun === false ? diskCheck.configuredMode() : "dry-run");
      if ((mode === "clean-logs" || (body.mode === undefined && body.dryRun === false)) && body.confirmed !== true)
        fail(403, "正式巡检需要请求确认");
      assertHostManager(req);
      const started = diskCheck.trigger(mode, () => assertHostManager(req));
      if (!started) fail(409, "磁盘巡检正在运行");
      return json(202, { accepted: true, ...started });
    }
    if (req.url === "/bots/sync") {
      if (req.method === "GET") return json(200, syncEngine.status());
      if (req.method === "POST") return await storageManagement(req, new URL("http://localhost/bots/storage/snapshot"), json);
      fail(405, "SQLite 存储设置由本机服务配置管理");
    }
    if (new URL(req.url, "http://localhost").pathname === "/bots/storage/snapshot")
      return await storageManagement(req, new URL(req.url, "http://localhost"), json);
    await syncEngine.withStableWorktree(handleBotRequest);
  } catch (error) {
    json(error.status ?? 500, { error: !error.status ? "Bot storage operation failed" : error.message,
      ...(error.status && error.code ? { code: error.code } : {}) });
  }
  async function handleBotRequest() {
    if (req.url === "/bots/shared") {
      if (req.method === "GET") return json(200, sharedDoc());
      if (req.method === "PUT") {
        const body = await payload(req);
        if (memoryPaused() || syncEngine.status().conflict) fail(409, "共享规则写入已暂停");
        if (currentLocal().devicePairingEnabled || authenticateProject.configured || req.headers.authorization !== undefined) {
          authorizeRuleWrite(req);
          contextV1.rules.write("shared", { ...body, expectedRevision: body.revision });
          return json(200, sharedDoc());
        }
        const current = sharedDoc();
        if (body.revision !== undefined && body.revision !== current.revision)
          fail(409, "全局共享记忆已更新，请重新打开后再保存");
        const content = string(body.content ?? "", 256_000, "content");
        if (content !== current.content || !fs.existsSync(sharedFile)) {
          atomic(sharedFile, content);
        }
        return json(200, sharedDoc());
      }
      fail(405, "不支持该操作");
    }
    if (req.url === "/bots/match-projects" && req.method === "POST")
      return json(200, matchProjects(await payload(req)));
    if (req.url === "/bots" && req.method === "GET")
      return json(200, {
        root: publicRoot,
        storageMode: storage.mode,
        spaces: spaceStore.list(),
        bots: listDirs().map((e) => {
          const { instructions, memory, ...summary } = load(directory(e.name));
          if (storage.replica || !legacyPrivateApi || activeMigrationLedger().some((entry) => entry.botId === e.name)) {
            delete summary.latestLearned;
            delete summary.latestSleepNotice;
            delete summary.memoryHash;
          }
          return summary;
        }),
      });
    if (req.url === "/bots" && req.method === "POST") {
      if (memoryPaused()) fail(409, "迁移期间已暂停旧记忆写入");
      return json(201, create(await payload(req), req[deviceRequest]));
    }
    const url = new URL(req.url, "http://localhost");
    const delivery = runtimeModule.deliveryRoute.exec(url.pathname);
    if (delivery) return await deliveryRequest(req, url, json, delivery);
    const botResource = /^\/bots\/([a-f0-9-]{36})(?:\/(file|files|memory)(?:\/|$)|$)/.exec(url.pathname);
    const restricted = storage.replica || currentLocal().devicePairingEnabled || !legacyPrivateApi || req.headers.authorization !== undefined ||
      (botResource && Object.hasOwn(currentLocal().botCredentials ?? {}, botResource[1])) ||
      (botResource && activeMigrationLedger().some((entry) => entry.botId === botResource[1]));
    const writesHostSleep = req.method === "PUT" && /^\/bots\/[a-f0-9-]{36}\/memory\/sleep\/config$/.test(url.pathname);
    if (writesHostSleep) assertHostManager(req);
    if (!writesHostSleep && botResource && restricted && (botResource[2] || req.method !== "GET")) {
      const interactive = req.method === "GET" || (req.method === "PATCH" && !botResource[2]);
      if (actorFor(req, botResource[1], undefined, { interactive }) !== botResource[1]) fail(403, "凭据与 Bot 身份不匹配");
      if ((req.method === "DELETE" || (botResource[2] && req.method !== "GET")) && !projectWrites)
        fail(403, "未开启受控写入");
    }
    if (!writesHostSleep && memoryPaused() && ["PUT", "PATCH", "DELETE", "POST"].includes(req.method) &&
        /^\/bots\/[a-f0-9-]{36}(?:\/memory(?:\/|$)|\/file$|$)/.test(url.pathname))
      fail(409, "迁移期间已暂停旧记忆写入");
    if ((url.pathname.startsWith("/bots/storage/") || url.pathname.startsWith("/bots/revisions")) &&
        await storageManagement(req, url, json) !== false) return;
    const focusRoute = runtimeModule.threadFocusRoute.exec(url.pathname);
    if (focusRoute) return await threadFocusRequest(req, url, json, focusRoute[1]);
    const hasBody =
      Boolean(req.headers["transfer-encoding"]) || Number(req.headers["content-length"]) > 0;
    const freezeRoute = /^\/bots\/kernel\/freezes(?:\/([a-f0-9-]{36})\/resolve)?$/.exec(url.pathname);
    if (freezeRoute) {
      if (!kernel) fail(404, "统一执行内核未启用");
      if (!req[deviceRequest]) actorFor(req);
      const visible = freezeScope(req);
      if (!freezeRoute[1] && req.method === "GET") return json(200, { freezes: kernel.freezes(visible) });
      if (!freezeRoute[1] || req.method !== "POST") fail(405, "不支持该操作");
      const body = await payload(req, 1024);
      const resolved = kernel.resolve(freezeRoute[1], body, visible, req[deviceRequest] ? "device:" + req[deviceRequest] : "bot:" + actorFor(req));
      if (resolved.resolution.action === "retry_once") storage.deferAfterCommit(() => {
        const { kind, ownerId, id } = resolved.job;
        if (kind === "room") void roomOrchestrator.retry(ownerId, id).catch(() => {});
        if (kind === "routine") void routines.retry(ownerId, id).catch(() => {});
        if (kind === "pipeline") void pipelineService?.retry(ownerId, id).catch(() => {});
        if (kind === "disk") diskCheck?.trigger(diskCheck.configuredMode(), () => assertHostManager(req));
        if (kind === "memory_sleep") void Promise.resolve().then(() => sleepScheduler.runForBot(ownerId, directory(ownerId))).catch(() => {});
        if (kind === "project_sleep") void sleepScheduler.runForProject(ownerId, path.join(root, "_projects", ownerId)).catch(() => {});
      });
      return json(200, resolved);
    }
    if (url.pathname === "/bots/context/ack") {
      if (req.method !== "POST") fail(405, "不支持该操作");
      const { deliveryId, botId: requestedBot, environmentId, threadId, remote } = await payload(req);
      const botId = actorFor(req, req[deviceRequest] ? required(requestedBot, 128, "botId") : undefined,
        undefined, { interactive: true });
      const target = environmentId !== undefined || threadId !== undefined || remote === true ? {
        environmentId: focusReceiverId(environmentId, "environmentId"), threadId: focusReceiverId(threadId, "threadId"),
      } : undefined;
      const ack = () => contextV1.ack(deliveryId, botId, { target });
      return json(200, target ? await withThreadHost(environmentId, remote === true, ack) : ack());
    }
    if (url.pathname === "/bots/playbooks" && req.method === "GET") {
      if (syncEngine.status().conflict) fail(409, "同步冲突待确认");
      return json(200, { playbooks: contextV1.rules.list() });
    }
    const playbook = /^\/bots\/playbooks\/([^/]+)$/.exec(url.pathname);
    if (playbook) {
      const id = playbook[1];
      if (req.method === "GET") {
        if (syncEngine.status().conflict) fail(409, "同步冲突待确认");
        return json(200, contextV1.rules.read(id));
      }
      if (req.method === "PUT") {
        const body = await payload(req);
        authorizeRuleWrite(req);
        const result = contextV1.rules.write(id, body);
        return json(200, result);
      }
      fail(405, "不支持该操作");
    }
    const projectSleep = /^\/bots\/projects\/([a-f0-9-]+)\/sleep\/(status|preview|run)$/.exec(url.pathname);
    if (projectSleep) {
      const [, id, operation] = projectSleep;
      if (req.method !== (operation === "run" ? "POST" : "GET")) fail(405, "不支持该操作");
      const body = operation === "run" ? await payload(req) : null;
      const botId = actorFor(req, body ? body.botId : url.searchParams.get("botId"));
      if ((body ? body.botId : url.searchParams.get("botId")) !== botId) fail(403, "凭据与 Bot 身份不匹配");
      const dir = path.join(root, "_projects", id);
      const memoryDoc = () => projectStore.request(botId, "GET", new URL("/bots/projects/" + id + "/documents/memory?botId=" + botId, "http://localhost"));
      const check = () => {
        if (!v1Sleep || !projectWrites) fail(403, "项目整理未启用");
        assertCurrentProjectAuthorization(projectSyncStatus());
        const project = projectStore.allowed(id, botId);
        if (project.permission !== "owner") fail(403, "仅主责可整理项目记忆");
        if (project.status !== "active") fail(409, "项目已暂停或归档");
        return true;
      };
      check();
      if (body) {
        if (body.confirmed !== true) fail(403, "请明确确认整理");
        if (memoryDoc().revision !== body.revision) fail(409, "项目或记忆已更新，请重新预览");
      }
      if (operation === "status") return json(200, sleepScheduler.status(id, "project"));
      if (operation === "preview") {
        const doc = memoryDoc();
        return json(200, { ...await sleepScheduler.previewForProject(id, dir), revision: doc.revision });
      }
      const run = await sleepScheduler.runForProject(id, dir, "manual", new Date(), check);
      return json(200, { run, status: sleepScheduler.status(id, "project") });
    }
    if (url.pathname === "/bots/projects" || url.pathname.startsWith("/bots/projects/")) {
      if (!["GET", "POST", "PUT", "PATCH"].includes(req.method)) fail(405, "不支持该项目操作");
      const body = req.method === "GET" ? undefined : await payload(req);
      const botId = actorFor(req, body ? body.botId : url.searchParams.get("botId"));
      if (body && Object.hasOwn(body, "deliveryId")) {
        const document = /^\/bots\/projects\/([a-f0-9-]{36})\/documents\//.exec(url.pathname);
        if (req.method !== "PUT" || !document) fail(400, "仅项目文档写入支持关联交付");
        contextV1.authorizeWrite(required(body.deliveryId, 128, "deliveryId"), botId, document[1]);
        delete body.deliveryId;
      }
      const result = projectStore.request(botId, req.method, url, body);
      return json(req.method === "POST" && url.pathname === "/bots/projects" ? 201 : 200, result);
    }
    if (url.pathname === "/bots/spaces") {
      if (req.method === "GET") {
        const counts = spaceCounts();
        const spaces = spaceStore.list().map(({ id }) => spaceStore.readDoc(id)).filter(Boolean)
          .map((doc) => withSpaceCounts(doc, counts));
        return json(200, { spaces });
      }
      if (req.method === "POST") {
        const doc = spaceStore.create(await payload(req));
        return json(201, withSpaceCounts(doc));
      }
      fail(405, "不支持该操作");
    }
    const spaceMatch = /^\/bots\/spaces\/([^/]+)$/.exec(url.pathname);
    if (spaceMatch) {
      const id = spaceMatch[1];
      if (req.method === "GET")
        return json(200, withSpaceCounts(spaceStore.readDoc(id, { strict: true }), spaceCounts()));
      if (req.method === "PATCH") {
        const doc = spaceStore.update(id, await payload(req));
        return json(200, withSpaceCounts(doc, spaceCounts()));
      }
      if (req.method === "DELETE") {
        deleteSpace(id, hasBody ? await payload(req) : null);
        res.writeHead(204);
        return res.end();
      }
      fail(405, "不支持该操作");
    }
    if (url.pathname === "/bots/search") {
      if (req.method !== "GET") fail(405, "不支持该操作");
      const actor = restricted || !legacyInstallation() ? actorFor(req, url.searchParams.get("botId")) : null;
      const bot = actor ? load(directory(actor)) : null;
      return json(200, await searchFromUrl(root, url, {
        ...(bot ? { bots: [bot], spaceId: bot.spaceId,
          rooms: roomStore.listRooms().filter((room) => room.memberBotIds.includes(actor)) } : {}),
        readRoomMessages: (roomId) => roomStore.getRoom(roomId, { limit: 2000 }).messages,
        suppressedSources: suppressedMigrationSources(),
        indexed: indexedMemoryFiles(url.searchParams.get("q")),
      }));
    }
    if (url.pathname === "/bots/rooms") {
      if (req.method === "GET") {
        if (req.headers.authorization === undefined && !legacyInstallation()) return json(200, { rooms: [] });
        if (req[deviceRequest]) {
          const rooms = deviceIdentity.scope(req[deviceRequest]).flatMap((id) => roomStore.listRooms(id));
          return json(200, { rooms: [...new Map(rooms.map((room) => [room.id, room])).values()] });
        }
        return json(200, { rooms: roomStore.listRooms(roomActor(req)) });
      }
      if (req.method === "POST") {
        const body = await payload(req);
        const actor = roomActor(req, undefined, body.memberBotIds);
        if (actor && (!Array.isArray(body.memberBotIds) || !body.memberBotIds.includes(actor))) fail(403, "创建者必须是群聊成员");
        return json(201, roomStore.createRoom(body));
      }
      fail(405, "不支持该操作");
    }
    const roomControl = /^\/bots\/rooms\/([a-f0-9-]{36})\/(send|stop|events)$/.exec(url.pathname);
    if (roomControl) {
      if (!roomOrchestrator) fail(404, "群聊 Daemon 编排未启用");
      const [, roomId, operation] = roomControl;
      const actor = roomActor(req, roomId);
      if (!actor) fail(401, "需要群聊成员凭据");
      if (operation === "events" && req.method === "GET") {
        req[roomStreamIdentity] = { actor, device: req[deviceRequest], host: req[relayed] };
        return json(200, roomOrchestrator.snapshot(roomId));
      }
      if (req.method !== "POST") fail(405, "不支持该操作");
      const body = await payload(req);
      if (operation === "send") return json(202, roomOrchestrator.send(roomId, actor, body, { device: req[deviceRequest] ?? null, hubDevice: req[relayed] ?? null }));
      const receipt = roomOrchestrator.stop(roomId);
      if (receipt) storage.deferAfterCommit(() => { void roomOrchestrator.interrupt(receipt).catch(() => {}); });
      return json(202, { accepted: true });
    }
    const roomMediaGet = /^\/bots\/rooms\/([a-f0-9-]+)\/media\/([^/]+)$/.exec(url.pathname);
    if (roomMediaGet) {
      if (req.method !== "GET") fail(405, "不支持该操作");
      roomActor(req, roomMediaGet[1]);
      const media = roomStore.readMedia(roomMediaGet[1], roomMediaGet[2]);
      res.writeHead(200, {
        "Content-Type": media.mimeType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(media.bytes);
    }
    const roomMediaPost = /^\/bots\/rooms\/([a-f0-9-]+)\/media$/.exec(url.pathname);
    if (roomMediaPost) {
      if (req.method !== "POST") fail(405, "不支持该操作");
      const body = await payload(req, 16_000_000);
      roomActor(req, roomMediaPost[1]);
      return json(201, roomStore.saveMedia(roomMediaPost[1], body));
    }
    const roomMessages = /^\/bots\/rooms\/([a-f0-9-]+)\/messages$/.exec(url.pathname);
    if (roomMessages) {
      if (req.method !== "POST") fail(405, "不支持该操作");
      const body = await payload(req);
      if (body.senderType !== "bot") roomActor(req, roomMessages[1]);
      return json(201, roomStore.appendMessage(roomMessages[1], body,
        () => validateRoomReply(req, roomMessages[1], body)));
    }
    const roomLane = /^\/bots\/rooms\/([a-f0-9-]+)\/lanes\/([a-f0-9-]+)$/.exec(url.pathname);
    if (roomLane) {
      if (req.method !== "PUT") fail(405, "不支持该操作");
      const body = await payload(req);
      const actor = req[deviceRequest] ? actorFor(req, roomLane[2]) : roomActor(req, roomLane[1]);
      if (actor && actor !== roomLane[2]) fail(403, "需要该 Bot 的凭据才能更新 lane");
      return json(200, roomStore.updateLane(roomLane[1], roomLane[2], body));
    }
    const roomPrepare = /^\/bots\/rooms\/([a-f0-9-]+)\/prepare-turn$/.exec(url.pathname);
    if (roomPrepare) {
      if (req.method !== "POST") fail(405, "不支持该操作");
      const data = await payload(req);
      const botId = required(data.botId, 128, "botId");
      const userMessageId = required(data.userMessageId, 256, "userMessageId");
      const authenticated = turnIdentity(req, botId);
      const isRemote = data.remote === true;
      const audience = roomStore.contextAudience(roomPrepare[1], botId);
      if ((data.expectedAudienceEpoch ?? null) !== (audience.audienceEpoch ?? null)) fail(409, "CONTEXT_ISOLATION_REQUIRED");
      const lane = audience.lane;
      const receiver = {
        botId, channel: "room", roomId: roomPrepare[1], authenticated, remote: isRemote,
        environmentId: data.environmentId ?? lane?.environmentId,
        threadId: data.threadId ?? lane?.threadId,
        projectId: data.projectId ?? lane?.projectId,
      };
      if (!lane) fail(409, "CONTEXT_ISOLATION_REQUIRED");
      if (!authenticated && !legacyInstallation()) fail(401, "请连接该 Bot 的本机凭据后再发送群聊消息");
      const scope = contextV1.currentScope(receiver);
      const built = roomStore.buildRoomContext({
        roomId: roomPrepare[1],
        botId,
        triggerReason: typeof data.triggerReason === "string" ? data.triggerReason : "",
        addressedBy: typeof data.addressedBy === "string" ? data.addressedBy : "",
        maxSeenSeq: typeof data.maxSeenSeq === "number" ? data.maxSeenSeq : undefined,
        isRemote,
        reuseExistingLane: data.reuseExistingLane === true,
        mayReadReply: (message) => canReadRoomReply(receiver.roomId, message),
      });
      const snapshot = await prepareContext(data, receiver, built.queryForRecall || data.query, built.userPrompt);
      return json(200, { ...built,
        ...(!authenticated && legacyInstallation() ? { snapshotScope: "room-public-v1" } : {}),
        ...snapshot, replyReceipt: rememberRoomReply(receiver, scope, userMessageId, snapshot.context?.deliveryId) });
    }
    const roomMatch = /^\/bots\/rooms\/([a-f0-9-]+)$/.exec(url.pathname);
    if (roomMatch) {
      if (req.method === "GET") {
        roomActor(req, roomMatch[1]);
        const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 200);
        return json(200, roomStore.getRoom(roomMatch[1], { afterSeq, limit }));
      }
      if (req.method === "PATCH") {
        const body = await payload(req);
        const actor = roomActor(req, roomMatch[1]);
        const updated = roomStore.updateRoom(roomMatch[1], body);
        if (actor && !updated.memberBotIds.includes(actor)) return json(200, { ...updated, messages: [], lastMessage: null, lanes: {} });
        return json(200, updated);
      }
      if (req.method === "DELETE") {
        roomActor(req, roomMatch[1]);
        roomStore.deleteRoom(roomMatch[1]);
        res.writeHead(204);
        return res.end();
      }
      fail(405, "不支持该操作");
    }
    const files = /^\/bots\/([a-f0-9-]+)\/(files|file)$/.exec(url.pathname);
    if (files) {
      directory(files[1]);
      const listing = files[2] === "files";
      if (listing ? req.method !== "GET" : !["GET", "PUT", "DELETE"].includes(req.method))
        fail(405, "不支持该操作");
      const body =
        req.method === "PUT" || (req.method === "DELETE" && (req.headers["content-length"] > 0 || hasBody))
          ? await payload(req)
          : {};
      if (req.method === "PUT" || req.method === "DELETE") {
        const inputPath = url.searchParams.get("path") ?? "";
        if (!storageContract.treePath(files[1] + "/" + inputPath)) fail(400, "Invalid synchronized file path");
        const credential = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(req.headers.authorization ?? "")?.[1];
        storageContract.validateWritePayload({ path: inputPath }, credential);
        const rel = path.posix
          .normalize((url.searchParams.get("path") ?? "").replace(/\\/g, "/"))
          .replace(/^\/+/, "");
        assertLegacyWritable(files[1], rel);
      }
      let result = await botFiles({
        root,
        id: files[1],
        path: url.searchParams.get("path") ?? "",
        action: listing ? "list" : req.method,
        body,
      });
      if (!listing && req.method === "GET" && url.searchParams.get("path") === ".agents/skills/memory-audit/SKILL.md") {
        const content = upgradedAuditSkill(files[1], result.content);
        if (content !== result.content) result = { ...result, content };
      }
      return json(200, result);
    }
    const decodeSegment = (segment, label) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        fail(400, "无效路径参数 " + label);
      }
    };
    const memOverview = /^\/bots\/([a-f0-9-]+)\/memory\/overview$/.exec(url.pathname);
    if (memOverview) {
      if (req.method !== "GET") fail(405, "不支持该操作");
      const dir = directory(memOverview[1]);
      const bot = load(dir);
      return json(200, {
        dir,
        memory: bot.memory,
        memoryHash: bot.memoryHash,
        memoryRevision: sha256(bot.memory),
        revision: bot.revision,
        today: localDateKey(),
        yesterday: offsetDateKey(-1),
        state: readWorkingState(dir),
        notes: listDailyNotes(dir),
        people: listPeople(dir),
        archiveCount: readArchive(dir).length,
        sleep: sleepScheduler.status(bot.id),
      });
    }
    const remember = /^\/bots\/([a-f0-9-]+)\/memory\/remember$/.exec(url.pathname);
    if (remember) {
      if (req.method !== "POST") fail(405, "不支持该操作");
      return json(200, rememberFromChat(req, remember[1], await payload(req, 32_000)));
    }
    const pinned = /^\/bots\/([a-f0-9-]+)\/memory\/pinned$/.exec(url.pathname);
    if (pinned) {
      const id = pinned[1];
      if (req.method !== "PUT") fail(405, "不支持该操作");
      if (!turnIdentity(req, id)) fail(401, "需要对应 Bot 凭据");
      const body = await payload(req);
      if (!projectWrites || body.confirmed !== true || body.confirmPinned !== true)
        fail(403, "修改 Bot Pinned 需要开启写入并单独确认");
      assertCurrentProjectAuthorization(projectSyncStatus());
      if (Object.hasOwn(body, "deliveryId"))
        contextV1.authorizeWrite(required(body.deliveryId, 128, "deliveryId"), id);
      const dir = directory(id);
      const md = validMemory(read(dir, "MEMORY.md"));
      const fact = required(body.fact, 8000, "fact").replace(/\s+/g, " ");
      const eol = md.includes("\r\n") ? "\r\n" : "\n";
      const { headings } = parseMemory(md);
      const i = headings.findIndex((h) => h.title === "## Pinned");
      const start = headings[i].end;
      const exists = md.slice(start, headings[i + 1]?.start).split(/\r?\n/).includes("- " + fact);
      if (!exists && body.revision !== sha256(md)) fail(409, "记忆已更新，请重新读取");
      const content = exists ? md : validMemory(md.slice(0, start) + eol + "- " + fact + eol + md.slice(start));
      if (!exists) {
        atomic(path.join(dir, "MEMORY.md"), content);
      }
      return json(200, { scope: "bot", botId: id, type: "pinned", path: "MEMORY.md", revision: sha256(content), added: !exists });
    }
    const memState = /^\/bots\/([a-f0-9-]+)\/memory\/state$/.exec(url.pathname);
    if (memState) {
      const dir = directory(memState[1]);
      if (req.method === "GET") return json(200, readWorkingState(dir));
      if (req.method === "PUT") {
        const body = await payload(req);
        assertLegacyWritable(memState[1], "STATE.md");
        const doc = writeWorkingState(dir, body.content ?? "", body.revision);
        return json(200, doc);
      }
      if (req.method === "DELETE") {
        const body = hasBody ? await payload(req) : {};
        assertLegacyWritable(memState[1], "STATE.md");
        const result = deleteWorkingState(dir, body.revision);
        return json(200, result);
      }
      fail(405, "不支持该操作");
    }
    const memSearch = /^\/bots\/([a-f0-9-]+)\/memory\/search$/.exec(url.pathname);
    if (memSearch) {
      if (req.method !== "GET") fail(405, "不支持该操作");
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) fail(400, "缺少搜索关键词 q");
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const includeArchive = url.searchParams.get("archive") === "1";
      const suppressedSources = suppressedMigrationSources().get(memSearch[1]);
      const result = await indexedBotMemory(memSearch[1], q, { limit, includeArchive, suppressedSources });
      return json(200, {
        query: q,
        results: result.hits,
        mode: result.mode,
        ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
      });
    }
    const memNote = /^\/bots\/([a-f0-9-]+)\/memory\/notes\/([^/]+)$/.exec(url.pathname);
    if (memNote) {
      const dir = directory(memNote[1]);
      const date = decodeSegment(memNote[2], "date");
      if (req.method === "GET") {
        return json(
          200,
          readDailyNote(dir, date, { allowMissing: url.searchParams.get("optional") === "1" }),
        );
      }
      if (req.method === "PUT") {
        const body = await payload(req);
        assertLegacyWritable(memNote[1], "memory/" + date + ".md");
        const doc = writeDailyNote(dir, date, body.content ?? "", body.revision);
        return json(200, doc);
      }
      if (req.method === "DELETE") {
        const body = hasBody ? await payload(req) : {};
        assertLegacyWritable(memNote[1], "memory/" + date + ".md");
        const result = deleteDailyNote(dir, date, body.revision);
        return json(200, result);
      }
      fail(405, "不支持该操作");
    }
    const memPerson = /^\/bots\/([a-f0-9-]+)\/memory\/people\/([^/]+)$/.exec(url.pathname);
    if (memPerson) {
      const dir = directory(memPerson[1]);
      const name = decodeSegment(memPerson[2], "name");
      if (req.method === "GET") {
        return json(
          200,
          readPerson(dir, name, { allowMissing: url.searchParams.get("optional") === "1" }),
        );
      }
      if (req.method === "PUT") {
        const body = await payload(req);
        const doc = writePerson(dir, name, body.content ?? "", body.revision);
        return json(200, doc);
      }
      if (req.method === "DELETE") {
        const body = hasBody ? await payload(req) : {};
        const result = deletePerson(dir, name, body.revision);
        return json(200, result);
      }
      fail(405, "不支持该操作");
    }
    const memArchive = /^\/bots\/([a-f0-9-]+)\/memory\/archive$/.exec(url.pathname);
    if (memArchive) {
      if (req.method !== "GET") fail(405, "不支持该操作");
      const dir = directory(memArchive[1]);
      const all = readArchive(dir);
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
      const limit = Math.max(
        1,
        Math.min(100, Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20),
      );
      return json(200, {
        total: all.length,
        offset,
        limit,
        entries: all.slice(offset, offset + limit),
      });
    }
    const memRestore = /^\/bots\/([a-f0-9-]+)\/memory\/archive\/([^/]+)\/restore$/.exec(
      url.pathname,
    );
    if (memRestore) {
      if (req.method !== "POST") fail(405, "不支持该操作");
      const dir = directory(memRestore[1]);
      const entryId = decodeSegment(memRestore[2], "entryId");
      if (restricted && readArchive(dir).some((e) => e.id === entryId && e.section === "Pinned"))
        fail(403, "请通过受控 Pinned 接口显式恢复此条目");
      assertLegacyWritable(memRestore[1], "MEMORY.md");
      const result = restoreArchiveEntry(dir, entryId);
      const bot = load(dir);
      compose(dir, bot);
      return json(200, { ...result, bot });
    }
    const memSleep = /^\/bots\/([a-f0-9-]+)\/memory\/sleep\/(status|config|preview|run)$/.exec(
      url.pathname,
    );
    if (memSleep) {
      const dir = directory(memSleep[1]);
      const action = memSleep[2];
      if (action === "status" && req.method === "GET") {
        return json(200, sleepScheduler.status(memSleep[1]));
      }
      if (action === "config" && req.method === "PUT") {
        assertHostManager(req);
        const patch = await payload(req);
        assertHostManager(req);
        sleepScheduler.configure(patch);
        const scoped = deviceIdentity.scope(req[deviceRequest]).includes(memSleep[1]);
        return json(200, sleepScheduler.status(memSleep[1], scoped ? "bot" : "host"));
      }
      if (action === "preview" && req.method === "POST") {
        return json(200, await sleepScheduler.previewForBot(memSleep[1], dir));
      }
      if (action === "run" && req.method === "POST") {
        assertLegacyWritable(memSleep[1], "MEMORY.md");
        const run = await sleepScheduler.runForBot(memSleep[1], dir, "manual", new Date(), () => {
          if (kernel && actorFor(req, memSleep[1]) !== memSleep[1]) fail(403, "Bot 整理授权已变化");
          return true;
        });
        const bot = load(dir);
        return json(200, {
          run,
          bot,
          archiveCount: readArchive(dir).length,
          status: sleepScheduler.status(memSleep[1]),
        });
      }
      fail(405, "不支持该操作");
    }
    const turn = /^\/bots\/([a-f0-9-]+)\/turn$/.exec(url.pathname);
    if (turn && req.method === "POST") {
      const botId = turn[1];
      const authenticated = turnIdentity(req, botId, { interactive: true });
      const data = await payload(req);
      if (req[cachedLocalTurn] && !authenticated) fail(401, "离线私聊需要已配对的本机客户端或 Bot 凭据");
      if (req[cachedLocalTurn] && data.contextVersion !== 1) fail(403, "离线私聊需要已授权的 V1 上下文");
      const channel = data.channel ?? "private";
      if (channel === "schedule") fail(403, scheduleDeferred);
      if (channel !== "private") fail(400, "无效会话类型");
      const dir = directory(botId);
      if (typeof data.threadId !== "string" || !data.threadId.trim() || (data.projectId && !data.environmentId))
        fail(409, "会话绑定不一致");
      // Check the original IDs before workspace-root fallback or native binding adoption.
      assertActiveThread(data);
      if (data.projectId == null && data.remote !== true) {
        const error = hostView()?.nativeTurnError;
        if (error) fail(error.status, error.message);
        adoptNativeTurnBinding(botId, data);
      }
      const bot = load(dir);
      const environmentId = data.environmentId ?? bot.environmentId;
      const snapshot = await withThreadHost(environmentId, data.remote === true, async (remote, crossHost, previousContext) => {
        if (crossHost && (!authenticated || data.contextVersion !== 1)) fail(403, "跨设备会话需要已授权的 V1 上下文");
        const targetBot = crossHost ? load(directory(botId)) : bot;
        if (crossHost && (targetBot.environmentId !== environmentId || !targetBot.projectId))
          fail(503, "无法核验会话所属主机的 Bot 工作区");
        const receiver = { botId, authenticated, channel, remote, environmentId, threadId: data.threadId,
          projectId: !authenticated && botIdFromWorkspaceRoot(data.workspaceRoot) === botId &&
            (remote || !targetBot.projectId) ? "yotile-bot-project-" + botId : data.projectId,
        };
        const access = authorizeTurn({ ...receiver, projectId: receiver.projectId ?? null });
        if (req[cachedLocalTurn]) {
          const key = contextKey(environmentId, data.threadId);
          saveLocal({ ...currentLocal(), hubContextDirty: [...new Set([...(currentLocal().hubContextDirty ?? []), key])] });
        }
        if (data.projectId == null) verifyNativeTurnThread(targetBot, receiver);
        if (data.remember !== undefined) fail(403, "请使用带明确归属、确认和版本的记忆写入接口");
        if (typeof data.messageId === "string" && data.messageId.length > 256) fail(400, "无效 messageId");
        const context = await prepareContext(data, receiver, data.query, undefined, crossHost, previousContext ?? hostView()?.previousContext, !req[cachedLocalTurn]);
        return { ...context, ...(crossHost && { threadHostVerified: true }),
          ...(access.legacyPrivate ? await legacyPrivateSnapshot(targetBot, data.query, remote) : {}), remembered: null };
      });
      if (req[cachedLocalTurn] && snapshot.context?.deliveryId) {
        const record = { deliveryId: snapshot.context.deliveryId, botId, environmentId, threadId: data.threadId };
        saveLocal({ ...currentLocal(), hubOfflineDeliveries: [...(currentLocal().hubOfflineDeliveries ?? []).filter((row) =>
          row.deliveryId !== record.deliveryId), record].slice(-512) });
      }
      return json(200, snapshot);
    }
    const match = /^\/bots\/([a-f0-9-]+)$/.exec(req.url);
    if (!match) fail(404, "未知接口");
    const dir = directory(match[1]);
    if (req.method === "GET") {
      const bot = load(dir);
      if (restricted && !turnIdentity(req, match[1], { interactive: true })) {
        const { dir, threadId, projects, instructions, memory, memoryHash, latestLearned, latestSleepNotice, ...summary } = bot;
        return json(200, { ...summary, privateContentAvailable: false, dir: "", threadId: null, projects: [], instructions: "", memory: "", workingState: "" });
      }
      const workingState = readWorkingState(dir);
      return json(200, {
        ...bot,
        workingState: workingState.exists ? workingState.content : "",
      });
    }
    if (req.method === "PATCH") return json(200, update(dir, await payload(req), restricted));
    if (req.method === "DELETE") {
      if (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0) {
        const { revision } = await payload(req);
        if (load(dir).revision !== revision) fail(409, "内容已更新，请重新打开设置后再删除");
      }
      projectStore.assertUnreferenced({ botId: match[1] });
      assertLegacyWritable(match[1]);
      fs.rmSync(dir, { recursive: true });
      routines.refresh();
      const bots = { ...currentLocal().bots };
      delete bots[match[1]];
      const botCredentials = { ...currentLocal().botCredentials };
      delete botCredentials[match[1]];
      saveLocal({ ...currentLocal(), bots, botCredentials });
      roomStore.removeBotFromRooms(match[1]);
      res.writeHead(204);
      return res.end();
    }
    fail(405, "不支持该操作");
  }
}

function bufferedResponse() {
  const headers = new Map();
  return {
    status: 200, body: Buffer.alloc(0), headers,
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    writeHead(status, fields = {}) {
      this.status = status;
      for (const [name, value] of Object.entries(fields)) this.setHeader(name, value);
    },
    end(body) { if (body !== undefined) this.body = Buffer.from(body); },
  };
}

function replay(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(response.body);
}

function challengeResponse(response, nonce) {
  response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ nonce }));
  return response;
}

function responseError(res, error, headers) {
  res.writeHead(error.status ?? 500, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: error.status ? error.message : "Bot storage operation failed",
    ...(error.status && error.code ? { code: error.code } : {}) }));
}

function requestWithBody(req, raw) {
  const copy = Readable.from(raw.length ? [raw] : []);
  Object.assign(copy, { url: req.url, method: req.method, headers: { ...req.headers }, [requestBody]: raw });
  return copy;
}

const roomStreamIdentity = Symbol("room stream identity");
const activeRoomStreams = new Set();
const roomEventsPath = /^\/bots\/rooms\/([a-f0-9-]{36})\/events$/;
function sendRoomEvents(res, id, identity, first, headers = {}, verify = () => true) {
  if (activeRoomStreams.size >= 64) fail(503, "群聊事件订阅已满");
  activeRoomStreams.add(res);
  res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no" });
  const push = (event, data) => res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
  let prior = first;
  push("snapshot", first);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (res.writableLength > 64_000 || !verify()) return res.end();
      const next = await storage.transact(() => {
        if (identity.device && !deviceIdentity.scope(identity.device).includes(identity.actor)) fail(403, "群聊凭据已撤回");
        if (!roomStore.hasMember(id, identity.actor)) fail(403, "群聊成员已变化");
        return roomOrchestrator.snapshot(id);
      });
      if (JSON.stringify(next) === JSON.stringify(prior)) res.write(": heartbeat\n\n");
      else {
        if (next.lastSeq !== prior.lastSeq && next.lastMessage) push("message", next.lastMessage);
        if (JSON.stringify(next.activeRuns) !== JSON.stringify(prior.activeRuns)) push("lanes", next.activeRuns);
        if (next.paused && !prior.paused) push("waiting", { reason: next.pauseReason, botIds: next.pendingHandoffBotIds });
        if (next.autoHandoffCount !== prior.autoHandoffCount) push("handoff", { count: next.autoHandoffCount });
        if (next.lastError && next.lastError !== prior.lastError) push("error", { message: next.lastError });
        if (!Object.keys(next.activeRuns).length && Object.keys(prior.activeRuns).length) push("completed", { version: next.version });
        prior = next;
        push("snapshot", next);
      }
    } catch { res.end(); }
    finally { busy = false; }
  }, 1500).unref();
  res.once("close", () => { clearInterval(timer); activeRoomStreams.delete(res); });
}
async function sqliteHttp(req, res) {
  const probe = bufferedResponse();
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/hub/v1/")) {
      if (!hub) fail(404, "Hub is not enabled");
      return await hub.handle(req, res);
    }
    const effect = runtimeModule.requestStorageEffect(req.method, req.url);
    const roomEvents = req.method === "GET" && roomEventsPath.exec(url.pathname);
    const streams = roomEvents && req.headers.accept === "text/event-stream";
    // Apply the existing Host, Origin, and Fetch Metadata gates before deciding where to run a request.
    validateLocalHeaders(req, probe);
    const hasBody = req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0;
    const raw = hasBody ? await rawPayload(req, req.url.endsWith("/media") ? 16_000_000 : 2_000_000) : Buffer.alloc(0);
    const copy = requestWithBody(req, raw);
    const turnRoute = /^\/bots\/[a-f0-9-]{36}\/turn$/.test(url.pathname);
    const turnBody = turnRoute && req.method === "POST" && req.headers["content-type"]?.split(";")[0] === "application/json" ? parseRelayBody(raw) : null;
    const nativeEnvironment = currentNativeEnvironment();
    const localTurn = Boolean(storage.client && turnBody && turnBody.remote !== true && turnBody.environmentId === nativeEnvironment);
    const ackBody = url.pathname === "/bots/context/ack" && req.method === "POST" && req.headers["content-type"]?.split(";")[0] === "application/json" ? parseRelayBody(raw) : null;
    const localAck = Boolean(storage.client && ackBody && (currentLocal().hubOfflineDeliveries ?? []).some((delivery) =>
      delivery.deliveryId === ackBody.deliveryId && delivery.botId === ackBody.botId && delivery.environmentId === nativeEnvironment));
    const localContext = localTurn || localAck;
    if (cleanupRoute.test(url.pathname) || effect === "sync" || effect === "snapshot") return await handleRequest(copy, res);
    if (storage.replica && effect !== "read" && effect !== "device") {
      if (!storage.client) throw runtimeModule.replicaOffline();
      // A paired local private turn and its cached ACK can stay host-local while the Hub is unavailable.
      // Remote turns, rooms and controlled writes keep the existing fail-closed path.
      if (localContext) void storage.client.refresh().catch(() => {});
      else {
        await storage.client.refresh();
        const { readOnly, degraded } = storage.status();
        if (readOnly) {
          if (!degraded && req.method === "PUT" && runtimeModule.threadFocusRoute.test(url.pathname))
            throw storageError(403, "发起设备只读", "THREAD_FOCUS_READ_ONLY");
          throw runtimeModule.replicaOffline();
        }
      }
    }
    if (storage.client && effect === "read" && !url.pathname.startsWith("/bots/device/")) {
      void storage.client.refresh().catch(() => {});
    }
    if (storage.client && req.method === "GET" && url.pathname === "/bots/device/challenge") {
      let nonce;
      const preferLocal = url.searchParams.has("preferLocal") && storage.status().degraded;
      if (!url.searchParams.has("local") && !preferLocal) {
        try {
          const result = await storage.client.mutate({ method: "GET", url: "/bots/device/challenge", authorization: "", contentType: "", body: "" },
            url.searchParams.has("preferLocal") ? { signal: AbortSignal.timeout(250) } : undefined);
          nonce = JSON.parse(Buffer.from(result.body, "base64")).nonce;
        } catch { /* Local conversations do not wait for a slow Hub challenge. */ }
      }
      replay(res, challengeResponse(probe, deviceIdentity.nonce(nonce)));
      return;
    }
    const focusRoute = runtimeModule.threadFocusRoute.exec(url.pathname);
    const cachedRoute = runtimeModule.deliveryRoute.test(url.pathname) || /^\/bots\/rooms(?:\/|$)/.test(url.pathname) || url.pathname === "/bots/search" || url.pathname === "/bots/kernel/freezes" ||
      url.pathname === "/bots/revisions" ||
      focusRoute || runtimeModule.textRevisionRoute.test(url.pathname);
    const relayedControl = effect === "control" && !url.pathname.startsWith("/bots/storage/devices/");
    const shouldRelay = storage.client && !localAck && (!localTurn || (!storage.status().degraded && !storage.status().readOnly)) &&
      (effect === "data" || relayedControl || (effect === "context" && !url.pathname.endsWith("/memory/sleep/preview")) ||
      (effect === "read" && cachedRoute && !storage.status().degraded && Boolean(req.headers.authorization)));
    if (localTurn) copy[cachedLocalTurn] = true;
    if (shouldRelay) {
      const authorization = req.headers.authorization ?? "";
      let registration, pairedId;
      if (authorization.startsWith("YotileDevice ")) {
        const id = deviceIdentity.authenticate(authorization, req.method, req.url, raw, null, { consume: effect !== "read" && !localTurn });
        pairedId = id;
        const entry = currentLocal().devices[id];
        registration = { id, key: entry.key, allBots: entry.allBots === true, botIds: entry.botIds };
      }
      const botRoute = /^\/bots\/([a-f0-9-]{36})(?:\/|$)/.exec(url.pathname);
      const turn = req.method === "POST" && botRoute && url.pathname === "/bots/" + botRoute[1] + "/turn";
      if (turn && authorization && !pairedId && !/^Bearer [A-Za-z0-9._~-]{32,256}$/.test(authorization))
        fail(401, "需要有效的本机项目凭据");
      const relayBody = raw.length && req.headers["content-type"]?.split(";")[0] === "application/json" ? parseRelayBody(raw) : null;
      const nativeEnvironmentId = currentNativeEnvironment();
      let threadFocusTarget;
      if (focusRoute && req.method === "PUT") {
        if (!authorization) fail(401, "请先配对本机客户端或连接 Bot 凭据");
        const input = threadFocusInput(await payload(copy, 4096));
        if (!nativeEnvironmentId) fail(503, "本机 T3 环境不可用");
        if (input.environmentId === nativeEnvironmentId) {
          threadFocusTarget = nativeBotThreadTarget(focusRoute[1], input);
          assertUniqueNativeBinding(focusRoute[1], threadFocusTarget, currentLocal().bots);
        }
      }
      const bindingId = focusRoute ? null : botRoute?.[1] ?? relayBody?.botId;
      const binding = uuid.test(bindingId ?? "") ? { id: bindingId, binding: { ...bindings, ...currentLocal().bots[bindingId] } } : undefined;
      const patch = botRoute && req.method === "PATCH" && url.pathname === "/bots/" + botRoute[1];
      const nativeBindingVerified = patch && validateAgentBinding(relayBody, binding);
      const turnEnvironment = turn ? relayBody?.environmentId ?? binding?.binding.environmentId : null;
      const turnThread = turn ? relayBody?.threadId : null;
      const nativeTurnProof = turn && authorization && relayBody && relayBody.projectId == null && nativeEnvironmentId &&
        turnEnvironment === nativeEnvironmentId && relayBody.remote !== true &&
        typeof turnThread === "string" && turnThread.length <= 512 && turnThread.trim() && !turnThread.includes("\0")
        ? agentNativeTurnProof(botRoute[1], { environmentId: turnEnvironment, threadId: turnThread })
        : undefined;
      const projectPlan = (url.pathname === "/bots" || (botRoute && url.pathname === "/bots/" + botRoute[1])) ?
        relayProjectKeys(relayBody) : null;
      if (streams) {
        const controller = new AbortController();
        res.once("close", () => controller.abort());
        const upstream = await storage.client.roomEvents({ url: req.url, authorization }, registration, controller.signal);
        if (!upstream.ok) fail(upstream.status, "无法订阅 Hub 群聊事件");
        res.writeHead(200, { ...Object.fromEntries(probe.headers), "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
        try { for await (const chunk of upstream.body) if (!res.write(chunk)) break; } finally { res.end(); }
        return;
      }
      const cachedContextResponse = async () => {
        if (localTurn) copy[cachedLocalTurn] = true;
        const cached = await runStorageRequest(copy, { writes: false,
          actor: () => copy[deviceRequest] ? "device:" + copy[deviceRequest] : "daemon:local" });
        if (storage.status().degraded) markDegraded(cached);
        return replay(res, cached);
      };
      let result;
      try {
        result = await storage.client.mutate({ method: req.method, url: req.url, authorization, binding, projectKeys: projectPlan?.keys, threadFocusTarget, ...nativeTurnProof,
          ...(nativeBindingVerified && { nativeBindingVerified }),
          ...(nativeEnvironmentId && { nativeEnvironmentId }),
          ...(localTurn && { localContextMirror: true, previousContext: localContextBoundary(turnEnvironment, turnThread) }),
          ...(deliveryQueue && url.pathname.endsWith("/turn") && { observesDelivery: true }),
          contentType: req.headers["content-type"] ?? "", body: raw.toString("base64") }, { registration,
          signal: effect === "control" && runtimeModule.deliveryRoute.test(url.pathname) ? AbortSignal.timeout(15_000) : undefined });
      } catch (error) {
        if (localContext && error.code === "HUB_OFFLINE_READ_ONLY") return await cachedContextResponse();
        if (localTurn && pairedId) deviceIdentity.consume(authorization);
        if (effect !== "read" || error.code !== "HUB_OFFLINE_READ_ONLY") throw error;
        result = { status: 503 };
      }
      if (localTurn && result.status === 403 && relayResultCode(result) === "HUB_DEVICE_READ_ONLY") return await cachedContextResponse();
      if (localTurn && pairedId) deviceIdentity.consume(authorization);
      if (result.hostContext) mirrorHostContext(result.hostContext);
      if ((effect === "data" || runtimeModule.textRevisionRoute.test(url.pathname)) && result.status < 400)
        await storage.client.refresh().catch(() => {});
      if (result.status === 503 && storage.status().degraded && effect === "read") {
        const cached = await runStorageRequest(copy, { writes: false });
        markDegraded(cached);
        return replay(res, cached);
      }
      const response = bufferedResponse();
      for (const [key, value] of probe.headers) response.setHeader(key, value);
      response.writeHead(result.status, result.contentType ? { "Content-Type": result.contentType, "Cache-Control": "no-store" } : {});
      response.end(localizeRelayBody(result, relayBody, url.pathname, pairedId, projectPlan?.paths));
      return replay(res, response);
    }
    const response = await runStorageRequest(copy, { writes: effect === "data",
      actor: () => copy[deviceRequest] ? "device:" + copy[deviceRequest] : "daemon:local" });
    if (effect === "control" && response.status < 400 && runtimeModule.textRevisionRoute.test(url.pathname))
      await storage.refreshProjection().catch(() => {});
    if (streams && response.status === 200) {
      const receiver = copy[roomStreamIdentity];
      const auth = req.headers.authorization;
      return sendRoomEvents(res, roomEvents[1], receiver, JSON.parse(response.body), Object.fromEntries(probe.headers),
        () => receiver.device || authenticateProject(auth) === receiver.actor);
    }
    if (storage.replica && storage.status().degraded) markDegraded(response);
    if (storage.status().projectionError) response.setHeader("X-Yotile-Projection-Degraded", "true");
    replay(res, response);
  } catch (error) { responseError(res, error, Object.fromEntries(probe.headers)); }
}

function markDegraded(response) {
  response.setHeader("X-Yotile-Degraded", "true");
  response.setHeader("X-Yotile-Read-Only", "true");
  if (response.headers.get("content-type") === "application/json" && response.status < 400) {
    const data = JSON.parse(response.body);
    if (data && !Array.isArray(data)) response.end(JSON.stringify({ ...data, degraded: true, readOnly: true }));
  }
}

function runtimeState(next) {
  return bindingFields.filter((key) => Object.hasOwn(next, key)).map((key) => [key, next[key]]);
}

function localDelta(edit) {
  return Object.fromEntries(Object.entries(edit.value).filter(([key, value]) => value !== edit.before[key]));
}

function localRuntime(edit) {
  if (!edit || edit.value === edit.before) return [];
  const next = { ...local, ...localDelta(edit) };
  return [{ table: "host_bindings", key: localBindingKey, hostId: localBindingKey, data: Object.fromEntries(runtimeState(next)) },
    ...(next.contextV1 ? [{ table: "context_deliveries", key: contextLedgerKey, data: next.contextV1 }] : [])];
}
async function runStorageRequest(req, options, setup, host) {
  let edit, hostRecord;
  const result = await storage.transact(async () => {
    const response = bufferedResponse();
    if (req.method !== "GET" && req.method !== "HEAD") {
      const credential = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(req.headers.authorization ?? "")?.[1];
      const url = new URL(req.url, "http://localhost");
      storageContract.validateWritePayload(Array.from(url.searchParams.values()), credential);
      if (req.headers["content-type"]?.split(";")[0] === "application/json")
        storageContract.validateWritePayload(parseRelayBody(req[requestBody]), credential);
    }
    if (options.writes) edit = { before: local, value: local, active: true };
    const handle = async () => {
      setup?.();
      if (host) hostRecord = host();
      if (hostRecord) await hostContext.run(hostRecord, () => handleRequest(req, response));
      else await handleRequest(req, response);
      if (response.status < 400 && hostRecord) saveHostState(hostRecord);
    };
    try {
      if (edit) await localEdits.run(edit, handle);
      else await handle();
    } finally { if (edit) edit.active = false; }
    if (edit && response.status === 409 && edit.value.contextV1 !== edit.before.contextV1) {
      const { contextV1 } = edit.value;
      storage.repo.updateRuntime("context_deliveries", contextLedgerKey, "daemon:context", () => contextV1);
      persistLocal({ ...local, contextV1 });
    }
    if (hostRecord && response.status === 409 && hostRecord.state.contextV1 !== hostRecord.existing.contextV1) {
      const contextV1 = hostRecord.state.contextV1;
      hostRecord.state = { ...hostRecord.existing, contextV1 };
      saveHostState(hostRecord);
    }
    return response;
  }, { ...options, automation: Boolean(kernel && /\/(?:sleep|memory\/sleep)\/run$/.test(req.url)), ok: (response) => response.status < 400,
    runtime: () => localRuntime(edit),
    afterCommit() { if (edit && edit.value !== edit.before) persistLocal({ ...local, ...localDelta(edit) }); },
  });
  // Release the storage queue before waiting for the Tracker. The gate is already durable.
  if (result.status < 400 && req[deliverySync]) result.end(JSON.stringify(await req[deliverySync]()));
  return result;
}

function parseRelayBody(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}
function relayResultCode(result) {
  try { return JSON.parse(Buffer.from(result.body, "base64").toString()).code; } catch { return undefined; }
}

function agentNativeTurnProof(botId, receiver) {
  try {
    return { nativeTurnTarget: { botId, ...nativeBotThreadTarget(botId, receiver) } };
  } catch (error) {
    const nativeTurnError = [400, 409, 503].includes(error.status) ? { status: error.status, message: error.message }
      : { status: 503, message: "本机 T3 会话核验失败" };
    return { nativeTurnError };
  }
}

function validateAgentBinding(body, holder) {
  if (!body || !holder) return;
  const next = { ...holder.binding };
  for (const key of Object.keys(bindings)) {
    if (body[key] === undefined) continue;
    const value = required(body[key], 256, key);
    if (holder.binding[key] && holder.binding[key] !== value) fail(409, "已绑定其他原生会话");
    next[key] = value;
  }
  if (!needsNativeBindingVerification(body, next)) return;
  verifyNativeBinding(holder.id, next, body);
  return true;
}

function relayProjectKeys(body) {
  if (!Array.isArray(body?.projects) || !body.projects.some((project) => project?.path)) return null;
  if (body.projects.length > 200) fail(400, "项目列表无效");
  const cache = new Map();
  const paths = {};
  const existing = currentLocal().projectPaths;
  const keys = body.projects.map((item) => {
    if (!item?.path) return null;
    const project = localProject(item);
    const key = item.key && existing[item.key]?.path === project.path ? item.key : projectKey(project, cache);
    Object.defineProperty(paths, key, { value: project, enumerable: true, configurable: true });
    return { key };
  });
  return { keys, paths };
}

function localizeRelayBody(result, body, pathname, pairedId, projectPaths) {
  const raw = Buffer.from(result.body, "base64");
  if (result.status >= 400 || result.contentType !== "application/json") return raw;
  const value = JSON.parse(raw);
  if (value?.context?.daemonReceipt === true && body?.messageId && /^\/bots\/[a-f0-9-]{36}\/turn$/.test(pathname)) {
    deliveryQueue?.track({ deliveryId: value.context.deliveryId, threadId: body.threadId, messageId: body.messageId, projectId: body.projectId ?? null });
  }
  if (projectPaths) saveLocal({ ...currentLocal(), projectPaths: { ...currentLocal().projectPaths, ...projectPaths } });
  if (value?.id && uuid.test(value.id) && value.dir) {
    const patch = { ...bindings, ...currentLocal().bots[value.id] };
    for (const key of Object.keys(bindings)) if (typeof body?.[key] === "string") patch[key] = body[key].trim();
    const state = currentLocal();
    const entry = pairedId && state.devices?.[pairedId];
    if (pathname === "/bots" && result.status === 201 && entry && !entry.allBots && !entry.botIds.includes(value.id)) {
      saveLocal({ ...state, bots: { ...state.bots, [value.id]: patch },
        devices: { ...state.devices, [pairedId]: { ...entry, botIds: [...entry.botIds, value.id] } } });
    } else if (JSON.stringify(state.bots[value.id]) !== JSON.stringify(patch)) saveLocal({ ...state, bots: { ...state.bots, [value.id]: patch } });
    Object.assign(value, patch, { dir: path.join(publicRoot, value.id), projects: value.projects?.map(resolveProject) ?? [] });
  }
  if (value?.path && path.isAbsolute(value.path)) {
    const space = /^\/bots\/spaces(?:\/([a-f0-9-]+))?$/.exec(pathname);
    if (space && uuid.test(value.id)) value.path = path.join(publicRoot, "_spaces", value.id, "SHARED.md");
    else if (path.basename(value.path) === "SHARED.md" && !value.id) value.path = path.join(publicRoot, "SHARED.md");
  }
  return JSON.stringify(value);
}

function registerAgentKey(device, req, registration) {
  if (requirePairingCode && registration.allBots) fail(403, "Hub requires explicitly paired Agent devices");
  const { id, key, allBots, botIds } = registration;
  if (!uuid.test(id) || !req.headers.authorization?.startsWith("YotileDevice " + id + " ") ||
      typeof allBots !== "boolean" || !Array.isArray(botIds) || botIds.length > 1000 || botIds.some((botId) => !uuid.test(botId)))
    fail(400, "Invalid Agent signing identity");
  deviceIdentity.verifyDelegation({ id, key }, req.headers.authorization, req.method, req.url, req[requestBody], device.id);
  const existing = currentLocal().devices?.[id];
  if (existing && (existing.key !== key || existing.hubDeviceId !== device.id)) fail(403, "Device registration does not match");
  // A Hub device credential is an explicit whole-tenant replication capability.
  // Per-Bot proof still binds the initial local pairing scope to this host/key.
  if (existing && (existing.allBots !== allBots || (!allBots && botIds.some((botId) => !existing.botIds.includes(botId)))))
    fail(403, "Agent cannot expand a registered pairing scope");
  const entry = { key, allBots, botIds: allBots ? [] : existing?.botIds ?? botIds, hubDeviceId: device.id };
  if (JSON.stringify(existing) !== JSON.stringify(entry)) saveLocal({ ...currentLocal(), devices: { ...currentLocal().devices, [id]: entry } });
}

const hub = storage.mode === "hub" ? new hubProtocol.HubServer({ repo: storage.repo, hosts: process.env.YOTILE_BOTS_HUB_HOSTS, hubDeviceId,
  async hostContext(device) { return storage.transact(() => hostContextSnapshot(device.id)); },
  backupStatus() {
    const { backups, snapshot, lastSnapshotError, counts } = storage.managementStatus();
    return { backups, snapshot, lastSnapshotError, activeDeviceCount: counts.active_hub_devices };
  },
  async roomEvents(device, body, reauthenticate, res) {
    const { url, authorization } = body.request ?? {};
    const { pathname } = runtimeModule.safeRelayRequest({ url, authorization, method: "GET", body: "", contentType: "" });
    const match = roomEventsPath.exec(pathname);
    if (!match || !authorization) fail(400, "Invalid Hub Room subscription");
    const req = requestWithBody({ method: "GET", url, headers: { host: "127.0.0.1", authorization } }, Buffer.alloc(0));
    req[relayed] = device.id;
    const result = await runStorageRequest(req, { writes: false }, () => {
      if (reauthenticate()?.id !== device.id) fail(401, "Invalid Hub device credential");
      if (body.registration) registerAgentKey(device, req, body.registration);
    });
    if (result.status !== 200) fail(result.status, "Hub Room subscription rejected");
    const identity = req[roomStreamIdentity];
    sendRoomEvents(res, match[1], identity, JSON.parse(result.body), {},
      () => reauthenticate()?.id === device.id && (identity.device || authenticateProject(authorization) === identity.actor));
  },
  async acknowledge(device, delivery, reauthenticate) {
    const { deliveryId, threadId, messageId, runId } = delivery;
    if (!uuid.test(deliveryId ?? "")) fail(400, "无效 deliveryId");
    required(threadId, 256, "threadId");
    required(messageId, 256, "messageId");
    required(runId, 512, "runId");
    return storage.transact(() => {
      const current = reauthenticate();
      if (current?.id !== device.id || !current.canWrite) fail(403, "Hub ACK device is unauthorized");
      const view = hostState(device.id, { observesDelivery: true });
      const result = hostContext.run(view, () => contextV1.ackObserved({ deliveryId, threadId, messageId }));
      saveHostState(view);
      return result;
    });
  },
  async mutate(device, { request, expectedRevision, registration }, reauthenticate) {
    const { raw, effect, pathname } = runtimeModule.safeRelayRequest(request);
    if (effect === "device" && request.url !== "/bots/device/challenge") fail(403, "Pairing is local to the host");
    if ((effect !== "read" || !pathname.startsWith("/bots/device/")) && !request.authorization) fail(401, "Delegated requests require authorization");
    if (!device.canWrite && effect !== "read") fail(403, "Hub device is read-only");
    if (effect === "data" && !Number.isSafeInteger(expectedRevision)) fail(400, "Hub snapshot revision required");
    if (request.nativeEnvironmentId !== undefined) focusReceiverId(request.nativeEnvironmentId, "nativeEnvironmentId");
    if (request.nativeBindingVerified !== undefined && (request.nativeBindingVerified !== true || request.method !== "PATCH" ||
        !/^\/bots\/[a-f0-9-]{36}$/.test(pathname) || !request.nativeEnvironmentId)) fail(400, "Invalid Agent workspace verification");
    if (request.threadFocusTarget !== undefined) {
      if (request.method !== "PUT" || !runtimeModule.threadFocusRoute.test(pathname)) fail(400, "Invalid Agent thread target");
      fields(request.threadFocusTarget, ["environmentId", "threadId", "projectId"]);
      if (request.threadFocusTarget.environmentId !== request.nativeEnvironmentId) fail(400, "Invalid Agent thread environment");
      if (required(request.threadFocusTarget.projectId, 256, "T3 projectId") !== request.threadFocusTarget.projectId)
        fail(400, "Invalid Agent thread project");
    }
    if (request.localContextMirror !== undefined || request.previousContext !== undefined) {
      const botId = /^\/bots\/([a-f0-9-]{36})\/turn$/.exec(pathname)?.[1];
      const body = parseRelayBody(raw);
      if (request.localContextMirror !== true || request.method !== "POST" || !botId || !request.nativeEnvironmentId ||
          body?.remote === true || body?.environmentId !== request.nativeEnvironmentId ||
          (request.previousContext !== undefined && (!request.previousContext || typeof request.previousContext !== "object" || Array.isArray(request.previousContext))))
        fail(400, "Invalid Agent local context mirror");
    }
    if (request.nativeTurnTarget !== undefined || request.nativeTurnError !== undefined) {
      const botId = /^\/bots\/([a-f0-9-]{36})\/turn$/.exec(pathname)?.[1];
      if (request.method !== "POST" || !botId || !request.nativeEnvironmentId ||
          (request.nativeTurnTarget !== undefined && request.nativeTurnError !== undefined)) fail(400, "Invalid Agent turn verification");
      if (request.nativeTurnError !== undefined) {
        fields(request.nativeTurnError, ["status", "message"]);
        if (![400, 409, 503].includes(request.nativeTurnError.status)) fail(400, "Invalid Agent turn error");
        required(request.nativeTurnError.message, 256, "Agent turn error");
      } else {
        fields(request.nativeTurnTarget, ["botId", "environmentId", "threadId", "projectId"]);
        if (request.nativeTurnTarget.botId !== undefined && request.nativeTurnTarget.botId !== botId)
          fail(400, "Invalid Agent turn Bot");
        if (request.nativeTurnTarget.environmentId !== request.nativeEnvironmentId) fail(400, "Invalid Agent thread environment");
        required(request.nativeTurnTarget.threadId, 512, "T3 threadId");
        required(request.nativeTurnTarget.projectId, 256, "T3 projectId");
      }
    }
    const req = requestWithBody({ method: request.method, url: request.url, headers: { host: "127.0.0.1",
      ...(request.authorization ? { authorization: request.authorization } : {}),
      ...(raw.length ? { "content-type": request.contentType, "content-length": String(raw.length) } : {}) } }, raw);
    req[relayed] = device.id;
    if (request.projectKeys !== undefined && (!Array.isArray(request.projectKeys) || request.projectKeys.length > 200 ||
        request.projectKeys.some((entry) => entry !== null && (!entry || typeof entry.key !== "string" || entry.key.length > 4096))))
      fail(400, "Invalid Agent project keys");
    if (request.projectKeys) storageContract.validateWritePayload(request.projectKeys);
    if (request.binding) {
      const { id, binding } = request.binding;
      const target = /^\/bots\/([a-f0-9-]{36})(?:\/|$)/.exec(pathname)?.[1] ?? parseRelayBody(raw)?.botId;
      if (id !== target || !uuid.test(id) || !binding || Object.keys(binding).some((key) => !Object.hasOwn(bindings, key)) ||
          Object.values(binding).some((value) => value !== null && (typeof value !== "string" || value.length > 256 || value.includes("\0"))))
        fail(400, "Invalid Agent host binding");
      if (request.nativeBindingVerified && hasNativeBinding(binding) && binding.environmentId &&
          binding.environmentId !== request.nativeEnvironmentId) fail(409, "Agent 工作区与本机环境不一致");
    }
    const result = await runStorageRequest(req, { actor: () => "hub:" + device.id + (req[deviceRequest] ? ":" + req[deviceRequest] : ""),
      writes: effect === "data", expectedRevision: effect === "data" ? expectedRevision : undefined },
    () => {
      const current = reauthenticate();
      if (current?.id !== device.id) fail(401, "Invalid Hub device credential");
      if (!current.canWrite && effect !== "read") throw storageError(403, "Hub device is read-only", "HUB_DEVICE_READ_ONLY");
      assertAgentEnvironment(device.id, request.nativeEnvironmentId);
      if (registration) registerAgentKey(device, req, registration);
    }, () => hostState(device.id, runtimeModule.threadFocusRoute.test(pathname)
      ? { threadFocusTarget: request.threadFocusTarget, nativeEnvironmentId: request.nativeEnvironmentId } : request));
    if (effect === "control" && result.status < 400 && runtimeModule.textRevisionRoute.test(pathname)) await storage.refreshProjection().catch(() => {});
    const body = parseRelayBody(raw);
    const turnBot = /^\/bots\/([a-f0-9-]{36})\/turn$/.exec(pathname)?.[1];
    const focusBot = request.method === "PUT" ? runtimeModule.threadFocusRoute.exec(pathname)?.[1] : null;
    const mirrorCandidate = request.localContextMirror === true && turnBot ? { botId: turnBot, environmentId: body.environmentId, threadId: body.threadId } :
      focusBot ? { botId: focusBot, environmentId: body?.environmentId, threadId: body?.threadId } : null;
    const mirrorTarget = mirrorCandidate && typeof mirrorCandidate.environmentId === "string" && typeof mirrorCandidate.threadId === "string" ? mirrorCandidate : null;
    let responseError;
    try { responseError = JSON.parse(result.body.toString()).error; } catch { /* Non-JSON responses do not settle a context boundary. */ }
    return { status: result.status, contentType: result.headers.get("content-type") ?? null,
      body: result.body.toString("base64"),
      ...(mirrorTarget && { hostContext: { ...hostContextSnapshot(device.id, mirrorTarget),
        settled: request.localContextMirror === true && (result.status < 400 || (result.status === 409 && responseError === "CONTEXT_ISOLATION_REQUIRED")) } }) };
  },
}) : null;
if (hub) storage.onChange(() => hub.notify());
await storage.start({ verifyThreadFocus: verifyAgentThreadFocus });
if (storage.replica) {
  const { blockedSchedules, scheduleScanErrors } = await storageScheduleStatus();
  if (blockedSchedules.length || scheduleScanErrors?.length) {
    const affected = blockedSchedules.map(({ kind, id }) => kind + "/" + id).concat(scheduleScanErrors ?? []);
    const warning = "REPLICA_SCHEDULES_BLOCKED: " + affected.join(", ") + ". " +
      "Reassign schedules to the Hub or set YOTILE_BOTS_CONFIRM_REPLICA_SCHEDULE_PAUSE=1 to acknowledge the pause.";
    if (process.env.YOTILE_BOTS_CONFIRM_REPLICA_SCHEDULE_PAUSE !== "1") {
      await routines.close();
      pipelineService?.close();
      diskCheck?.close();
      cleanup?.close();
      sleepScheduler.close();
      syncEngine.close();
      throw new Error(warning);
    }
    console.warn("[storage]", warning);
  }
}
kernel?.recover({ managed: (run) => {
  if (run.job.kind === "room") {
    const round = currentLocal().roomRounds?.[run.job.ownerId];
    return round?.active?.runId === run.runId || round?.finished?.runId === run.runId;
  }
  return run.job.kind === "routine" && ["dispatched", "receipt_confirmed"].includes(run.state) &&
    sqliteRoutineRuns().read().bots[run.job.ownerId]?.[run.job.id]?.active?.id === run.runId;
} });
const roomTimer = roomOrchestrator && setInterval(() => {
  void roomOrchestrator.tick().catch(() => console.warn("[kernel] 群聊轮询失败"));
}, 1000).unref();
const terminationTimer = kernel && setInterval(() => {
  try { kernel.pollFrozenRuns(interruptNativeRun); }
  catch { console.warn("[kernel] 无法核查已冻结的 T3 运行"); }
}, 1000).unref();
const deliveryTimer = deliveryQueue && setInterval(pollDeliveries, 1000).unref();
const server = http.createServer(sqliteHttp);

server.listen(port, "127.0.0.1", () =>
  console.log("Yotile Bots http://127.0.0.1:" + server.address().port),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    void routines.close();
    pipelineService?.close();
    diskCheck?.close();
    cleanup?.close();
    sleepScheduler.close();
    hub?.close();
    clearInterval(deliveryTimer);
    clearInterval(roomTimer);
    clearInterval(terminationTimer);
    for (const stream of activeRoomStreams) stream.end();
    void roomOrchestrator?.close();
    syncEngine.close();
    server.close();
    server.closeIdleConnections();
  });
