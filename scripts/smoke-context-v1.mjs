// Baseline, 86300fe, before changing retrieval. Ran renderAgents / composeRemote /
// turnContext from daemon source in a VM with compose=renderAgents (no daemon,
// shared/space empty), temp Bot "bot", instructions "synthetic", demo at /sample,
// Pinned SECRET, Learned 木星测试 LEARNED, 木星测试 <date> notes 2026-12-29/28/24.
// Appending 无关 to today's note and then setting 木星测试 STATE each changed BOTH
// revisions. Both outputs contained SECRET, Learned, STATE, today, yesterday and
// 每轮先重读. Remote omitted /sample. buildTurnRecall('木星测试') returned ONLY
// memory/2026-12-24.md. Path lengths affect local size, so not a performance gate.
// Code inspection (not a T3 run): room prepare used the same Bot turnContext and
// unscoped recall. Private remember wrote Bot Pinned before dispatch. turn.ts
// forced instructions for freshContext; roomRuntime.ts only checked the revision.
// Both browser keys used environment + thread, without Bot, scope or epoch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { localDateKey, offsetDateKey } from "../daemon/memory-store.mjs";

function sample(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-context-v1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bot = { id: "bot", name: "bot", instructions: "synthetic", dir: path.join(root, "bot") };
  bot.memory = "# Memory\n## Pinned\n- SECRET\n## Learned\n- 木星测试 LEARNED\n";
  fs.mkdirSync(path.join(bot.dir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(bot.dir, "MEMORY.md"), bot.memory);
  for (const date of [localDateKey(), offsetDateKey(-1), offsetDateKey(-5)]) {
    fs.writeFileSync(path.join(bot.dir, "memory", date + ".md"), "木星测试 " + date);
  }
  return { root, bot };
}

import { randomUUID } from "node:crypto";
import { createContextV1, resolveFocus } from "../daemon/context-v1.mjs";

const query = "木星测试";
const date = localDateKey();
const block = (turn, kind) => turn.context.blocks.find((b) => b.kind === kind);
const rows = (...data) => "# Records\n\n" + data.map((r) => "- " + JSON.stringify(r)).join("\n") + "\n";
function fixture(t, options = {}) {
  const { root, bot } = sample(t);
  const access = { bot, accessScope: "owner", privateAccess: true, projects: [] };
  let local;
  const config = { root, authorize: () => access, load: () => local, save: (value) => { local = structuredClone(value); }, ...options };
  const context = createContextV1(config);
  const input = { botId: bot.id, environmentId: "mac", threadId: "one", channel: "private", contextVersion: 1, contextEpoch: "A", query };
  const prepare = (extra = {}) => context.prepare({ ...input, ...extra });
  const ack = (turn) => context.ack(turn.context.deliveryId);
  const project = (name) => {
    const p = { id: randomUUID(), name, aliases: [], status: "active", ownerBotId: bot.id, resources: [] };
    const dir = path.join(root, "_projects", p.id);
    fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
    access.projects.push(p);
    return { p, dir, write: (file, data) => fs.writeFileSync(path.join(dir, file), data) };
  };
  return { root, bot, access, config, context, input, prepare, ack, project };
}

test("stable native file is public; private recall restores recent and learned, not Pinned or state", async (t) => {
  const { context, bot, prepare, ack, config } = fixture(t);
  fs.writeFileSync(path.join(bot.dir, "STATE.md"), "木星测试 STATE");
  const native = context.stableCore({ bot });
  assert.doesNotMatch(native, /synthetic|SECRET|LEARNED|每轮先重读|STATE$/m);
  assert.match(native, /独立评审/);
  const initial = await prepare();
  assert.match(block(initial, "core").text, /SECRET/);
  assert.doesNotMatch(block(initial, "core").text, /LEARNED|木星测试/);
  assert.match(block(initial, "working").text, /STATE/);
  assert.equal(initial.recallHits, 4);
  assert.match(initial.recall, /LEARNED/);
  assert.match(initial.recall, new RegExp(offsetDateKey(-1)));
  assert.match(initial.recall, new RegExp(date));
  assert.doesNotMatch(initial.recall, /SECRET|STATE/);
  assert.doesNotMatch(JSON.stringify(initial.context.diagnostics), /SECRET|木星测试|LEARNED|synthetic/);
  ack(initial);
  assert.doesNotMatch(JSON.stringify(config.load()), /SECRET|木星测试|LEARNED|synthetic/);
  fs.appendFileSync(path.join(bot.dir, "memory", date + ".md"), "\n无关");
  bot.memory += "- 不相干的经验\n";
  fs.writeFileSync(path.join(bot.dir, "MEMORY.md"), bot.memory);
  const next = await prepare();
  assert.ok(next.context.blocks.every((b) => b.action === "reuse" && !b.text));
  assert.equal(context.stableCore({ bot }), native);
  ack(next);
  fs.writeFileSync(path.join(bot.dir, "STATE.md"), "");
  const cleared = await prepare();
  assert.equal(block(cleared, "working").action, "clear");
  assert.match(block(cleared, "working").text, /清空/);
  assert.equal(block(cleared, "core").action, "reuse");
});

test("retries and late acknowledgements never cause missed core, state or evidence", async (t) => {
  const { prepare, ack, config, input } = fixture(t);
  const a = await prepare({ runtime: "fresh" });
  const b = await prepare({ runtime: "fresh" });
  assert.equal(block(b, "core").action, "replace");
  assert.equal(b.recall, a.recall);
  assert.throws(() => ack(a), /SUPERSEDED/);
  // A run outlives the service. Acknowledge from persisted metadata only.
  const restarted = createContextV1(config);
  restarted.ack(b.context.deliveryId);
  const c = await restarted.prepare(input);
  assert.equal(block(c, "core").action, "reuse");
  assert.equal(block(c, "runtime").action, "clear");
  ack(c);
  for (const extra of [{ contextEpoch: "B" }, { contextEpoch: "" }, { environmentId: "fedora" }, { threadId: "new" }]) {
    const turn = await prepare(extra);
    assert.equal(block(turn, "core").action, "replace");
    assert.equal(turn.recall, a.recall);
    ack(turn);
  }
  const legacy = await prepare({ contextVersion: null });
  assert.equal(legacy.context, undefined);
  assert.match(legacy.instructions, /SECRET/);
  assert.equal(block(await prepare(), "core").action, "replace");
});

test("room and legacy clients do not receive Bot-private material or unauthorized projects", async (t) => {
  const { access, prepare, project, ack } = fixture(t);
  const { p, write } = project("木星");
  p.ownerBotId = "someone-else";
  write("PROJECT.md", "RESTRICTED");
  {
    const extra = { channel: "room", roomId: "room", threadId: "room", isolated: true };
    const turn = await prepare(extra);
    assert.doesNotMatch(JSON.stringify(turn), /SECRET|synthetic|LEARNED|RESTRICTED|木星/);
    assert.equal(turn.recall, null);
    ack(turn);
    assert.equal(block(await prepare(extra), "core").action, "reuse");
    const snapshot = await prepare({ ...extra, contextVersion: 0 });
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|synthetic|LEARNED|RESTRICTED|木星/);
  }
  const pending = await prepare();
  await assert.rejects(prepare({ channel: "schedule" }), /请通过 Bot 定时任务运行受控任务/);
  const state = fixture(t);
  const delivery = await state.prepare({ authenticated: true });
  const previous = state.config.load();
  const row = Object.values(previous.threads)[0];
  row.pending.who.channel = "schedule";
  state.config.save(previous);
  assert.throws(() => state.ack(delivery), /请通过 Bot 定时任务运行受控任务/);
  assert.deepEqual(state.config.load(), previous);
  const { who, visibility } = row.pending;
  row.pending = null;
  row.acknowledged = { who, visibility, deliveryId: delivery.context.deliveryId };
  state.config.save(previous);
  assert.throws(() => state.context.authorizeWrite(delivery.context.deliveryId, state.input.botId), /请通过 Bot 定时任务运行受控任务/);
  access.accessScope = "narrower";
  access.privateAccess = false;
  assert.throws(() => ack(pending), /ISOLATION_REQUIRED/);
  await assert.rejects(prepare({ isolated: true, contextEpoch: "different" }), /ISOLATION_REQUIRED/);
  access.isolated = true;
  await assert.rejects(prepare(), /ISOLATION_REQUIRED/);
  const recovered = await prepare({ threadId: "fresh" });
  assert.doesNotMatch(JSON.stringify(recovered), /SECRET|synthetic|LEARNED/);
  assert.equal(block(recovered, "core").action, "replace");
});

