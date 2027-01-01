import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { exportSnapshot, readTree, snapshotDestination, validateSnapshot } from "./migration.mjs";
import { assertDisjoint, replaceDirectoryAsync } from "./materializer.mjs";
import { storageError } from "./errors.mjs";

const run = promisify(execFile);
const backupName = /^yotile-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-f0-9-]+\.db$/;
const snapshotFile = ".yotile-snapshot.json";
const retention = 14;
const safeRef = /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9/_.-]*$/;

export function safeGitRemote(remote) {
  if (typeof remote !== "string" || !remote || /^-|[\x00-\x20]|::/.test(remote)) return false;
  if (path.isAbsolute(remote)) return true;
  const url = URL.parse(remote);
  if (url) return ["https:", "ssh:", "file:"].includes(url.protocol) && !url.password && !url.search && !url.hash &&
    (!url.username || (url.protocol === "ssh:" && url.username === "git"));
  return /^git@[\w.-]+:[\w./-]+$/.test(remote);
}

async function git(root, ...args) {
  try {
    return await run("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", ...args], {
      timeout: 60_000, maxBuffer: 2_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    throw storageError(503, "Snapshot Git operation failed: " + args[0], error.code === 1 ? "GIT_EXIT_1" : "SNAPSHOT_GIT_FAILED");
  }
}

const backupFiles = (directory) => fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && backupName.test(entry.name)).map(({ name }) => name).sort().reverse() : [];

