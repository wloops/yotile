import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { configRedactor, describeAdapter, loadAdapter } from '../daemon/pipelines/adapters.mjs';
import { loadConfig } from '../daemon/pipelines/config.mjs';
import { fingerprint, resolveCredential } from '../daemon/pipelines/core.mjs';
import { ControlledExecutionKernel } from '../daemon/kernel/execution-kernel.mjs';
import { Repository } from '../daemon/storage/repository.mjs';
import { SQLiteAdapter } from '../daemon/storage/sqlite-adapter.mjs';
import { runPipelines } from '../daemon/pipelines/engine.mjs';
import { T3ReceiptObserver } from '../daemon/kernel/t3-receipt-observer.mjs';
import { directSourceKey, stateBinding } from '../daemon/pipelines/state.mjs';
import { createPipelineHandoff, createPipelineService } from '../daemon/pipelines/service.mjs';
import { legacySourceIds } from '../daemon/context-recall.mjs';
import { createWorkspaceReader } from '../daemon/pipelines/workspace.mjs';
import { main } from './pipelines.mjs';

const now = Date.parse('2026-01-01T01:00:00Z');
const reportAt = (minutes) => new Date(now - minutes * 60_000).toISOString();
const issuePath = '/issues';
const messagesPath = '/inbox/messages';
const assetPath = '/inbox/assets/example-image';
const gateway = 'http://127.0.0.1:3425/v1/chat/completions';
const apiKey = 'fixture-external-key-private';
const modelKey = 'fixture-model-key-private';
const botId = '00000000-0000-4000-8000-000000000001';
const triage = { action: 'bug', title: 'Panel fails to open', summary: 'Panel stays closed', reason: 'An existing feature failed',
  riskLevel: 'medium', autoFixEligible: true, draftReply: 'Thanks for the report' };
const reply = (value) => Response.json(value);
const page = (items, nextCursor) => reply({ items, hasMore: Boolean(nextCursor), nextCursor });
const message = (id, minutes, extra = {}) => ({ id, createdAt: reportAt(minutes), text: 'Panel stopped opening', images: [], sender: 'Reporter',
  senderId: 'reporter', ...extra });
const emptyState = () => ({ lastSeenAt: null, seenIds: {}, issues: {}, threads: {}, pending: null });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'yotile-pipelines-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const yotile = join(home, '.yotile'), root = join(yotile, 'bots'), bot = join(root, botId);
  const workspaceRoot = join(home, 'repository');
  const stateDir = join(home, '.local/state/feedback-pipeline');
  const file = join(yotile, 'pipelines.json');
  const projectKey = 'example.invalid/demo/repository';
  const projectId = 'demo-native-project';
  const raw = { enabled: true, schedulerDeviceId: 'primary-test', intervalSeconds: 30, stateDir,
    gateway: { url: gateway, model: 'demo-small', credential: { env: 'MODEL_KEY' } },
    pipelines: [{ id: 'demo-feedback', botId, adapter: 'fixture', module: 'inbox.mjs', projectName: 'Demo project', options: {
      origin: 'https://feedback.example.invalid', label: 'Demo feedback inbox', tags: [], credential: { env: 'TRACKER_KEY' },
    }, t3: { projectKey, baseRef: 'origin/main', provider: 'demo-provider', model: 'demo-model',
      executable: join(home, 'bin/t3'), baseDir: join(home, 't3-data'), checkCommands: ['npm test', 'npm run check'] } }] };
  const local = { deviceId: 'primary-test', projectPaths: { [projectKey]: { id: projectId, path: workspaceRoot } } };
  const env = { TRACKER_KEY: apiKey, MODEL_KEY: modelKey, HOME: home, T3CODE_HOME: '/unexpected', PATH: '/bin' };
  await mkdir(bot, { recursive: true });
  await mkdir(workspaceRoot);
  const adapters = join(yotile, 'pipeline-adapters');
  await mkdir(adapters);
  await copyFile(new URL('./fixtures/pipeline-adapter.mjs', import.meta.url), join(adapters, 'inbox.mjs'));
  await writeFile(join(bot, 'bot.json'), JSON.stringify({ id: botId, projects: [{ key: projectKey }] }));
  await writeFile(join(bot, 'INSTRUCTIONS.md'), 'Fixture Bot instructions');
  await writeFile(join(bot, 'MEMORY.md'), '# Memory\n\n## Pinned\n\n- Fixture Bot memory\n');
  await writeFile(join(yotile, 'local.json'), JSON.stringify(local));
  await writeFile(file, JSON.stringify(raw));
  const dbPath = join(raw.pipelines[0].t3.baseDir, 'userdata/statev2.sqlite');
  await mkdir(join(raw.pipelines[0].t3.baseDir, 'userdata'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)');
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, NULL)').run(projectId, workspaceRoot);
  db.close();
  const config = await loadConfig(file, home);
  const workspace = createWorkspaceReader({ root, home, getLocal: () => local });
  const stateFile = join(stateDir, 'state.json');
  return { home, yotile, root, bot, dbPath, workspace, workspaceRoot, projectId, stateDir, stateFile, raw, file, config, local,
    pipeline: config.pipelines[0], dependencies: { home, root, workspace, env, now },
    async seed(state) { await mkdir(stateDir, { recursive: true }); await writeFile(stateFile, JSON.stringify({ version: 1, pipelines: { 'demo-feedback': state } })); },
    async state() { return JSON.parse(await readFile(stateFile, 'utf8')).pipelines['demo-feedback']; },
  };
}

async function fixtureBinding(f) {
  return stateBinding(f.pipeline, f.pipeline.options.origin, await f.dependencies.workspace(f.pipeline), f.home);
}

function network({ messages = [message('message_demo', 10)], tasks = [], classification = triage, respond } = {}) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    const { method, headers } = init;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method, path: url.pathname, body });
    assert.equal(init.redirect, 'error');
    assert.equal(headers.Authorization, 'Bearer ' + (url.href === gateway ? modelKey : apiKey));
    const custom = await respond?.(url, method, body, headers);
    if (custom) return custom;
    if (url.href === gateway && method === 'POST') {
      return reply({ choices: [{ message: { content: JSON.stringify(classification) } }] });
    }
    if (url.pathname === messagesPath && method === 'GET') return page(messages);
    if (url.pathname === assetPath && method === 'GET') return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
    if (url.pathname.includes('/comments/') && method === 'GET') return new Response(null, { status: 404 });
    if (url.pathname === issuePath && method === 'GET') return reply({ items: tasks, total: tasks.length });
    if (url.pathname === issuePath && method === 'POST') return reply({ id: body.id, projectId: body.projectId, key: 'DEMO-1' });
    if (url.pathname.startsWith(issuePath + '/') && method === 'POST') return reply({ id: body.id, taskId: url.pathname.split('/').at(-2) });
    throw Error('Unexpected fixture request');
  };
  return { calls, fetchImpl };
}

function t3(t) {
  const launched = [];
  const calls = [];
  const exec = t.mock.fn(async (executable, args, options) => {
    calls.push({ executable, args, options });
    if (args[1] === 'list') return JSON.stringify(launched);
    assert.equal(args[1], 'start');
    const threadId = 'thread-' + (launched.length + 1);
    launched.push({ title: args[args.indexOf('--title') + 1], threadId });
    return JSON.stringify({ threadId, projectId: args.at(-2) });
  });
  return { exec, calls, launched };
}

test('missing or disabled configuration creates no scheduler, state, model or network work', async (t) => {
  const f = await fixture(t);
  const unexpected = t.mock.fn(() => assert.fail('unexpected work'));
  for (const path of [join(f.home, 'missing.json'), f.file]) {
    await writeFile(f.file, '{"enabled":false,"pipelines":[{"module":"untrusted.mjs"}]}');
    const service = await createPipelineService({ path, home: f.home, getDeviceId: unexpected, setTimer: unexpected, fetchImpl: unexpected });
    assert.equal(service, null);
  }
  assert.equal(unexpected.mock.callCount(), 0);
  await assert.rejects(readdir(f.stateDir), { code: 'ENOENT' });
});

test('only the configured device schedules, losing its identity fences timer ticks and a peer can run manually', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [] });
  let deviceId = 'peer-test';
  let tick;
  const setTimer = t.mock.fn((callback, delay) => { tick = callback; assert.equal(delay, 30_000); return { unref() {} }; });
  const clearTimer = t.mock.fn();
  const create = () => createPipelineService({ ...f.dependencies, ...n, path: f.file, getDeviceId: () => deviceId, setTimer, clearTimer });
  const peer = await create();
  assert.equal((await peer.status(botId, f.pipeline.id)).scheduled, false);
  assert.equal(setTimer.mock.callCount(), 0);
  assert.equal((await peer.runOnce(botId, f.pipeline.id, { dryRun: true })).results[0].observed, 0);
  peer.close();
  deviceId = 'primary-test';
  const primary = await create();
  assert.equal(setTimer.mock.callCount(), 1);
  assert.equal((await primary.status(botId, f.pipeline.id)).scheduled, true);
  await tick();
  assert.equal((await primary.status(botId, f.pipeline.id)).lastRun.ok, true);
  const calls = n.calls.length;
  deviceId = 'peer-test';
  await tick();
  assert.equal(n.calls.length, calls);
  assert.equal((await primary.status(botId, f.pipeline.id)).scheduled, false);
  primary.close();
  assert.equal(clearTimer.mock.callCount(), 1);
});