test("thread focus overrides signals, expires receipts and prevents continuation across versions", async (t) => {
  const { access, context, project, prepare: prepareTurn, ack, bot } = fixture(t);
  const prepare = (extra) => prepareTurn({ authenticated: true, ...extra });
  const a = project("甲项目").p, b = project("乙项目").p;
  const bind = (mode, project_id = null) => {
    access.threadFocus = { mode, project_id, version: (access.threadFocus?.version ?? 0) + 1 };
  };
  const signals = { primaryProjectId: b.id, relatedProjectIds: [b.id], continuation: true };
  bind("project", a.id);
  const first = await prepare({ query: b.name, signals });
  assert.equal(first.context.diagnostics.focus.primaryProjectId, a.id);
  assert.doesNotMatch(block(first, "project").text, /乙项目/);
  ack(first);
  assert.equal(context.authorizeWrite(first.context.deliveryId, bot.id, a.id), "private");
  bind("none");
  assert.throws(() => context.authorizeWrite(first.context.deliveryId, bot.id, a.id), /SUPERSEDED/);
  const cleared = await prepare({ query: b.name, signals });
  assert.equal(block(cleared, "project").action, "clear");
  ack(cleared);
  assert.equal(block(await prepare({ query: a.name }), "project").action, "reuse");
  bind("project", a.id);
  const pending = await prepare();
  bind("auto");
  assert.throws(() => ack(pending), /SUPERSEDED/);
  const continued = await prepare({ query: "继续", signals: { continuation: true, referencedProjectId: a.id } });
  assert.equal(continued.context.diagnostics.focus.primaryProjectId, null);
  ack(continued);
  assert.equal((await prepare({ query: b.name })).context.diagnostics.focus.primaryProjectId, b.id);
  bind("project", randomUUID());
  const unavailable = await prepare({ query: b.name });
  assert.equal(unavailable.context.diagnostics.focus.reason, "unavailable");
  assert.equal(block(unavailable, "project").action, "clear");
});

