import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { collectCleanupEvidence, createCleanupInspector } from "../daemon/maintenance/cleanup-evidence.mjs";
import { startCleanupService } from "../daemon/maintenance/cleanup-service.mjs";
import { createAssetLifecycle } from "../daemon/maintenance/lifecycle.mjs";
import { cleanupReportJson } from "../daemon/maintenance/cleanup-report.mjs";
import { processReferences } from "../daemon/maintenance/cleanup-recovery.mjs";
import { createSchema } from "../daemon/storage/schema.mjs";

const host = "cleanup-fixture-host";
const projectId = "fixture-project";
const now = Date.parse("2026-12-31T12:00:00Z");
const settled = "2026-12-20T12:00:00Z";
// The fixture owns the entire Git graph and controls all projection writes.
const processes = { readProcesses: async () => ({ verified: true, paths: [], commands: [] }) };
const mkdir = (dir) => { fs.mkdirSync(dir, { recursive: true }); return dir; };
const record = (data, file, kind = "worktree") => data.assets.find((item) => item.path === file && item.kind === kind);
const reason = (item, code) => item.reasons.some((test) => test.code === code);
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function init(dir) {
  mkdir(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Cleanup Fixture");
  git(dir, "config", "user.email", "cleanup@example.invalid");
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\nt3code/\nt3code.backup-*/\n.git-secret\n");
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"fixture","scripts":{"build":"node build.mjs"}}\n');
  fs.writeFileSync(path.join(dir, "package-lock.json"), '{"name":"fixture","lockfileVersion":3,"packages":{"":{"name":"fixture"}}}\n');
  git(dir, "add", ".");
  git(dir, "commit", "-m", "fixture main");
  git(dir, "remote", "add", "origin", "https://example.invalid/fixture/source.git");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
}

export function cleanupEvidenceFixture(t, clock = now) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-cleanup-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const t3 = mkdir(path.join(home, ".t3/userdata"));
  fs.writeFileSync(path.join(t3, "environment-id"), host);
  const database = path.join(t3, "statev2.sqlite");
  const db = new DatabaseSync(database);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;" +
    "CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);" +
    "CREATE TABLE projection_threads(thread_id TEXT);" +
    "CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,project_id TEXT,archived_at TEXT,deleted_at TEXT,payload_json TEXT);" +
    "CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT,run_id TEXT,status TEXT,ordinal INTEGER);");
  const repo = path.join(home, "fixture source");
  init(repo);
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(projectId, repo);
  const root = mkdir(path.join(home, ".t3/worktrees/fixture"));
  const options = { home, host, now: clock, env: {} };
  function thread(id, file, payload = {}, archivedAt = null, deletedAt = null, ownerProject = projectId) {
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(id, ownerProject, archivedAt, deletedAt,
      JSON.stringify({ worktreePath: file, settledAt: settled, settledOverride: "settled", unsettledAt: null, ...payload }));
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 'completed', 1)").run(id, id + "-run");
  }
  function tree(name, payload) {
    const file = path.join(root, name);
    git(repo, "worktree", "add", "-b", name, file, "HEAD");
    thread(name, file, payload);
    return file;
  }
  return { home, database, db, options, repo, tree, thread, scan: () => collectCleanupEvidence(options, processes),
    inspect: createCleanupInspector(options, processes) };
}

function metadata(files) {
  return files.map((file) => {
    const stat = fs.statSync(file, { bigint: true });
    return [file, stat.ino, stat.size, stat.mtimeNs, fs.readFileSync(file).toString("base64")];
  });
}

function reversedGitReferences(f) {
  const backup = path.join(f.repo, "t3code.backup-1700000000");
  init(backup);
  const consumer = f.tree("consumer", { settledAt: null });
  git(backup, "worktree", "add", "--detach", path.join(consumer, "t3code"), "HEAD");
  const provider = f.tree("provider");
  const providerRepo = path.join(provider, "t3code");
  init(providerRepo);
  const alternate = f.tree("alternate");
  const alternateRepo = path.join(alternate, "t3code");
  init(alternateRepo);
  fs.writeFileSync(path.join(alternateRepo, ".git/objects/info/alternates"), path.join(providerRepo, ".git/objects") + "\n");
  return { provider, backup };
}

test("PM-091 deleted project repositories still protect their Git object providers", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const provider = f.tree("provider");
  const consumer = path.join(f.home, "deleted-project");
  init(consumer);
  const nested = path.join(provider, "t3code");
  init(nested);
  fs.writeFileSync(path.join(consumer, ".git/objects/info/alternates"), path.join(consumer, "missing-objects") + "\n" + path.join(nested, ".git/objects") + "\n");
  f.db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, ?)").run("deleted", consumer, settled);
  const data = await f.scan();
  assert.ok(reason(record(data, provider), "git_reverse_dependency"));
  assert.equal(record(data, provider).grade, "red");
  assert.equal(data.projects.length, 1);
  assert.ok(data.issues.some((issue) => issue.includes("Git alternates unavailable")));
});

test("PM-091 Git config cannot conceal untracked files or executable changes", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("case-conflict");
  git(tree, "config", "core.ignorecase", "true");
  const hidden = path.join(tree, "PACKAGE.json");
  const caseSensitive = !fs.existsSync(hidden);
  if (caseSensitive) fs.writeFileSync(hidden, "local work");
  git(tree, "config", "core.filemode", "false");
  fs.chmodSync(path.join(tree, "package-lock.json"), 0o755);
  const item = record(await f.scan(), tree);
  assert.equal(item.grade, "red");
  if (caseSensitive) assert.ok(item.evidence.git.untracked.includes("PACKAGE.json"));
  assert.ok(item.evidence.git.tracked.some(({ file }) => file === "package-lock.json"));
});

