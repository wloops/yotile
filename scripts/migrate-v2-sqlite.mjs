import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { Repository, digest } from "../daemon/storage/repository.mjs";
import { importFromTree, verifyParity, exportSnapshot, readTree, legacyMediaDocuments } from "../daemon/storage/migration.mjs";
import { scanScheduleOwnership, readScheduleDevice } from "../daemon/storage/schedule-ownership.mjs";
import { assertDisjoint } from "../daemon/storage/materializer.mjs";

const { values: args } = parseArgs({ options: {
  rehearsal: { type: "boolean" }, execute: { type: "boolean" }, "bots-dir": { type: "string" }, "db-path": { type: "string" },
  "yotile-dir": { type: "string" }, "pipeline-state": { type: "string" }, "backup-dir": { type: "string" }, "media-dir": { type: "string" },
  "hub-device-id": { type: "string" }, "local-state": { type: "string" }, "pipelines-config": { type: "string" },
} });
const home = path.resolve(args["yotile-dir"] ?? path.join(os.homedir(), ".yotile"));
const source = path.resolve(args["bots-dir"] ?? path.join(home, "bots"));
const moments = path.resolve(args["pipeline-state"] ?? path.join(os.homedir(), ".local/state/feedback-pipeline/state.json"));
const filename = path.resolve(args["db-path"] ?? process.env.YOTILE_BOTS_DB_PATH ?? path.join(home, "yotile.db"));
const backupRoot = path.resolve(args["backup-dir"] ?? path.join(path.dirname(home), ".yotile-v2-migration-backups"));
const media = path.resolve(args["media-dir"] ?? path.join(path.dirname(source), "room-media"));
const marker = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const treeSignature = (dir, mediaDir) => digest(JSON.stringify([...readTree(dir), ...legacyMediaDocuments(dir, mediaDir)]
  .map(({ key, kind, digest }) => [key, kind, digest]).sort()));

function scheduleOwnership(repo) {
  const state = path.resolve(args["local-state"] ?? process.env.YOTILE_BOTS_LOCAL_STATE ?? path.join(home, "local.json"));
  const pipelineFile = path.resolve((args["pipelines-config"] ?? process.env.YOTILE_BOTS_PIPELINES_CONFIG ?? path.join(home, "pipelines.json"))
    .replace(/^~(?=\/)/, os.homedir()));
  const hubDeviceId = args["hub-device-id"] ?? process.env.YOTILE_BOTS_HUB_DEVICE_ID ?? readScheduleDevice(state);
  return scanScheduleOwnership({ repo, home: os.homedir(), pipelineFile, hubDeviceId });
}

function repository(file) { return new Repository(new SQLiteAdapter(file)); }
function verified(repo, dir, mediaDir) {
  const parity = verifyParity(repo, dir, { mediaDir });
  if (!parity.ok) throw Object.assign(new Error("Parity verification failed"), { parity });
  return parity;
}

async function rehearsal() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-v2-rehearsal-"));
  const original = treeSignature(source, media);
  let a, b;
  try {
    const one = path.join(work, "source-a"), two = path.join(work, "source-b");
    for (const copy of [one, two]) fs.cpSync(source, copy, { recursive: true, verbatimSymlinks: true,
      filter: (file) => path.basename(file) !== ".git" });
    const mediaCopy = path.join(work, "media");
    if (marker(media)) fs.cpSync(media, mediaCopy, { recursive: true, verbatimSymlinks: true });
    if (treeSignature(one, mediaCopy) !== original || treeSignature(two, mediaCopy) !== original) throw new Error("Source changed while making rehearsal copies");
    a = repository(path.join(work, "a.db"));
    b = repository(path.join(work, "b.db"));
    importFromTree(a, one, { actor: "migration:rehearsal", mediaDir: mediaCopy });
    const first = verified(a, one, mediaCopy);
    const snapshot = path.join(work, "snapshot");
    exportSnapshot(a, snapshot);
    importFromTree(b, snapshot, { actor: "migration:rehearsal" });
    const second = verified(b, two, mediaCopy);
    const schedules = await scheduleOwnership(a);
    const sourceUnchanged = treeSignature(source, media) === original;
    if (!sourceUnchanged) throw new Error("Source changed during rehearsal");
    return { mode: "rehearsal", ...first, secondCopy: second.ok, roundTrip: true, sourceUnchanged, ...schedules };
  } finally {
    a?.close(); b?.close(); fs.rmSync(work, { recursive: true, force: true });
  }
}

async function execute() {
  assertDisjoint(filename, source);
  assertDisjoint(backupRoot, home);
  assertDisjoint(backupRoot, source);
  assertDisjoint(backupRoot, moments);
  if ([filename, filename + "-wal", filename + "-shm", filename + "-journal"].some(marker))
    throw new Error("Destination database already exists. Use a new path for an initial migration.");
  const momentInfo = marker(moments);
  if (momentInfo && !momentInfo.isFile()) throw new Error("Feedback Pipeline state must be a regular file");
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const backup = fs.mkdtempSync(path.join(backupRoot, new Date().toISOString().replaceAll(":", "-") + "-"));
  fs.cpSync(home, path.join(backup, "yotile"), { recursive: true, verbatimSymlinks: true });
  const relative = path.relative(home, source);
  const copiedSource = !relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) ?
    path.join(backup, "yotile", relative) : path.join(backup, "bots");
  if (copiedSource === path.join(backup, "bots")) fs.cpSync(source, copiedSource, { recursive: true, verbatimSymlinks: true });
  const copiedMedia = path.join(backup, "room-media");
  if (marker(media)) fs.cpSync(media, copiedMedia, { recursive: true, verbatimSymlinks: true });
  if (momentInfo) fs.copyFileSync(moments, path.join(backup, "feedback-pipeline-state.json"), fs.constants.COPYFILE_EXCL);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(path.dirname(filename), ".yotile-migration-"));
  let repo;
  try {
    const staged = path.join(staging, "yotile.db");
    repo = repository(staged);
    importFromTree(repo, copiedSource, { actor: "migration:execute", mediaDir: copiedMedia });
    const schedules = await scheduleOwnership(repo);
    const parity = verified(repo, source, media);
    repo.close(); repo = null;
    // Link installation has O_EXCL semantics. No existing database or source is modified.
    fs.linkSync(staged, filename);
    fs.unlinkSync(staged);
    return { mode: "execute", backup, database: filename, pipelineStateBackedUp: Boolean(momentInfo), ...parity, ...schedules };
  } catch (error) {
    error.backup = backup;
    throw error;
  } finally { repo?.close(); fs.rmSync(staging, { recursive: true, force: true }); }
}

try {
  if (Boolean(args.rehearsal) === Boolean(args.execute)) throw new Error("Choose exactly one of --rehearsal or --execute");
  console.log(JSON.stringify(await (args.rehearsal ? rehearsal() : execute()), null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.status || error.parity || !error.code ? error.message : "Migration failed",
    ...(error.parity ? { parity: error.parity } : {}), ...(error.backup ? { backup: error.backup } : {}) }));
  process.exitCode = 1;
}
