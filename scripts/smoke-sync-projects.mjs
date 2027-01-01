import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGitSync } from "../daemon/sync-git.mjs";

// The node:test worker and all its children use only disposable directories and file remotes.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-sync-test-"));
test.after(() => fs.rmSync(home, { force: true, recursive: true }));
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
Object.assign(process.env, {
  HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: ["core", "autocrlf"].join("."), GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
});
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const put = (cwd, file, data) => {
  const target = path.join(cwd, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof data === "string" ? data : JSON.stringify(data, null, 2) + "\n");
};
const read = (cwd, file) => fs.readFileSync(path.join(cwd, file), "utf8");
const commit = (cwd) => {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-m", "fixture");
  return git(cwd, "rev-parse", "HEAD");
};
const date = "2026-12-29";
const [id, owner, peer, next, spaceId] = Array.from({ length: 5 }, () => randomUUID());
const dir = `_projects/${id}/`;
const registration = dir + "project.json";
const memory = dir + "MEMORY.md";
const note = dir + `memory/${date}.md`;
const archive = dir + "archive/memory-archive.jsonl";
const decisions = dir + "DECISIONS.md";
const tasks = dir + "STATE.md";
const config = {
  schemaVersion: 1, id, name: "共享项目", slug: "demo", aliases: [], description: "",
  spaceId, ownerBotId: owner, status: "active", resources: [],
  collaborators: [{ botId: peer, permission: "read" }],
};
const doc = (...rows) => ["# 记录", "", ...rows.map((row) => "- " + JSON.stringify(row)), ""].join("\n");
const task = (title) => ({ id: randomUUID(), date, title, detail: "", status: "active" });
const decision = (conclusion, ...supersedes) => ({ id: randomUUID(), date, conclusion, basis: "ADR", status: "active", supersedes });
const daily = (source) => ({ id: randomUUID(), date, source, text: "记录" });
const archived = (content) => ({ id: randomUUID(), content, archivedAt: date, section: "Learned" });
const log = (...rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const mem = "# Memory\n\n## Pinned\n- 规则\n\n## Learned\n- 经验\n";
const ok = async (engine) => {
  const status = await engine.sync();
  assert.equal(status.state, "idle", status.lastError);
  assert.equal(status.conflict, null);
  assert.ok(status.lastSyncAt);
};

async function pair(t, seed = {}, projects = true) {
  const temp = fs.mkdtempSync(path.join(home, "pair-"));
  const a = path.join(temp, "a"), b = path.join(temp, "b"), remote = path.join(temp, "origin.git");
  git(temp, "init", "--bare", "--initial-branch=main", remote);
  git(temp, "init", "--initial-branch=main", a);
  const refresh = [];
  const engine = (root) => createGitSync({
    root, getConfig: () => ({ remote, autoSync: false }), disableTimers: true,
    onWorktreeChanged: (success) => refresh.push({ root, success, head: git(root, "rev-parse", "HEAD") }),
  });
  const first = engine(a), second = engine(b);
  t.after(() => { first.close(); second.close(); });
  if (projects) {
    for (const botId of [owner, peer, next]) put(a, `${botId}/bot.json`, { id: botId, name: "助手", spaceId });
    put(a, `_spaces/${spaceId}/space.json`, { id: spaceId, name: "项目域", color: "#cccccc", order: 0 });
    put(a, registration, config);
  }
  for (const [file, value] of Object.entries(seed)) put(a, file, value);
  await ok(first);
  git(temp, "clone", remote, b);
  const blocked = async (file, reason) => {
    const upstream = git(remote, "rev-parse", "HEAD");
    const status = await second.sync();
    assert.equal(status.state, "error", status.lastError);
    assert.ok(status.lastError.includes(file), status.lastError);
    assert.match(status.lastError, reason);
    assert.equal(status.conflict?.file, file);
    assert.equal(status.conflict.remote, upstream);
    assert.equal(status.conflict.local, git(b, "rev-parse", "HEAD"));
    assert.equal(git(remote, "rev-parse", "HEAD"), upstream);
    assert.equal(git(b, "status", "--porcelain"), "");
    assert.equal(fs.existsSync(path.join(b, ".git/MERGE_HEAD")), false);
    assert.equal(second.worktreeBusy(), false);
    return status;
  };
  return { a, b, first, second, remote, refresh, blocked };
}

test("independent project entries converge by ID; archived facts stay out of Learned only", async (t) => {
  const original = task("任务");
  const { a, b, first, second, remote } = await pair(t, { [tasks]: doc(original), [memory]: mem });
  const common = daily("共同"), other = task("离线"), left = daily("A"), right = daily("B");
  const done = { ...original, status: "done" };
  const da = decision("A"), db = decision("B");
  const tombstone = archived("规则"), extra = archived("另一条");
  put(a, tasks, doc(done));
  put(b, tasks, doc(original, other));
  put(a, decisions, doc(da));
  put(b, decisions, doc(db));
  put(a, note, doc(common, left));
  put(b, note, doc(common, right).replaceAll("\n", "\r\n"));
  put(a, archive, log(tombstone));
  put(b, archive, log(extra));
  put(a, memory, mem + "- A\n");
  put(b, memory, mem + "- 规则\n- B\n");
  put(a, registration, { ...config, name: "改名" });
  put(b, registration, { ...config, ownerBotId: next });
  await ok(first);
  await ok(second);
  await ok(first);
  for (const dir of [a, b]) {
    assert.equal(read(dir, tasks), doc(done, other));
    assert.equal(read(dir, decisions), doc(da, db));
    assert.equal(read(dir, note), doc(common, left, right));
    assert.equal(read(dir, archive), log(tombstone, extra));
    assert.equal(read(dir, memory), mem + "- A\n- B\n");
    assert.deepEqual(JSON.parse(read(dir, registration)), { ...config, name: "改名", ownerBotId: next });
    assert.equal(git(dir, "rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"));
  }
});

test("project tombstones preserve same-text Learned entries with different metadata", async (t) => {
  for (const separator of ["", "- 保留的独立经验\n"]) {
    await t.test(separator ? "separated edits" : "adjacent edits", async (t) => {
      const expired = "报价 30 [expires:2020-01-01]";
      const original = mem + "- " + expired + "\n" + separator;
      const permanent = "- 报价 30 [source:新合同]\n";
      const { a, b, first, second } = await pair(t, { [memory]: original });
      put(a, memory, mem + separator);
      put(a, archive, log({ ...archived(expired), rawLine: "- " + expired, reason: "expired" }));
      put(b, memory, original + permanent);
      await ok(first);
      await ok(second);
      await ok(first);
      for (const root of [a, b]) assert.equal(read(root, memory), mem + separator + permanent);
    });
  }
});

test("same-ID project archives merge timestamp differences and block payload differences", async (t) => {
  const entry = { ...archived("重复经验"), rawLine: "- 重复经验", reason: "exact_duplicate" };
  const earlier = { ...entry, archivedAt: date + "T01:00:00.000Z" };
  const later = { ...entry, archivedAt: date + "T02:00:00.000Z" };
  await t.test("different archivedAt", async (t) => {
    const { a, b, first, second } = await pair(t);
    put(a, archive, log(later));
    put(b, archive, log(earlier));
    await ok(first);
    await ok(second);
    await ok(first);
    for (const root of [a, b]) assert.equal(read(root, archive), log(earlier));
  });
  await t.test("different payload", async (t) => {
    const { a, b, first, blocked } = await pair(t);
    put(a, archive, log(later));
    const divergent = { ...earlier, mergedInto: "另一个保留条目" };
    put(b, archive, log(divergent));
    await ok(first);
    await blocked(archive, /同一 ID/);
    assert.equal(read(a, archive), log(later));
    assert.equal(read(b, archive), log(divergent));
  });
});

test("Git-clean concurrent transfer and grant do not silently combine, including on retry", async (t) => {
  const { a, b, first, blocked, second } = await pair(t);
  const transfer = { ...config, ownerBotId: next };
  put(a, registration, transfer);
  put(b, registration, { ...config, collaborators: [{ botId: peer, permission: "contribute" }] });
  put(b, note, doc(daily("离线")));
  const local = read(b, registration);
  await ok(first);
  const status = await blocked(registration, /权限/);
  assert.equal(read(b, registration), local);
  assert.match(read(b, note), /离线/);
  assert.equal((await blocked(registration, /权限/)).conflict.local, status.conflict.local);
  // Explicit resolution picks the transfer. An unrelated offline event survives retry.
  put(b, registration, transfer);
  await ok(second);
  await ok(first);
  assert.equal(read(a, note), read(b, note));
});

test("Git-clean merge breaks a member reference: abort restores both commits and no transient tree escapes", async (t) => {
  const { a, b, first, second, blocked, refresh } = await pair(t);
  put(a, registration, { ...config, ownerBotId: next });
  fs.unlinkSync(path.join(b, next, "bot.json"));
  put(b, note, doc(daily("B")));
  await ok(first);
  const status = await blocked(registration, /引用|JSON/);
  assert.equal(read(b, registration), JSON.stringify(config, null, 2) + "\n");
  assert.match(read(b, note), /"B"/);
  assert.deepEqual(refresh.at(-1), { root: b, success: false, head: status.conflict.local });
  assert.equal(await second.withStableWorktree(() => git(b, "rev-parse", "HEAD")), status.conflict.local);
});

test("delivery policy sync merges independent fields and fences an unconfirmed ownership handoff", async (t) => {
  const { a, b, first, second, blocked } = await pair(t);
  const delivery = { enabled: true, tracker: { adapter: "github", repo: "org/repository" },
    environments: [{ id: "staging", name: "Staging", deployCommand: "./deploy", runbook: "Verify the rollout" }] };
  put(a, registration, { ...config, delivery });
  put(b, registration, { ...config, name: "Updated title" });
  await ok(first);
  await ok(second);
  await ok(first);
  const merged = JSON.parse(read(a, registration));
  assert.deepEqual(merged.delivery, delivery);
  assert.equal(merged.name, "Updated title");
  put(a, registration, { ...merged, ownerBotId: next });
  put(b, registration, { ...merged, delivery: { ...delivery, checkCommands: ["npm test"] } });
  await ok(first);
  await blocked(registration, /交付策略/);
});

test("competing successors on independent lines require confirmation", async (t) => {
  const original = decision("前项"), old = { ...original, status: "superseded" }, spacer = decision("其他");
  const { a, b, first, blocked } = await pair(t, { [decisions]: doc(original, spacer) });
  put(a, decisions, doc(decision("A", original.id), old, spacer));
  put(b, decisions, doc(old, spacer, decision("B", original.id)));
  const local = read(b, decisions);
  await ok(first);
  await blocked(decisions, /竞争后继/);
  assert.equal(read(b, decisions), local);
});

test("invalid fast-forwards never reach the checkout or publish a successor", async (t) => {
  const completed = { ...task("完成"), status: "done" };
  const { a, b, blocked, refresh } = await pair(t, { [tasks]: doc(completed) });
  const base = git(b, "rev-parse", "HEAD");
  const x = decision("一"), y = decision("二", x.id);
  for (const [file, body, reason] of [
    [registration, { ...config, id: randomUUID() }, /身份/],
    [registration, { ...config, collaborators: [{ botId: owner, permission: "read" }] }, /授权/],
    [registration, { ...config, ownerSpaceId: null }, /授权领域/],
    [registration, { ...config, spaceId: randomUUID() }, /JSON|领域/],
    [registration, { ...config, delivery: { environments: [{ id: "prod", name: "Production", runbook: "TOKEN=literal" }] } }, /交付策略/],
    [decisions, doc({ ...x, supersedes: [y.id], status: "superseded" }, { ...y, status: "superseded" }), /循环/],
    [decisions, doc(y), /不存在/],
    [tasks, doc({ ...completed, status: "active" }), /重新激活/],
    [note, "- {bad private content}\n", /JSON/],
  ]) {
    const original = fs.existsSync(path.join(a, file)) ? read(a, file) : null;
    put(a, file, body);
    commit(a);
    git(a, "push", "origin", "HEAD");
    const status = await blocked(file, reason);
    assert.doesNotMatch(status.lastError, /private content/);
    assert.equal(git(b, "rev-parse", "HEAD"), base);
    assert.equal(refresh.at(-1).success, false);
    if (original === null) fs.unlinkSync(path.join(a, file));
    else put(a, file, original);
  }
});

test("first publication and local-only updates must pass semantic checks", async (t) => {
  const { a, first, remote } = await pair(t);
  const before = git(remote, "rev-parse", "HEAD");
  put(a, registration, { ...config, ownerBotId: randomUUID() });
  const rejected = await first.sync();
  assert.equal(rejected.state, "error");
  assert.equal(rejected.conflict.file, registration);
  assert.equal(git(remote, "rev-parse", "HEAD"), before);
  const empty = path.join(path.dirname(a), "empty.git");
  git(a, "init", "--bare", empty);
  const initial = createGitSync({ root: a, getConfig: () => ({ remote: empty }), disableTimers: true });
  assert.equal((await initial.sync()).conflict.remote, null);
  assert.equal(git(empty, "branch", "--list"), "");
});

test("concurrent edits/deletes retain both sides; never fall through to local-wins", async (t) => {
  const original = task("原任务"), baseLog = daily("原始"), entry = archived("归档");
  for (const [file, base, upstream, local, reason] of [
    [tasks, doc(original), doc({ ...original, status: "done" }), doc({ ...original, detail: "追改" }), /ID/],
    [note, doc(baseLog), doc(), doc({ ...baseLog, text: "更改" }), /ID/],
    [archive, log(entry), "", log({ ...entry, content: "更改" }), /ID/],
    [memory, mem, mem.replace("规则", "规则 A"), mem.replace("规则", "规则 B"), /Pinned/],
    [dir + "PROJECT.md", "base", null, "local", /删除/],
    [dir + "people/甲.md", "base", "remote", "local", /文本/],
    ["SHARED.md", "base", "remote", "local", /文本/],
    ["_playbooks/dispatch.md", "base", "remote", "local", /文本/],
  ]) {
    await t.test(file, async (t) => {
      const { a, b, first, blocked } = await pair(t, { [file]: base });
      if (upstream === null) fs.unlinkSync(path.join(a, file));
      else put(a, file, upstream);
      put(b, file, local);
      await ok(first);
      await blocked(file, reason);
      assert.equal(read(b, file), local);
    });
  }
});

test("legacy root/Bot append paths, Room messages and profile precedence still converge", async (t) => {
  const { a, b, first, second } = await pair(t, { [`${owner}/MEMORY.md`]: mem }, false);
  const room = `_rooms/${id}/messages.jsonl`;
  for (const [root, tag] of [[a, "A"], [b, "B"]]) {
    for (const prefix of ["", `${owner}/`]) {
      put(root, `${prefix}memory/${date}.md`, `- ${tag}\n`);
      put(root, `${prefix}archive/memory-archive.jsonl`, log(archived("历史 " + tag)));
    }
    put(root, room, log({ id: tag, createdAt: date }));
    put(root, `${owner}/bot.json`, { id: owner, name: tag });
    put(root, `${owner}/MEMORY.md`, mem + `- ${tag}\n`);
  }
  await ok(first);
  await ok(second);
  await ok(first);
  for (const root of [a, b]) {
    assert.equal(read(root, `${owner}/MEMORY.md`), mem + "- A\n- B\n");
    assert.equal(JSON.parse(read(root, `${owner}/bot.json`)).name, "B");
    assert.equal(read(root, room).trim().split("\n").length, 2);
    for (const prefix of ["", `${owner}/`]) {
      assert.equal(read(root, `${prefix}memory/${date}.md`), "- A\n- B\n");
      assert.equal(read(root, `${prefix}archive/memory-archive.jsonl`).trim().split("\n").length, 2);
    }
  }
});
