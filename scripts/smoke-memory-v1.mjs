import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createContextV1 } from "../daemon/context-v1.mjs";
import { createMemorySleepScheduler } from "../daemon/memory-sleep.mjs";
import { executeMigration, migrationPolicy, planMigration, previewMigration } from "../daemon/memory-migration.mjs";

const today = new Date(2026, 11, 29, 8);
const initial = "# Memory\r\n\r\n## Pinned\n- 保留 [expires:2001-01-01]\r\n\n## Learned\n" +
  "- 甲项目 校样 [2026-12-25]\n- 甲项目 校样 [2026-12-26]\n- 旧经验 [expires:2001-01-01]\n" +
  "- 保留 ABC\n- 保留 abc\n- 长期有效 [2001-01-01]\n";
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const read = (file) => fs.readFileSync(file, "utf8");
function sample(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-v1-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = randomUUID(), collaborator = randomUUID(), projectId = randomUUID();
  const bot = path.join(root, "bots", id), dir = path.join(root, "bots", "_projects", projectId);
  const marker = { synthetic: true, executorId: "mac-mini", writesPaused: true, sleepPaused: true, publishPaused: true };
  write(path.join(root, "rehearsal.json"), marker);
  const ref = { key: "git:fixture", name: "同一仓库" };
  write(path.join(bot, "bot.json"), { id, projects: [ref] });
  write(path.join(root, "bots", collaborator, "bot.json"), { id: collaborator, projects: [ref] });
  write(path.join(bot, "MEMORY.md"), initial);
  write(path.join(bot, "STATE.md"), "- 甲项目 交件 [2026-12-28]\n- 未标日期\n");
  const daily = path.join(bot, "memory", "2026-12-27.md");
  write(daily, "# 当日\n- 甲项目 评审\n- 私聊不转移\n- 甲项目 乙项目 排期\n- 多行\n  不得拆分\n");
  const profile = { schemaVersion: 1, id: projectId, name: "甲项目", slug: "alpha", aliases: [],
    spaceId: null, ownerBotId: id, collaborators: [{ botId: collaborator, permission: "read" }],
    description: "", resources: [], status: "active" };
  write(path.join(dir, "project.json"), profile);
  const second = randomUUID();
  write(path.join(root, "bots", "_projects", second, "project.json"), { ...profile, id: second, name: "乙项目", slug: "beta" });
  const memory = path.join(dir, "MEMORY.md");
  const archive = path.join(dir, "archive", "memory-archive.jsonl");
  write(memory, initial);
  write(archive, JSON.stringify({ id: randomUUID(), content: "久远历史", archivedAt: "2001-01-01", extra: true }) + "\n");
  write(path.join(dir, "DECISIONS.md"), "# Decisions\n\n");
  write(path.join(dir, "STATE.md"), "# State\n\n");
  const replicate = () => fs.cpSync(path.join(root, "bots"), path.join(root, "peer"), { recursive: true });
  replicate();
  return { root, id, bot, collaborator, dir, projectId, profile, memory, archive, daily, marker, replicate };
}
function scheduler(t, s, device, options = {}) {
  let runs = [];
  const instance = createMemorySleepScheduler({
    disableTimers: true, getDeviceId: () => device,
    getSyncStatus: () => ({ enabled: true, state: "idle", lastSyncAt: new Date().toISOString() }),
    listProjects: () => [{ id: s.projectId, dir: s.dir }], listBots: () => [{ id: s.id, dir: s.bot }],
    getRuns: () => runs, setRuns: (next) => { runs = next; }, ...options,
  });
  t.after(() => instance.close());
  return instance;
}

