import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { MAX_RULE_CHARS } from "../daemon/context-rules.mjs";
import { createContextV1 } from "../daemon/context-v1.mjs";
import { botModelOptions } from "../daemon/bot-model-options.mjs";
import { createDeliveryService } from "../daemon/delivery/service.mjs";
import { createProjectsStore } from "../daemon/projects-store.mjs";
import { createRoomStore } from "../daemon/rooms-store.mjs";
import { createSpacesStore } from "../daemon/spaces-store.mjs";
import { writeDailyNote, writeWorkingState } from "../daemon/memory-store.mjs";
import { assertDisjoint } from "../daemon/storage/materializer.mjs";
import { assertSnapshotDestination, exportSnapshot } from "../daemon/storage/migration.mjs";
import { createStorageRuntime, sqliteMode, sqlitePath } from "../daemon/storage/runtime.mjs";
import { Repository, treePath, UUID, validateWritePayload } from "../daemon/storage/repository.mjs";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { storageError } from "../daemon/storage/errors.mjs";

const actor = "governance:owner-cli";
const options = Object.fromEntries([
  "db-path", "bots-dir", "id", "bot", "project", "space", "owner", "version", "collaborators-file", "patch-file",
  "content", "content-file", "expected-revision", "path", "date", "out-dir", "snapshot-dir",
  "delivery-file", "issue-ref", "issue-title", "source-kind", "issue-url", "scope-summary", "acceptance-criteria",
].map((name) => [name, { type: "string" }]));
for (const name of ["confirm", "soft-archive", "confirm-cross-space", "preserve-git", "high-risk"]) options[name] = { type: "boolean" };
const deliveryOptions = new Map([
  ["list-projects", []],
  ["set-project-delivery", ["project", "delivery-file", "expected-revision"]],
  ["create-delivery-run", ["project", "issue-ref", "issue-title", "source-kind", "issue-url", "high-risk", "scope-summary", "acceptance-criteria"]],
]);
const commands = new Set(["status", "transfer-project", "set-collaborators", "remove-bot", "update-bot", "update-space",
  "update-shared", "update-playbook", "append-note", "set-state", "set-skill", "export-snapshot", ...deliveryOptions.keys()]);
const fail = (status, message) => { throw storageError(status, message); };

function id(value) {
  if (!UUID.test(value ?? "")) fail(400, "Provide a valid UUID");
  return value;
}
function version(value) {
  if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) fail(400, "Provide an explicit --version from status");
  return Number(value);
}
function readInput(file, { maxBytes = 512_000, allowStdin = false } = {}) {
  const stdin = allowStdin && file === "-";
  const invalidFile = "Provide a regular input file of at most " + maxBytes + " bytes";
  let fd = 0;
  if (!stdin) {
    const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes) fail(400, invalidFile);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  }
  const buffer = Buffer.alloc(maxBytes + 1);
  let length = 0;
  try {
    if (!stdin && !fs.fstatSync(fd).isFile()) fail(400, invalidFile);
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
  } finally { if (!stdin) fs.closeSync(fd); }
  if (length > maxBytes) fail(400, stdin ? "Stdin input exceeds " + maxBytes + " bytes" : invalidFile);
  const bytes = buffer.subarray(0, length);
  const content = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(content).equals(bytes)) fail(400, "Input must be UTF-8 text");
  validateWritePayload({ content });
  return content;
}
function ruleInput(args) {
  const { content, "content-file": file } = args;
  if ((content === undefined) === (file === undefined)) fail(400, "Provide exactly one of --content or --content-file");
  if (file !== undefined) return readInput(file, { maxBytes: MAX_RULE_CHARS * 3, allowStdin: true });
  validateWritePayload({ content });
  return content;
}
function jsonInput(file, options) {
  const text = readInput(file, options);
  try { return JSON.parse(text); } catch { fail(400, "Input JSON is invalid"); }
}
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); }
function patchObject(value, allowed) {
  if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).some((key) => !allowed.includes(key)))
    fail(400, "Unsupported patch fields");
  return value;
}
function text(value, max, required = false) {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0") || value.length > max || (required && !value.trim()))
    fail(400, "Invalid text field");
  return value;
}

