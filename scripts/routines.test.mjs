import { importFromTree } from "../daemon/storage/migration.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { emptyMemory, localDateKey, sha256 } from "../daemon/memory-store.mjs";
import { createProjectsStore } from "../daemon/projects-store.mjs";
import { createSpacesStore } from "../daemon/spaces-store.mjs";
import { createRoutineContext } from "../daemon/routines/context.mjs";
import { checkedModule, listModules, precheck } from "../daemon/routines/precheck.mjs";
import { createT3Runner } from "../daemon/routines/runner.mjs";
import { Repository } from "../daemon/storage/repository.mjs";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { ControlledExecutionKernel } from "../daemon/kernel/execution-kernel.mjs";
import { createRoutinesService } from "../daemon/routines/service.mjs";
import { dueSlot, isSchedulerHost } from "../daemon/routines/scheduler.mjs";
import { createRunStore, editRoutine, readRoutines, writeRoutines } from "../daemon/routines/store.mjs";

const date = new Date(2026, 11, 28, 8, 0);
const bot = randomUUID(), other = randomUUID(), targetBot = randomUUID(), project = randomUUID(), resource = randomUUID();
const base = { name: "项目巡检", prompt: "核对本周发布流程和回归计划" };
const scope = { yotileProjectId: project, resourceId: resource };
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const missing = (error) => error.status === 404;

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-routines-test-")));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const root = path.join(home, ".yotile/bots");
  const stateFile = path.join(home, "state/state.json");
  const modules = path.join(home, ".yotile/routine-triggers");
  fs.mkdirSync(modules, { recursive: true, mode: 0o700 });
  const directory = (id) => path.join(root, id);
  const local = { version: 1, deviceId: "local-fixture", bots: {}, projectPaths: {}, sync: { remote: "", autoSync: false } };
  const sync = {};
  const projectStore = createProjectsStore({ root, spaceStore: createSpacesStore(root), getLocal: () => local,
    saveLocal: (next) => Object.assign(local, next), getSyncStatus: () => sync, scheduleSync() {}, writesEnabled: true });
  for (const [id, name] of [[bot, "demo-bot"], [other, "风帆"], [targetBot, "同事"]]) {
    fs.mkdirSync(directory(id), { recursive: true });
    json(path.join(directory(id), "bot.json"), { id, name, color: "#223344", projects: [] });
    fs.writeFileSync(path.join(directory(id), "INSTRUCTIONS.md"), "Bot 私有操作指令");
    fs.writeFileSync(path.join(directory(id), "MEMORY.md"), emptyMemory);
  }
  const projectDir = path.join(root, "_projects", project);
  fs.mkdirSync(projectDir, { recursive: true });
  const registry = path.join(projectDir, "project.json");
  const config = { schemaVersion: 1, id: project, name: "示例发布项目", slug: "release", description: "发布流程",
    aliases: [], status: "active", spaceId: null, ownerBotId: bot, collaborators: [{ botId: targetBot, permission: "read" }],
    resources: [{ id: resource, type: "git", key: "example.invalid/org/repo", purpose: "发布仓库" }] };
  json(registry, config);
  fs.writeFileSync(path.join(projectDir, "PROJECT.md"), "# 受控项目资料卡\n发布流程");
  const pinned = emptyMemory.replace("## Learned", "- 项目 Pinned 约束\n\n## Learned");
  fs.writeFileSync(path.join(projectDir, "MEMORY.md"), pinned + "\n- 发布流程须执行回归计划\n");
  fs.mkdirSync(path.join(projectDir, "memory"));
  fs.writeFileSync(path.join(projectDir, "memory", localDateKey(date) + ".md"), "- " + JSON.stringify({ id: randomUUID(), date: localDateKey(date), text: "发布流程回归计划每日核对。", source: "fixture" }));
  const old = { id: randomUUID(), status: "superseded", date: "2026-12-27", basis: "旧", conclusion: "已替换决定", supersedes: [] };
  const active = { id: randomUUID(), status: "active", date: "2026-12-28", basis: "核对", conclusion: "有效决定", supersedes: [old.id] };
  fs.writeFileSync(path.join(projectDir, "DECISIONS.md"), [old, active].map((row) => "- " + JSON.stringify(row)).join("\n"));
  return { home, root, directory, stateFile, modules, local, sync, projectStore, config, registry,
    getLocal: () => local, getSyncStatus: () => sync, migrationLedger: () => [] };
}