test("V1 Sleep: only the designated device schedules, per scope; Fedora can manually run", async (t) => {
  const s = sample(t);
  const mac = scheduler(t, s, "mac-mini"), fedora = scheduler(t, s, "fedora");
  await fedora.tick(today);
  assert.equal(fedora.status().nextRunDate, null);
  const previous = read(s.archive);
  const plan = await fedora.previewForProject(s.projectId, s.dir, today);
  assert.equal(plan.archivedExact, 1);
  assert.equal(plan.archivedExpired, 1);
  assert.equal(read(s.memory), initial);
  assert.equal(read(s.archive), previous);
  await fedora.runForProject(s.projectId, s.dir, "manual", today);
  assert.ok(read(s.archive).endsWith(previous));
  assert.equal(read(s.memory), initial.replace("- 甲项目 校样 [2026-12-25]\n", "").replace("- 旧经验 [expires:2001-01-01]\n", ""));
  assert.equal(read(path.join(s.dir, "STATE.md")), "# State\n\n");
  assert.equal(read(path.join(s.dir, "DECISIONS.md")), "# Decisions\n\n");
  await mac.tick(today);
  await mac.tick(today);
  assert.equal(mac.status(s.id).runs.length, 1);
  assert.equal(mac.status(s.projectId, "project").runs.length, 1);
  assert.equal(mac.status(s.projectId).runs.length, 0);
  assert.equal(mac.status(s.id).lastRun.archivedExact, 1);
  assert.equal(mac.status(s.projectId, "project").lastRun.changed, false);
});

test("V1 Sleep: offline, conflicts, stale sync, a second local request, and changed source defer writes", async (t) => {
  const s = sample(t);
  const original = read(s.archive);
  const ready = { enabled: true, state: "idle", lastSyncAt: new Date().toISOString() };
  let status;
  const mac = scheduler(t, s, "mac-mini", { getSyncStatus: () => status });
  const manual = (check) => mac.runForProject(s.projectId, s.dir, "manual", today, check);
  for (const flag of [{ busy: true }, { conflict: {} }, { online: false }, { state: "error" },
    { state: "syncing" }, { lastSyncAt: null }, { lastSyncAt: "2020-10-01" }]) {
    status = { ...ready, ...flag };
    await mac.tick(today);
    await assert.rejects(manual(), { status: 409 });
    assert.equal(read(s.memory), initial);
  }
  status = ready;
  let checks = 0;
  await assert.rejects(manual(() => {
    if (++checks === 2) fs.appendFileSync(s.memory, "- 整理期间新增\n");
    return true;
  }), { status: 409 });
  assert.equal(read(s.archive), original);
  assert.match(read(s.memory), /整理期间新增/);
  const pending = manual();
  await assert.rejects(manual(), /在途/);
  await pending;
  assert.match(read(s.memory), /整理期间新增/);
  write(path.join(s.dir, "project.json"), { ...s.profile, status: "archived" });
  await assert.rejects(manual(), { status: 409 });
});

test("PM-037 Sleep: no loss of old or malformed history; verify persisted archive before trimming", async (t) => {
  const s = sample(t);
  const mac = scheduler(t, s, "mac-mini");
  const before = read(s.archive);
  fs.appendFileSync(s.archive, "{broken\n");
  await assert.rejects(mac.runForProject(s.projectId, s.dir), /归档记录损坏/);
  assert.equal(read(s.memory), initial);
  assert.equal(read(s.archive), before + "{broken\n");
  write(s.archive, before);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (tmp, target) => {
    rename(tmp, target);
    if (target === s.archive) fs.appendFileSync(target, "unexpected\n");
  });
  await assert.rejects(mac.runForProject(s.projectId, s.dir), { status: 409 });
  mock.mock.restore();
  assert.equal(read(s.memory), initial);
  assert.ok(read(s.archive).includes(before));
});

