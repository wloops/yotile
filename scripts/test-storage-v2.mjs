import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { Repository, digest, jsonDocument } from "../daemon/storage/repository.mjs";
import { exportSnapshot, importFromTree, verifyParity } from "../daemon/storage/migration.mjs";
import { writeTree, materializeDisk } from "../daemon/storage/materializer.mjs";
import { hotBackup } from "../daemon/storage/snapshot-backup.mjs";
import { searchBot } from "../daemon/storage/search.mjs";
import { createProjectsStore } from "../daemon/projects-store.mjs";
import { createSpacesStore } from "../daemon/spaces-store.mjs";
import { createWorkspaceReader } from "../daemon/pipelines/workspace.mjs";
import { createStorageRuntime } from "../daemon/storage/runtime.mjs";

const actor = "test:owner";
const ids = Object.fromEntries(["owner", "archived", "peer", "space", "project", "room"].map((key) => [key, randomUUID()]));
const { owner, archived, peer, space, project, room } = ids;
const memory = "# Memory\n\n## Pinned\n\n- 核心数据保持可恢复\n\n## Learned\n\n- Walnut deployment checklist and alchemy\n";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ZkAAAAASUVORK5CYII=", "base64");
const text = (key, content) => ({ key, kind: "text", content });

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-storage-test-"));
  const botsDir = path.join(temp, "bots"), filename = path.join(temp, "db.sqlite");
  const repo = new Repository(new SQLiteAdapter(filename));
  t.after(() => { repo.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const bot = (id, name) => [jsonDocument(id + "/bot.json", { id, name, spaceId: space, projects: [] }),
    text(id + "/INSTRUCTIONS.md", "Instructions\r\n"), text(id + "/MEMORY.md", memory)];
  writeTree(botsDir, [
    ...bot(owner, "Owner"), ...bot(archived, "Transfer from"), ...bot(peer, "Peer"),
    jsonDocument("_spaces/" + space + "/space.json", { id: space, name: "Work", color: "#112233", order: 1 }),
    text("_spaces/" + space + "/SHARED.md", "Work shared text\n"), text("SHARED.md", "全局 Walnut\n"),
    jsonDocument("_projects/" + project + "/project.json", { id: project, schemaVersion: 1, name: "Photography", slug: "photo", description: "", aliases: [],
      spaceId: space, ownerBotId: archived, collaborators: [], status: "active", resources: [] }),
    text("_projects/" + project + "/DECISIONS.md", '# Decisions\n\n- {"conclusion":"Deployment rehearsal"}\n'),
    jsonDocument("_rooms/" + room + "/room.json", { id: room, name: "Work", memberBotIds: [owner, archived], spaceId: space }),
    text("_rooms/" + room + "/messages.jsonl", JSON.stringify({ id: randomUUID(), seq: 1, text: "Walnut message" }) + "\r\n\r\n"),
    text(owner + "/archive/memory-archive.jsonl", JSON.stringify({ id: randomUUID(), content: "归档核验", section: "Learned" }) + "\n"),
    text(owner + "/memory/2026-12-31.md", "Daily rehearsal\n"), text(owner + "/people/小张.md", "Work partner\n"),
    text(owner + "/.agents/skills/example/SKILL.md", "A skill\n"), text(owner + "/AGENTS.md", "Fixture agent\n"),
    { key: owner + "/CLAUDE.md", kind: "link", content: "AGENTS.md" },
    { key: owner + "/avatar.png", kind: "binary", content: png },
    text("_playbooks/dispatch.md", "---\nid: dispatch\nname: Dispatch\ntrigger: Request\n---\nDispatch notes\n"),
  ]);
  return { temp, botsDir, filename, repo };
}

test("v3 migration preserves documents and legacy sessions and partitions audited thread focus", (t) => {
  const { repo, filename, botsDir } = fixture(t);
  importFromTree(repo, botsDir);
  const legacy = new DatabaseSync(filename);
  legacy.exec("DROP TABLE bot_thread_focus; PRAGMA user_version = 3");
  const sessionId = randomUUID();
  legacy.prepare("INSERT INTO project_sessions (id, key, version, created_at, updated_at, project_id, host_id, " +
    "owner_bot_id, generation, environment_id, t3_project_id, t3_thread_id, status) " +
    "VALUES (?, ?, 1, 0, 0, ?, 'one', ?, 1, 'local', ?, ?, 'active')")
    .run(sessionId, sessionId, project, archived, "yotile-project-chat-" + sessionId, "yotile-project-chat-" + project + "-" + sessionId);
  const session = legacy.prepare("SELECT * FROM project_sessions WHERE id = ?").get(sessionId);
  legacy.close();
  const upgraded = new Repository(new SQLiteAdapter(filename));
  t.after(() => upgraded.close());
  assert.equal(upgraded.get("bots", owner).id, owner);
  const input = { hostId: "one", botId: archived, environmentId: "local", threadId: "main", actor,
    authorizationRevision: upgraded.latestAuthorizationRevision(), mode: "none", projectId: null };
  const set = (change = {}) => upgraded.setThreadFocus({ ...input, ...change });
  assert.equal(upgraded.threadFocus("one", "local", "main"), undefined);
  assert.equal(set().version, 1);
  assert.equal(set({ actor: "test:other" }).updated_by, actor);
  assert.equal(set({ mode: "project", projectId: project }).version, 2);
  assert.equal(set({ mode: "auto" }).version, 3);
  assert.equal(set({ environmentId: "other" }).version, 1);
  assert.equal(set({ hostId: "two" }).version, 1);
  assert.equal(upgraded.threadFocuses("one", archived).length, 2);
  assert.equal(upgraded.threadFocuses("one", archived, "local")[0].version, 3);
  assert.deepEqual(upgraded.threadFocuses("one", owner), []);
  assert.throws(() => set({ botId: owner }), /binding changed/);
  assert.throws(() => set({ mode: "project" }), /constraint/);
  assert.throws(() => set({ projectId: project }), /constraint/);
  assert.throws(() => set({ mode: "invalid" }), /constraint/);
  assert.throws(() => set({ authorizationRevision: 0 }), /authorization changed/);
  assert.equal(upgraded.threadFocus("one", "local", "main").version, 3);
  assert.equal(upgraded.revisions({ limit: 1000 }).filter((r) => r.entity === "bot_thread_focus").length, 5);
  const projectKey = "_projects/" + project + "/project.json";
  const profile = JSON.parse(Buffer.from(upgraded.getDocument(projectKey).content).toString("utf8"));
  upgraded.changeDocuments({ actor, changes: [jsonDocument(projectKey, { ...profile, ownerBotId: owner })] });
  assert.equal(upgraded.get("projects", project).owner_bot_id, owner);
  assert.deepEqual(upgraded.get("project_sessions", sessionId), session);
});

test("SQLite WAL, FTS5, idempotent byte-for-byte import, and an independent JSONL-aware verifier", (t) => {
  const { repo, filename, botsDir } = fixture(t);
  const counts = importFromTree(repo, botsDir);
  const rev = repo.latestRevision();
  assert.deepEqual(importFromTree(repo, botsDir), counts);
  assert.equal(repo.latestRevision(), rev);
  assert.deepEqual(verifyParity(repo, botsDir), { ok: true, counts, mismatches: [] });
  assert.equal(counts.roomMessages, 1);
  assert.equal(counts.archiveLines, 1);
  assert.equal(counts.png, 1);
  assert.equal(counts.skillFiles, 1);
  assert.equal(repo.status().fts5, true);
  assert.ok(repo.search("可恢复", { scope: "bot" }).some((row) => row.kind === "pinned"));
  assert.ok(repo.search("deployment", { scope: "project" }).some((row) => row.kind === "decision"));
  assert.ok(searchBot(repo, owner, "chem").hits.some((row) => row.text.includes("alchemy")));
  assert.ok(repo.search("walnut", { messages: true }).some((row) => row.room_id === room));
  assert.equal(repo.search("walnut", { scope: "bot", scopeIds: [] }).length, 0);
  const db = new DatabaseSync(filename, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.ok(db.prepare("PRAGMA table_info(job_watermarks)").all().some((row) => row.name === "version"));
  fs.appendFileSync(path.join(botsDir, "_rooms", room, "messages.jsonl"), '{"id":"extra","seq":2}\n');
  const mismatch = verifyParity(repo, botsDir);
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.mismatches.some(({ path }) => path.endsWith("messages.jsonl#3")));
});

test("optimistic conflicts roll back entire commits and source-index revisions are reversible", (t) => {
  const { repo, botsDir } = fixture(t);
  importFromTree(repo, botsDir);
  const initial = repo.latestRevision();
  const key = owner + "/MEMORY.md";
  assert.throws(() => repo.changeDocuments({ actor, changes: [{ ...text(key, memory + "- New entry\n"), version: 999 }] }), { status: 409 });
  assert.equal(repo.latestRevision(), initial);
  const after = repo.changeDocuments({ actor, expectedRevision: initial, changes: [{ ...text(key, memory + "- New entry\n"), version: 1 }] });
  assert.ok(repo.search("new entry", { scopeIds: [owner] }).some((row) => row.raw.includes("New entry")));
  const change = repo.revisions({ after: initial }).find(({ entity }) => entity === "documents");
  assert.equal(change.actor, actor);
  repo.rollback(change.id, { actor, expectedRevision: after });
  assert.equal(Buffer.from(repo.getDocument(key).content).toString(), memory);
  assert.throws(() => repo.rollback(change.id, { actor, expectedRevision: repo.latestRevision() }), { status: 409 });
  assert.throws(() => repo.changeDocuments({ actor, remove: [archived + "/bot.json"] }), { status: 409 });
  assert.ok(repo.get("bots", archived));
});

test("deleted and recreated documents reject stale versions and keep legacy malformed JSONL bytes", (t) => {
  const { repo, botsDir } = fixture(t);
  const bad = path.join(botsDir, owner, "archive", "memory-archive.jsonl");
  fs.appendFileSync(bad, "{old broken record\n");
  importFromTree(repo, botsDir);
  assert.equal(verifyParity(repo, botsDir).ok, true);
  const key = owner + "/STATE.md";
  repo.changeDocuments({ actor, changes: [{ ...text(key, "Initial"), version: null }] });
  const previous = repo.getDocument(key);
  repo.changeDocuments({ actor, remove: [key] });
  repo.changeDocuments({ actor, changes: [{ ...text(key, "Fresh"), version: null }] });
  assert.equal(repo.getDocument(key).version, previous.version + 1);
  assert.throws(() => repo.changeDocuments({ actor, changes: [{ ...text(key, "Stale"), version: previous.version }] }), { status: 409 });
});

test("custom Bot directory needs an explicit database path when the standard database already exists", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-storage-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const standardRoot = path.join(home, ".yotile/bots");
  const customRoot = path.join(home, "custom/bots");
  const localStateFile = path.join(home, "local.json");
  const key = "SHARED.md";
  for (const { env, basename, option } of [
    { env: {}, basename: "yotile.db", option: "YOTILE_BOTS_DB_PATH" },
    { env: { YOTILE_BOTS_MODE: "agent", YOTILE_BOTS_HUB_URL: "http://127.0.0.1:1", YOTILE_BOTS_HUB_TOKEN: randomBytes(32).toString("base64url") },
      basename: "hub-cache.db", option: "YOTILE_BOTS_CACHE_PATH" },
  ]) {
    const filename = path.join(path.dirname(standardRoot), basename);
    const standard = createStorageRuntime({ publicRoot: standardRoot, localStateFile, env });
    try {
      assert.equal(standard.filename, filename);
    } finally { standard.syncEngine.close(); }
    const repo = new Repository(new SQLiteAdapter(filename));
    try { repo.changeDocuments({ actor, changes: [text(key, basename)] }); }
    finally { repo.close(); }

    assert.throws(() => createStorageRuntime({ publicRoot: customRoot, localStateFile, env }),
      { status: 409, message: new RegExp(option) });
    assert.equal(fs.existsSync(path.join(path.dirname(customRoot), basename)), false);
    const explicit = createStorageRuntime({ publicRoot: customRoot, localStateFile, env: { ...env, [option]: filename } });
    try {
      assert.equal(explicit.filename, filename);
      assert.equal(Buffer.from(explicit.repo.getDocument(key).content).toString(), basename);
    } finally { explicit.syncEngine.close(); }
  }
});