test("an in-flight recall prepared for a previous thread focus is superseded", { timeout: 3000 }, async (t) => {
  let enter, resume;
  const entered = new Promise((resolve) => { enter = resolve; });
  const paused = new Promise((resolve) => { resume = resolve; });
  const { access, prepare, project } = fixture(t, { timeoutMs: 2000, semanticProvider: { async search({ documents }) {
    enter();
    await paused;
    return documents.map(() => 1);
  } } });
  const { p } = project("甲项目");
  access.threadFocus = { mode: "project", project_id: p.id, version: 1 };
  const old = prepare();
  await entered;
  access.threadFocus = { mode: "none", project_id: null, version: 2 };
  resume();
  await assert.rejects(old, /CONTEXT_SUPERSEDED/);
  assert.equal(block(await prepare(), "project").action, "clear");
});

test("project focus, explicit clears, unique incremental task and confirmation boundaries", async (t) => {
  const { prepare, ack, project, access } = fixture(t);
  const { p, write } = project("新品");
  const other = project("摄影");
  const task = { id: randomUUID(), date, title: "选择勾", detail: "粗细调整", status: "active" };
  const done = { ...task, id: randomUUID(), title: "旧项目", status: "done" };
  write("STATE.md", rows(task, done));
  write("MEMORY.md", "## Pinned\n不能直接发布\n## Learned\n- 新品经验");
  other.write("MEMORY.md", "## Pinned\n不能外传\n## Learned\n- 摄影排期留三天");
  const a = await prepare({ query: "新品参考摄影的排期" });
  assert.equal(a.context.diagnostics.focus.primaryProjectId, p.id);
  assert.deepEqual(a.context.diagnostics.focus.relatedProjectIds, [other.p.id]);
  assert.match(block(a, "project").text, /不能直接发布/);
  assert.doesNotMatch(JSON.stringify(a), /不能外传|旧项目/);
  ack(a);
  const b = await prepare({ query: "勾再粗一点" });
  assert.match(block(b, "working").text, /选择勾/);
  assert.deepEqual(b.context.diagnostics.focus.relatedProjectIds, []);
  assert.equal(b.context.diagnostics.focus.taskId, task.id);
  ack(b);
  write("STATE.md", rows({ ...task, status: "done" }, done));
  const c = await prepare({ query: "继续" });
  assert.equal(block(c, "working").action, "clear");
  ack(c);
  const d = await prepare({ query: "午餐吃什么" });
  assert.equal(block(d, "project").action, "clear");
  assert.equal(block(d, "core").action, "reuse");
  ack(d);
  const pending = { projectId: p.id, action: "仅接受方向", scopeClear: true };
  assert.match((await prepare({ query: "好", signals: { pending: [pending] } })).instructions, /仅接受方向/);
  for (const actions of [[], [pending, pending], [{ ...pending, scopeClear: false }]]) {
    const turn = await prepare({ query: "好", signals: { pending: actions } });
    assert.equal(turn.context.diagnostics.focus.primaryProjectId, null);
    assert.doesNotMatch(turn.instructions, /仅接受方向/);
  }
  p.aliases = other.p.aliases = ["同名"];
  assert.equal(resolveFocus(access.projects, "同名", {}).reason, "ambiguous");
});