export function hotBackup(repo, directory, { keep = retention } = {}) {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new TypeError("Invalid backup retention");
  assertDisjoint(repo.filename, directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = "yotile-" + new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID() + ".db";
  const dir = fs.mkdtempSync(path.join(directory, ".yotile-backup-"));
  const pending = path.join(dir, name);
  const file = path.join(directory, name);
  try {
    repo.vacuumInto(pending);
    const fd = fs.openSync(pending, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(pending, file);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const previous = backupFiles(directory).filter((entry) => entry !== name);
  for (const old of previous.slice(keep - 1)) fs.rmSync(path.join(directory, old), { force: true });
  return { at: Date.now(), file };
}

const snapshotTask = fileURLToPath(new URL("./snapshot-task.mjs", import.meta.url));

async function runSnapshotTask(signal, ...args) {
  signal.throwIfAborted();
  const { stdout } = await run(process.execPath, [snapshotTask, ...args], {
    env: {}, signal, timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024,
  });
  const { result, error, status, code } = JSON.parse(stdout);
  if (error) throw storageError(status ?? 500, error, code);
  return result;
}

async function backupOnDisk(filename, directory, signal, assertPublishable) {
  assertDisjoint(filename, directory);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const name = "yotile-" + new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID() + ".db";
  const dir = await fs.promises.mkdtemp(path.join(directory, ".yotile-backup-"));
  const pending = path.join(dir, name);
  const file = path.join(directory, name);
  try {
    await runSnapshotTask(signal, "vacuum", filename, pending);
    const fd = await fs.promises.open(pending, "r");
    try { await fd.sync(); } finally { await fd.close(); }
    assertPublishable();
    fs.renameSync(pending, file);
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  const previous = backupFiles(directory).filter((entry) => entry !== name);
  for (const old of previous.slice(retention - 1)) await fs.promises.rm(path.join(directory, old), { force: true });
  return { at: Date.now(), file };
}

export function createSnapshotBackup({ repo, directory, outDir, remote, ref = "refs/heads/yotile-v2-snapshot",
  intervalMs = 86_400_000, debounceMs = 1500, preserveGit = Boolean(remote), canPublish = () => true }) {
  if (remote && (!outDir || !safeGitRemote(remote) || !safeRef.test(ref))) throw new TypeError("Invalid snapshot Git configuration");
  const controller = new AbortController();
  let running, pending, closed = false, dirty = false, lastError = null, commit = null, publishedRevision = null;
  let remoteState = remote ? "pending" : "unconfigured";
  if (outDir && preserveGit && fs.lstatSync(path.join(outDir, ".git"), { throwIfNoEntry: false })?.isDirectory()) {
    void git(outDir, "rev-parse", "HEAD").then(({ stdout }) => { commit ??= stdout.trim(); }, () => {});
  }
  const previous = backupFiles(directory)[0];
  let lastBackup = previous ? { file: path.join(directory, previous), at: fs.statSync(path.join(directory, previous)).mtimeMs } : null;

  function assertPublishable() {
    controller.signal.throwIfAborted();
    if (!canPublish()) throw storageError(409, "Snapshot publishing is paused");
  }

  async function once() {
    assertPublishable();
    const { filename } = repo;
    lastBackup = filename === ":memory:" ? hotBackup(repo, directory) : await backupOnDisk(filename, directory, controller.signal, assertPublishable);
    if (!outDir) return;
    assertPublishable();
    let manifest;
    if (filename === ":memory:") manifest = exportSnapshot(repo, outDir, { preserveGit });
    else {
      assertDisjoint(filename, outDir);
      manifest = await replaceDirectoryAsync(outDir, (staging, previous) =>
        runSnapshotTask(controller.signal, "export", lastBackup.file, staging, previous, String(preserveGit)),
        { ...snapshotDestination(outDir, { preserveGit }), beforeCommit: assertPublishable });
    }
    publishedRevision = manifest.revision;
    if (!remote) return;
    await git(outDir, "init", "--quiet");
    // Stage only the generated snapshot and its tracked deletions. Ignore rules in the data tree
    // are part of the export and cannot omit projected files from disaster recovery.
    await git(outDir, "add", "-u");
    const keys = manifest.files.map(({ key }) => key).concat(snapshotFile);
    for (let i = 0; i < keys.length; i += 128)
      await git(outDir, "--literal-pathspecs", "add", "-f", "--", ...keys.slice(i, i + 128));
    let changed = false;
    try { await git(outDir, "diff", "--cached", "--quiet", "--exit-code"); }
    catch (error) { if (error.code !== "GIT_EXIT_1") throw error; changed = true; }
    if (changed) await git(outDir, "-c", "user.name=Yotile Snapshot", "-c", "user.email=yotile@localhost",
      "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Yotile snapshot " + manifest.revision);
    commit = (await git(outDir, "rev-parse", "HEAD")).stdout.trim();
    assertPublishable();
    await git(outDir, "push", "--quiet", "--", remote, "HEAD:" + ref);
    remoteState = "pushed";
  }

  function sync() {
    if (closed) return Promise.resolve();
    if (!running) {
      dirty = false;
      running = once().then(() => { lastError = null; }, (error) => {
        lastError = error.status ? error.message : "Snapshot backup failed";
        if (remote) remoteState = "error";
        throw error;
      }).finally(() => {
        running = null;
        if (dirty) schedule();
      });
    }
    return running;
  }
  function scheduledSync() {
    pending = null;
    if (!running) void sync().catch(() => {});
    else dirty = true;
  }
  function schedule() {
    if (closed) return;
    clearTimeout(pending);
    pending = setTimeout(scheduledSync, debounceMs).unref();
  }
  const timer = setInterval(scheduledSync, intervalMs).unref();
  return { sync, schedule, status: () => ({ lastBackup, lastError, running: Boolean(running) }),
    overview: () => ({ backups: { latestAt: lastBackup?.at ?? null, count: backupFiles(directory).length, keep: retention },
      snapshot: { configured: Boolean(outDir), remoteState, commit, revision: publishedRevision }, lastError }),
    close() { closed = true; controller.abort(); clearInterval(timer); clearTimeout(pending); } };
}

export async function followSnapshot(repo, { source, remote, ref = "refs/heads/yotile-v2-snapshot", tempDirectory,
  apply = (docs, revision) => repo.replaceSnapshot(docs, { actor: "snapshot:follower", upstreamRevision: revision }) } = {}) {
  if (!remote && !source) throw storageError(503, "Snapshot follower source is not configured");
  let staging;
  try {
    if (remote) {
      if (!safeGitRemote(remote) || !safeRef.test(ref)) throw new TypeError("Invalid snapshot Git configuration");
      staging = fs.mkdtempSync(path.join(tempDirectory, "yotile-follow-"));
      await git(staging, "init", "--quiet");
      await git(staging, "fetch", "--quiet", "--depth=1", "--no-tags", "--", remote, ref);
      await git(staging, "checkout", "--quiet", "--detach", "FETCH_HEAD");
      source = staging;
    }
    const file = path.join(source, snapshotFile);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw storageError(409, "Snapshot manifest is missing");
    const manifest = JSON.parse(fs.readFileSync(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
    const documents = readTree(source);
    const revision = validateSnapshot(manifest, documents);
    await apply(documents, revision);
    const commit = staging || fs.lstatSync(path.join(source, ".git"), { throwIfNoEntry: false }) ?
      await git(source, "rev-parse", "HEAD").then(({ stdout }) => stdout.trim(), () => null) : null;
    return { revision, commit };
  } finally { if (staging) fs.rmSync(staging, { recursive: true, force: true }); }
}