test("startup keeps an unmigrated source untouched and commits a receipt if projection fails", async (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  const other = path.join(path.dirname(botsDir), "yotile.db");
  const localStateFile = path.join(temp, "local.json");
  assert.throws(() => createStorageRuntime({ publicRoot: botsDir, localStateFile, env: {} }), { status: 409 });
  assert.equal(fs.existsSync(other), false);
  importFromTree(repo, botsDir);
  const runtime = createStorageRuntime({ publicRoot: botsDir, localStateFile, env: { YOTILE_BOTS_DB_PATH: filename } });
  t.after(() => runtime.syncEngine.close());
  let failProjection = false;
  runtime.setProjection(() => { if (failProjection) throw new Error("simulated I/O failure"); });
  const key = owner + "/STATE.md";
  failProjection = true;
  assert.equal(await runtime.transact(() => {
    fs.writeFileSync(path.join(runtime.root, key), "committed");
    return "write receipt";
  }, { writes: true, actor }), "write receipt");
  assert.equal(runtime.status().degraded, true);
  assert.equal(Buffer.from(repo.getDocument(key).content).toString(), "committed");
  failProjection = false;
  await runtime.transact(() => {});
  assert.equal(runtime.status().degraded, false);
  assert.equal(fs.readFileSync(path.join(botsDir, key), "utf8"), "committed");
});