test('switching individual pipelines starts or stops the shared timer and skips paused pipelines', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [] });
  f.raw.pipelines.push({ ...f.raw.pipelines[0], id: 'other', enabled: false });
  await writeFile(f.file, JSON.stringify(f.raw));
  const setTimer = t.mock.fn((tick) => ({ tick, unref() {} }));
  const clearTimer = t.mock.fn();
  const service = await createPipelineService({ ...f.dependencies, ...n, path: f.file,
    getDeviceId: () => 'primary-test', setTimer, clearTimer });
  t.after(() => service.close());
  const first = setTimer.mock.calls[0].result;
  await first.tick();
  assert.equal((await service.status(botId, 'other')).lastRun, null);
  assert.equal((await service.status(botId, f.pipeline.id)).lastRun.ok, true);
  await service.updateSettings(botId, f.pipeline.id, { enabled: false });
  assert.equal(clearTimer.mock.calls[0].arguments[0], first);
  const count = n.calls.length;
  await first.tick();
  assert.equal(n.calls.length, count);
  await service.updateSettings(botId, 'other', { enabled: true });
  const second = setTimer.mock.calls[1].result;
  await second.tick();
  assert.equal((await service.status(botId, 'other')).lastRun.ok, true);
  assert.equal((await service.status(botId, f.pipeline.id)).scheduled, false);
  assert.equal((await service.runOnce(botId, f.pipeline.id, { dryRun: true })).results[0].observed, 0);
});

test('each configured pipeline requires an explicit adapter module', async (t) => {
  const f = await fixture(t);
  delete f.raw.pipelines[0].module;
  await assert.rejects(loadConfig(f.file, f.home, { override: f.raw }), /适配器配置/);
});

test('unbound or incompatible history is rejected before polling', async (t) => {
  const f = await fixture(t);
  const fetchImpl = t.mock.fn();
  for (const history of [{ lastSeenAt: reportAt(10) }, { binding: 'other-target' }, { sources: {} }]) {
    await f.seed({ ...emptyState(), ...history });
    const before = await readFile(f.stateFile);
    const { results } = await runPipelines(f.config, {}, { ...f.dependencies, fetchImpl });
    assert.match(results[0].error, /历史状态归属/);
    assert.deepEqual(await readFile(f.stateFile), before);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('stored seenIds are skipped on lookback, before triage, screenshots, issue registration and launch', async (t) => {
  const f = await fixture(t);
  const s = { ...emptyState(), binding: await fixtureBinding(f), lastSeenAt: reportAt(10), seenIds: { message_seen: reportAt(50) } };
  await f.seed(s);
  const before = await readFile(f.stateFile);
  const n = network({ messages: [message('message_seen', 50, { images: [assetPath] })] });
  const exec = t.mock.fn(() => assert.fail('dry-run attempted launch'));
  const { results } = await runPipelines(f.config, { dryRun: true, lookbackHours: 24 }, { ...f.dependencies, ...n, exec });
  assert.equal(results[0].skippedSeen, 1);
  assert.equal(results[0].observed, 0);
  assert.deepEqual(results[0].batches, []);
  assert.deepEqual(n.calls.map(({ path }) => path), [messagesPath]);
  assert.deepEqual(await readdir(f.stateDir), ['state.json']);
  assert.deepEqual(await readFile(f.stateFile), before);
  assert.equal(exec.mock.callCount(), 0);
});

test('dry-run validates attachments and previews new work without creating even the state directory', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [message('message_demo', 10, { text: apiKey, replyTarget: 'private-route-token', images: [assetPath] })] });
  const exec = t.mock.fn(() => assert.fail('dry-run attempted launch'));
  const report = await runPipelines(f.config, { dryRun: true, lookbackHours: 24 }, { ...f.dependencies, ...n, exec });
  const [batch] = report.results[0].batches;
  assert.equal(batch.issueAction, 'create');
  assert.equal(batch.attachmentCount, 1);
  assert.equal(batch.thread.wouldStart, true);
  assert.ok(batch.thread.memorySources.includes('MEMORY.md'));
  assert.equal(n.calls.filter(({ method }) => method === 'POST').length, 1);
  assert.ok(!JSON.stringify(n.calls).includes(apiKey));
  assert.ok(!JSON.stringify(report).includes('private-route-token'));
  assert.equal(exec.mock.callCount(), 0);
  await assert.rejects(readdir(f.stateDir), { code: 'ENOENT' });
});

for (const action of ['bug', 'requirement', 'question']) {
  test('dispatches ' + action + ' once with investigation restricted to bugs', async (t) => {
    const f = await fixture(t);
    const n = network({ classification: { ...triage, action }, messages: [message('message_demo', 10,
      { text: 'Panel stopped opening ' + apiKey, replyTarget: 'private-reply-target', images: [assetPath] })] });
    const threads = t3(t);
    const handoffs = [];
    const run = () => runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads, notify: ({ text }) => handoffs.push(text) });
    const first = await run();
    assert.equal(first.results[0].error, undefined);
    assert.equal(first.results[0].batches[0].thread, action === 'bug' ? 'thread-1' : undefined);
    assert.equal((await run()).results[0].batches.length, 0);
    assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path === issuePath).length, 1);
    assert.deepEqual(await readFile(join(f.stateDir, 'attachments/demo-feedback/message_demo/image-1.png')), Buffer.from([1, 2, 3]));
    if (action !== 'bug') {
      assert.equal(threads.calls.length, 0);
      assert.equal(handoffs.length, 1);
      assert.match(handoffs[0], /待拍板反馈.*\n工单：https:/);
      return;
    }
    assert.equal(threads.calls.length, 1);
    const [{ args, options }] = threads.calls;
    assert.equal(options.cwd, await realpath(f.workspaceRoot));
    assert.deepEqual(args.slice(4, 8), ['--worktree', 'origin/main', '--branch', 'feedback/demo-feedback/fb_' + fingerprint('demo-feedback:message_demo').slice(0, 40)]);
    assert.equal(args.at(-2), f.projectId);
    for (const phrase of ['反馈调查阶段', '本地复现脚本', '本地演练数据库', '查看页面', '严禁修改目标业务仓库可提交代码',
      '严禁写生产库', '严禁 git commit、git push、提 PR', '严禁发外部群聊或私聊消息', 'npm test', 'npm run check', 'Fixture Bot memory', 'image-1.png']) {
      assert.ok(options.input.includes(phrase), phrase);
    }
    for (const secret of [apiKey, modelKey, 'private-reply-target']) assert.ok(!JSON.stringify({ first, options, state: await f.state() }).includes(secret));
    assert.equal(options.env.T3CODE_HOME, undefined);
    assert.equal((await f.state()).seenIds.message_demo, reportAt(10));
    assert.doesNotMatch(options.input, /直接修复|通过后提交/);
  });
}

test('a matching open Tracker issue gets a single idempotent comment and a new worktree for the distinct feedback', async (t) => {
  const f = await fixture(t);
  const n = network({ tasks: [{ id: 'issue-existing', key: 'DEMO-7', projectId: 'demo-tracker-project', status: 'open', type: 'bug', title: triage.title }] });
  const threads = t3(t);
  const result = await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads });
  assert.equal(result.results[0].batches[0].issueAction, 'append');
  const writes = n.calls.filter(({ method, path }) => method === 'POST' && path.startsWith(issuePath));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, issuePath + '/issue-existing/comments');
  assert.equal(writes[0].body.id, result.results[0].batches[0].batchId);
  assert.equal(threads.calls.length, 1);
});

test('ambiguous Tracker registration and T3 start recover via GET and thread list without repeat writes', async (t) => {
  const f = await fixture(t);
  let issue;
  const n = network({ respond(url, method, body) {
    if (url.pathname === issuePath && method === 'POST') {
      issue = { id: body.id, projectId: body.projectId, key: 'DEMO-1' };
      throw Error('acknowledgement lost');
    }
    if (url.pathname === issuePath + '/' + issue?.id && method === 'GET') return reply(issue);
  } });
  const threads = t3(t);
  const exec = async (...args) => {
    const json = await threads.exec(...args);
    if (args[1][1] === 'start') throw Error('thread acknowledgement lost');
    return json;
  };
  const run = () => runPipelines(f.config, {}, { ...f.dependencies, ...n, exec });
  assert.ok((await run()).results[0].error);
  assert.equal((await f.state()).pending.issue, undefined);
  assert.ok((await run()).results[0].error);
  assert.equal((await f.state()).pending.issue.id, issue.id);
  assert.ok((await f.state()).pending.startedCommand);
  const report = await run();
  assert.equal(report.results[0].recovered.threadId, 'thread-1');
  assert.equal((await f.state()).pending, null);
  assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path === issuePath).length, 1);
  assert.deepEqual(threads.calls.map(({ args }) => args[1]), ['start', 'list']);
});

test('the engine retains overlapping batches and refuses concurrent state writers', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [message('message_last', 1), message('message_other', 4, { senderId: 'other' }), message('message_first', 4)] });
  const threads = t3(t);
  const report = await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads });
  assert.equal(report.results[0].heldBatches, 2);
  assert.equal((await f.state()).lastSeenAt, null);
  assert.deepEqual((await f.state()).seenIds, {});
  assert.equal(threads.calls.length, 0);
  await mkdir(join(f.stateDir, 'run.lock'));
  await assert.rejects(runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads }), /锁定/);
});