test("routine continuations retain visible work clues without forcing clarification", async (t) => {
  const { bot, prepare, project } = fixture(t);
  const { p, write } = project("日报项目");
  fs.writeFileSync(path.join(bot.dir, "STATE.md"), "# 工作态\n- 复核报告样式\n- 更新图例文字\n");
  const local = await prepare({ query: "继续" });
  assert.match(block(local, "working").text, /复核报告样式[\s\S]*更新图例文字/);
  write("STATE.md", rows(...["复核表格", "核对摘要"].map(title => ({
    id: randomUUID(), date, title, detail: "待处理", status: "active",
  }))));
  const scoped = await prepare({ query: "继续", signals: { primaryProjectId: p.id } });
  assert.match(block(scoped, "working").text, /复核表格[\s\S]*核对摘要/);
  assert.equal(scoped.context.diagnostics.focus.taskId, null);
  for (const turn of [local, scoped, await prepare({ query: "好" })])
    assert.doesNotMatch(block(turn, "working").text, /先询问|请先确认|确认任务后再执行/);
});

test("current and historical project facts, CJK + entity match, no duplicate resident evidence", async (t) => {
  const { prepare, project, bot } = fixture(t);
  const { write } = project("新品");
  const old = { id: randomUUID(), date, status: "superseded", conclusion: "金属打样报价 30", basis: "旧依据", supersedes: [] };
  const current = { ...old, id: randomUUID(), status: "active", conclusion: "金属打样报价 38", basis: "新依据", supersedes: [old.id] };
  write("DECISIONS.md", rows(old, current));
  write("memory/" + date + ".md", rows({ id: randomUUID(), date, text: "金属打样报价 开票", source: "会议" }));
  write("MEMORY.md", "## Pinned\n- 金属打样报价 保密\n## Learned\n- 金属打样报价 保密\n- 金属打样报价 税率\n- 金属打样报价 过期 [expires: 2001-01-01]");
  fs.mkdirSync(path.join(bot.dir, "archive"));
  fs.writeFileSync(path.join(bot.dir, "archive/memory-archive.jsonl"), JSON.stringify({ id: randomUUID(), content: "金属打样报价 归档内容" }));
  fs.mkdirSync(path.join(bot.dir, "people"));
  fs.writeFileSync(path.join(bot.dir, "people/李明.md"), "样例供应商联系人，金属打样报价");
  const now = await prepare({ query: "新品金属打样报价现在怎么做？" });
  assert.match(block(now, "project").text, /新依据/);
  assert.match(now.recall, /开票/);
  assert.match(now.recall, /税率/);
  assert.doesNotMatch(now.recall, /新依据|保密|李明/);
  assert.doesNotMatch(JSON.stringify(now), /旧依据|过期|归档内容/);
  const then = await prepare({ query: "新品李明那边金属打样报价当时为什么？" });
  assert.match(then.recall, /已替代.*旧依据/);
  assert.match(then.recall, /归档内容/);
  assert.match(then.recall, /样例供应商联系人/);
  assert.match(then.recall, /已过期/);
  assert.ok(then.recall.length <= 5000);
  write("DECISIONS.md", rows(old, current, { ...current, id: randomUUID() }));
  await assert.rejects(prepare({ query: "新品" }), /替代关系/);
});