test("runtime projects only committed bytes, preserves user files, and repairs the private tree after failure", async (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const min = path.join(temp, "min");
  assert.ok(materializeDisk(repo, min).written > 0);
  assert.equal(materializeDisk(repo, min).written, 0);
  assert.equal(fs.readlinkSync(path.join(min, owner, "CLAUDE.md")), "AGENTS.md");
  assert.deepEqual(fs.readFileSync(path.join(min, owner, "avatar.png")), png);
  assert.equal(fs.existsSync(path.join(min, owner, "MEMORY.md")), false);
  const runtime = createStorageRuntime({ publicRoot: botsDir, localStateFile: path.join(temp, "local.json"),
    env: { YOTILE_BOTS_DB_PATH: filename } });
  t.after(() => runtime.syncEngine.close());
  const publicMemo = path.join(botsDir, owner, "MEMORY.md"), stage = path.join(runtime.root, owner, "MEMORY.md");
  fs.writeFileSync(publicMemo, "external change");
  await assert.rejects(runtime.transact(() => {
    fs.writeFileSync(stage, "incomplete change");
    throw new Error("simulated failure");
  }, { actor, writes: true }), /simulated failure/);
  assert.equal(fs.readFileSync(stage, "utf8"), memory);
  assert.equal(fs.readFileSync(publicMemo, "utf8"), memory);
  assert.equal(repo.latestRevision(), runtime.repo.latestRevision());
});

test("concurrent governance writes cannot be swallowed by a daemon compatibility transaction", async (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const runtime = createStorageRuntime({ publicRoot: botsDir, localStateFile: path.join(temp, "local.json"), env: { YOTILE_BOTS_DB_PATH: filename } });
  t.after(() => runtime.syncEngine.close());
  const extra = owner + "/new.md", state = owner + "/STATE.md";
  await assert.rejects(runtime.transact(() => {
    fs.writeFileSync(path.join(runtime.root, state), "staged");
    repo.changeDocuments({ actor: "governance:owner-cli", changes: [text(extra, "peer commit")] });
  }, { actor, writes: true }), { code: "VERSION_CONFLICT" });
  assert.equal(Buffer.from(repo.getDocument(extra).content).toString(), "peer commit");
  assert.equal(repo.getDocument(state), undefined);
  assert.equal(fs.readFileSync(path.join(runtime.root, extra), "utf8"), "peer commit");
});