test('state can never be placed inside the Bot sync tree, including via a parent link', async (t) => {
  const f = await fixture(t);
  const link = join(f.home, 'linked-bots');
  await symlink(f.root, link);
  for (const parent of [f.root, link]) {
    await assert.rejects(runPipelines({ ...f.config, stateDir: join(parent, 'cache', 'runs') }, {}, f.dependencies), /同步树外/);
  }
  await assert.rejects(readdir(join(f.root, 'cache')), { code: 'ENOENT' });
});

const adapterCode = 'export const createAdapter = () => ({identity:"fixture", poll: async () => ({messages:[]})});';

test('loads only explicitly selected, owner-controlled .mjs files inside the adapter directory', async (t) => {
  const f = await fixture(t);
  const root = join(f.yotile, 'pipeline-adapters');
  const child = join(root, 'personal');
  await mkdir(child, { recursive: true, mode: 0o700 });
  const valid = join(child, 'source.mjs');
  const outside = join(f.home, 'outside.mjs');
  const forbidden = 'throw new Error("fixture code must not run");';
  await writeFile(valid, adapterCode, { mode: 0o600 });
  await writeFile(outside, forbidden);
  await symlink(outside, join(root, 'escape.mjs'));
  await symlink(child, join(root, 'alias'));
  const load = (module) => loadAdapter({ adapter: 'personal', module, options: {} }, { home: f.home });
  assert.equal((await load('personal/source.mjs')).identity, 'fixture');
  for (const module of ['../outside.mjs', 'personal/../source.mjs', outside, 'escape.mjs', 'alias/source.mjs', 'personal/source.mjs?x']) {
    await assert.rejects(load(module), /受控目录|权限/);
  }
  await chmod(valid, 0o666);
  await assert.rejects(load('personal/source.mjs'), /权限/);
  await chmod(valid, 0o600);
  await chmod(child, 0o770);
  await assert.rejects(load('personal/source.mjs'), /权限/);
});

test('the custom adapter contract supports read-only polling and the provided fetch rejects writes during poll', async (t) => {
  const f = await fixture(t);
  const dir = join(f.yotile, 'pipeline-adapters');
  await mkdir(dir, { recursive: true });
  const settings = { ...f.pipeline, adapter: 'personal', module: 'source.mjs', options: {} };
  await writeFile(join(dir, 'source.mjs'), adapterCode);
  const config = { ...f.config, pipelines: [settings] };
  const fetchImpl = t.mock.fn(() => assert.fail('unexpected request'));
  assert.equal((await runPipelines(config, { dryRun: true }, { ...f.dependencies, fetchImpl })).results[0].observed, 0);
  await writeFile(join(dir, 'write.mjs'), 'export const createAdapter = (_, ctx) => ({identity:"fixture", poll: () => ctx.fetch("https://example.invalid/", {method:"POST"})});');
  settings.module = 'write.mjs';
  assert.match((await runPipelines(config, { dryRun: true }, { ...f.dependencies, fetchImpl })).results[0].error, /禁止适配器写入/);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('credential resolution reads env or external JSON and never echoes transport errors', async (t) => {
  const f = await fixture(t);
  const library = join(f.home, 'library.json');
  await writeFile(library, JSON.stringify({ mcp: [{ name: 'demo', headers: { Authorization: 'Bearer ' + apiKey } }], key: modelKey }));
  const externalFile = { path: library, mcpServer: 'demo' };
  assert.equal(await resolveCredential({ env: 'TRACKER_KEY', file: externalFile }, f.dependencies), apiKey);
  assert.equal(await resolveCredential({ file: externalFile }, f.dependencies), apiKey);
  assert.equal(await resolveCredential({ file: { path: library, key: 'key' } }, f.dependencies), modelKey);
  const report = await runPipelines(f.config, { dryRun: true }, { ...f.dependencies, fetchImpl() { throw Error(apiKey); } });
  assert.match(report.results[0].error, /流水线执行失败/);
  assert.ok(!JSON.stringify(report).includes(apiKey));
});

test('CLI accepts once and an in-memory config mapping, emitting counts instead of private source data', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [] });
  const lines = [];
  const database = new SQLiteAdapter(join(f.yotile, 'yotile.db'));
  database.close();
  const result = await main(['--once', '--dry-run', '--lookback-hours', '24', '--config', f.file], {
    ...f.dependencies, ...n, configOverride: f.raw, output: (line) => lines.push(line),
  });
  assert.equal(result.results[0].issueCreations, 0);
  assert.equal(result.results[0].threads, 0);
  assert.ok(!lines.join('').includes(f.pipeline.options.label));
});

test('CLI dispatches a handoff to the existing local Bot conversation and records its receipt', async (t) => {
  const f = await fixture(t);
  const env = { ...f.dependencies.env, YOTILE_BOTS_T3_DB_PATH: f.dbPath,
    YOTILE_BOTS_DB_PATH: join(f.home, 'yotile.db') };
  const repository = new Repository(new SQLiteAdapter(env.YOTILE_BOTS_DB_PATH));
  t.after(() => repository.close());
  const hostId = 'host:' + fingerprint(join(f.yotile, 'local.json'));
  repository.updateRuntime('host_bindings', hostId, 'fixture', () => ({ bots: {
    [botId]: { threadId: 'owner-thread', projectId: 'owner-project', environmentId: 'fixture-environment' },
  } }), { hostId });

  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  db.exec('ALTER TABLE projection_projects ADD COLUMN archived_at TEXT;' +
    'CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, deleted_at TEXT, archived_at TEXT, title TEXT, interaction_mode TEXT, payload_json TEXT);' +
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT, ordinal INTEGER);' +
    'CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT);');
  db.prepare('INSERT INTO projection_projects (project_id, workspace_root) VALUES (?, ?)').run('owner-project', f.bot);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, ?, ?, ?)')
    .run('owner-thread', 'owner-project', 'Owner', 'default', JSON.stringify({ modelSelection: { instanceId: 'fixture', model: 'fixture' } }));
  const recordMessage = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?)');
  recordMessage.run('owner-thread', 'previous-message');
  const handoffRpc = { environmentId: () => 'fixture-environment', call: t.mock.fn(async (method, payload, authorize) => {
    assert.equal(method, 'orchestration.dispatchCommand');
    assert.equal(payload.type, 'message.dispatch');
    assert.equal(payload.threadId, 'owner-thread');
    assert.equal(payload.commandId, payload.messageId);
    assert.deepEqual(payload.dispatchMode, { type: 'queue_after_active' });
    await authorize(() => recordMessage.run(payload.threadId, payload.messageId));
  }) };
  const n = network({ classification: { ...triage, action: 'requirement' } });
  const run = () => main(['--once', '--pipeline', f.pipeline.id], {
    home: f.home, env, now, ...n, handoffRpc, output() {},
  });
  assert.equal((await run()).results[0].error, undefined);
  const [handoff] = Object.values((await f.state()).pendingInvestigations);
  assert.equal(handoff.phase, 'notified');
  assert.equal(handoff.handoff.messageId, handoffRpc.call.mock.calls[0].arguments[1].messageId);
  assert.equal((await run()).results[0].error, undefined);
  assert.equal(handoffRpc.call.mock.callCount(), 1);
});

test('a version-1 pending entry with a recorded T3 launch resumes without starting a second thread', async (t) => {
  const f = await fixture(t);
  const { id, t3 } = f.pipeline;
  const batchId = 'fb_' + fingerprint(id + ':message_legacy').slice(0, 40);
  const title = '[外部反馈 ' + batchId + '] ' + triage.title;
  const startedCommand = { executable: t3.executable, args: ['thread', 'start', '--base-dir', t3.baseDir,
    '--worktree', t3.baseRef, '--branch', 'feedback/' + id + '/' + batchId, '--provider', t3.provider,
    '--model', t3.model, '--title', title, '--json', f.projectId, '-'] };
  await f.seed({ ...emptyState(), binding: await fixtureBinding(f), pending: {
      batch: { id: batchId, sender: 'Legacy reporter', messages: [message('message_legacy', 20)] },
      triage, attachments: [], plan: { action: 'create', body: { id: batchId } }, issue: { id: batchId, key: 'DEMO-9' }, startedCommand,
    } });
  const before = await readFile(f.stateFile);
  const exec = t.mock.fn(async (_, args) => {
    assert.equal(args[1], 'list');
    return JSON.stringify([{ title, threadId: 'legacy-thread' }]);
  });
  const n = network({ messages: [message('message_legacy', 20)] });
  const dry = await runPipelines(f.config, { dryRun: true, lookbackHours: 24 }, { ...f.dependencies, ...n, exec });
  assert.equal(dry.results[0].pendingMessages, 1);
  assert.equal(dry.results[0].batches.length, 0);
  assert.equal(exec.mock.callCount(), 0);
  assert.deepEqual(await readFile(f.stateFile), before);
  const live = await runPipelines(f.config, {}, { ...f.dependencies, ...n, exec });
  assert.equal(live.results[0].recovered.threadId, 'legacy-thread');
  assert.equal(exec.mock.callCount(), 1);
  assert.equal((await f.state()).pending, null);
  assert.ok(n.calls.every(({ method }) => method === 'GET'));
});