test("V1 Sleep: archive retry and an identical replica use the same IDs", async (t) => {
  const s = sample(t);
  const peer = { ...s, dir: path.join(s.root, "peer", "_projects", s.projectId) };
  const mac = scheduler(t, s, "mac-mini"), fedora = scheduler(t, peer, "fedora");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (tmp, target) => {
    if (target === s.memory) throw new Error("MEMORY interrupted");
    rename(tmp, target);
  });
  await assert.rejects(mac.runForProject(s.projectId, s.dir, "manual", today), /MEMORY interrupted/);
  mock.mock.restore();
  const archive = read(s.archive);
  assert.equal(read(s.memory), initial);
  await Promise.all([
    mac.runForProject(s.projectId, s.dir, "manual", today),
    fedora.runForProject(s.projectId, peer.dir, "manual", new Date(today.getTime() + 60000)),
  ]);
  assert.equal(read(s.archive), archive);
  const ids = (raw) => raw.trimEnd().split("\n").map((line) => JSON.parse(line).id);
  assert.deepEqual(ids(read(path.join(peer.dir, "archive", "memory-archive.jsonl"))), ids(archive));
  assert.equal(read(path.join(peer.dir, "MEMORY.md")), read(s.memory));
});

function approved(s) {
  const scan = previewMigration(s.root);
  const target = scan.projects.find((p) => p.id === s.projectId);
  const map = (content, kind, extra) => ({
    sourceId: scan.entries.find((e) => e.content === content).sourceId, kind, projectId: target.id,
    visibilityRevision: target.visibilityRevision, ...extra,
  });
  const mapping = { revision: scan.revision, executorId: "mac-mini", entries: [
    map("甲项目 评审", "daily"), map("甲项目 校样 [2026-12-25]", "decision", { basis: "审核单 7" }),
    map("甲项目 交件 [2026-12-28]", "state", { title: "交件", status: "active" }),
  ] };
  const plan = planMigration(s.root, mapping);
  return { scan, mapping, plan, run: (action) => executeMigration(s.root, action, mapping, plan.confirmation) };
}

test("migration: read-only preview rescans bindings, distinguishes mixed notes and protects Pinned", (t) => {
  const s = sample(t);
  const snapshot = () => fs.readdirSync(s.root, { recursive: true }).sort().map((f) => {
    const info = fs.statSync(path.join(s.root, f));
    return [f, info.mtimeMs, info.size];
  });
  const before = snapshot();
  const { scan, mapping, plan } = approved(s);
  assert.equal(scan.bindings.length, 2);
  assert.equal(new Set(scan.bindings.map((b) => b.key)).size, 1);
  assert.equal(scan.projects.length, 2);
  assert.ok(scan.entries.some((e) => e.content === "私聊不转移" && e.unclassified));
  assert.ok(scan.entries.some((e) => e.conflicts.includes("ambiguous") && e.candidates.length === 2));
  for (const e of scan.entries.filter((e) => e.section === "Pinned" || e.content === "多行" || e.content === "未标日期")) {
    assert.throws(() => planMigration(s.root, { ...mapping, entries: [{ ...mapping.entries[0], sourceId: e.sourceId }] }), /受保护/);
  }
  assert.equal(new Set(plan.ledger.map((r) => r.targetId)).size, 3);
  assert.deepEqual(snapshot(), before);
});