test("verified build artifacts auto-quarantine even with recent settlement or an unmerged source commit", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const owner = "fixture-owner";
  const retained = { red: [], yellow: [] }, automated = [];
  const output = (tree, name = "dist") => {
    const file = mkdir(path.join(tree, name));
    fs.writeFileSync(path.join(file, "generated.js"), "fixture");
    return file;
  };
  for (let i = 0; i < 3; i++) {
    const tree = f.tree("recent-output-" + i, { settledAt: "2026-12-30T12:00:00Z" });
    fs.writeFileSync(path.join(tree, "SOURCE.md"), "keep source");
    git(tree, "add", "SOURCE.md");
    git(tree, "commit", "-m", "unmerged source");
    automated.push(output(tree), output(tree, "node_modules"));
  }
  const unverified = f.tree("unverified-output");
  fs.writeFileSync(path.join(unverified, "package.json"), '{"name":"fixture"}');
  git(unverified, "commit", "-am", "remove build declaration");
  retained.yellow.push([output(unverified), "artifact_rebuild_unverified"]);
  fs.writeFileSync(path.join(unverified, "package-lock.json"), "");
  git(unverified, "commit", "-am", "empty lockfile");
  retained.yellow.push([output(unverified, "node_modules"), "artifact_rebuild_unverified"]);
  const tracked = f.tree("tracked-output");
  const trackedOutput = output(tracked);
  git(tracked, "add", "-f", "dist/generated.js");
  git(tracked, "commit", "-m", "track output");
  retained.red.push([trackedOutput, "artifact_contains_tracked_content"]);
  const unsafe = output(f.tree("unsafe-output", { settledAt: "2026-12-30T12:00:00Z" }));
  fs.chmodSync(path.join(unsafe, "generated.js"), 0o666);
  retained.red.push([unsafe, "artifact_unsafe_content"]);
  const protectedOutput = output(f.tree("protected-output"));
  fs.writeFileSync(path.join(protectedOutput, "yotile.db"), "retained state");
  retained.red.push([protectedOutput, "protected_content"]);
  const busy = f.tree("busy-output");
  retained.red.push([output(busy), "asset_busy"]);
  const running = f.tree("running-output");
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status='running' WHERE thread_id='running-output'").run();
  retained.red.push([output(running), "thread_has_active_run"]);
  const open = f.tree("reopened-output", { settledOverride: "active" });
  retained.red.push([output(open), "thread_unsettled"]);
  const locked = f.tree("locked-output");
  fs.writeFileSync(path.resolve(locked, git(locked, "rev-parse", "--git-path", "index.lock")), "fixture lock");
  retained.red.push([output(locked), "git_locked_or_busy"]);
  const observed = { readProcesses: async () => ({ verified: true, paths: [busy], commands: [] }) };
  const collect = () => collectCleanupEvidence(f.options, observed);
  const inspect = createCleanupInspector(f.options, observed);
  const report = await collect();
  for (const file of automated) {
    const artifact = record(report, file, "artifact");
    assert.equal(artifact.grade, "green", JSON.stringify(artifact.reasons));
    assert.ok(artifact.reasons.some(({ code, grade }) => code === "rebuildable_artifact" && grade === "green"));
    assert.equal(record(report, path.dirname(file)).grade, "yellow");
    assert.ok(reason(record(report, path.dirname(file)), "unmerged_head"));
    assert.ok(reason(record(report, path.dirname(file)), "settlement_window"));
  }
  for (const [grade, assets] of Object.entries(retained)) {
    for (const [file, code] of assets) {
      const artifact = record(report, file, "artifact");
      assert.equal(artifact.grade, grade, JSON.stringify(artifact.reasons));
      assert.ok(reason(artifact, code), file);
      assert.equal(artifact.approvable, grade === "yellow");
    }
  }
  const lifecycle = createAssetLifecycle({ home: f.home, host, inspect,
    authorizeOwner: (id) => id === owner, eligibleProject: (id) => id === projectId });
  t.after(() => lifecycle.close());
  await lifecycle.run(report.candidates);
  assert.deepEqual(lifecycle.status().items, []);
  lifecycle.updateSettings({ enabled: true }, owner);
  await lifecycle.run(report.candidates);
  const items = lifecycle.status().items;
  assert.deepEqual(items.map(({ asset }) => asset.path).sort(), automated.sort());
  assert.ok(items.every(({ state }) => state === "quarantined"));
  assert.ok(automated.every((file) => !fs.existsSync(file) && fs.existsSync(path.join(path.dirname(file), "SOURCE.md"))));
  assert.ok(Object.values(retained).flat().every(([file]) => fs.existsSync(file)));
  const [restored, released] = items;
  await lifecycle.restore(restored.id, owner);
  assert.ok(fs.existsSync(restored.asset.path));
  await assert.rejects(lifecycle.release(released.id, owner, false), { status: 400 });
  await lifecycle.release(released.id, owner, true);
  assert.equal(lifecycle.status().items.find(({ id }) => id === released.id).state, "purged");
});

test("PM-091 cleanup rechecks thread ownership when the WAL changes during inspection", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("reopened-during-scan");
  const inspect = createCleanupInspector(f.options, { ...processes, readProcesses: async () => {
    f.thread("recently-opened", tree, { settledAt: null, settledOverride: "active" });
    return processes.readProcesses();
  } });
  const result = await inspect({ path: tree, kind: "worktree", host, projectId });
  assert.equal(result.safe, false);
});