test('memory context honors cutover receipts and rechecks access to synced project memory', async (t) => {
  const f = await fixture(t);
  const before = '# Memory\n\n## Pinned\n- Keep this pinned\n\n## Learned\n- Scoped old fact\n- Keep this Bot fact\n';
  const memoryFile = join(f.bot, 'MEMORY.md');
  await writeFile(memoryFile, before);
  const index = before.split('\n').findIndex((line) => line.includes('Scoped old fact'));
  f.local.memoryV1 = { readMode: 'project', ledger: [{ sourceFile: botId + '/MEMORY.md', sourceId: legacySourceIds(botId, 'MEMORY.md', before)[index] }] };
  const projectId = '00000000-0000-4000-8000-000000000002';
  const project = join(f.root, '_projects', projectId);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'PROJECT.md'), '# Authorized project record');
  let permitted = true;
  const store = { allowed(id, actor) {
    assert.equal(id, projectId);
    assert.equal(actor, botId);
    if (!permitted) throw Error('Project access was revoked');
    return { status: 'active', resources: [{ type: 'git', key: f.pipeline.t3.projectKey }] };
  } };
  const workspace = createWorkspaceReader({ root: f.root, home: f.home, getLocal: () => f.local, projectStore: store });
  f.pipeline.t3.projectMemoryDirs = [project];
  f.pipeline.t3.memoryFiles = [memoryFile];
  const target = await workspace(f.pipeline, { includeMemory: true });
  const context = JSON.stringify(target.memory);
  for (const visible of ['Keep this pinned', 'Keep this Bot fact', 'Authorized project record']) assert.ok(context.includes(visible));
  assert.ok(!context.includes('Scoped old fact'));
  assert.equal(await readFile(memoryFile, 'utf8'), before);
  permitted = false;
  await assert.rejects(workspace(f.pipeline, { includeMemory: true }), /无法核对/);
  f.pipeline.t3.projectMemoryDirs = [f.root];
  await assert.rejects(workspace(f.pipeline, { includeMemory: true }), /无法核对/);
});

test('status reports a manual run only for the pipeline that is executing', async (t) => {
  const f = await fixture(t);
  f.raw.pipelines.push({ ...f.raw.pipelines[0], id: 'other-pipeline' });
  await writeFile(f.file, JSON.stringify(f.raw));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const n = network({ messages: [], async respond(url) {
    if (url.pathname === messagesPath) { entered.resolve(); await release.promise; }
  } });
  const service = await createPipelineService({ ...f.dependencies, ...n, path: f.file, getDeviceId: () => 'manual' });
  const active = service.runOnce(botId, f.pipeline.id, { dryRun: true });
  try {
    await Promise.race([entered.promise, active.then(() => assert.fail('run completed before polling'))]);
    assert.equal((await service.status(botId, f.pipeline.id)).running, true);
    assert.equal((await service.status(botId, 'other-pipeline')).running, false);
  } finally { release.resolve(); await active; }
  assert.equal((await service.status(botId, f.pipeline.id)).running, false);
});

test('T3 project lookup refuses a different workspace before submitting any prompt', async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.dbPath);
  db.prepare('UPDATE projection_projects SET workspace_root = ? WHERE project_id = ?').run(f.home, f.projectId);
  db.close();
  const n = network();
  const threads = t3(t);
  const run = () => runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads });
  assert.match((await run()).results[0].error, /T3 项目与本机授权工作区/);
  assert.equal(threads.calls.length, 0);
  assert.equal((await f.state()).pending.startedCommand, undefined);
  const alias = join(f.home, 'repository-alias');
  await symlink(f.workspaceRoot, alias);
  const restored = new DatabaseSync(f.dbPath);
  restored.prepare('UPDATE projection_projects SET workspace_root = ? WHERE project_id = ?').run(alias, f.projectId);
  restored.close();
  assert.equal((await run()).results[0].recovered.threadId, 'thread-1');
  assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path === issuePath).length, 1);
});

for (const project of [undefined, 'unexpected-project']) {
  test('T3 start acknowledgement requires the exact project ID (' + String(project) + ')', async (t) => {
    const f = await fixture(t);
    const n = network();
    const exec = async () => JSON.stringify({ threadId: 'uncertain-thread', projectId: project });
    const run = await runPipelines(f.config, {}, { ...f.dependencies, ...n, exec });
    assert.match(run.results[0].error, /未返回预期的项目/);
    const state = (await f.state());
    assert.ok(state.pending.startedCommand);
    assert.deepEqual(state.threads, {});
  });
}

test('a valid binding swapped mid-triage cannot redirect issue creation or thread dispatch', async (t) => {
  const f = await fixture(t);
  const otherDir = join(f.home, 'replacement');
  await mkdir(otherDir);
  const n = network({ respond(url) {
    if (url.pathname === issuePath) f.local.projectPaths[f.pipeline.t3.projectKey] = { id: 'different-project', path: otherDir };
  } });
  const threads = t3(t);
  const run = await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads });
  assert.match(run.results[0].error, /关联在执行期间变化/);
  assert.equal(n.calls.some(({ path, method }) => path === issuePath && method === 'POST'), false);
  assert.equal(threads.calls.length, 0);
});

test('revocation while recovering an issue stops the POST after its read-only lookup', async (t) => {
  const f = await fixture(t);
  const issueId = 'fb_' + fingerprint(f.pipeline.id + ':message_demo').slice(0, 40);
  let revoke = false;
  const n = network({ async respond(url, method) {
    if (method === 'POST' && url.pathname === issuePath) throw Error('no acknowledgement');
    if (method === 'GET' && url.pathname === issuePath + '/' + issueId) {
      revoke = true;
      await writeFile(join(f.bot, 'bot.json'), JSON.stringify({ id: botId, projects: [] }));
      return new Response(null, { status: 404 });
    }
  } });
  const threads = t3(t);
  const run = () => runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads });
  assert.ok((await run()).results[0].error);
  assert.match((await run()).results[0].error, /无法核对 Bot/);
  assert.equal(revoke, true);
  assert.equal(n.calls.filter(({ path, method }) => path === issuePath && method === 'POST').length, 1);
  assert.equal(threads.calls.length, 0);
});

for (const revoke of [false, true]) test('a triage HTTP 500 ' + (revoke ? 'freezes after project access is revoked' : 'releases the lease when authorization still holds'), async (t) => {
  const f = await fixture(t);
  const repo = new Repository(new SQLiteAdapter(':memory:'));
  t.after(() => repo.close());
  const kernel = new ControlledExecutionKernel({ repo });
  const projectId = '00000000-0000-4000-8000-000000000002';
  const resourceId = '00000000-0000-4000-8000-000000000003';
  const { projectKey, ...t3 } = f.pipeline.t3;
  f.pipeline.t3 = { ...t3, yotileProjectId: projectId, resourceId };
  let allowed = true;
  const workspace = createWorkspaceReader({ ...f.dependencies, getLocal: () => f.local, projectStore: {
    allowed() {
      if (!allowed) throw Object.assign(new Error('项目访问已撤回'), { status: 403 });
      return { id: projectId, status: 'active', ownerBotId: botId, permission: 'owner', collaborators: [] };
    },
    request: () => ({ binding: { t3ProjectId: f.projectId, workspaceRoot: f.workspaceRoot } }),
  } });
  const n = network({ respond(url) {
    if (url.href !== gateway) return;
    allowed = !revoke;
    return new Response(null, { status: 500 });
  } });
  const result = await runPipelines(f.config, {}, { ...f.dependencies, ...n, workspace, kernel });
  assert.equal(n.calls.filter(({ path }) => path === new URL(gateway).pathname).length, 1);
  assert.equal(n.calls.some(({ method, path }) => method === 'POST' && path === issuePath), false);
  const [run] = repo.list('job_runs').map(({ data }) => JSON.parse(data));
  const job = { kind: 'pipeline', ownerId: botId, id: f.pipeline.id };
  if (revoke) {
    assert.equal(result.results[0].error, 'AUTH_REVOKED_OR_DRIFTED');
    assert.equal(run.state, 'frozen');
    assert.equal(kernel.freezes(() => true)[0].code, 'AUTH_REVOKED_OR_DRIFTED');
    assert.throws(() => kernel.claim(job), { code: 'AUTH_REVOKED_OR_DRIFTED' });
  } else {
    assert.match(result.results[0].error, /HTTP 500/);
    assert.equal(run.state, 'completed');
    assert.equal(run.outcome, 'failed');
    assert.deepEqual(kernel.freezes(() => true), []);
    assert.equal(kernel.claim(job).state, 'claimed');
  }
});

test('rechecks the project after persisting the T3 launch marker and before sending its prompt', async (t) => {
  const f = await fixture(t);
  const n = network();
  const threads = t3(t);
  const workspace = async (pipeline, options) => {
    if (options?.onAuthorized && options.includeMemory) {
      assert.ok((await f.state()).pending.startedCommand);
      delete f.local.projectPaths[f.pipeline.t3.projectKey];
    }
    return f.workspace(pipeline, options);
  };
  const run = await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...threads, workspace });
  assert.match(run.results[0].error, /无法核对 Bot/);
  assert.equal(threads.calls.length, 0);
  const state = (await f.state());
  assert.ok(state.pending.issue);
  assert.equal(state.pending.startedCommand, undefined);
});