test("migration: explicit mapping, verified backup, idempotence, two-machine cutover and non-destructive rollback", (t) => {
  const s = sample(t);
  const { mapping, run, plan } = approved(s);
  const initialDaily = read(s.daily);
  assert.throws(() => executeMigration(s.root, "apply", mapping, "wrong"), /确认摘要/);
  const staged = run("apply");
  assert.equal(staged.phase, "staged");
  assert.deepEqual(run("apply"), staged);
  assert.equal(read(path.join(s.root, "before", s.id, "memory", "2026-12-27.md")), initialDaily);
  assert.equal(read(s.daily), initialDaily);
  assert.equal(read(path.join(s.bot, "MEMORY.md")), initial);
  const daily = path.join(s.dir, "memory", "2026-12-27.md");
  const body = read(daily);
  assert.doesNotMatch(body, /私聊|排期|多行/);
  for (const line of plan.ledger) {
    const rows = read(path.join(s.root, "bots", line.file)).split("\n").filter((s) => s.startsWith("- "));
    assert.equal(rows.length, 1);
    const row = JSON.parse(rows[0].slice(2));
    assert.equal(row.id, line.targetId);
    assert.equal(row.date, line.date);
  }
  assert.equal(migrationPolicy(s.root).paused, true);
  assert.throws(() => run("cutover"), /双机/);
  s.replicate();
  run("cutover");
  assert.deepEqual(migrationPolicy(s.root), { readMode: "project", paused: false,
    suppressLegacySourceIds: mapping.entries.map((r) => r.sourceId) });
  const rel = plan.ledger[0].file;
  const other = path.join(s.root, "peer", rel);
  const event = (text) => `- ${JSON.stringify({ id: randomUUID(), date: "2026-12-27", source: "test", text })}\n`;
  fs.appendFileSync(daily, event("本机增量"));
  fs.appendFileSync(other, event("对端增量"));
  assert.throws(() => run("apply"), /禁止覆盖/);
  const { delta } = run("rollback");
  assert.equal(read(path.join(s.root, "delta-local-" + delta, rel)), read(daily));
  assert.equal(read(path.join(s.root, "delta-peer-" + delta, rel)), read(other));
  assert.match(read(daily), /本机增量/);
  assert.match(read(other), /对端增量/);
  assert.equal(read(s.daily), initialDaily);
  assert.deepEqual(migrationPolicy(s.root), { readMode: "legacy", paused: true, suppressLegacySourceIds: [] });
  assert.throws(() => run("apply"), /已回退/);
});

test("migration: refuse stale versions, permissions, unsafe paths, divergent replicas and unpaused execution", (t) => {
  const s = sample(t);
  const { mapping, run, plan } = approved(s);
  const changed = structuredClone(mapping);
  changed.entries[0].visibilityRevision = "invalid";
  assert.throws(() => planMigration(s.root, changed), /可见范围/);
  changed.entries[0] = mapping.entries[0];
  changed.entries[1].basis = "另一依据";
  assert.throws(() => executeMigration(s.root, "apply", changed, plan.confirmation), /确认摘要/);
  write(path.join(s.root, "rehearsal.json"), { ...s.marker, sleepPaused: false });
  assert.throws(() => run("apply"), /暂停/);
  write(path.join(s.root, "rehearsal.json"), s.marker);
  fs.appendFileSync(path.join(s.root, "peer", s.id, "MEMORY.md"), "另一端新记录");
  assert.throws(() => run("apply"), /尚未同步/);
  fs.appendFileSync(s.daily, "- 新增\n");
  assert.throws(() => run("apply"), /重新预览/);
  assert.ok(!fs.existsSync(path.join(s.root, "before")));
  fs.symlinkSync(s.bot, path.join(s.dir, "memory"));
  assert.throws(() => previewMigration(s.root), /普通文件/);
  assert.throws(() => previewMigration("."), /绝对/);
  assert.throws(() => previewMigration(s.dir), /临时演练/);
});