test("a cross-connection ownership transfer aborts an in-flight pipeline authorization without changing its private tree", async (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const resourceId = randomUUID();
  const key = "_projects/" + project + "/project.json";
  const original = { ...JSON.parse(Buffer.from(repo.getDocument(key).content)),
    resources: [{ id: resourceId, type: "git", key: "name:fixture", purpose: "Fixture" }] };
  repo.changeDocuments({ actor, changes: [jsonDocument(key, original)] });
  const runtime = createStorageRuntime({ publicRoot: botsDir, localStateFile: path.join(temp, "local.json"), env: { YOTILE_BOTS_DB_PATH: filename } });
  t.after(() => runtime.syncEngine.close());
  const workspaceRoot = path.join(temp, "project-workspace");
  fs.mkdirSync(workspaceRoot);
  const local = { projectBindings: { [resourceId]: { t3ProjectId: "native-fixture", workspaceRoot: fs.realpathSync(workspaceRoot) } },
    projectBindingScopes: { [resourceId]: { projectId: project, key: "name:fixture", origin: null } } };
  const workspace = createWorkspaceReader({ root: runtime.root, publicRoot: botsDir, home: temp, getLocal: () => local,
    projectStore: createProjectsStore({ root: runtime.root, spaceStore: createSpacesStore(runtime.root), getLocal: () => local, getSyncStatus: () => ({}) }),
    stable: runtime.syncEngine.withStableWorktree, assertFresh: runtime.assertFreshAuthorization });
  const pipeline = { botId: archived, t3: { yotileProjectId: project, resourceId } };
  let dispatched = false;
  await assert.rejects(runtime.transact(async () => {
    const target = await workspace(pipeline);
    await new Promise((resolve) => setImmediate(resolve));
    repo.updateRuntime("job_runs", "fixture", actor, () => ({}));
    await workspace(pipeline, { expectedTarget: target });
    repo.changeDocuments({ actor: "governance:owner-cli", changes: [jsonDocument(key, { ...original, ownerBotId: owner })] });
    try {
      await workspace(pipeline, { expectedTarget: target, onAuthorized() { dispatched = true; } });
    } finally {
      assert.equal(JSON.parse(fs.readFileSync(path.join(runtime.root, key))).ownerBotId, archived);
    }
  }), { status: 409, code: "CONTEXT_OR_ACL_STALE" });
  assert.equal(dispatched, false);
  await runtime.transact(() => assert.equal(JSON.parse(fs.readFileSync(path.join(runtime.root, key))).ownerBotId, owner));
});