function botUpdate(f, extra = {}) {
  json(f.registry, { ...f.config, ...extra });
}

function sqlite(f) {
  const directory = path.join(f.home, "t3/userdata");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "statev2.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);" +
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);" +
    "CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, status TEXT, payload_json TEXT, ordinal INTEGER);" +
    "CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, payload_json TEXT, type TEXT, ordinal INTEGER, status TEXT);");
  return { db, file };
}

async function until(read) {
  for (let n = 0; n < 150; n++) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  assert.fail("fixture did not settle");
}

test("definitions are UTF-8, versioned, atomic and strictly validated", (t) => {
  const f = fixture(t);
  const dir = f.directory(bot);
  assert.deepEqual(readRoutines(dir), []);
  const created = editRoutine({ ...base, schedule: { type: "interval", intervalMinutes: 5 } }, null, date);
  assert.equal(created.schedulerDeviceId, null);
  writeRoutines(dir, [created]);
  assert.deepEqual(readRoutines(dir), [created]);
  const next = editRoutine({ execution: { freshSession: false }, name: "每周检查" }, created, new Date(+date + 1));
  assert.equal(next.id, created.id);
  assert.equal(next.createdAt, created.createdAt);
  assert.equal(next.execution.freshSession, false);
  assert.equal(next.execution.provider, created.execution.provider);
  for (const patch of [
    { schedule: { type: "daily", time: "24:00" } }, { schedule: { type: "interval", intervalMinutes: 10081 } },
    { schedule: { type: "interval", intervalMinutes: 4 } }, { schedule: { type: "weekly", weekday: -1, time: "12:00" } },
    { enabled: "false" }, { schedulerDeviceId: "../host" }, { precheck: { module: "../run.mjs" } },
    { execution: { model: "--flag" } }, { execution: { cookie: "x" } }, { updatedAt: date.toISOString() },
  ]) assert.throws(() => editRoutine(patch, created, date), { status: 400 });
  assert.throws(() => createRunStore(path.join(dir, "state.json"), f.root).read(), { status: 409 });
  const alias = path.join(f.home, "alias");
  fs.symlinkSync(dir, alias);
  assert.throws(() => createRunStore(path.join(alias, "state.json"), f.root).read(), { status: 409 });
  fs.unlinkSync(path.join(dir, "routines.json"));
  fs.symlinkSync(path.join(dir, "bot.json"), path.join(dir, "routines.json"));
  assert.throws(() => readRoutines(dir), { status: 409 });
});

test("slots use local calendar time, skip old slots and persist interval claims", () => {
  const daily = editRoutine({ ...base, schedule: { type: "daily", time: "09:00" }, schedulerDeviceId: "local-fixture" }, null, date);
  const dailyAt = new Date(2026, 11, 28, 9, 0);
  assert.equal(dueSlot(daily, null, new Date(+dailyAt - 1)), null);
  assert.equal(dueSlot(daily, null, new Date(+dailyAt + 59_999)), +dailyAt);
  assert.equal(dueSlot(daily, { scheduledAt: +dailyAt }, dailyAt), null);
  assert.equal(dueSlot(daily, null, new Date(+dailyAt + 60_000)), null);
  assert.equal(isSchedulerHost(daily, "other"), false);
  assert.equal(isSchedulerHost(daily, "local-fixture"), true);
  const weekly = { ...daily, schedule: { type: "weekly", weekday: 1, time: "09:00" } };
  assert.equal(dueSlot(weekly, null, dailyAt), +dailyAt);
  assert.equal(dueSlot(weekly, null, new Date(2026, 11, 29, 9, 0)), null);
  const interval = { ...daily, schedule: { type: "interval", intervalMinutes: 5 } };
  assert.equal(dueSlot(interval, null, new Date(+date + 299_999)), null);
  assert.equal(dueSlot(interval, null, new Date(+date + 300_000)), +date + 300_000);
  assert.equal(dueSlot(interval, { scheduledAt: +date + 300_000 }, new Date(+date + 600_000)), +date + 600_000);
  assert.equal(dueSlot({ ...daily, schedule: { type: "manual" } }, null, dailyAt), null);
  const dst = execFileSync(process.execPath, ["--input-type=module", "-e", [
    'import { dueSlot } from "./daemon/routines/scheduler.mjs";',
    'const first = new Date("2026-11-01T01:30:00-04:00"), second = new Date("2026-11-01T01:30:00-05:00");',
    'const routine = { updatedAt: "2026-10-01T00:00:00.000Z", schedule: { type: "daily", time: "01:30" } };',
    'if (dueSlot(routine, {}, first) !== +first || dueSlot(routine, { scheduledAt: +first }, second) !== null) process.exit(1);',
  ].join("\n")], { env: { ...process.env, TZ: "America/New_York" } });
  assert.equal(dst.length, 0);
});