test("cleanup uses the live inspector when available and retains report-only fallback", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("unverified-scope");
  const readProcesses = processes.readProcesses;
  const data = await collectCleanupEvidence(f.options, { readProcesses });
  const item = record(data, tree);
  assert.equal(item.grade, "green");
  assert.equal(data.estimatedBytes, item.bytes);
  const inspect = createCleanupInspector(f.options, { readProcesses });
  assert.equal((await inspect({ path: tree, kind: "worktree", host, projectId })).safe, true);
  const service = startCleanupService({ home: f.home, host, collect: async () => data,
    authorizeOwner: () => true, authorizeAutomation: () => true });
  t.after(() => service.close());
  await delay(0);
  assert.equal(service.status(true).available, false);
  assert.equal(service.status(true).candidates[0].path, tree);
  assert.deepEqual(service.status(false).candidates, []);
  assert.deepEqual(service.status(false).projects, []);
  const settings = { enabled: true, confirmed: true };
  await assert.rejects(service.action("settings", settings, "fixture-owner"), { status: 503 });
  assert.deepEqual(await service.action("settings", { ...settings, enabled: false }, "fixture-owner"), { ok: true });
  assert.ok(fs.existsSync(tree));
});

test("PM-092 diagnostic Owner can see legacy quarantine without writing the ledger or its sidecars", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const original = f.tree("legacy-quarantine");
  const id = randomUUID();
  const root = mkdir(path.join(f.home, ".yotile/cleanup"));
  fs.chmodSync(root, 0o700);
  const moved = path.join(mkdir(path.join(root, "quarantine", id)), path.basename(original));
  git(f.repo, "worktree", "move", original, moved);
  const file = path.join(root, "lifecycle.sqlite");
  fs.closeSync(fs.openSync(file, "wx", 0o600));
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;" +
    "CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
    "CREATE TABLE items(id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
    "CREATE TABLE lease(singleton INTEGER PRIMARY KEY, token TEXT, pid INTEGER, expires INTEGER);" +
    "CREATE TABLE audit(seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, id TEXT, event TEXT NOT NULL, detail TEXT);");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const item = { id, state: "quarantined", asset: { kind: "worktree", projectId, path: original,
    identity: { host, path: original, dev: "1", ino: "1", head: git(moved, "rev-parse", "HEAD"), digest: "fixture" } },
    expiresAt: settled, noticePending: true, reason: null };
  db.prepare("INSERT INTO items VALUES (?, ?)").run(id, JSON.stringify(item));
  const foreignId = randomUUID();
  const foreign = { ...item, id: foreignId, asset: { ...item.asset, identity: { ...item.asset.identity, host: "other" } } };
  db.prepare("INSERT INTO items VALUES (?, ?)").run(foreignId, JSON.stringify(foreign));
  const files = [file, file + "-wal", file + "-shm"];
  for (const name of files) fs.chmodSync(name, 0o600);
  const before = metadata(files);
  const service = startCleanupService({ home: f.home, host, authorizeOwner: (actor) => actor === "owner",
    authorizeAutomation: () => true });
  t.after(() => service.close());
  assert.deepEqual(service.status(false).items, []);
  const status = service.status(true);
  assert.equal(status.available, false);
  assert.deepEqual(status.items, [{ ...item, pending: null }]);
  for (const [action, body] of [["restore", { id }], ["release", { id, confirmed: true }],
    ["approve", { identity: item.asset.identity, kind: "worktree", projectId }]]) {
    await assert.rejects(service.action(action, body, "owner"), { status: 503 });
  }
  service.close();
  for (const [index, after] of metadata(files).entries()) {
    assert.ok(isDeepStrictEqual(after, before[index]), path.basename(files[index]) + " changed");
  }
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='host'").get(), undefined);
  assert.ok(fs.existsSync(moved));
  assert.ok(!fs.existsSync(original));
});

test("PM-092 a setup checkout pinned to an unmerged nested HEAD makes the whole tree red", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const upstream = path.join(f.home, "upstream");
  init(upstream);
  git(upstream, "commit", "--allow-empty", "-m", "independent nested commit");
  fs.writeFileSync(path.join(f.repo, "versions.json"), JSON.stringify({
    commit: git(upstream, "rev-parse", "HEAD"), repository: git(upstream, "remote", "get-url", "origin"),
  }));
  git(f.repo, "add", "versions.json");
  git(f.repo, "commit", "-m", "pin nested HEAD");
  git(f.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const tree = f.tree("unmerged-nested");
  fs.cpSync(upstream, path.join(tree, "t3code"), { recursive: true });
  const report = await f.scan();
  const item = record(report, tree);
  assert.equal(item.evidence.nested[0].generatedSetup, true);
  assert.equal(item.evidence.nested[0].merge, "unmerged");
  assert.equal(item.grade, "red");
  assert.ok(reason(item, "nested_uncommitted_or_unmerged"));
  assert.equal(item.approvable, false);
  assert.ok(!report.candidates.some(({ path: file }) => file === tree));
});

test("PM-087 cleanup dry run excludes reopened worktrees even when the last run completed", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const clean = f.tree("clean");
  const opened = f.tree("reopened");
  const recent = f.tree("recent", { settledAt: "2026-12-26T12:00:00Z" });
  const recent2 = f.tree("recent-multi");
  f.thread("deleted-but-associated", recent2, { settledAt: null, settledOverride: null }, settled, settled);
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  f.db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.unsettledAt', ?) WHERE thread_id='reopened'")
    .run("2026-12-21T12:00:00Z");
  const files = [f.database, f.database + "-wal", f.database + "-shm", path.join(f.repo, ".git/worktrees/clean/index")];
  const before = metadata(files);
  const data = await f.scan();
  assert.deepEqual(data.issues, []);
  assert.deepEqual(data.projects, [{ projectId, path: f.repo, eligible: true }]);
  assert.equal(record(data, clean)?.grade, "green", JSON.stringify(record(data, clean)?.evidence.git));
  assert.equal(record(data, recent)?.grade, "yellow");
  assert.equal(record(data, recent).approvable, true);
  assert.ok(reason(record(data, opened), "thread_unsettled"));
  assert.ok(reason(record(data, recent2), "settlement_unverified"));
  assert.equal(record(data, recent2).approvable, true);
  assert.equal(record(data, opened).evidence.threads[0].runs[0].status, "completed");
  assert.equal(data.candidates.some(({ path: file }) => file === opened), false);
  assert.deepEqual(metadata(files), before);
  assert.equal((await f.inspect({ path: clean, kind: "worktree", host: "remote", projectId })).safe, false);
});