test('a credential registered by custom poll is redacted in triage, the issue plan, pending state and the T3 prompt', async (t) => {
  const f = await fixture(t);
  const dir = join(f.yotile, 'pipeline-adapters');
  await mkdir(dir, { recursive: true });
  const deferredKey = 'fixture-deferred-private-' + process.pid;
  await writeFile(join(f.bot, 'MEMORY.md'), 'A memory includes ' + deferredKey);
  await writeFile(join(dir, 'deferred.mjs'),
    'export function createAdapter(opts, ctx) { let key; return { identity: "fixture", ' +
    'get source() { return key; }, async poll() { key = await ctx.credential({env: "DEFERRED_KEY"}); ' +
    'return {messages:[{...opts.message,text:key,sender:key,images:[]}]}; }, ' +
    'async planIssue({batch}) { if (JSON.stringify(batch).includes(key)) throw Error("raw feedback"); ' +
    'return {action:"create", details:key}; }, ' +
    'async applyIssue(plan) { if (JSON.stringify(plan).includes(key)) throw Error("raw plan"); ' +
    'return {id:"example-issue"}; } }; }');
  Object.assign(f.pipeline, { adapter: 'custom', module: 'deferred.mjs', options: { message: message('source-1', 10) } });
  const exec = t.mock.fn(async (_, args, { env, input }) => {
    assert.equal(env.DEFERRED_KEY, undefined);
    assert.ok(input.includes('[已脱敏]'));
    assert.ok(!input.includes(deferredKey));
    assert.ok(!JSON.stringify((await f.state()).pending).includes(deferredKey));
    return JSON.stringify({ threadId: 'example-thread', projectId: args.at(-2) });
  });
  const fetchImpl = t.mock.fn(async (url, init) => {
    assert.equal(url, gateway);
    assert.ok(!init.body.includes(deferredKey));
    return reply({ choices: [{ message: { content: JSON.stringify({ ...triage, summary: deferredKey }) } }] });
  });
  const env = { ...f.dependencies.env, DEFERRED_KEY: deferredKey };
  const run = await runPipelines(f.config, {}, { ...f.dependencies, env, exec, fetchImpl });
  assert.equal(run.results[0].error, undefined);
  assert.equal(exec.mock.callCount(), 1);
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.ok(!JSON.stringify(await f.state()).includes(deferredKey));
  assert.ok(!JSON.stringify(run).includes(deferredKey));
});

test('description projects only public schema, values and targets without initializing adapters', async (t) => {
  const f = await fixture(t);
  const folder = join(f.yotile, 'pipeline-adapters');
  const custom = { ...f.pipeline, adapter: 'generic-fixture', module: 'fixture.mjs', options: {
    route: 'manual', credential: { value: modelKey }, 'session-cookie': apiKey,
  } };
  await writeFile(join(folder, custom.module), [
    'export function createAdapter() { throw Error("metadata must work without initialization"); }',
    'export function describeConfig(options) {',
    '  if (Object.keys(options).join() !== "route") throw Error("unexpected settings");',
    '  return { adapterLabel: "Fixture adapter", targets: [{role:"source", label:"Source", value:"Example"},',
    '    {role:"invalid", label:"Invalid", value:"private"}],',
    '    optionSchema: [{key:"route", label:"Route", type:"select", options:[{value:"manual",label:"Manual"}]},',
    '      {key:"session-cookie", label:"Cookie", type:"string"}, {key:"api_key",label:"Key",type:"string"}],',
    '    optionValues: {...options, extra:"private", api_key:"private"} };',
    '}',
  ].join('\n'));
  const description = await describeAdapter(custom, f.home, configRedactor(custom, f.config.gateway, f.dependencies.env));
  assert.equal(description.adapterLabel, 'Fixture adapter');
  assert.deepEqual(description.targets, [{ role: 'source', label: 'Source', value: 'Example' }]);
  assert.deepEqual(description.optionValues, { route: 'manual' });
  assert.deepEqual(description.optionSchema.map(({ key }) => key), ['route']);
});

test('global scheduling has the same range as config, rearms the timer and fences stale settings', async (t) => {
  const f = await fixture(t);
  const n = network({ messages: [] });
  const setTimer = t.mock.fn(() => ({ unref() {} }));
  const clearTimer = t.mock.fn();
  const service = await createPipelineService({ ...f.dependencies, ...n, path: f.file,
    getDeviceId: () => 'primary-test', setTimer, clearTimer });
  t.after(() => service.close());
  const initial = service.globalStatus();
  assert.equal(initial.intervalSeconds, 30);
  for (const intervalSeconds of [29, 86401, 30.5, '30', null]) {
    assert.throws(() => service.updateGlobalSettings({ intervalSeconds }), { status: 400 });
    await assert.rejects(loadConfig(f.file, f.home, { override: { ...f.raw, intervalSeconds } }), /调度/);
  }
  for (const intervalSeconds of [30, 86400, 60]) {
    const saved = service.updateGlobalSettings({ intervalSeconds, revision: service.globalStatus().revision });
    assert.equal(saved.intervalSeconds, intervalSeconds);
    assert.equal(setTimer.mock.calls.at(-1).arguments[1], intervalSeconds * 1000);
    assert.equal((await loadConfig(f.file, f.home)).intervalSeconds, intervalSeconds);
  }
  assert.equal(clearTimer.mock.callCount(), 3);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.throws(() => service.updateGlobalSettings({ intervalSeconds: 120, revision: initial.revision }), { status: 409 });
  service.updateGlobalSettings({ schedulerToThisHost: false });
  assert.equal(service.globalStatus().schedulerDeviceId, null);
  assert.equal((await service.status(botId, f.pipeline.id)).scheduled, false);
  service.updateGlobalSettings({ schedulerToThisHost: true });
  assert.equal((await service.status(botId, f.pipeline.id)).scheduled, true);
});

test('per-pipeline settings preserve live and dry-run history and refuse protected bindings', async (t) => {
  const f = await fixture(t);
  let failPoll = false;
  const n = network({ messages: [], respond: (url) => failPoll && url.pathname === messagesPath ? new Response(null, { status: 503 }) : undefined });
  const create = () => createPipelineService({ ...f.dependencies, ...n, path: f.file, getDeviceId: () => 'manual' });
  let service = await create();
  t.after(() => service.close());
  const id = f.pipeline.id;
  const view = async () => (await service.overview(new Set([botId])))[0];
  const initial = await view();
  assert.deepEqual(initial.t3, { model: 'demo-model', baseRef: 'origin/main' });
  assert.deepEqual(initial.targets.filter(({ role }) => role === 'scope').map(({ value }) => value),
    [f.pipeline.t3.projectKey, 'demo-model', 'origin/main']);
  assert.equal(n.calls.length, 0);
  for (const patch of [{ intervalSeconds: 60 }, { schedulerToThisHost: true }, { t3: { executable: '/bin/sh' } },
    { options: { credential: true } }, { options: { label: [] } }, { options: { tags: [['invalid']] } },
    { gateway: {} }, { module: 'fixture.mjs' }, { stateDir: '/tmp' },
    ...['origin', 'workspaceId', 'projectId'].map((key) => ({ options: { [key]: 'Protected setting' } }))]) {
    await assert.rejects(service.updateSettings(botId, id, { ...patch, revision: initial.revision }, { assertBot() {} }), { status: 400 });
  }
  await assert.rejects(service.updateSettings(botId, id, { projectName: 'Missing version' }), { status: 400 });
  await service.runOnce(botId, id, { dryRun: true });
  assert.equal((await view()).lastRunAt, null);
  assert.ok(Date.parse((await view()).lastDryRunAt));
  await assert.rejects(stat(f.stateFile), { code: 'ENOENT' });
  await service.runOnce(botId, id, { dryRun: false });
  const first = await f.state();
  assert.equal(first.lastRun.ok, true);
  assert.equal(first.lastRun.error, null);
  assert.ok(Date.parse(first.lastRun.finishedAt) >= Date.parse(first.lastRun.startedAt));
  await service.updateSettings(botId, id, { revision: initial.revision, projectName: 'Edited project',
    t3: { model: 'next-model', baseRef: 'origin/next' }, options: {
      label: 'Renamed inbox', tags: ['one', 'two'],
    } });
  const updated = await view();
  assert.equal(updated.projectName, 'Edited project');
  assert.equal(updated.optionValues.label, 'Renamed inbox');
  assert.deepEqual(updated.optionValues.tags, ['one', 'two']);
  assert.equal(updated.stateOwnerMismatch, false);
  assert.equal(updated.lastRunAt, first.lastRun.startedAt);
  await assert.rejects(service.updateSettings(botId, id, { revision: initial.revision, enabled: false }), { status: 409 });
  const raw = JSON.parse(await readFile(f.file, 'utf8'));
  assert.deepEqual(raw.pipelines[0].options.credential, f.pipeline.options.credential);
  service.close();
  service = await create();
  assert.equal((await view()).lastRunOk, true);
  assert.equal((await view()).lastRunAt, first.lastRun.startedAt);
  failPoll = true;
  await service.runOnce(botId, id, { dryRun: false });
  const failed = (await f.state()).lastRun;
  assert.equal(failed.ok, false);
  assert.match(failed.error, /流水线执行失败/);
  await service.runOnce(botId, id, { dryRun: true });
  assert.deepEqual((await f.state()).lastRun, failed);
  assert.equal((await view()).lastRunAt, failed.startedAt);
  assert.ok(Date.parse((await view()).lastDryRunAt));
});