test("project context includes only currently authorized project data and verified binding", async (t) => {
  const f = fixture(t);
  const context = createRoutineContext(f);
  const routine = editRoutine({ ...base, projectScope: scope }, null, date);
  assert.throws(() => context.targetFor(other, routine), { status: 403 });
  assert.throws(() => context.projectFor(bot, { ...scope, resourceId: randomUUID() }), missing);
  assert.deepEqual(context.listProjects(other), []);
  const target = context.targetFor(bot, routine);
  assert.equal(target.workspace, f.directory(bot));
  const prompt = await context.buildPrompt(routine, target, "触发器新增一项", bot);
  for (const phrase of ["Bot 私有操作指令", "受控项目资料卡", "项目 Pinned 约束", "有效决定", "执行回归计划", "触发器新增一项", "NO_CHANGE"])
    assert.match(prompt, new RegExp(phrase));
  assert.doesNotMatch(prompt, /已替换决定/);
  const privateRoutine = editRoutine(base, null, date);
  assert.doesNotMatch(await context.buildPrompt(privateRoutine, context.targetFor(bot, privateRoutine), null, bot), /受控项目资料卡|有效决定/);
  const repo = path.join(f.home, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://example.invalid/org/repo.git"]);
  f.local.projectBindings = { [resource]: { t3ProjectId: "repo-fixture", workspaceRoot: repo } };
  f.local.projectBindingScopes = { [resource]: { projectId: project, key: "example.invalid/org/repo", origin: "example.invalid/org/repo" } };
  assert.equal(context.targetFor(bot, routine).workspace, repo);
  assert.equal(context.targetFor(targetBot, routine).workspace, repo);
  execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://example.invalid/org/other.git"]);
  assert.throws(() => context.targetFor(bot, routine), { status: 409 });
  botUpdate(f, { status: "paused" });
  assert.throws(() => context.projectFor(bot, scope), { status: 409 });
});

test("trigger loader blocks traversal, links, writable entries and passes JSON state/context", async (t) => {
  const f = fixture(t);
  const valid = path.join(f.modules, "safe");
  fs.mkdirSync(valid);
  fs.writeFileSync(path.join(valid, "check.mjs"), 'export function check({ state, now }) { return { trigger: !!state, context: now.toISOString(), state: (state ?? 0) + 1 }; }');
  fs.symlinkSync(valid, path.join(f.modules, "dir-link"));
  fs.symlinkSync(path.join(valid, "check.mjs"), path.join(f.modules, "link.mjs"));
  fs.linkSync(path.join(valid, "check.mjs"), path.join(f.modules, "hard.mjs"));
  assert.throws(() => checkedModule(f.home, "hard.mjs"), { status: 409 });
  fs.unlinkSync(path.join(f.modules, "hard.mjs"));
  fs.writeFileSync(path.join(f.modules, "group.mjs"), "export const check = () => ({ trigger: true });");
  fs.chmodSync(path.join(f.modules, "group.mjs"), 0o664);
  assert.deepEqual(listModules(f.home), ["safe/check.mjs"]);
  for (const module of ["../other.mjs", "/tmp/module.mjs", "safe/../check.mjs", "dir-link/check.mjs", "link.mjs", "group.mjs"])
    assert.throws(() => checkedModule(f.home, module));
  const routine = editRoutine({ ...base, precheck: { module: "safe/check.mjs" } }, null, date);
  const signal = new AbortController().signal;
  assert.deepEqual(await precheck(f.home, { routine, state: null, now: date }, signal), { trigger: false, context: date.toISOString(), state: 1 });
  assert.deepEqual(await precheck(f.home, { routine, state: 1, now: date }, signal), { trigger: true, context: date.toISOString(), state: 2 });
});

function service(f, overrides) {
  return createRoutinesService({ ...f, getDeviceId: () => f.local.deviceId,
    listBotIds: () => [bot, other], stable: async (fn) => fn(), onChanged() {}, disabled: true, ...overrides });
}

test("single scheduler claims a slot, manual runs bypass host selection and skip retains state", async (t) => {
  const f = fixture(t);
  let at = date;
  let delivered = 0, checked = 0;
  const runner = { async deliver({ prompt, authorize, accept }) {
    return authorize(() => {
      accept();
      assert.match(prompt, /trigger context/);
      delivered++;
      return { threadId: "thread-fixture", runId: "t3-run" };
    });
  }, outcome: () => ({ status: "succeeded", summary: "NO_CHANGE" }) };
  const check = async (_home, { state }) => {
    checked++;
    return { trigger: Boolean(state), context: "trigger context", state: (state ?? 0) + 1 };
  };
  const primary = service(f, { now: () => at, runner, check, disabled: false });
  const second = service({ ...f, local: { deviceId: "another-host" } }, { now: () => at, runner, check, disabled: false });
  const sameHost = service(f, { now: () => at, runner, check, disabled: false });
  t.after(() => Promise.all([primary.close(), second.close(), sameHost.close()]));
  const routine = primary.change(bot, null, { ...base, schedule: { type: "interval", intervalMinutes: 5 },
    schedulerDeviceId: "local-fixture", precheck: { module: "fixture.mjs" } }, () => {});
  at = new Date(+date + 300_000);
  second.refresh();
  primary.refresh();
  sameHost.refresh();
  const read = () => primary.list(bot, () => {}).routines[0];
  const skipped = await until(() => read().lastRun);
  assert.equal(skipped.trigger, "scheduled");
  assert.equal(skipped.status, "skipped");
  assert.equal(checked, 1);
  assert.equal(delivered, 0);
  const { runId } = second.run(bot, routine.id, {});
  assert.throws(() => primary.run(bot, routine.id, {}), { status: 409 });
  const done = await until(() => read().lastRun?.id === runId && read().lastRun);
  assert.equal(done.trigger, "manual");
  assert.equal(done.status, "succeeded");
  assert.equal(done.summary, null);
  assert.equal(done.threadId, "thread-fixture");
  assert.equal(checked, 2);
  assert.equal(delivered, 1);
  assert.equal(read().recentRuns.length, 2);
  assert.equal(createRunStore(f.stateFile, f.root).read().bots[bot][routine.id].precheckState, 2);
});

test("project revocation while precheck is pending prevents CLI dispatch and hides scoped history", async (t) => {
  const f = fixture(t);
  const checking = Promise.withResolvers(), release = Promise.withResolvers();
  let deliveries = 0;
  const runner = { async deliver({ authorize, accept }) {
    return authorize(() => { accept(); deliveries++; return { threadId: "thread-fixture", runId: "t3-run" }; });
  }, outcome: () => ({ status: "succeeded", summary: "项目摘要" }) };
  const control = service(f, { runner, check: async () => { checking.resolve(); return release.promise; } });
  t.after(() => control.close());
  const routine = control.change(targetBot, null, { ...base, projectScope: scope, precheck: { module: "fixture.mjs" } }, () => {});
  const read = () => control.list(targetBot, () => {}).routines[0];
  control.run(targetBot, routine.id, { skipPrecheck: true });
  await until(() => read().lastRun);
  assert.equal(deliveries, 1);
  assert.equal(read().lastRun.summary, "项目摘要");
  const { runId } = control.run(targetBot, routine.id, {});
  await checking.promise;
  botUpdate(f, { collaborators: [] });
  release.resolve({ trigger: true });
  const result = await until(() => read().lastRun?.id === runId && read().lastRun);
  assert.equal(result.status, "failed");
  assert.equal(deliveries, 1);
  assert.equal(read().recentRuns[1].threadId, null);
  assert.equal(read().recentRuns[1].summary, null);
  control.change(targetBot, routine.id, { enabled: false }, () => {});
  assert.equal(read().enabled, false);
});

test("revoking a dispatched Routine interrupts the native run and holds retries until terminal observation", async (t) => {
  const f = fixture(t);
  const repo = new Repository(new SQLiteAdapter(":memory:"));
  let native = { status: "running", settled: false };
  const kernel = new ControlledExecutionKernel({ repo, observer: { readRun: () => native } });
  const receipt = { threadId: "routine-thread", runId: "native%3Aroutine", projectId: "project" };
  const stopped = [];
  let dispatches = 0;
  const control = service(f, { kernel, runner: { async deliver({ authorize, accept }) {
    return authorize(() => { accept(); dispatches++; return receipt; });
  } } });
  t.after(async () => { await control.close(); repo.close(); });
  const routine = control.change(targetBot, null, { ...base, projectScope: scope }, () => {});
  const { runId } = control.run(targetBot, routine.id, {});
  const store = createRunStore(f.stateFile, f.root);
  await until(() => store.read().bots[targetBot]?.[routine.id]?.active?.receipt);
  botUpdate(f, { collaborators: [] });
  control.refresh();
  await until(() => kernel.state(runId)?.state === "frozen");
  const resolve = () => kernel.resolve(runId, { confirmed: true, action: "retry_once" }, () => true, "test:operator");
  assert.throws(resolve, { code: "T3_TERMINATION_UNCONFIRMED" });
  kernel.pollFrozenRuns((value) => { stopped.push(value); });
  await until(() => stopped.length);
  assert.deepEqual(stopped, [receipt]);
  assert.throws(resolve, { code: "T3_TERMINATION_UNCONFIRMED" });
  assert.equal(store.read().bots[targetBot][routine.id].active.id, runId);
  assert.throws(() => control.run(targetBot, routine.id, {}), { status: 409 });
  assert.equal(dispatches, 1);
  native = { status: "interrupted", settled: true };
  kernel.pollFrozenRuns(() => assert.fail("terminal run should not be interrupted again"));
  botUpdate(f);
  resolve();
  assert.ok(await control.retry(targetBot, routine.id));
  await until(() => dispatches === 2);
});

test("T3 uses exact workspaces, CLI receipts, true completion and guarded reuse", async (t) => {
  const f = fixture(t);
  const { db } = sqlite(f);
  t.after(() => db.close());
  const calls = [];
  const env = { YOTILE_ROUTINES_T3_BASE_DIR: path.join(f.home, "t3"), YOTILE_ROUTINES_T3_EXECUTABLE: "fixture-t3" };
  const target = { workspace: f.directory(bot), projectId: null, fingerprint: "scope-fixture" };
  const routine = editRoutine({ ...base, execution: { model: "fixture-model", freshSession: false, reasoningEffort: "medium" } }, null, date);
  let waits = false;
  const runner = createT3Runner({ home: f.home, env, exec: async (executable, args, options) => {
    assert.equal(executable, "fixture-t3");
    assert.equal(options.cwd, target.workspace);
    calls.push([args, options.input]);
    if (args[0] === "project") {
      db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run("bot-project", target.workspace);
      return "Added";
    }
    if (args[1] === "show") return JSON.stringify({ thread: { threadId: "mcp:thread-fixture", projectId: "bot-project", status: "idle", pendingRequestCount: waits ? 1 : 0 } });
    if (args[1] === "configure") return JSON.stringify({ instanceId: "codex", model: "fixture-model",
      options: [{ id: "reasoningEffort", value: "medium" }] });
    return JSON.stringify({ projectId: "bot-project", threadId: "mcp:thread-fixture", runId: "mcp:launch:mcp%3Athread-fixture:initial:0", delivery: "started" });
  } });
  const deliver = (reusable) => runner.deliver({ routine, target, prompt: "runtime prompt", reusable,
    authorize: (fn) => fn(), accept() {} });
  const receipt = await deliver();
  assert.deepEqual(calls.map(([args]) => args.slice(0, 2)), [["project", "add"], ["thread", "start"]]);
  assert.equal(calls[1][0].includes("--local"), true);
  assert.equal(calls[1][0].includes("reasoningEffort=medium"), true);
  assert.equal(calls[1][1], "runtime prompt");
  assert.equal(runner.outcome(receipt), null);
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(receipt.threadId, receipt.runId, "completed", "{}", 1);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, '{}')").run(receipt.threadId, "bot-project");
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items (thread_id, run_id, payload_json, type, ordinal) VALUES (?, ?, ?, ?, ?)").run(receipt.threadId, receipt.runId, '{"text":"完成", "phase":"final"}', "assistant_message", 1);
  assert.deepEqual(runner.outcome(receipt), { status: "succeeded", summary: "完成" });
  await deliver(receipt);
  assert.deepEqual(calls.slice(-3).map(([args]) => args[1]), ["show", "configure", "send"]);
  waits = true;
  await assert.rejects(deliver(receipt), { status: 409 });
  db.prepare("UPDATE projection_projects SET workspace_root = ?").run(f.directory(other));
  await assert.rejects(runner.deliver({ routine, target: { ...target, projectId: "bot-project" } }), { status: 409 });
});