test("migration: honor cross-space ownership, collaboration permissions and typed record files", (t) => {
  const s = sample(t);
  const ownerSpaceId = randomUUID();
  const profile = path.join(s.dir, "project.json");
  const currentBot = JSON.parse(read(path.join(s.bot, "bot.json")));
  write(path.join(s.bot, "bot.json"), { ...currentBot, spaceId: ownerSpaceId });
  write(path.join(s.root, "bots", "_spaces", ownerSpaceId, "space.json"), { id: ownerSpaceId });
  const second = fs.readdirSync(path.dirname(s.dir)).find((id) => id !== s.projectId);
  const secondProfile = path.join(path.dirname(s.dir), second, "project.json");
  write(secondProfile, { ...JSON.parse(read(secondProfile)), ownerSpaceId });
  assert.throws(() => previewMigration(s.root), /负责人领域/);
  const project = { ...s.profile, ownerSpaceId };
  write(profile, { ...project, resources: [{ id: randomUUID(), type: "git", key: "git:fixture" }] });
  assert.throws(() => previewMigration(s.root), /资源引用/);
  write(profile, project);
  const daily = path.join(s.root, "bots", s.collaborator, "memory", "2026-12-27.md");
  write(daily, "# 当日\n- 甲项目 评审贡献\n");
  const mapping = (kind) => {
    const scan = previewMigration(s.root);
    const src = scan.entries.find((item) => item.botId === s.collaborator);
    const target = scan.projects.find((item) => item.id === s.projectId);
    return { revision: scan.revision, executorId: s.marker.executorId, entries: [{
      sourceId: src.sourceId, projectId: target.id, visibilityRevision: target.visibilityRevision, kind, basis: "审核单 8",
    }] };
  };
  assert.throws(() => planMigration(s.root, mapping("daily")), /写入权限/);
  write(profile, { ...project, collaborators: [{ botId: s.collaborator, permission: "contribute" }] });
  assert.throws(() => planMigration(s.root, mapping("decision")), /写入权限/);
  assert.equal(planMigration(s.root, mapping("daily")).ledger.length, 1);
  write(path.join(s.dir, "DECISIONS.md"), "# Decisions\n\n- " + JSON.stringify({ id: randomUUID(), date: "2026-12-27" }) + "\n");
  assert.throws(() => planMigration(s.root, mapping("daily")), /决定格式/);
});

test("migration CLI: no implicit path, no implicit confirmation, no source rewrite", (t) => {
  const s = sample(t);
  const script = path.join(import.meta.dirname, "migrate-memory-v1.mjs");
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", input: "" });
  assert.equal(cli("preview").status, 1);
  assert.equal(cli("apply", "--root", s.root).status, 1);
  const result = cli("preview", "--root", s.root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), previewMigration(s.root));
  assert.equal(read(s.memory), initial);
});