test("cleanup supports multiple registered projects regardless of their names or origins", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const first = f.tree("first-project");
  const repo = path.join(f.home, "another-project");
  init(repo);
  f.db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run("other", repo);
  const other = path.join(f.home, ".t3/worktrees/other/merged");
  git(repo, "worktree", "add", "-b", "merged", other, "HEAD");
  f.thread("other-closed", other, {}, null, null, "other");
  fs.writeFileSync(path.join(mkdir(path.join(other, "dist")), "large.bin"), Buffer.alloc(64 * 1024, 1));
  const report = await f.scan();
  assert.ok(report.projects.every(({ eligible }) => eligible));
  assert.equal(record(report, first).grade, "green");
  assert.equal(record(report, other).grade, "green");
  assert.equal(report.candidates[0].path, other);
  assert.equal(report.estimatedBytes, record(report, first).bytes + record(report, other).bytes);
  assert.equal((await f.inspect({ path: other, kind: "worktree", host, projectId: "other" })).safe, true);
  const service = startCleanupService({ home: f.home, host, collect: async () => report, inspect: f.inspect,
    authorizeOwner: () => true, authorizeAutomation: () => true });
  t.after(() => service.close());
  await delay(0);
  const settings = { projects: [projectId, "other"], enabled: true, batchLimit: 5, confirmed: true };
  await service.action("settings", settings, "fixture-owner");
  assert.deepEqual(service.status(true).settings, { enabled: true });
  git(repo, "remote", "remove", "origin");
  const local = await f.scan();
  assert.equal(record(local, other).approvable, true);
  assert.ok(reason(record(local, other), "merge_unverified"));
});

test("cleanup service moves, reports, restores and expires assets using real Git and WAL evidence", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const f = cleanupEvidenceFixture(t, Date.now);
  const restore = f.tree("restore");
  const release = f.tree("release");
  const reopened = f.tree("reopened-after-move");
  const yellow = f.tree("recent", { settledAt: "2026-12-30T12:00:00Z" });
  const red = f.tree("open", { settledAt: null, settledOverride: "active" });
  const untracked = f.tree("untracked");
  fs.writeFileSync(path.join(untracked, "keep.txt"), "retain untracked file");
  const { provider, backup } = reversedGitReferences(f);
  const retained = [yellow, red, untracked, provider, backup];
  const owner = "fixture-owner";
  let configuredOwner;
  const open = () => startCleanupService({ home: f.home, host, collect: f.scan, inspect: f.inspect,
    authorizeOwner: (actor) => Boolean(configuredOwner && actor === configuredOwner),
    authorizeAutomation: () => Boolean(configuredOwner) });
  let service = open();
  t.after(() => service.close());
  const status = () => service.status(configuredOwner === owner);
  const settings = (enabled) => service.action("settings", { enabled, confirmed: true }, owner);
  const waitFor = async (check) => {
    const deadline = performance.now() + 10_000;
    do {
      if (check()) return;
      await delay(10);
    } while (performance.now() < deadline);
    assert.fail(JSON.stringify(status()));
  };
  const scanInterval = 5 * 60_000;
  const quarantinePath = (item) => path.join(f.home, ".yotile/cleanup/quarantine", item.id, path.basename(item.asset.path));
  assert.equal(status().available, false);
  await assert.rejects(settings(true), { status: 403 });
  service.close();
  configuredOwner = owner;
  service = open();
  await waitFor(() => status().available);
  assert.equal(status().settings.enabled, false);
  assert.deepEqual(status().items, []);
  assert.ok([restore, release, reopened, ...retained].every((file) => fs.existsSync(file)));
  const approve = ({ identity, kind, projectId }) => service.action("approve", { identity, kind, projectId }, owner);
  const evidence = await f.scan();
  for (const [file, kind] of [[red], [untracked], [provider], [backup, "backup"]]) {
    await assert.rejects(approve(record(evidence, file, kind)), { status: 409 });
  }
  assert.equal(status().candidates.find(({ path: file }) => file === yellow)?.approvable, true);
  await settings(true);
  t.mock.timers.tick(scanInterval);
  await waitFor(() => status().items.filter(({ state }) => state === "quarantined").length === 3);
  const [restorable, releasable, requiresRecheck] = [restore, release, reopened]
    .map((file) => status().items.find(({ asset }) => asset.path === file));
  for (const item of [restorable, releasable, requiresRecheck]) {
    assert.equal(item.noticePending, true);
    assert.equal(Date.parse(item.expiresAt), Date.now() + 48 * 3_600_000);
    assert.ok(!fs.existsSync(item.asset.path) && fs.existsSync(quarantinePath(item)));
  }
  assert.ok(retained.every((file) => fs.existsSync(file)));

  await service.action("restore", { id: restorable.id }, owner);
  assert.ok(fs.existsSync(restore) && !fs.existsSync(quarantinePath(restorable)));
  assert.equal(status().items.find(({ id }) => id === restorable.id).noticePending, false);
  await settings(false);
  f.db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.unsettledAt', ?) WHERE thread_id = ?")
    .run(new Date().toISOString(), "reopened-after-move");
  service.close();
  service = open();
  t.mock.timers.setTime(Date.parse(releasable.expiresAt));
  await waitFor(() => status().available);
  assert.equal(status().settings.enabled, false);
  assert.deepEqual(status().items.map(({ state }) => state).sort(), ["quarantined", "quarantined", "restored"]);
  assert.ok(fs.existsSync(quarantinePath(releasable)));

  f.db.prepare("UPDATE projection_projects SET archived_at = ? WHERE project_id = ?").run(settled, projectId);
  t.mock.timers.tick(scanInterval);
  await waitFor(() => status().projects[0]?.eligible === false);
  await assert.rejects(service.action("restore", { id: releasable.id }, owner), { status: 409 });
  await assert.rejects(service.action("release", { id: releasable.id, confirmed: true }, owner), { status: 409 });
  assert.ok(fs.existsSync(quarantinePath(releasable)));
  assert.equal(status().items.find(({ id }) => id === releasable.id).state, "quarantined");
  f.db.prepare("UPDATE projection_projects SET archived_at = NULL WHERE project_id = ?").run(projectId);
  t.mock.timers.tick(scanInterval);
  await waitFor(() => status().projects[0]?.eligible === true);

  await settings(true);
  t.mock.timers.tick(scanInterval);
  await waitFor(() => status().items.find(({ id }) => id === releasable.id)?.state === "purged");
  await waitFor(() => status().items.find(({ id }) => id === requiresRecheck.id)?.state === "needs-review");
  assert.ok(fs.existsSync(quarantinePath(requiresRecheck)));
  assert.ok(!fs.existsSync(quarantinePath(releasable)) && !fs.existsSync(release));
  assert.ok(!git(f.repo, "worktree", "list", "--porcelain").includes(quarantinePath(releasable)));
  assert.ok([restore, ...retained].every((file) => fs.existsSync(file)));
});