test('custom adapter destinations stay local and credentialed fetches use the original host after HTTP settings edits', async (t) => {
  const f = await fixture(t);
  const folder = join(f.yotile, 'pipeline-adapters');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'restricted.mjs'), [
    'export function describeConfig(options) {',
    '  const fields = ["label", "list", "source", "origin", "otherHost", "hookEndpoint", "opaque"];',
    '  return { optionSchema: fields.map(key => ({key,label:key,type:key === "list" ? "stringList" : "string",',
    '    affectsIdentity:key === "source"})), optionValues: options };',
    '}',
    'export function createAdapter(options, ctx) { return {identity:"stable", async poll() {',
    '  const key = await ctx.credential(options.credential);',
    '  await ctx.fetch(new Request("https://" + options.label, {headers:{Authorization:"Bearer " + key}}));',
    '  return {messages:[]};',
    '} }; }',
  ].join(String.fromCharCode(10)));
  const initialOptions = { label: 'existing.example.invalid', origin: 'https://existing.example.invalid',
    opaque: 'https://existing.example.invalid/fixture', source: 'Example', list: [],
    credential: { env: 'TRACKER_KEY' } };
  const raw = f.raw;
  Object.assign(raw.pipelines[0], { adapter: 'custom-fixture', module: 'restricted.mjs', options: initialOptions });
  await writeFile(f.file, JSON.stringify(raw));
  const fetchImpl = t.mock.fn(async () => Response.json({}));
  const service = await createPipelineService({ ...f.dependencies, fetchImpl, path: f.file, getDeviceId: () => 'peer-test' });
  t.after(() => service.close());
  const id = f.pipeline.id;
  const view = async () => (await service.overview(new Set([botId])))[0];
  const metadata = await view();
  assert.deepEqual(metadata.optionSchema.map(({ key }) => key), ['label', 'list']);
  for (const options of [{ source: 'New source' }, { origin: 'https://other.example.invalid' },
    { otherHost: 'other.example.invalid' }, { hookEndpoint: '/new' }, { opaque: 'replacement' },
    { label: 'https://other.example.invalid' }, { label: '//other.example.invalid' },
    { list: ['example', 'HTTP://other.example.invalid'] }]) {
    await assert.rejects(service.updateSettings(botId, id, { options, revision: metadata.revision, confirmIdentityChange: true }),
      { status: 400, message: /外部目的地/ });
  }
  await service.updateSettings(botId, id, { options: { list: ['fixture'] }, revision: metadata.revision });
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')).pipelines[0].httpCredentialOrigins, ['https://existing.example.invalid']);
  assert.equal((await service.runOnce(botId, id, { dryRun: true })).results[0].error, undefined);
  assert.equal(fetchImpl.mock.callCount(), 1);
  await service.updateSettings(botId, id, { options: { label: 'other.example.invalid' }, revision: (await view()).revision });
  assert.match((await service.runOnce(botId, id, { dryRun: true })).results[0].error, /超出本机授权的目标/);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

async function investigationFixture(t, f, { prepareLater = false } = {}) {
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(f.workspaceRoot, 'init', '-q', '-b', 'main');
  await writeFile(join(f.workspaceRoot, 'app.txt'), 'Original application\n');
  git(f.workspaceRoot, 'add', 'app.txt');
  git(f.workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Base');
  const base = git(f.workspaceRoot, 'rev-parse', 'HEAD');
  git(f.workspaceRoot, 'update-ref', 'refs/remotes/origin/main', base);
  const worktree = join(f.home, 'investigation');
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT, archived_at TEXT);' +
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT, ordinal INTEGER);' +
    'CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT);' +
    'CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, payload_json TEXT, ordinal INTEGER);',
  );
  const observer = new T3ReceiptObserver(f.dbPath);
  const handoffThread = 'owner-thread';
  const insertThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?, NULL)');
  const insertRun = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, 1)');
  const insertMessage = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?)');
  insertThread.run(handoffThread, f.projectId, '{}');
  insertRun.run('previous-run', handoffThread, 'completed', JSON.stringify({ userMessageId: 'previous-message' }));
  insertMessage.run(handoffThread, 'previous-message');
  const delivered = t.mock.fn();
  let branch;
  const prepare = async (threadId, runId) => {
    git(f.workspaceRoot, 'worktree', 'add', '-qb', branch, worktree, base);
    await writeFile(join(worktree, 'reproduce.mjs'), "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('rehearsal.sqlite').close();");
    execFileSync(process.execPath, ['reproduce.mjs'], { cwd: worktree, stdio: 'ignore' });
    db.prepare('UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?')
      .run(JSON.stringify({ worktreePath: worktree }), threadId);
    db.prepare('UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?').run('running', runId);
  };
  let lostHandoffResponse = true;
  const rpc = { call: t.mock.fn(async (method, payload, authorize) => {
    return authorize(async () => {
      if (method === 'orchestration.dispatchCommand') {
        if (payload.type === 'prepared-run.retry') {
          db.prepare('UPDATE orchestration_v2_projection_turn_items SET status = ? WHERE run_id = ?').run('cancelled', payload.runId);
          await prepare(payload.threadId, payload.runId);
        } else {
          assert.equal(payload.type, 'message.dispatch');
          assert.equal(payload.threadId, handoffThread);
          assert.equal(payload.commandId, payload.messageId);
          assert.deepEqual(payload.dispatchMode, { type: 'queue_after_active' });
          insertMessage.run(handoffThread, payload.messageId);
          delivered(payload.text);
          if (lostHandoffResponse) {
            lostHandoffResponse = false;
            throw Error('Handoff response lost after T3 stored the message');
          }
        }
        return { sequence: 1 };
      }
      assert.equal(method, 'orchestration.launchThread');
      const { threadId, projectId, runtimeMode, workspaceStrategy, initialMessage: { messageId, text } } = payload;
      assert.notEqual(threadId, handoffThread);
      const runId = 'investigation-run';
      assert.equal(runtimeMode, 'auto');
      assert.equal(workspaceStrategy.type, 'worktree');
      assert.equal(workspaceStrategy.baseRef, base);
      assert.ok(workspaceStrategy.branch.startsWith('feedback/demo-feedback/fb_'));
      assert.match(text, /一次性本地复现脚本.*本地演练数据库/);
      assert.match(text, /严禁写生产库/);
      branch = workspaceStrategy.branch;
      insertThread.run(threadId, projectId, '{}');
      insertRun.run(runId, threadId, 'preparing', JSON.stringify({ userMessageId: messageId }));
      if (!prepareLater) await prepare(threadId, runId);
      return { threadId, projection: { runs: [{ id: runId, userMessageId: messageId }] } };
    });
  }) };
  const notify = createPipelineHandoff({ observer, rpc, resolve: () => ({ threadId: handoffThread, projectId: f.projectId,
    title: 'Owner', modelSelection: { instanceId: 'fixture', model: 'fixture' }, runtimeMode: 'approval-required', interactionMode: 'default' }) });
  const finish = (row) => {
    db.prepare('UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?').run('completed', row.runId);
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, 1)').run(row.threadId, row.runId,
      'assistant_message', 'completed', JSON.stringify({ phase: 'final', text: JSON.stringify({ conclusion: 'needs_more_info',
        facts: ['Local rehearsal passed'], impact: '', fixPlan: '', acceptanceCriteria: '', gaps: ['Need reporter timestamp'] }) }));
  };
  const failPreparation = ({ threadId, runId, messageId }) => {
    db.prepare('UPDATE orchestration_v2_projection_runs SET status = ?, payload_json = ? WHERE run_id = ?')
      .run('failed', JSON.stringify({ userMessageId: messageId, completedAt: reportAt(0) }), runId);
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, 1)')
      .run(threadId, runId, 'error', 'failed', JSON.stringify({ failure: { code: 'workspace_preparation_failed' } }));
  };
  return { rpcFor: () => rpc, observerFor: () => observer, notify, delivered, worktree, finish, failPreparation, git };
}

test('asynchronous T3 preparation holds the source watermark and retries the same run and issue', async (t) => {
  const f = await fixture(t);
  const native = await investigationFixture(t, f, { prepareLater: true });
  const n = network({ messages: [message('message-worktree', 6)] });
  const run = async () => (await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...native })).results[0];
  const state = f.state;
  assert.match((await run()).error, /worktree 尚未确认就绪/);
  const { lastSeenAt, pending } = await state();
  assert.equal(lastSeenAt, null);
  assert.ok(pending.issue.id);
  assert.equal(pending.receipt.runId, 'investigation-run');
  assert.deepEqual(Object.values((await f.state()).pendingInvestigations), []);
  native.failPreparation(pending.receipt);
  let failRetry = true;
  const rpc = native.rpcFor();
  const call = rpc.call;
  rpc.call = (method, payload, authorize) => payload.type === 'prepared-run.retry' && failRetry
    ? authorize(() => { throw Error('T3 unavailable during retry'); }) : call(method, payload, authorize);
  assert.ok((await run()).error);
  assert.equal((await state()).lastSeenAt, null);
  assert.deepEqual((await state()).pending, pending);
  failRetry = false;
  assert.equal((await run()).error, undefined);
  assert.equal((await state()).lastSeenAt, reportAt(6));
  assert.equal((await state()).pending, null);
  assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path === issuePath).length, 1);
  assert.deepEqual(call.mock.calls.map(({ arguments: [method, payload] }) => [method, payload.runId]), [
    ['orchestration.launchThread', undefined], ['orchestration.dispatchCommand', pending.receipt.runId],
  ]);
});