// Exercise process death after the real filesystem operation, without adding
// crash switches to the migration CLI or risking the parent test runner.
function interrupt(s, { mapping, plan }, action, point) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import path from "node:path";
    import { executeMigration } from "./daemon/memory-migration.mjs";
    const { root, point, action, mapping, confirmation } = JSON.parse(fs.readFileSync(0, "utf8"));
    const rename = fs.renameSync;
    fs.renameSync = (tmp, target) => {
      rename(tmp, target);
      if ((point === "before" && target === path.join(root, "before")) ||
          (point === "record" && target.startsWith(path.join(root, "bots") + path.sep)) ||
          (point === "delta" && path.basename(target).startsWith("delta-local-"))) {
        process.kill(process.pid, "SIGKILL");
      }
    };
    executeMigration(root, action, mapping, confirmation);
  `], {
    cwd: path.dirname(import.meta.dirname), timeout: 5000,
    input: JSON.stringify({ root: s.root, action, point, mapping, confirmation: plan.confirmation }), encoding: "utf8",
  });
  assert.equal(child.signal, "SIGKILL", child.stderr);
}

for (const point of ["before", "record", "delta"]) {
  test("migration: recover from SIGKILL after publishing " + point, (t) => {
    const s = sample(t);
    const review = approved(s);
    const { run, plan } = review;
    if (point === "delta") {
      run("apply");
      s.replicate();
      run("cutover");
      fs.appendFileSync(s.daily, "- 本机增量\n");
      interrupt(s, review, "rollback", point);
      assert.equal(migrationPolicy(s.root).paused, true);
      const partial = JSON.parse(read(path.join(s.root, "migration.json")));
      assert.equal(run("rollback").delta, partial.delta);
      assert.equal(run("rollback").delta, partial.delta);
      assert.match(read(path.join(s.root, "delta-local-" + partial.delta, s.id, "memory", "2026-12-27.md")), /本机增量/);
      return;
    }
    interrupt(s, review, "apply", point);
    assert.equal(migrationPolicy(s.root).readMode, "legacy");
    assert.equal(run("apply").phase, "staged");
    run("apply");
    for (const { file, targetId } of plan.ledger) {
      assert.equal(read(path.join(s.root, "bots", file)).split(targetId).length, 2);
    }
  });
}

test("migration: refuse a third version after interruption and simultaneous CLI writers", (t) => {
  const s = sample(t);
  const review = approved(s);
  const { run, plan, mapping } = review;
  const rename = fs.renameSync;
  let checked = false;
  const mock = t.mock.method(fs, "renameSync", (tmp, target) => {
    if (!checked && target === path.join(s.root, "before")) {
      checked = true;
      const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "migrate-memory-v1.mjs"),
        "apply", "--root", s.root, "--confirm", plan.confirmation], { input: JSON.stringify(mapping), encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /在途/);
    }
    rename(tmp, target);
    if (target === path.join(s.root, "bots", plan.ledger[0].file)) throw new Error("interrupted");
  });
  assert.throws(() => run("apply"), /interrupted/);
  mock.mock.restore();
  assert.ok(checked);
  const target = path.join(s.root, "bots", plan.ledger[0].file);
  fs.appendFileSync(target, "另一个执行端的增量");
  assert.throws(() => run("apply"), /重新预览/);
  assert.match(read(target), /另一个执行端的增量/);
  assert.equal(run("rollback").phase, "rolled-back");
});

test("migration and recall share source IDs across fences, cutover and revocation", async (t) => {
  const s = sample(t);
  const source = "- 甲项目 陶瓷报价 [2026-12-27]";
  const unrelated = "- 陶瓷报价 未迁移";
  const memory = path.join(s.bot, "MEMORY.md");
  const fixture = ["# Memory", "## Pinned", "- 保留", "## Learned", "  ~~~~md", source,
    "  ~~~", source, "  ~~~~", source, unrelated, ""].join("\r\n");
  write(memory, fixture);
  s.replicate();

  const bot = { id: s.id, name: "合成 Bot", dir: s.bot, instructions: "合成", memory: fixture };
  const access = { bot, accessScope: "owner", privateAccess: true, projects: [s.profile] };
  let local;
  const context = createContextV1({ root: path.join(s.root, "bots"), authorize: () => access,
    load: () => local, save: (value) => { local = structuredClone(value); } });
  const prepare = (query) => context.prepare({ botId: s.id, environmentId: "local", threadId: randomUUID(),
    channel: "private", contextVersion: 1, contextEpoch: "a", query });
  const before = await prepare("陶瓷报价");
  assert.match(before.recall, /甲项目 陶瓷报价/);
  assert.match(before.recall, /未迁移/);

  const scan = previewMigration(s.root);
  const project = scan.projects.find((p) => p.id === s.projectId);
  const matching = scan.entries.filter((entry) => entry.content === source.slice(2));
  assert.deepEqual(matching.map((entry) => entry.line), [10]);
  const [{ sourceId }] = matching;
  const mapping = { revision: scan.revision, executorId: s.marker.executorId, entries: [{ sourceId,
    projectId: project.id, visibilityRevision: project.visibilityRevision, kind: "daily" }] };
  const { confirmation } = planMigration(s.root, mapping);
  executeMigration(s.root, "apply", mapping, confirmation);
  s.replicate();
  const state = executeMigration(s.root, "cutover", mapping, confirmation);
  access.legacyLedger = state.ledger;
  const after = await prepare("甲项目陶瓷报价");
  assert.match(after.recall, /primary:.*memory\/2026-12-27.md/);
  assert.doesNotMatch(after.recall, /MEMORY.md:(?:6|8|10) /);

  write(path.join(s.dir, "project.json"), { ...s.profile, ownerBotId: s.collaborator, collaborators: [] });
  access.projects = [];
  const revoked = await prepare("陶瓷报价");
  assert.match(revoked.recall, /未迁移/);
  assert.doesNotMatch(revoked.recall, /MEMORY.md:(?:6|8|10) |甲项目|2026-12-27/);
  assert.match(before.recall, /MEMORY.md:10 /);
  assert.equal(read(memory), fixture);
});