test("PM-087 cleanup distinguishes ignored artifacts, dirty trees and reversed Git references", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const generated = f.tree("generated");
  const dependencies = mkdir(path.join(generated, "node_modules"));
  fs.writeFileSync(path.join(dependencies, "dependency.js"), "fixture");
  const nested = path.join(generated, "t3code");
  init(nested);
  fs.appendFileSync(path.join(nested, "package.json"), " ");
  const nestedArtifacts = mkdir(path.join(nested, "dist"));
  fs.writeFileSync(path.join(nestedArtifacts, "bundle.js"), "fixture");
  const dirty = f.tree("dirty");
  fs.writeFileSync(path.join(mkdir(path.join(dirty, "new")), "held.txt"), "untracked");
  const { provider, backup } = reversedGitReferences(f);
  const data = await f.scan();
  assert.deepEqual(data.issues, []);
  assert.equal(record(data, dependencies, "artifact")?.grade, "green");
  assert.ok(reason(record(data, dependencies, "artifact"), "rebuildable_artifact"));
  assert.ok(reason(record(data, generated), "nested_uncommitted_or_unmerged"));
  assert.ok(reason(record(data, nestedArtifacts, "artifact"), "nested_uncommitted_or_unmerged"));
  assert.deepEqual(record(data, dirty).evidence.git.untracked, ["new/held.txt"]);
  assert.ok(reason(record(data, dirty), "uncommitted_changes"));
  assert.ok(reason(record(data, provider), "git_reverse_dependency"));
  assert.ok(reason(record(data, backup, "backup"), "git_reverse_dependency"));
  assert.equal(data.candidates.some(({ path: file }) => [provider, backup].includes(file)), false);
  assert.equal(data.estimatedBytes, record(data, dependencies, "artifact").bytes);
  fs.chmodSync(path.join(dependencies, "dependency.js"), 0o666);
  const unsafe = await f.inspect({ path: dependencies, kind: "artifact", host, projectId });
  assert.equal(unsafe.safe, false);
  assert.ok(reason(unsafe, "artifact_unsafe_content"));
});

test("PM-087 cleanup inspector preserves identity after same-volume moves and rechecks the source projection", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("move-tree");
  const artifactsTree = f.tree("move-artifact");
  const artifact = mkdir(path.join(artifactsTree, "dist"));
  fs.writeFileSync(path.join(artifact, "example.js"), "generated");
  for (const [index, [kind, file]] of [["worktree", tree], ["artifact", artifact]].entries()) {
    const query = { path: file, kind, projectId, host };
    const original = await f.inspect(query);
    assert.equal(original.safe, true, JSON.stringify(original.reasons));
    const folder = mkdir(path.join(f.home, ".yotile/cleanup/quarantine/11111111-1111-1111-1111-11111111111" + index));
    const destination = path.join(folder, path.basename(file));
    if (kind === "worktree") git(f.repo, "worktree", "move", file, destination);
    else fs.renameSync(file, destination);
    const moved = { ...query, phase: "quarantined", path: destination, originalPath: file };
    const result = await f.inspect(moved);
    assert.equal(result.safe, true, JSON.stringify(result.reasons));
    assert.equal(result.summary, original.summary);
    assert.equal(result.dev, original.dev);
    assert.equal(result.ino, original.ino);
    if (kind === "artifact") fs.appendFileSync(path.join(destination, "example.js"), " changed");
    else f.thread("new-unsettled", file, { settledAt: null, settledOverride: "active" });
    const changed = await f.inspect(moved);
    if (kind === "artifact") assert.notEqual(changed.summary, original.summary);
    else assert.equal(changed.safe, false);
  }
});