test("read-only space routines use the Bot runtime mode or automatic review at T3 dispatch", async (t) => {
  const f = fixture(t);
  const { db } = sqlite(f);
  t.after(() => db.close());
  const workspace = f.directory(bot), spaceId = randomUUID();
  const profile = path.join(workspace, "bot.json");
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run("bot-project", workspace);
  const context = createRoutineContext({ ...f, projectStore: { visible: () => [] }, spaceStore: { readConfig: (id) => id === spaceId } });
  const routine = editRoutine({ ...base, projectScope: { type: "space_read", spaceId } }, null, date);
  const sent = [];
  const runner = createT3Runner({ home: f.home, env: { YOTILE_ROUTINES_T3_BASE_DIR: path.join(f.home, "t3") },
    scopedRpc: { async call(method, payload, guard) {
      assert.equal(method, "orchestration.launchThread");
      await guard(() => sent.push(payload.runtimeMode));
      return { threadId: payload.threadId };
    } },
  });
  for (const defaultRuntimeMode of [null, "approval-required", "full-access"]) {
    json(profile, { id: bot, name: "fixture", spaceId, defaultRuntimeMode });
    const target = context.targetFor(bot, routine);
    assert.equal(target.scoped.readOnly, true);
    await runner.deliver({ routine, target, prompt: "read-only summary", authorize: (fn) => fn(target), accept() {} });
  }
  assert.deepEqual(sent, ["auto", "approval-required", "full-access"]);
});