test('settled investigations write the original issue once across conflict and retry, then hand off to the owner', async (t) => {
  const f = await fixture(t);
  const native = await investigationFixture(t, f);
  let item, comment, lookups = 0, failPatch = true, editOnLookup;
  const tracked = join(native.worktree, 'app.txt');
  const n = network({ async respond(url, method, body) {
    if (url.pathname === issuePath && method === 'POST') return reply(item = { id: body.id, projectId: body.projectId, status: body.status });
    if (editOnLookup === 'comment' && method === 'GET' && url.pathname.includes('/comments/')) {
      await writeFile(tracked, 'Changed during comment lookup');
      return new Response(null, { status: 404 });
    }
    if (url.pathname === issuePath + '/' + item?.id + '/comments' && method === 'POST') {
      comment = { ...body, taskId: item.id };
      return new Response(null, { status: 409 });
    }
    if (url.pathname === issuePath + '/' + item?.id + '/comments/' + comment?.id && method === 'GET') {
      if (++lookups === 1) return new Response(null, { status: 500 });
      return reply(comment);
    }
    if (url.pathname === issuePath + '/' + item?.id && method === 'GET') {
      if (editOnLookup === 'stage') await writeFile(tracked, 'Changed during stage lookup');
      return Response.json(item, { headers: { ETag: '"v1"' } });
    }
    if (url.pathname === issuePath + '/' + item?.id && method === 'PATCH') {
      if (failPatch) { failPatch = false; return new Response(null, { status: 500 }); }
      Object.assign(item, body);
      return new Response(null, { status: 204 });
    }
  } });
  const run = async () => (await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...native })).results[0];
  const first = await run();
  assert.equal(first.error, undefined);
  const [row] = Object.values((await f.state()).pendingInvestigations);
  assert.equal(row.issueId, item.id);
  assert.equal((await run()).error, undefined);
  assert.equal(comment, undefined);
  assert.equal(native.delivered.mock.callCount(), 0);
  native.finish(row);
  native.git(native.worktree, 'update-index', '--assume-unchanged', 'app.txt');
  await writeFile(tracked, 'changed application');
  assert.equal(native.git(native.worktree, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.match((await run()).error, /受跟踪文件无法通过核验/);
  assert.equal(comment, undefined);
  native.git(native.worktree, 'update-index', '--no-assume-unchanged', 'app.txt');
  await writeFile(tracked, 'Original application\n');
  editOnLookup = 'comment';
  assert.match((await run()).error, /受跟踪文件无法通过核验/);
  assert.equal(comment, undefined);
  await writeFile(tracked, 'Original application\n');
  editOnLookup = undefined;
  assert.match((await run()).error, /排查回写或交棒失败/);
  editOnLookup = 'stage';
  assert.match((await run()).error, /受跟踪文件无法通过核验/);
  assert.equal(n.calls.filter(({ method }) => method === 'PATCH').length, 0);
  await writeFile(tracked, 'Original application\n');
  editOnLookup = undefined;
  assert.match((await run()).error, /排查回写或交棒失败/);
  assert.equal(native.delivered.mock.callCount(), 0);
  assert.match((await run()).error, /交棒失败/);
  assert.equal((await f.state()).pendingInvestigations[row.batchId].phase, 'transitioned');
  assert.equal(native.delivered.mock.callCount(), 1);
  assert.equal((await run()).error, undefined);
  assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path.endsWith('/comments')).length, 1);
  assert.match(comment.text, /证据缺口：Need reporter timestamp/);
  assert.equal(comment.id, row.investigationCommentClientId);
  assert.deepEqual(n.calls.filter(({ method }) => method === 'PATCH').map(({ body }) => body),
    Array.from({ length: 2 }, () => ({ stage: 'needs_info', blockedReason: 'Need reporter timestamp' })));
  assert.equal(native.delivered.mock.callCount(), 1);
  assert.match(native.delivered.mock.calls[0].arguments[0], /Need reporter timestamp/);
  assert.equal((await f.state()).pendingInvestigations[row.batchId].phase, 'notified');
});

test('revocation during report lookup fences the write, handoff, and source watermark', async (t) => {
  const f = await fixture(t);
  const native = await investigationFixture(t, f);
  const messages = [message('message_demo', 10)];
  let revoke = false;
  const n = network({ messages, classification: { ...triage, action: 'ignore' }, async respond(url, method) {
    if (!revoke && url.href === gateway) {
      return reply({ choices: [{ message: { content: JSON.stringify(triage) } }] });
    }
    if (revoke && method === 'GET' && url.pathname.includes('/comments/')) {
      await writeFile(join(f.bot, 'bot.json'), JSON.stringify({ id: botId, projects: [] }));
      return new Response(null, { status: 404 });
    }
  } });
  const run = async () => (await runPipelines(f.config, {}, { ...f.dependencies, ...n, ...native })).results[0];
  assert.equal((await run()).error, undefined);
  const [row] = Object.values((await f.state()).pendingInvestigations);
  native.finish(row);
  messages.push(message('message_new', 5));
  revoke = true;
  assert.ok((await run()).error);
  const state = await f.state();
  assert.equal(state.lastSeenAt, reportAt(10));
  assert.equal(state.pendingInvestigations[row.batchId].phase, 'pending');
  assert.equal(n.calls.filter(({ method, path }) => method === 'POST' && path.includes('/comments')).length, 0);
  assert.equal(native.delivered.mock.callCount(), 0);
});

async function multiSourceFixture(t, discover = false) {
  const f = await fixture(t);
  const connectedAt = reportAt(60);
  await writeFile(join(f.yotile, 'pipeline-adapters', f.pipeline.module), [
    'export async function createAdapter(options, { fetch, credential }) {',
    '  const key = await credential(options.credential);',
    '  async function request(path, body) {',
    '    const response = await fetch(options.origin + path, { method: body ? "POST" : "GET",',
    '      headers: { Authorization: "Bearer " + key }, body: body && JSON.stringify(body) });',
    '    if (!response.ok) throw new Error("fixture request failed");',
    '    return response.json();',
    '  }',
    '  const poll = ({ sourceId, floor }) => request("/channel/" + sourceId + "?floor=" + floor);',
    '  async function image(ref, id) {',
    '    if (ref !== "image") throw new Error("wrong attachment ref");',
    '    return { mime: "image/png", bytes: Uint8Array.from(await request("/asset/" + id)) };',
    '  }',
    '  return { identity: options.origin,',
    discover
      ? '    pollSources: () => [{ id: "channel-a", name: "Channel A", poll }, { id: "channel-b", name: "Channel B", poll }],'
      : '    sourceNames: ["Channel A", "Channel B"], resolveSource: (name) => name.toLowerCase().replace(" ", "-"), poll,',
    '    directSources: [{ id: "direct-a", name: "Direct A", connectedAt: ' + JSON.stringify(connectedAt) + ' }],',
    '    async pollDirect(id, state, now, authorize) {',
    '      const result = await authorize(() => request("/direct/" + id + "?floor=" + Date.parse(state.lastSeenAt ?? state.connectedAt)));',
    '      return { ...result, readAttachment: (ref) => image(ref, id) };',
    '    },',
    '    readAttachment: (ref, { sourceId }) => image(ref, sourceId),',
    '    planIssue({ batch }) { return { action: "create", body: { id: batch.id, sourceId: batch.sourceId } }; },',
    '    applyIssue(plan, { recovering, sourceId, attachments }) {',
    '      if (plan.body.sourceId !== sourceId) throw new Error("wrong source");',
    '      return request("/register/" + sourceId, { id: plan.body.id, recovering, attachments });',
    '    },',
    '  };',
    '}',
  ].join(String.fromCharCode(10)));
  return { ...f, connectedAt,
    attachment: (id) => join(f.stateDir, 'attachments', f.pipeline.id, id, 'shared-message', 'image-1.png') };
}

test('pipeline overview aggregates saved channel and direct cursors with redacted channel names', async (t) => {
  const f = await multiSourceFixture(t);
  const binding = await fixtureBinding(f);
  const channel = { ...emptyState(), name: 'Channel ' + apiKey, lastSeenAt: reportAt(30), initialFrom: reportAt(60),
    seenIds: { shared: reportAt(30) }, issues: { channel: { id: 'channel-issue' } } };
  await f.seed({ ...emptyState(), binding, lastSeenAt: reportAt(50), seenIds: { legacy: reportAt(50) },
    sources: { 'channel-a': channel }, directSources: {
      [directSourceKey('direct-a')]: { connectedAt: f.connectedAt, lastSeenAt: reportAt(10), seenCount: 3,
        boundaryIds: [fingerprint('direct-boundary')] },
      [directSourceKey('direct-b')]: { connectedAt: f.connectedAt, lastSeenAt: reportAt(20), seenCount: 2,
        boundaryIds: [], business: { ...emptyState(), seenIds: { shared: reportAt(20) },
          issues: { direct: { id: 'direct-issue' } }, threads: { direct: { id: 'direct-thread' } }, pending: {} } },
    } });
  const service = await createPipelineService({ ...f.dependencies, path: f.file, getDeviceId: () => 'manual' });
  t.after(() => service.close());
  const [overview] = await service.overview(new Set([botId]));
  const status = await service.status(botId, f.pipeline.id);
  const { seenCount, issueCount, threadCount, pendingCount, lastSeenAt, sourceStatuses } = overview;
  assert.deepEqual({ seenCount, issueCount, threadCount, pendingCount, lastSeenAt },
    { seenCount: 7, issueCount: 2, threadCount: 1, pendingCount: 1, lastSeenAt: reportAt(10) });
  assert.deepEqual(sourceStatuses, [{ sourceId: 'channel-a', name: configRedactor(f.pipeline, f.config.gateway, f.dependencies.env)(channel.name),
    lastSeenAt: channel.lastSeenAt, initialFrom: channel.initialFrom, seenCount: 1, issueCount: 1, threadCount: 0, pendingCount: 0 }]);
  assert.equal(JSON.stringify(overview).includes(apiKey), false);
  assert.deepEqual({ seen: status.seen, issues: status.issues, threads: status.threads, pending: status.pending,
    lastSeenAt: status.lastSeenAt, sourceStatuses: status.sourceStatuses },
  { seen: 7, issues: 2, threads: 1, pending: true, lastSeenAt, sourceStatuses });
});