test("PM-087 cleanup dry run reports recovery schema and validates the 14 rolling backups", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const authority = path.join(mkdir(path.join(f.home, ".yotile")), "yotile.db");
  const db = new DatabaseSync(authority);
  t.after(() => db.close());
  createSchema(db);
  db.exec("PRAGMA journal_mode=WAL; INSERT INTO meta VALUES ('k','k',1,1,1,'v');");
  const hot = mkdir(path.join(f.home, ".yotile/backups"));
  for (let i = 1; i <= 14; i++) {
    const file = path.join(hot, "yotile-2026-12-" + String(i).padStart(2, "0") + "T12-00-00.000Z-aaaa.db");
    db.prepare("VACUUM INTO ?").run(file);
  }
  const migrations = mkdir(path.join(f.home, ".yotile-v2-migration-backups"));
  const legacy = mkdir(path.join(migrations, "2026-11-01T12-00-00.000Z-legacy", "yotile/bots/agent"));
  fs.writeFileSync(path.join(legacy, "bot.json"), '{"name":"fixture"}');
  fs.writeFileSync(path.join(legacy, "../../yotile.db"), "");
  for (const schema of [1, 2]) {
    const dir = mkdir(path.join(migrations, "phase" + (schema + 1) + "-20261231T013514Z"));
    const old = new DatabaseSync(path.join(dir, "yotile.db"));
    old.exec("CREATE TABLE meta (key TEXT); CREATE TABLE documents (key TEXT); CREATE TABLE revisions (key TEXT); PRAGMA user_version=" + schema);
    old.close();
  }
  const before = metadata([authority, authority + "-wal", authority + "-shm"]);
  const data = await f.scan();
  assert.deepEqual(data.recovery.points.map(({ schema }) => schema), ["pre-v2", "v1", "v2"]);
  assert.equal(data.recovery.authority.schema, "v5");
  assert.equal(data.recovery.authority.wal.mode, "wal");
  assert.equal(data.recovery.count, 14);
  assert.equal(data.recovery.usableCount, 14);
  assert.equal(data.recovery.latest.schema, "v5");
  assert.equal(record(data, authority, "backup").grade, "red");
  assert.deepEqual(metadata([authority, authority + "-wal", authority + "-shm"]), before);
});

test("PM-087 cleanup proves ancestry, distinguishes a possible squash and detects sparse index entries", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const squash = f.tree("squash");
  const unmerged = f.tree("unmerged");
  const sparse = f.tree("sparse");
  const ignored = f.tree("ignored-only");
  fs.writeFileSync(path.join(ignored, ".git-secret"), "retain ignored asset");
  for (const [dir, name] of [[squash, "squashed.txt"], [unmerged, "unique.txt"]]) {
    fs.writeFileSync(path.join(dir, name), "fixture\n");
    git(dir, "add", name);
    git(dir, "commit", "-m", name);
  }
  fs.copyFileSync(path.join(squash, "squashed.txt"), path.join(f.repo, "squashed.txt"));
  git(f.repo, "add", "squashed.txt");
  fs.writeFileSync(path.join(f.repo, "upstream.txt"), "main changed\n");
  git(f.repo, "add", "upstream.txt");
  git(f.repo, "commit", "-m", "squash on main");
  git(f.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(sparse, "sparse-checkout", "set", "--no-cone", "/package.json");
  const data = await f.scan();
  assert.equal(record(data, squash).evidence.git.merge, "possible_squash", JSON.stringify(record(data, squash).evidence.git));
  assert.equal(record(data, squash).grade, "yellow");
  assert.equal(record(data, squash).approvable, true);
  assert.equal(record(data, unmerged).evidence.git.merge, "unmerged");
  assert.equal(record(data, unmerged).grade, "yellow");
  assert.equal(record(data, unmerged).approvable, true);
  assert.equal(record(data, sparse).evidence.git.sparseCheckout, true);
  assert.ok(record(data, sparse).evidence.git.skipWorktree.includes("package-lock.json"));
  assert.equal(record(data, sparse).grade, "yellow");
  assert.equal(record(data, ignored).grade, "green");
});

test("PM-087 cleanup CLI reports a host-local asset without writing reports or SQLite sidecars", (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("cli-unsettled", { settledAt: null, settledOverride: "active" });
  const paths = [f.database, f.database + "-wal", f.database + "-shm", path.join(f.repo, ".git/worktrees/cli-unsettled/index")];
  const before = metadata(paths);
  const treeBefore = fs.readdirSync(f.home, { recursive: true }).sort();
  const report = JSON.parse(execFileSync(process.execPath, [path.join(import.meta.dirname, "cleanup-evidence.mjs"), "--home", f.home],
    { encoding: "utf8", env: { PATH: process.env.PATH }, cwd: import.meta.dirname }));
  assert.equal(report.host, host);
  assert.equal(record(report, tree).grade, "red");
  assert.ok(reason(record(report, tree), "thread_unsettled"));
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(metadata(paths), before);
  assert.deepEqual(fs.readdirSync(f.home, { recursive: true }).sort(), treeBefore);
});

test("PM-093 cleanup reads a projection over 256 MiB and includes committed WAL without touching its files", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("large-projection");
  f.db.exec("CREATE TABLE unrelated_payload (data BLOB); INSERT INTO unrelated_payload VALUES (zeroblob(269484032));" +
    "PRAGMA wal_checkpoint(TRUNCATE);");
  assert.ok(fs.statSync(f.database).size > 256 * 1024 * 1024);
  f.thread("reopened-in-wal", tree, { settledAt: null, settledOverride: "active" });
  const files = [f.database, f.database + "-wal", f.database + "-shm"];
  const stampFiles = () => Promise.all(files.map(async (file) => {
    const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return [ino, size, mtimeNs, ctimeNs, hash.digest("hex")];
  }));
  const before = await stampFiles();
  const report = await f.scan();
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.projects, [{ projectId, path: f.repo, eligible: true }]);
  const asset = record(report, tree);
  assert.equal(asset.grade, "red");
  assert.ok(reason(asset, "thread_unsettled"));
  assert.ok(!reason(asset, "local_projection_unavailable"));
  assert.deepEqual(await stampFiles(), before);
});