function listProjects(filename) {
  const adapter = new SQLiteAdapter(filename, { readOnly: true });
  const repo = new Repository(adapter);
  try {
    return adapter.read(() => {
      if (repo.get("meta", "upstreamRevision")) fail(403, "Governance requires the authoritative local database");
      return repo.list("projects").map(({ id, owner_bot_id, status }) => {
        const { content, digest: revision } = repo.getDocument("_projects/" + id + "/project.json");
        const { name, delivery = null } = JSON.parse(Buffer.from(content).toString("utf8"));
        return { id, name, ownerBotId: owner_bot_id, status, revision, delivery };
      });
    });
  } finally { repo.close(); }
}

let storage;
async function run() {
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length - 1 && argv[index] !== "--"; index++) {
    // Keep dash-prefixed Markdown (including frontmatter) together as one option value.
    if (argv[index] === "--content" && /^-\S*\s/.test(argv[index + 1]))
      argv.splice(index, 2, "--content=" + argv[index + 1]);
  }
  const { positionals: [command, ...extra], values: args } = parseArgs({ args: argv, options, allowPositionals: true });
  if (extra.length || !commands.has(command) || !args.confirm) fail(400, "Choose a governance command and provide --confirm");
  if (deliveryOptions.has(command)) {
    const allowed = ["confirm", "db-path", "bots-dir", ...deliveryOptions.get(command)];
    for (const key of Object.keys(args)) if (!allowed.includes(key)) fail(400, "Unsupported option for " + command + ": --" + key);
  }
  const updateRule = command === "update-shared" || command === "update-playbook";
  const updateDelivery = command === "set-project-delivery";
  if (!updateRule && !updateDelivery && (args.content !== undefined || args["expected-revision"] !== undefined))
    fail(400, "--content requires a rule update; --expected-revision requires a rule or delivery policy update");
  if (updateRule && args.version !== undefined) fail(400, "Use --expected-revision for rules instead of --version");
  if (command === "update-shared" && args.id !== undefined) fail(400, "--id is only for update-playbook");
  if (command === "update-playbook" && (!args.id || args.id === "shared")) fail(400, "Provide a valid playbook --id");
  const mode = sqliteMode();
  if (mode === "agent" || mode === "snapshot-follower") fail(403, "Governance requires the authoritative local database");
  const env = { ...process.env, YOTILE_BOTS_MODE: "standalone", ...(args["db-path"] ? { YOTILE_BOTS_DB_PATH: args["db-path"] } : {}) };
  const publicRoot = path.resolve(args["bots-dir"] ?? process.env.YOTILE_BOTS_DIR ?? path.join(os.homedir(), ".yotile/bots"));
  if (command === "list-projects") return { projects: listProjects(sqlitePath("standalone", env, publicRoot)) };
  const localStateFile = path.resolve(process.env.YOTILE_BOTS_LOCAL_STATE ?? path.join(path.dirname(publicRoot), "local.json"));
  const local = fs.existsSync(localStateFile) ? JSON.parse(fs.readFileSync(localStateFile, "utf8")) : {};
  const ledger = local.memoryV1?.readMode === "project" ? local.memoryV1.ledger ?? [] : [];
  if (local.memoryV1?.paused && !["status", "export-snapshot"].includes(command)) fail(409, "Governance writes are paused during migration");
  const ruleContent = updateRule ? ruleInput(args) : undefined;
  const delivery = updateDelivery ? jsonInput(args["delivery-file"], { allowStdin: true }) : undefined;
  storage = createStorageRuntime({ publicRoot, localStateFile, env });
  const { root, repo } = storage;
  const spaces = createSpacesStore(root);
  const getSyncStatus = () => ({ enabled: false });
  const projects = createProjectsStore({ root, spaceStore: spaces, writesEnabled: true, getSyncStatus, scheduleSync() {} });
  const rooms = createRoomStore({ root, spaceStore: spaces, getBotMap: () => new Map(), getLocalRooms: () => ({}) });
  const context = createContextV1({ root });
  storage.setProjection((id) => context.stableCore({ bot: JSON.parse(fs.readFileSync(path.join(root, id, "bot.json"), "utf8")) }));
  if (command === "create-delivery-run") {
    const projectId = id(args.project);
    const service = createDeliveryService({ storage, projectStore: projects, getSyncStatus, writesEnabled: true });
    const body = {
      issueRef: args["issue-ref"], issueTitle: args["issue-title"], sourceKind: args["source-kind"] ?? "manual",
      issueUrl: args["issue-url"], highRisk: args["high-risk"], scopeSummary: args["scope-summary"],
      acceptanceCriteria: args["acceptance-criteria"],
    };
    validateWritePayload(body);
    // Delivery creation owns its SQLite write transaction and rechecks authorization there.
    return storage.transact(() => ({ run: service.create(projectId, { actor, scope: () => [projects.read(projectId).ownerBotId] }, body) }), { actor });
  }
  const outputDir = args["snapshot-dir"] ?? (command === "export-snapshot" ? args["out-dir"] : undefined);
  if (command === "export-snapshot" && !outputDir) fail(400, "Provide --out-dir");
  const snapshotOptions = { preserveGit: args["preserve-git"] === true };
  if (outputDir) {
    assertDisjoint(publicRoot, outputDir);
    assertSnapshotDestination(outputDir, snapshotOptions);
  }
  const auditRead = () => repo.changeDocuments({ actor, operation: command });
  const entity = (table, id) => {
    const row = repo.get(table, id);
    if (!row) fail(404, "Unknown entity");
    if (row.version !== version(args.version)) fail(409, "Entity version changed");
    return row;
  };
  const botId = () => id(args.bot ?? args.id);
  const botDir = () => path.join(root, botId());
  const assertBot = (relative) => {
    const bot = repo.get("bots", botId());
    if (bot?.status !== "active") fail(404, "Unknown active Bot");
    if (ledger.some((entry) => entry.botId === botId() && (!relative || entry.sourceFile === botId() + "/" + relative)))
      fail(409, "Memory source has moved to a project");
    return bot;
  };
  const checkFile = (key) => {
    if (!treePath(key)) fail(400, "Invalid Bot file path");
    validateWritePayload({ path: key });
    const row = repo.getDocument(key);
    if ((row?.version ?? 0) !== version(args.version)) fail(409, "File version changed");
    if (row && row.kind !== "text") fail(409, "Expected an ordinary UTF-8 file");
    return row;
  };
  let result;
  if (command === "status") {
    auditRead();
    result = { ...storage.status(), bots: repo.list("bots").map(({ id, status, version }) => ({ id, status, version })),
      projects: repo.list("projects").map(({ id, version, owner_bot_id }) => ({ id, version, ownerBotId: owner_bot_id })),
      spaces: repo.list("spaces").map(({ id, version }) => ({ id, version })),
      documents: repo.documents().map(({ key, version }) => ({ path: key, version })) };
  } else if (command === "export-snapshot") {
    auditRead();
    result = { exported: exportSnapshot(repo, outputDir, snapshotOptions).revision };
  } else {
    const mutate = () => {
      switch (command) {
        case "update-shared":
        case "update-playbook": {
          const ruleId = command === "update-shared" ? "shared" : args.id;
          const { content, ...rule } = context.rules.write(ruleId, {
            content: ruleContent, confirmed: args.confirm,
            expectedRevision: args["expected-revision"] ?? context.rules.read(ruleId).revision,
          });
          const key = ruleId === "shared" ? "SHARED.md" : "_playbooks/" + ruleId + ".md";
          return { ...rule, path: path.join(publicRoot, key), daemonRestartRequired: false };
        }
        case "transfer-project":
        case "set-collaborators": {
          const projectId = id(args.project ?? args.id);
          const row = entity("projects", projectId);
          const who = id(args.bot);
          if (who !== row.owner_bot_id) fail(403, "Only the current owner can change project grants");
          const previous = projects.allowed(projectId, who);
          const next = command === "transfer-project" ? { ownerBotId: id(args.owner),
            collaborators: previous.collaborators.filter(({ botId }) => botId !== args.owner) } :
            { collaborators: jsonInput(args["collaborators-file"]) };
          const url = new URL("/bots/projects/" + projectId, "http://localhost");
          projects.request(who, "PATCH", url, { botId: who, confirmed: true, confirmAccess: true,
            confirmCrossSpace: args["confirm-cross-space"] === true, revision: previous.revision, project: next });
          return { project: projectId };
        }
        case "set-project-delivery": {
          const projectId = id(args.project);
          const previous = projects.read(projectId);
          const url = new URL("/bots/projects/" + projectId, "http://localhost");
          const updated = projects.request(previous.ownerBotId, "PATCH", url, { botId: previous.ownerBotId, confirmed: true,
            revision: args["expected-revision"] ?? previous.revision, project: { delivery } });
          return { projectId, revision: updated.revision, delivery: updated.delivery };
        }
        case "remove-bot": {
          assertBot(); entity("bots", botId()); projects.assertUnreferenced({ botId: botId() });
          rooms.removeBotFromRooms(botId());
          if (args["soft-archive"]) {
            const file = path.join(botDir(), "bot.json");
            writeJson(file, { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "archived" });
          } else fs.rmSync(botDir(), { recursive: true });
          return { bot: botId(), archived: Boolean(args["soft-archive"]) };
        }
        case "update-space": {
          const space = id(args.space ?? args.id);
          entity("spaces", space);
          const previous = spaces.readDoc(space, { strict: true });
          const patch = patchObject(jsonInput(args["patch-file"]), ["name", "color", "order", "content"]);
          spaces.update(space, { ...patch, revision: previous.revision });
          return { space };
        }
        case "update-bot": {
          const row = entity("bots", botId());
          if (row.status !== "active") fail(409, "Archived Bot is read-only");
          const patch = patchObject(jsonInput(args["patch-file"]), ["name", "color", "icon", "pinned", "defaultModel", "defaultRuntimeMode", "spaceId", "instructions"]);
          const { instructions, ...profile } = patch;
          for (const key of ["name", "icon"]) if (key in profile) profile[key] = text(profile[key], key === "name" ? 100 : 128, true).trim();
          if ("pinned" in profile && typeof profile.pinned !== "boolean") fail(400, "Invalid pinned profile flag");
          if ("color" in profile && !/^#[0-9a-f]{6}$/i.test(profile.color)) fail(400, "Invalid Bot color");
          if ("defaultRuntimeMode" in profile && ![null, "approval-required", "auto-accept-edits", "auto", "full-access"].includes(profile.defaultRuntimeMode))
            fail(400, "Invalid runtime mode");
          if ("defaultModel" in profile && profile.defaultModel !== null) {
            const model = patchObject(profile.defaultModel, ["instanceId", "model", "options"]);
            text(model.instanceId, 256, true); text(model.model, 1024, true);
            profile.defaultModel = { ...model, options: botModelOptions(model.options, { validate: true }) };
          }
          if ("spaceId" in profile && profile.spaceId !== row.space_id) {
            if (!args["confirm-cross-space"]) fail(403, "Space reassignment requires --confirm-cross-space");
            spaces.validateSpaceId(profile.spaceId); projects.assertUnreferenced({ botId: botId() });
          }
          const file = path.join(botDir(), "bot.json");
          if (Object.keys(profile).length) writeJson(file, { ...JSON.parse(fs.readFileSync(file, "utf8")), ...profile });
          if (instructions !== undefined) fs.writeFileSync(path.join(botDir(), "INSTRUCTIONS.md"), text(instructions, 256_000), { mode: 0o600 });
          return { bot: botId() };
        }
        case "append-note": {
          const date = args.date;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) fail(400, "Provide a note date as YYYY-MM-DD");
          const rel = "memory/" + date + ".md";
          assertBot(rel);
          const prev = checkFile(botId() + "/" + rel);
          const body = readInput(args["content-file"]);
          const before = prev ? Buffer.from(prev.content).toString() : "";
          writeDailyNote(botDir(), date, before + (before && !before.endsWith("\n") ? "\n" : "") + body, prev?.digest);
          return { path: rel };
        }
        case "set-state": {
          const rel = "STATE.md";
          assertBot(rel);
          const prev = checkFile(botId() + "/" + rel);
          writeWorkingState(botDir(), readInput(args["content-file"]), prev?.digest);
          return { path: rel };
        }
        case "set-skill": {
          const rel = args.path;
          if (typeof rel !== "string" || !/^\.agents\/skills\/[^/]+\/.+/.test(rel)) fail(400, "Use a file under .agents/skills");
          assertBot(rel); checkFile(botId() + "/" + rel);
          const file = path.join(botDir(), rel);
          const content = readInput(args["content-file"]);
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, content, { mode: 0o600 });
          return { path: rel };
        }
      }
    };
    result = await storage.transact(mutate, { writes: true, actor, operation: command });
    if (updateRule || updateDelivery) {
      const { projectionError } = storage.status();
      if (updateRule) result.mirrorEnabled = env.YOTILE_BOTS_COMPAT_MIRROR !== "0";
      if (projectionError) result.projectionError = projectionError;
    }
    if (outputDir) result.snapshotRevision = exportSnapshot(repo, outputDir, snapshotOptions).revision;
    if (!updateDelivery) result.latestRevision = repo.latestRevision();
  }
  return result;
}

try {
  console.log(JSON.stringify({ ok: true, ...await run() }));
} catch (error) {
  const message = error.status || error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" ? error.message : "Governance operation failed";
  console.error(JSON.stringify({ ok: false, error: message, ...(error.status && error.code && { code: error.code }) }));
  process.exitCode = 1;
} finally { storage?.syncEngine.close(); }