test("snapshot export protects Git metadata by default and preserves it when requested", (t) => {
  const { temp, botsDir, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const out = path.join(temp, "snapshot-git");
  exportSnapshot(repo, out);
  assert.equal(spawnSync("git", ["init", "-q", out]).status, 0);
  const gitHead = path.join(out, ".git", "HEAD");
  const originalHead = fs.readFileSync(gitHead);
  repo.changeDocuments({ actor, changes: [text("SHARED.md", "Updated export")] });
  assert.throws(() => exportSnapshot(repo, out), { status: 409, message: /Explicit preservation/ });
  assert.deepEqual(fs.readFileSync(gitHead), originalHead);
  assert.equal(fs.readFileSync(path.join(out, "SHARED.md"), "utf8"), "全局 Walnut\n");
  exportSnapshot(repo, out, { preserveGit: true });
  assert.deepEqual(fs.readFileSync(gitHead), originalHead);
  assert.equal(fs.readFileSync(path.join(out, "SHARED.md"), "utf8"), "Updated export");
  fs.renameSync(out, path.join(temp, ".snapshot-git.yotile-previous"));
  assert.throws(() => exportSnapshot(repo, out), { status: 409, message: /Explicit preservation/ });
  assert.deepEqual(fs.readFileSync(path.join(temp, ".snapshot-git.yotile-previous", ".git", "HEAD")), originalHead);
  exportSnapshot(repo, out, { preserveGit: true });
  assert.deepEqual(fs.readFileSync(gitHead), originalHead);
});

test("VACUUM INTO hot backup retention and read-only snapshot export round trip", (t) => {
  const { temp, repo, botsDir } = fixture(t);
  importFromTree(repo, botsDir);
  const directory = path.join(temp, "backups");
  for (let i = 0; i < 16; i++) hotBackup(repo, directory);
  assert.equal(fs.readdirSync(directory).length, 14);
  const backup = hotBackup(repo, directory);
  const restored = new Repository(new SQLiteAdapter(backup.file, { readOnly: true }));
  t.after(() => restored.close());
  assert.equal(verifyParity(restored, botsDir).ok, true);
  const out = path.join(temp, "snapshot");
  const first = exportSnapshot(repo, out);
  fs.renameSync(out, path.join(temp, ".snapshot.yotile-previous"));
  const second = exportSnapshot(repo, out);
  assert.deepEqual(first, second);
  assert.equal(fs.statSync(path.join(out, owner, "MEMORY.md")).mode & 0o777, 0o400);
  const receiver = new Repository(new SQLiteAdapter(":memory:"));
  t.after(() => receiver.close());
  importFromTree(receiver, out);
  assert.equal(verifyParity(receiver, botsDir).ok, true);
});

function cli(script, args, env, input) {
  const result = spawnSync(process.execPath, [new URL(script, import.meta.url).pathname, ...args],
    { encoding: "utf8", env, input, maxBuffer: 2_000_000 });
  return { status: result.status, data: JSON.parse((result.stdout || result.stderr).trim()) };
}

function ruleFixture(t) {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const env = { HOME: temp, PATH: process.env.PATH, YOTILE_BOTS_DIR: botsDir, YOTILE_BOTS_DB_PATH: filename };
  const run = (command, args, input) => cli("./yotile-admin.mjs", [command, ...args], env, input);
  const reject = (command, args, error, input) => {
    const before = repo.latestRevision();
    const result = run(command, args, input);
    assert.equal(result.status, 1);
    assert.equal(result.data.ok, false);
    assert.match(result.data.error, error);
    assert.equal(repo.latestRevision(), before);
  };
  const write = (command, key, content, args, input) => {
    const before = repo.latestRevision();
    const version = repo.getDocument(key)?.version ?? 0;
    const result = run(command, [...args, "--confirm"], input);
    assert.equal(result.status, 0, result.data.error);
    const receipt = result.data;
    assert.equal(receipt.ok, true);
    assert.equal(receipt.revision, digest(content));
    assert.equal(receipt.path, path.join(botsDir, key));
    assert.equal(receipt.daemonRestartRequired, false);
    assert.equal(receipt.mirrorEnabled, true);
    assert.equal(receipt.latestRevision, repo.latestRevision());
    assert.ok(receipt.latestRevision > before);
    assert.equal(receipt.projectionError, undefined);
    assert.equal(receipt.content, undefined);
    assert.equal(repo.getDocument(key).version, version + 1);
    assert.equal(Buffer.from(repo.getDocument(key).content).toString(), content);
    assert.equal(fs.readFileSync(receipt.path, "utf8"), content);
    const changes = repo.revisions({ after: before });
    assert.ok(changes.every((row) => row.actor === "governance:owner-cli" && row.transaction_id === changes[0].transaction_id));
    assert.ok(changes.some((row) => row.operation === command));
    return receipt;
  };
  const agents = () => [owner, archived, peer].map((id) => fs.readFileSync(path.join(botsDir, id, "AGENTS.md"), "utf8"));
  return { temp, repo, reject, write, agents };
}

test("owner CLI updates shared rules from text, a file and stdin, with revision checks and all active Bot projections", (t) => {
  const { temp, repo, reject, write, agents } = ruleFixture(t);
  const command = "update-shared", key = "SHARED.md";
  const first = "第一条规则\n", second = "# 交付\n\n- 复核\n";
  const file = path.join(temp, "shared.md");
  fs.writeFileSync(file, second);
  reject(command, ["--content", first], /--confirm/);
  reject(command, ["--confirm"], /exactly one/);
  reject(command, ["--confirm", "--content", "", "--content-file", file], /exactly one/);
  const { revision } = write(command, key, first, ["--content", first]);
  for (const agent of agents()) assert.match(agent, /第一条规则/);
  write(command, key, second, ["--content-file", file, "--expected-revision", revision]);
  reject(command, ["--confirm", "--content", first, "--expected-revision", revision], /规则已更新/);
  for (const agent of agents()) {
    assert.ok(agent.includes(second.trim()));
    assert.doesNotMatch(agent, /第一条规则|核心数据保持可恢复/);
  }
  assert.ok(repo.search("复核", { scope: "global" }).some((row) => row.path === key));
  const stdin = ["--confirm", "--content-file", "-"];
  reject(command, stdin, /UTF-8/, Buffer.from([0xff]));
  reject(command, stdin, /UTF-8/, "a\0b");
  reject(command, stdin, /exceeds/, "a".repeat(768_001));
  reject(command, stdin, /正文无效/, "a".repeat(256_001));
  reject(command, stdin, /冲突/, "<<<<<<< HEAD\n");
  reject(command, ["--confirm", "--content", '{"token":"fixture"}'], /Credentials/);
  write(command, key, "最后一条\n", ["--content-file", "-"], "最后一条\n");
  write(command, key, "", ["--content", ""]);
  for (const agent of agents()) assert.doesNotMatch(agent, /全局规则|最后一条/);
});

test("owner CLI refreshes Bot instructions while respecting a disabled compatibility mirror", (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const projection = path.join(temp, "projection");
  const result = cli("./yotile-admin.mjs", ["update-shared", "--confirm", "--content", "SQLite only"], {
    HOME: temp, PATH: process.env.PATH, YOTILE_BOTS_DIR: projection, YOTILE_BOTS_DB_PATH: filename,
    YOTILE_BOTS_COMPAT_MIRROR: "0",
  });
  assert.equal(result.status, 0, result.data.error);
  assert.equal(result.data.mirrorEnabled, false);
  assert.equal(repo.getDocument("SHARED.md").digest, result.data.revision);
  assert.equal(fs.existsSync(result.data.path), false);
  assert.match(fs.readFileSync(path.join(projection, owner, "AGENTS.md"), "utf8"), /SQLite only/);
});

test("owner CLI reports a committed rule even when its disk projection fails", (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const key = "_playbooks/quality.md";
  const projected = path.join(botsDir, key);
  fs.mkdirSync(projected);
  const content = "---\nid: quality\nname: Review\ntrigger: Delivery\n---\nCheck the result\n";
  const result = cli("./yotile-admin.mjs", ["update-playbook", "--id", "quality", "--confirm", "--content", content], {
    HOME: temp, PATH: process.env.PATH, YOTILE_BOTS_DIR: botsDir, YOTILE_BOTS_DB_PATH: filename,
  });
  assert.equal(result.status, 0, result.data.error);
  assert.equal(result.data.ok, true);
  assert.match(result.data.projectionError, /SQLite committed/);
  assert.equal(result.data.revision, repo.getDocument(key).digest);
  assert.equal(result.data.latestRevision, repo.latestRevision());
  assert.ok(fs.statSync(projected).isDirectory());
});

test("owner CLI validates playbook IDs, headers and revisions, preserving Markdown bytes and projecting only the index", (t) => {
  const { temp, repo, reject, write, agents } = ruleFixture(t);
  const command = "update-playbook", key = "_playbooks/dispatch.md";
  const body = "---\r\nid: dispatch\r\nname:  派发  \r\ntrigger:  新请求  \r\n---\r\n操作正文\r\n";
  const args = ["--id", "dispatch"], confirmed = [...args, "--confirm"];
  reject(command, [...args, "--content", body], /--confirm/);
  reject(command, confirmed, /exactly one/);
  reject(command, [...confirmed, "--content", body, "--content-file", "-"], /exactly one/);
  reject(command, ["--confirm", "--content", body], /--id/);
  for (const id of ["shared", "unknown", "../dispatch", "dispatch/../../SHARED", "__proto__"])
    reject(command, ["--confirm", "--id", id, "--content", body], /--id|未知手册/);
  for (const invalid of ["", "body", body.replace("dispatch", "quality"), body.replace("派发", " "),
    body.replace("新请求", " "), body.replace("操作正文", " "), body.replace("派发", "a".repeat(81))])
    reject(command, [...confirmed, "--content", invalid], /手册必须/);
  const previous = repo.getDocument(key).digest;
  const receipt = write(command, key, body, [...args, "--expected-revision", previous, "--content-file", "-"], body);
  assert.equal(receipt.name, "派发");
  assert.equal(receipt.trigger, "新请求");
  assert.equal(repo.get("playbooks", key).content_hash, receipt.revision);
  reject(command, [...confirmed, "--expected-revision", previous, "--content", body], /规则已更新/);
  for (const agent of agents()) {
    assert.match(agent, /dispatch 派发：新请求 → \/bots\/playbooks\/dispatch/);
    assert.doesNotMatch(agent, /操作正文|Dispatch Request/);
  }
  const file = path.join(temp, "quality.md");
  const quality = body.replace("dispatch", "quality");
  fs.writeFileSync(file, quality);
  fs.symlinkSync(file, file + ".link");
  reject(command, [...confirmed, "--content-file", file + ".link"], /regular input/);
  write(command, "_playbooks/quality.md", quality, ["--id", "quality", "--content-file", file]);
  write(command, key, body + "更多\n", [...args, "--content", body + "更多\n"]);
});

test("confirmed owner CLI rehearses project transfer, collaboration, archive, model/rule edits, notes, and Skill changes", (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const common = ["--bots-dir", botsDir, "--db-path", filename];
  const run = (command, args = [], confirm = true) => cli("./yotile-admin.mjs", [command, ...common, ...args, ...(confirm ? ["--confirm"] : [])],
    { ...process.env, YOTILE_BOTS_MODE: "standalone", YOTILE_BOTS_LOCAL_STATE: path.join(temp, "local.json") });
  const input = (name, data) => { const file = path.join(temp, name); fs.writeFileSync(file, data); return file; };
  const ok = (command, args) => { const result = run(command, args); assert.equal(result.status, 0, result.data.error); return result.data; };
  assert.equal(run("status", [], false).status, 1);
  assert.equal(ok("status").counts.bots, 3);
  assert.equal(run("remove-bot", ["--id", archived, "--version", "1", "--soft-archive"]).status, 1);
  assert.equal(run("transfer-project", ["--project", project, "--bot", peer, "--owner", owner, "--version", "1"]).status, 1);
  ok("transfer-project", ["--project", project, "--bot", archived, "--owner", owner, "--version", "1"]);
  assert.equal(repo.get("projects", project).owner_bot_id, owner);
  ok("set-collaborators", ["--project", project, "--bot", owner, "--version", "2", "--collaborators-file",
    input("members.json", JSON.stringify([{ botId: peer, permission: "read" }]))]);
  assert.equal(repo.list("project_members")[0].permission, "read");
  ok("remove-bot", ["--id", archived, "--version", "1", "--soft-archive"]);
  assert.equal(repo.get("bots", archived).status, "archived");
  assert.equal(fs.existsSync(path.join(botsDir, archived, "bot.json")), false);
  assert.ok(repo.getDocument(archived + "/MEMORY.md"));
  ok("update-bot", ["--id", owner, "--version", "1", "--patch-file", input("profile.json", JSON.stringify({
    defaultModel: { instanceId: "codex", model: "example-model", options: { reasoningEffort: "high" } }, instructions: "Use space rules." }))]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(botsDir, owner, "bot.json"), "utf8")).defaultModel.options,
    [{ id: "reasoningEffort", value: "high" }]);
  ok("update-space", ["--id", space, "--version", "1", "--patch-file", input("space.json", '{"content":"Shared rules"}')]);
  const note = input("note.md", "Second entry\n");
  ok("append-note", ["--id", owner, "--version", "1", "--date", "2026-12-31", "--content-file", note]);
  assert.equal(Buffer.from(repo.getDocument(owner + "/memory/2026-12-31.md").content).toString(), "Daily rehearsal\nSecond entry\n");
  ok("set-state", ["--id", owner, "--version", "0", "--content-file", input("state.md", "One active task\n")]);
  ok("set-skill", ["--id", owner, "--version", "1", "--path", ".agents/skills/example/SKILL.md", "--content-file", input("skill.md", "Updated skill\n")]);
  const snapshot = path.join(temp, "governance-export");
  ok("export-snapshot", ["--out-dir", snapshot]);
  assert.ok(fs.existsSync(path.join(snapshot, archived, "bot.json")));
  assert.equal(spawnSync("git", ["init", "-q", snapshot]).status, 0);
  const guarded = run("export-snapshot", ["--out-dir", snapshot]);
  assert.equal(guarded.status, 1);
  assert.match(guarded.data.error, /Explicit preservation/);
  ok("export-snapshot", ["--out-dir", snapshot, "--preserve-git"]);
  assert.ok(fs.existsSync(path.join(snapshot, ".git", "HEAD")));
  const stateFile = input("next-state.md", "State after export\n");
  const optionalExport = ["--id", owner, "--version", "1", "--content-file", stateFile, "--snapshot-dir", snapshot];
  assert.equal(run("set-state", optionalExport).status, 1);
  assert.equal(repo.getDocument(owner + "/STATE.md").version, 1);
  ok("set-state", [...optionalExport, "--preserve-git"]);
  assert.equal(fs.readFileSync(path.join(snapshot, owner, "STATE.md"), "utf8"), "State after export\n");
  assert.ok(fs.existsSync(path.join(snapshot, ".git", "HEAD")));
  const operations = repo.revisions({ limit: 1000 }).filter(({ actor }) => actor === "governance:owner-cli").map(({ operation }) => operation);
  for (const operation of ["transfer-project", "set-collaborators", "remove-bot", "update-bot", "update-space", "append-note", "set-state", "set-skill", "export-snapshot"])
    assert.ok(operations.includes(operation), operation);
});