test("PM-093 cleanup streams bounded repeated evidence while grading every associated thread", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("many-details");
  for (let n = 0; n < 24; n++) {
    f.thread("closed-" + n, tree);
    fs.writeFileSync(path.join(tree, "untracked-" + n), "local file");
    f.db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 'completed', ?)").run("closed-0", "run-" + n, n + 2);
  }
  f.thread("zz-unsettled", tree, { settledAt: null, settledOverride: "active" });
  const report = await f.scan();
  const item = record(report, tree);
  assert.equal(item.grade, "red");
  assert.ok(reason(item, "thread_unsettled"));
  assert.equal(item.evidence.threads.length, 12);
  assert.equal(item.evidence.omitted.threads, 14);
  assert.equal(item.evidence.threads[0].omitted.runs, 13);
  assert.equal(item.evidence.git.omitted.untracked, 12);
  const chunks = [...cleanupReportJson(report)];
  assert.deepEqual(JSON.parse(chunks.join("")), report);
  assert.ok(Math.max(...chunks.map((chunk) => chunk.length)) < chunks.join("").length);
});

test("PM-094 diagnostic scan tolerates unrelated WAL writes but rejects a changed cleanup projection", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("online-projection");
  f.db.exec("CREATE TABLE unrelated (value TEXT)");
  const collect = (write) => collectCleanupEvidence(f.options, { readProcesses: async () => {
    write();
    return processes.readProcesses();
  } });
  const unchanged = await collect(() => {
    f.db.exec("INSERT INTO unrelated VALUES ('new activity')");
    f.thread("no-worktree", null, { settledAt: null });
  });
  const asset = record(unchanged, tree);
  assert.equal(asset.grade, "green");
  assert.ok(!reason(asset, "local_projection_unavailable"));
  const inspect = createCleanupInspector(f.options, { ...processes, readProcesses: async () => {
    f.db.exec("INSERT INTO unrelated VALUES ('another write')");
    return processes.readProcesses();
  } });
  const input = { path: tree, host, projectId, kind: "worktree" };
  const evidence = await inspect(input);
  assert.equal(evidence.level, "green");
  assert.equal(evidence.safe, true);
  assert.equal(evidence.summary, asset.identity.digest);
  f.db.exec("INSERT INTO unrelated VALUES ('write after inspection')");
  assert.equal(evidence.isCurrent(), true);
  f.db.prepare("UPDATE projection_projects SET archived_at = ? WHERE project_id = ?").run(settled, projectId);
  assert.equal(evidence.isCurrent(), false);
  f.db.exec("UPDATE projection_projects SET archived_at = NULL");

  const reopen = () => f.thread("newly-opened", tree, { settledAt: null, settledOverride: "active" });
  const inspectChanged = createCleanupInspector(f.options, { readProcesses: async () => {
    reopen();
    return processes.readProcesses();
  } });
  assert.equal((await inspectChanged(input)).safe, false);
  f.db.exec("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='newly-opened';" +
    "DELETE FROM orchestration_v2_projection_runs WHERE thread_id='newly-opened'");
  const changed = await collect(reopen);
  assert.equal(record(changed, tree).grade, "red");
  assert.ok(reason(record(changed, tree), "local_projection_unavailable"));
  assert.deepEqual(changed.candidates, []);
});

test("missing and unprobeable projects warn without blocking healthy candidates", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("healthy");
  const missing = path.join(f.home, "missing");
  const broken = mkdir(path.join(f.home, "broken"));
  fs.writeFileSync(path.join(broken, ".git"), "gitdir: missing\n");
  const register = f.db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)");
  register.run("missing", missing);
  register.run("broken", broken);
  const report = await f.scan();
  assert.ok(report.issues.some((issue) => issue.includes(missing)));
  assert.ok(report.issues.some((issue) => issue.includes(broken)));
  assert.equal(record(report, tree).grade, "green");
  assert.equal((await f.inspect({ path: tree, kind: "worktree", host, projectId })).safe, true);
});

test("PM-093 a checkout's sibling upgrade backup is reported with its common-dir dependents", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const backup = path.join(path.dirname(f.repo), "t3code.backup-1700000000");
  init(backup);
  const consumers = ["first-consumer", "second-consumer", "third-consumer"].map((name) => path.join(f.tree(name), "t3code"));
  for (const consumer of consumers) git(backup, "worktree", "add", "--detach", consumer, "HEAD");
  const report = await f.scan();
  const item = record(report, backup, "backup");
  assert.equal(item.grade, "red");
  assert.ok(reason(item, "git_reverse_dependency"));
  for (const consumer of consumers) assert.ok(item.evidence.reverseDependencies.some(({ from }) => from === consumer));
  assert.ok(!report.candidates.some(({ path: file }) => file === backup));
});