async function startDaemon(t, f, extras = {}) {
  const filename = path.join(path.dirname(f.root), "yotile.db");
  if (!fs.existsSync(filename)) {
    const repo = new Repository(new SQLiteAdapter(filename));
    try { importFromTree(repo, f.root); } finally { repo.close(); }
  }
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../daemon/yotile-bot-daemon.mjs")], {
    env: { ...process.env, HOME: f.home, YOTILE_BOTS_DIR: f.root, YOTILE_BOTS_PORT: "0",
      YOTILE_BOTS_LOCAL_STATE: path.join(f.home, "local.json"), YOTILE_BOTS_PIPELINES_CONFIG: path.join(f.home, "pipelines.json"),
      YOTILE_BOTS_MAINTENANCE_CONFIG: path.join(f.home, "maintenance.json"), YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1",
      YOTILE_BOTS_PROJECT_WRITES: "1", YOTILE_BOTS_REQUIRE_PAIRING_CODE: "0", YOTILE_ROUTINES_STATE_FILE: f.stateFile,
      YOTILE_ROUTINES_DISABLE_TIMER: "1", ...extras }, stdio: ["ignore", "pipe", "inherit"],
  });
  const stopped = once(child, "exit");
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await stopped;
  };
  t.after(close);
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, "line"), stopped.then(() => { throw new Error("fixture daemon exited"); })]);
  lines.close();
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(line)[0];
  const call = (method, suffix, body, authorization) => fetch(url + suffix, { method,
    headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...(authorization && { Authorization: authorization }) },
    ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { call, close };
}