test("owner CLI lists SQLite projects, sets shared delivery policy, and creates draft runs", (t) => {
  const { temp, botsDir, filename, repo } = fixture(t);
  importFromTree(repo, botsDir);
  const projection = path.join(temp, "projection");
  const env = { HOME: temp, PATH: process.env.PATH, YOTILE_BOTS_DIR: projection, YOTILE_BOTS_DB_PATH: filename };
  const run = (command, args = [], input) => cli("./yotile-admin.mjs", [command, ...args], env, input);
  const ok = (command, args = [], input) => {
    const result = run(command, ["--confirm", ...args], input);
    assert.equal(result.status, 0, result.data.error);
    assert.equal(result.data.ok, true);
    return result.data;
  };
  const reject = (command, args, error, { input, code } = {}) => {
    const before = repo.latestRevision();
    const result = run(command, args, input);
    assert.equal(result.status, 1);
    assert.equal(result.data.ok, false);
    assert.match(result.data.error, error);
    if (code) assert.equal(result.data.code, code);
    assert.equal(repo.latestRevision(), before);
  };
  const key = "_projects/" + project + "/project.json";
  const before = repo.latestRevision();
  reject("list-projects", [], /--confirm/);
  const { digest: revision } = repo.getDocument(key);
  assert.deepEqual(ok("list-projects"), { ok: true, projects: [
    { id: project, name: "Photography", ownerBotId: archived, status: "active", revision, delivery: null },
  ] });
  assert.equal(repo.latestRevision(), before);
  assert.equal(fs.existsSync(projection), false);

  const setPolicy = "set-project-delivery";
  const policyArgs = ["--project", project, "--delivery-file", "-"];
  const tracker = { adapter: "github", repo: "example/photography" };
  const policy = { enabled: true, tracker };
  reject(setPolicy, policyArgs, /--confirm/, { input: JSON.stringify(policy) });
  reject(setPolicy, [...policyArgs, "--confirm"], /明文凭据/, {
    input: JSON.stringify({ ...policy, checkCommands: ["API_KEY=fixture-literal ./check"] }),
  });
  reject(setPolicy, [...policyArgs, "--confirm"], /阶段映射无效/, {
    input: JSON.stringify({ ...policy, tracker: { ...tracker, stageStatusMap: { in_progress: "closed" } } }),
  });
  const saved = ok(setPolicy, [...policyArgs, "--expected-revision", revision], JSON.stringify(policy));
  assert.equal(saved.projectId, project);
  assert.notEqual(saved.revision, revision);
  assert.deepEqual(saved.delivery, { ...policy, baseRef: "origin/main", reviewPolicy: "risk_based", checkCommands: [], environments: [] });
  assert.equal(repo.getDocument(key).digest, saved.revision);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projection, key), "utf8")).delivery, saved.delivery);
  const file = path.join(temp, "delivery.json");
  fs.writeFileSync(file, JSON.stringify({ ...policy, reviewPolicy: "always" }));
  reject(setPolicy, ["--project", project, "--delivery-file", file, "--expected-revision", revision, "--confirm"], /项目已更新/);
  const updated = ok(setPolicy, ["--project", project, "--delivery-file", file]);
  assert.deepEqual(ok("list-projects").projects[0], { id: project, name: "Photography", ownerBotId: archived,
    status: "active", revision: updated.revision, delivery: updated.delivery });
  assert.equal(updated.delivery.reviewPolicy, "always");

  const create = "create-delivery-run";
  const issueArgs = ["--project", project, "--issue-title", "Fix export"];
  reject(create, [...issueArgs, "--issue-ref", "17"], /--confirm/);
  reject(create, [...issueArgs, "--issue-ref", "other/photography#17", "--confirm"], /仓库不匹配/);
  const { run: draft } = ok(create, [...issueArgs, "--issue-ref", "17", "--source-kind", "group", "--high-risk",
    "--issue-url", "https://github.com/example/photography/issues/17", "--scope-summary", "Export changed files",
    "--acceptance-criteria", "Preserve existing photos"]);
  assert.deepEqual(draft, { ...draft, projectId: project, ownerBotId: archived, stage: "draft", version: 1, sourceKind: "group",
    issueRef: "example/photography#17", issueTitle: "Fix export", issueUrl: "https://github.com/example/photography/issues/17",
    highRisk: true, scopeSummary: "Export changed files", acceptanceCriteria: "Preserve existing photos",
    fixApproval: null, releaseApproval: null, writebacks: {} });
  assert.equal(repo.deliveryRun(draft.id).stage, "draft");
  reject(create, [...issueArgs, "--issue-ref", "example/photography#17", "--confirm"], /活跃交付单/, { code: "DELIVERY_ISSUE_ACTIVE" });
  assert.equal(ok(create, [...issueArgs, "--issue-ref", "18"]).run.sourceKind, "manual");

  const changes = repo.revisions({ limit: 1000 }).filter((row) => row.actor === "governance:owner-cli");
  assert.equal(changes.filter(({ operation }) => operation === setPolicy).length, 2);
  assert.equal(changes.filter(({ entity, operation }) => entity === "delivery_runs" && operation === "create").length, 2);
});