test("active processes, runs, Git operations and registered roots block cleanup", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const processTree = f.tree("working-directory");
  const child = spawn("sleep", ["60"], { cwd: processTree, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  await once(child, "spawn");
  const running = f.tree("running");
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = 'running'").run();
  const cherryPick = f.tree("cherry-pick");
  const gitDir = git(cherryPick, "rev-parse", "--absolute-git-dir");
  fs.writeFileSync(path.join(gitDir, "CHERRY_PICK_HEAD"), git(cherryPick, "rev-parse", "HEAD") + "\n");
  const registered = f.tree("registered-root");
  f.db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run("another-project", registered);
  const staged = f.tree("staged");
  fs.appendFileSync(path.join(staged, "package.json"), " ");
  git(staged, "add", "package.json");
  const report = await collectCleanupEvidence(f.options);
  const inspect = createCleanupInspector(f.options);
  for (const [file, code] of [[processTree, "asset_busy"], [running, "thread_has_active_run"],
    [cherryPick, "git_locked_or_busy"], [registered, "registered_project_root"], [staged, "uncommitted_changes"]]) {
    const asset = record(report, file);
    assert.equal(asset.grade, "red", file);
    assert.ok(reason(asset, code), JSON.stringify(asset.reasons));
    assert.equal((await inspect({ path: file, host, kind: "worktree", projectId })).safe, false);
  }
});

test("incomplete process visibility allows Owner approval and excludes both idle and busy trees from automation", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const idle = f.tree("idle-with-partial-visibility");
  const busy = f.tree("busy-with-partial-visibility");
  const child = spawn("sleep", ["60"], { cwd: busy, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  await once(child, "spawn");
  const observed = { readProcesses: async () => ({ ...await processReferences(), verified: false }) };
  const collect = () => collectCleanupEvidence(f.options, observed);
  const inspect = createCleanupInspector(f.options, observed);
  const report = await collect();
  const idleAsset = record(report, idle);
  const busyAsset = record(report, busy);
  assert.equal(idleAsset.grade, "yellow");
  assert.equal(idleAsset.approvable, true);
  assert.deepEqual(idleAsset.reasons.map(({ code }) => code), ["process_visibility_unverified"]);
  assert.equal(busyAsset.grade, "red");
  assert.equal(busyAsset.approvable, false);
  assert.ok(reason(busyAsset, "asset_busy"));

  const lifecycle = createAssetLifecycle({ home: f.home, host, inspect,
    authorizeOwner: () => true, eligibleProject: (id) => id === projectId });
  t.after(() => lifecycle.close());
  const owner = "fixture-owner";
  lifecycle.updateSettings({ enabled: true }, owner);
  await lifecycle.run(report.assets);
  assert.deepEqual(lifecycle.status().items, []);
  assert.ok(fs.existsSync(idle) && fs.existsSync(busy));
  await lifecycle.approve(idleAsset, owner);
  const [item] = lifecycle.status().items;
  assert.equal(item.state, "quarantined");
  await lifecycle.restore(item.id, owner);
  assert.ok(fs.existsSync(idle));
  await assert.rejects(lifecycle.approve(busyAsset, owner), { status: 409 });
  assert.ok(fs.existsSync(busy));
});

test("registered project contents are protected from cleanup even when named like an upgrade backup", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const backup = mkdir(path.join(f.repo, "t3code.backup-1700000000"));
  const notes = path.join(backup, "notes.md");
  fs.writeFileSync(notes, "Project notes");
  const report = await f.scan();
  const asset = record(report, backup, "backup");
  const lifecycle = createAssetLifecycle({ home: f.home, host, inspect: f.inspect, authorizeOwner: () => true });
  t.after(() => lifecycle.close());
  await assert.rejects(lifecycle.approve(asset, "fixture-owner"), { status: 409, message: /实时复检未通过/ });
  assert.equal(asset.grade, "red");
  assert.equal(asset.approvable, false);
  assert.ok(reason(asset, "registered_project_root"));
  assert.ok(!report.candidates.some(({ path: file }) => file === backup));
  assert.equal(fs.readFileSync(notes, "utf8"), "Project notes");
});

test("cleanup executor rejects upgrade backup paths outside the local home before inspection", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-outside-cleanup-")));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const backup = mkdir(path.join(outside, "t3code.backup-1700000000"));
  const { dev, ino } = fs.statSync(backup, { bigint: true });
  const inspect = t.mock.fn();
  const lifecycle = createAssetLifecycle({ home: f.home, host, inspect, authorizeOwner: () => true });
  t.after(() => lifecycle.close());
  await assert.rejects(lifecycle.approve({ kind: "backup", projectId: null,
    identity: { host, path: backup, dev: String(dev), ino: String(ino), head: null, digest: "0".repeat(64) },
  }, "fixture-owner"), { status: 409, message: /资产路径不在清理白名单/ });
  assert.equal(inspect.mock.callCount(), 0);
  assert.ok(fs.existsSync(backup));
});

test("manual cleanup supports rebuildable artifacts and unreferenced upgrade and migration backups", async (t) => {
  const f = cleanupEvidenceFixture(t);
  const tree = f.tree("has-build-output");
  const output = mkdir(path.join(tree, "dist"));
  fs.writeFileSync(path.join(output, "generated.js"), "fixture");
  const upgrade = path.join(path.dirname(f.repo), "t3code.backup-1700000000");
  init(upgrade);
  const migration = mkdir(path.join(f.home, ".yotile-v2-migration-backups", "phase2-20261201T000000Z"));
  fs.writeFileSync(path.join(migration, "fixture.txt"), "migration fixture");
  const owner = "fixture-owner";
  const service = startCleanupService({ home: f.home, host, collect: f.scan, inspect: f.inspect,
    authorizeOwner: (actor) => actor === owner, authorizeAutomation: () => true });
  t.after(() => service.close());
  const deadline = performance.now() + 10_000;
  while (!service.status(true).available && performance.now() < deadline) await delay(10);
  assert.equal(service.status(true).available, true);
  for (const file of [output, upgrade, migration]) {
    const asset = service.status(true).candidates.find((item) => item.path === file);
    assert.equal(asset?.grade, file === output ? "green" : "yellow", file);
    assert.equal(asset.approvable, file !== output);
    const { identity, kind, projectId } = asset;
    await service.action("approve", { identity, kind, projectId }, owner);
    const { id, state } = service.status(true).items.find((row) => row.asset.path === file);
    assert.equal(state, "quarantined");
    assert.equal(fs.existsSync(file), false);
    await service.action("release", { id, confirmed: true }, owner);
    assert.equal(service.status(true).items.find((row) => row.id === id).state, "purged");
  }
  assert.ok(fs.existsSync(tree));
});