async function pair(call) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const paired = await call("POST", "/bots/device/auto-pair", { key: publicKey.export({ format: "der", type: "spki" }).toString("base64") });
  assert.equal(paired.status, 201);
  const { id } = await paired.json();
  return async (method, suffix, body) => {
    const { nonce } = await (await call("GET", "/bots/device/challenge")).json();
    const digest = sha256(body === undefined ? "" : JSON.stringify(body));
    const proof = sign("sha256", Buffer.from(JSON.stringify(["yotile-device-v1", id, nonce, method, suffix, digest])),
      { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
    return call(method, suffix, body, "YotileDevice " + [id, nonce, proof].join(" "));
  };
}

test("HTTP routines require signed scope or the matching Bearer, and do not expose a raw file route", async (t) => {
  const f = fixture(t);
  json(path.join(f.home, "local.json"), f.local);
  const token = randomUUID() + randomUUID();
  const { db } = sqlite(f);
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run("fixture-project", f.directory(bot));
  t.after(() => db.close());
  const executable = path.join(f.home, "t3-fixture");
  const fakeLog = path.join(f.home, "deliveries");
  fs.writeFileSync(executable, '#!/bin/sh\ncat > "$YOTILE_FIXTURE_T3_LOG"\nprintf %s \'{"threadId":"thread-fixture","runId":"t3-run","projectId":"fixture-project"}\'\n', { mode: 0o700 });
  fs.writeFileSync(path.join(f.modules, "no-change.mjs"), "export const check = () => ({ trigger: false, state: { cursor: 8 } });");
  const { call, close } = await startDaemon(t, f, { YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [bot]: token }),
    YOTILE_ROUTINES_T3_EXECUTABLE: executable, YOTILE_ROUTINES_T3_BASE_DIR: path.join(f.home, "t3"), YOTILE_FIXTURE_T3_LOG: fakeLog });
  const signed = await pair(call);
  const pathFor = "/bots/" + bot + "/routines";
  const otherPath = "/bots/" + other + "/routines";
  const bearer = (method, suffix, body) => call(method, suffix, body, "Bearer " + token);
  for (const [method, suffix, body] of [["GET", otherPath], ["POST", otherPath, base],
    ["PATCH", otherPath + "/" + randomUUID(), { enabled: false }], ["DELETE", otherPath + "/" + randomUUID()],
    ["POST", otherPath + "/" + randomUUID() + "/run"]]) assert.equal((await bearer(method, suffix, body)).status, 403);
  assert.equal((await call("GET", pathFor)).status, 401);
  assert.equal((await call("GET", "/bots/engines/status", undefined, "Bearer " + token)).status, 401);
  assert.equal((await signed("POST", otherPath, { ...base, projectScope: scope })).status, 403);
  const response = await bearer("POST", pathFor, { ...base, projectScope: scope, precheck: { module: "no-change.mjs" }, schedulerDeviceId: "other-host" });
  assert.equal(response.status, 201);
  const { id } = await response.json();
  const item = pathFor + "/" + id;
  assert.equal((await signed("PATCH", item, { name: "更新后任务", enabled: false })).status, 200);
  const read = async () => (await (await bearer("GET", pathFor)).json()).routines[0];
  const list = await (await signed("GET", pathFor)).json();
  assert.equal(list.deviceId, f.local.deviceId);
  assert.equal(list.projects[0].id, project);
  assert.deepEqual(list.precheckModules, ["no-change.mjs"]);
  assert.equal(list.routines[0].name, "更新后任务");
  assert.equal((await signed("POST", item + "/run", { skipPrecheck: "true" })).status, 400);
  const checkRun = await bearer("POST", item + "/run");
  assert.equal(checkRun.status, 202);
  const skipped = await until(async () => (await read()).lastRun);
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.threadId, null);
  assert.equal(fs.existsSync(fakeLog), false);
  const dispatch = await signed("POST", item + "/run", { skipPrecheck: true });
  assert.equal(dispatch.status, 202);
  assert.equal((await signed("POST", item + "/run")).status, 409);
  assert.equal((await signed("DELETE", item)).status, 409);
  await until(async () => (await read()).activeThreadId);
  assert.match(fs.readFileSync(fakeLog, "utf8"), /受控项目资料卡/);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, ?)").run("thread-fixture", "fixture-project", "{}");
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run("thread-fixture", "t3-run", "completed", "{}", 1);
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)").run("thread-fixture", "t3-run", '{"text":"完成", "phase":"final"}', "assistant_message", 1, "completed");
  // Restart the isolated daemon. The receipt remains owned by this routine until T3 completes.
  await close();
  const second = await startDaemon(t, f, { YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [bot]: token }),
    YOTILE_ROUTINES_T3_EXECUTABLE: executable, YOTILE_ROUTINES_T3_BASE_DIR: path.join(f.home, "t3"), YOTILE_FIXTURE_T3_LOG: fakeLog });
  const signedAgain = await pair(second.call);
  const status = await until(async () => {
    const value = await (await signedAgain("GET", "/bots/engines/status")).json();
    return value.routines?.[0]?.lastRun?.status === "succeeded" && value.routines[0];
  });
  assert.equal(status.lastRun.threadId, "thread-fixture");
  assert.equal(status.lastRun.summary, "完成");
  assert.equal(status.hasPrecheck, true);
  assert.equal(status.projectName, f.config.name);
  assert.equal(status.botName, "demo-bot");
  const rawFile = "/bots/" + bot + "/file?path=routines.json";
  assert.equal((await signedAgain("GET", rawFile)).status, 403);
  assert.equal((await signedAgain("PUT", rawFile, { content: "{}" })).status, 403);
  assert.equal((await signedAgain("DELETE", item)).status, 204);
  assert.deepEqual((await (await signedAgain("GET", pathFor)).json()).routines, []);
  assert.equal(fs.existsSync(path.join(f.directory(bot), "state.json")), false);
});

test("keeps twenty runs and records an ambiguous dispatch without retrying it", async (t) => {
  const f = fixture(t);
  let failDispatch = false;
  let submissions = 0;
  const runner = { async deliver({ authorize, accept }) {
    return authorize(() => {
      accept();
      submissions++;
      if (failDispatch) throw new Error("fixture timeout");
      return { threadId: "mcp:fixture-thread", runId: "mcp:launch:mcp%3Afixture-thread:initial:0" };
    });
  }, outcome: () => ({ status: "succeeded", summary: "完成" }) };
  const control = service(f, { runner });
  t.after(() => control.close());
  const { id } = control.change(bot, null, base, () => {});
  const read = () => control.list(bot, () => {}).routines[0];
  const run = async () => {
    const { runId } = control.run(bot, id, {});
    return until(() => read().lastRun?.id === runId && read().lastRun);
  };
  for (let i = 0; i < 21; i++) await run();
  assert.equal(read().recentRuns.length, 20);
  failDispatch = true;
  assert.equal((await run()).status, "failed");
  assert.match(read().stateError, /回执待核对/);
  assert.throws(() => control.run(bot, id, {}), { status: 409 });
  assert.equal(submissions, 22);
});