test("migration execute keeps a timestamped copy and publishes only verified initial databases", (t) => {
  const { temp, botsDir } = fixture(t);
  const home = path.join(temp, "yotile"), copied = path.join(home, "bots");
  fs.mkdirSync(home);
  fs.cpSync(botsDir, copied, { recursive: true, verbatimSymlinks: true });
  const filename = path.join(home, "yotile.db"), pipeline = path.join(temp, "state.json");
  fs.writeFileSync(pipeline, '{"watermark":42}', { mode: 0o600 });
  const routineId = randomUUID();
  writeTree(copied, [jsonDocument(owner + "/routines.json", { version: 1, routines: [
    { id: routineId, enabled: true, schedule: { type: "daily", time: "10:00" }, schedulerDeviceId: "fedora" },
  ] })]);
  fs.writeFileSync(path.join(home, "local.json"), '{"deviceId":"mac-mini"}');
  fs.writeFileSync(path.join(home, "pipelines.json"), JSON.stringify({ enabled: true, schedulerDeviceId: "fedora",
    gateway: { url: "http://127.0.0.1", model: "fixture" }, pipelines: [
      { id: "review", botId: owner, adapter: "fixture", module: "fixture.mjs", projectName: "Fixture", options: {},
        t3: { projectKey: "name:fixture", executable: "/bin/true", baseDir: home, baseRef: "main",
          provider: "codex", model: "fixture", checkCommands: ["test"] } },
    ] }));
  const rehearsal = cli("./migrate-v2-sqlite.mjs", ["--rehearsal", "--yotile-dir", home], process.env);
  assert.equal(rehearsal.status, 0, rehearsal.data.error);
  assert.deepEqual(rehearsal.data.orphanedSchedules, [{ kind: "routine", id: routineId, botId: owner,
    schedulerDeviceId: "fedora", reason: "NON_HUB_DEVICE" },
  { kind: "pipeline", id: "review", botId: owner, schedulerDeviceId: "fedora", reason: "NON_HUB_DEVICE" }]);
  const result = cli("./migrate-v2-sqlite.mjs", ["--execute", "--yotile-dir", home, "--pipeline-state", pipeline,
    "--backup-dir", path.join(temp, "migration-backups")], process.env);
  assert.equal(result.status, 0, result.data.error);
  assert.ok(result.data.ok);
  assert.deepEqual(result.data.orphanedSchedules, rehearsal.data.orphanedSchedules);
  assert.deepEqual(fs.readFileSync(path.join(result.data.backup, "feedback-pipeline-state.json")), fs.readFileSync(pipeline));
  const migrated = new Repository(new SQLiteAdapter(filename, { readOnly: true }));
  t.after(() => migrated.close());
  assert.equal(verifyParity(migrated, copied).ok, true);
});