test('version-1 source cursors survive reload and recover attachments and batches by source ID', async (t) => {
  const f = await multiSourceFixture(t);
  const binding = await fixtureBinding(f);
  const directKey = directSourceKey('direct-a');
  const digest = (id) => fingerprint('direct-a:' + id);
  const oldBatch = 'fb_' + fingerprint(f.pipeline.id + ':old-message').slice(0, 40);
  const oldSource = { ...emptyState(), name: 'Channel A', lastSeenAt: reportAt(30), initialFrom: null, legacyBatchKeys: true,
    seenIds: { 'old-message': reportAt(30) }, issues: { [oldBatch]: { id: 'old-issue' } } };
  await f.seed({ ...emptyState(), binding, sources: { 'channel-a': oldSource }, directSources: {
    [directKey]: { connectedAt: f.connectedAt, lastSeenAt: reportAt(10), seenCount: 1, boundaryIds: [digest('already-seen')] },
  } });
  let failRegistration = true;
  const transport = network({ classification: { ...triage, cleanedBody: 'Panel stopped opening', businessMessageIds: ['shared-message'] },
    respond(url, method, body) {
      const id = url.pathname.split('/').at(-1);
      if (url.pathname.startsWith('/channel/') || url.pathname.startsWith('/direct/')) {
        assert.equal(method, 'GET');
        if (id === 'channel-a') assert.ok(Number(url.searchParams.get('floor')) >= Date.parse(reportAt(30)));
        if (id === 'direct-a') assert.equal(Number(url.searchParams.get('floor')), Date.parse(reportAt(10)));
        return reply({ messages: [message('shared-message', 10, { images: ['image'] }),
          ...(id === 'direct-a' ? [message('already-seen', 10)] : [])] });
      }
      if (url.pathname.startsWith('/asset/')) return reply([id === 'channel-a' ? 1 : id === 'channel-b' ? 2 : 3]);
      if (url.pathname.startsWith('/register/')) {
        assert.equal(body.attachments[0].path, f.attachment(id));
        if (id === 'channel-b' && failRegistration) return new Response(null, { status: 503 });
        assert.equal(body.recovering, id === 'channel-b');
        return reply({ id: body.id });
      }
    },
  });
  const { exec } = t3(t);
  const run = () => runPipelines(f.config, {}, { ...f.dependencies, ...transport, exec });
  assert.match((await run()).results[0].error, /来源读取或处理失败/);
  const interrupted = await f.state();
  assert.equal(interrupted.sources['channel-b'].pending.batch.sourceId, 'channel-b');
  assert.equal(interrupted.sources['channel-a'].legacyBatchKeys, true);
  assert.equal(interrupted.sources['channel-a'].issues[oldBatch].id, 'old-issue');
  assert.equal(interrupted.directSources[directKey].seenCount, 2);
  assert.deepEqual(interrupted.directSources[directKey].boundaryIds, [digest('already-seen'), digest('shared-message')]);
  failRegistration = false;
  const recovered = (await run()).results[0];
  assert.equal(recovered.error, undefined);
  assert.ok(recovered.recovered.threadId);
  assert.equal((await run()).results[0].observed, 0);
  const saved = await f.state();
  assert.equal(saved.binding, binding);
  assert.equal(saved.sources['channel-b'].lastSeenAt, reportAt(10));
  assert.equal(saved.sources['channel-b'].pending, null);
  assert.deepEqual(saved.directSources, interrupted.directSources);
  const ids = ['channel-a', 'channel-b', 'direct-a'];
  for (const [index, id] of ids.entries()) {
    assert.deepEqual([...await readFile(f.attachment(id))], [index + 1]);
    const batch = 'fb_' + fingerprint(JSON.stringify([f.pipeline.id, id, 'shared-message'])).slice(0, 40);
    const history = id === 'direct-a' ? saved.directSources[directKey].business : saved.sources[id];
    assert.ok(history.issues[batch]);
    assert.ok(history.threads[batch]);
  }
  assert.equal(transport.calls.filter(({ path }) => path.startsWith('/asset/')).length, 3);
  assert.equal(exec.mock.callCount(), 3);
  const service = await createPipelineService({ ...f.dependencies, path: f.file, getDeviceId: () => 'peer-test' });
  t.after(() => service.close());
  const status = await service.status(botId, f.pipeline.id);
  assert.equal(status.seen, 5);
  assert.equal(status.lastSeenAt, reportAt(10));
  assert.deepEqual(status.sourceStatuses.map(({ sourceId }) => sourceId), ids.slice(0, 2));
});

test('discovered sources keep bindings, attachment paths, and credential origins fenced', async (t) => {
  const f = await multiSourceFixture(t, true);
  const binding = await fixtureBinding(f);
  const fetchImpl = t.mock.fn(async () => reply({ messages: [] }));
  const run = (pipeline = f.pipeline) => runPipelines({ ...f.config, pipelines: [pipeline] }, {}, { ...f.dependencies, fetchImpl });
  const row = { ...emptyState(), name: 'Channel A', lastSeenAt: reportAt(30) };
  for (const state of [
    { sources: { 'channel-a': row } },
    { binding: 'different-owner', directSources: { [directSourceKey('direct-a')]: {
      connectedAt: f.connectedAt, lastSeenAt: null, seenCount: 0, boundaryIds: [],
    } } },
    { binding, sources: { '../escape': row } },
  ]) {
    await f.seed({ ...emptyState(), ...state });
    const before = await readFile(f.stateFile);
    assert.match((await run()).results[0].error, /历史状态归属|流水线状态无效/);
    assert.deepEqual(await readFile(f.stateFile), before);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
  await f.seed({ ...emptyState(), binding });
  const fenced = { ...f.pipeline, httpCredentialOrigins: ['https://approved.example.invalid'] };
  assert.match((await run(fenced)).results[0].error, /超出本机授权的目标/);
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal((await f.state()).directSources[directSourceKey('direct-a')].lastSeenAt, null);
  assert.equal((await run()).results[0].error, undefined);
  assert.equal(fetchImpl.mock.callCount(), 3);
  assert.deepEqual(Object.keys((await f.state()).sources), ['channel-a', 'channel-b']);
});

test('revocation between direct-source reads stops the next request and preserves the cursor', async (t) => {
  const f = await multiSourceFixture(t);
  const key = directSourceKey('direct-a');
  const cursor = { connectedAt: f.connectedAt, lastSeenAt: reportAt(30), seenCount: 1, boundaryIds: [fingerprint('direct-a:old')] };
  await f.seed({ ...emptyState(), binding: await fixtureBinding(f), directSources: { [key]: cursor } });
  const module = join(f.yotile, 'pipeline-adapters', f.pipeline.module);
  const code = await readFile(module, 'utf8');
  await writeFile(module, code.replace('return { ...result, readAttachment:', 'await request("/next-page"); return { ...result, readAttachment:'));
  let allowed = true;
  const fetchImpl = t.mock.fn(async () => {
    allowed = false;
    return reply({ messages: [] });
  });
  const { results } = await runPipelines(f.config, {}, { ...f.dependencies, fetchImpl, assertAccess() {
    if (!allowed) throw Object.assign(new Error('Access revoked'), { code: 'AUTH_REVOKED_OR_DRIFTED' });
  } });
  assert.equal(results[0].error, 'AUTH_REVOKED_OR_DRIFTED');
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.deepEqual((await f.state()).directSources[key], cursor);
});

test('a failed direct cursor save cannot be replayed by later source writes', async (t) => {
  const f = await multiSourceFixture(t);
  const key = directSourceKey('direct-a');
  const cursor = { connectedAt: f.connectedAt, lastSeenAt: reportAt(30), seenCount: 1, boundaryIds: [fingerprint('direct-a:old')] };
  let saved = { version: 1, pipelines: { [f.pipeline.id]: {
    ...emptyState(), binding: await fixtureBinding(f), directSources: { [key]: cursor },
  } } };
  const stateStore = {
    read: () => structuredClone(saved),
    save(_dir, state) {
      if (state.pipelines[f.pipeline.id].directSources[key].lastSeenAt === reportAt(10)) throw new Error('Fixture disk write failed');
      saved = structuredClone(state);
    },
  };
  const fetchImpl = async (input) => reply({ messages: new URL(input).pathname.startsWith('/direct/')
    ? [message('ignored-message', 10, { ignored: true, text: '' })] : [] });
  const { results } = await runPipelines(f.config, {}, { ...f.dependencies, stateStore, fetchImpl });
  assert.match(results[0].error, /无法保存直连来源水位/);
  assert.deepEqual(saved.pipelines[f.pipeline.id].directSources[key], cursor);
  assert.deepEqual(Object.keys(saved.pipelines[f.pipeline.id].sources), ['channel-a', 'channel-b']);
});