test("rule whitelist, no auto-write, versions, headers, symlinks and body-independent index", async (t) => {
  const { root, context: { rules }, prepare, ack } = fixture(t);
  assert.equal(rules.list().length, 5);
  const initial = await prepare();
  ack(initial);
  assert.equal(fs.existsSync(path.join(root, "_playbooks")), false);
  const doc = rules.read("dispatch");
  assert.throws(() => rules.read("../dispatch"), /未知/);
  assert.throws(() => rules.read("__proto__"), /未知/);
  assert.throws(() => rules.write(doc.id, { content: doc.content }), /确认/);
  const opts = { confirmed: true, expectedRevision: doc.revision };
  assert.throws(() => rules.write(doc.id, { ...opts, content: "invalid" }), /保留/);
  const saved = rules.write(doc.id, { ...opts, content: doc.content + "manual body" });
  assert.notEqual(saved.revision, doc.revision);
  assert.throws(() => rules.write(doc.id, { ...opts, content: doc.content }), /更新/);
  const next = await prepare();
  assert.equal(block(next, "core").action, "reuse");
  ack(next);
  rules.write(doc.id, { ...opts, expectedRevision: saved.revision, content: saved.content.replace("Dispatch and recovery", "Resume work") });
  const updated = await prepare();
  assert.match(block(updated, "core").text, /Resume work/);
  assert.doesNotMatch(updated.instructions, /manual body/);
  fs.symlinkSync(path.join(root, "_playbooks/dispatch.md"), path.join(root, "_playbooks/memory.md"));
  assert.throws(() => rules.read("memory"), /普通/);
  await assert.rejects(prepare(), /普通/);
});

test("unavailable semantic provider falls back without echoing untrusted output; rechecks scope after await", async (t) => {
  let search = () => new Promise(() => {});
  const { prepare, access } = fixture(t, { semanticProvider: { search: (args) => search(args) }, timeoutMs: 8 });
  for (const fn of [search, () => { throw new Error("PROVIDER_SECRET"); }, () => [{ text: "PROVIDER_SECRET" }]]) {
    search = fn;
    const turn = await prepare();
    assert.match(turn.recall, /LEARNED/);
    assert.equal(turn.recallMode, "lexical");
    assert.equal(turn.context.diagnostics.recall.degradedReason, "semantic-unavailable");
    assert.doesNotMatch(JSON.stringify(turn), /PROVIDER_SECRET/);
  }
  search = ({ documents }) => { access.privateAccess = false; return documents.map(() => 1); };
  await assert.rejects(prepare(), /ISOLATION_REQUIRED/);
});

test("known sync conflict excludes disputed project; unknown scope and symlinked material stop assembly", async (t) => {
  const { access, prepare, project, root } = fixture(t);
  const { p, dir } = project("新品");
  fs.symlinkSync(path.join(root, "bot/MEMORY.md"), path.join(dir, "MEMORY.md"));
  access.conflict = { file: `_projects/${p.id}/MEMORY.md` };
  const turn = await prepare({ query: "新品", signals: { primaryProjectId: p.id } });
  assert.doesNotMatch(JSON.stringify(turn), /新品/);
  assert.match(turn.instructions, /已屏蔽/);
  access.conflict = { file: "unknown" };
  await assert.rejects(prepare(), /冲突/);
  access.conflict = null;
  await assert.rejects(prepare({ query: "新品", threadId: "fresh" }), /普通文件/);
});
