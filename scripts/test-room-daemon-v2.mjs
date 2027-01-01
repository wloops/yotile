import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ControlledExecutionKernel } from '../daemon/kernel/execution-kernel.mjs';
import { T3ReceiptObserver } from '../daemon/kernel/t3-receipt-observer.mjs';
import { createRoomOrchestrator } from '../daemon/room-orchestrator.mjs';
import { Repository } from '../daemon/storage/repository.mjs';
import { SQLiteAdapter } from '../daemon/storage/sqlite-adapter.mjs';
import { createStorageRuntime } from '../daemon/storage/runtime.mjs';

function sqlite(t, filename, registerClose = (close) => t.after(close)) {
  const db = new DatabaseSync(filename);
  registerClose(() => db.close());
  db.exec('CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);' +
    'CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, deleted_at TEXT);' +
    'CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT, run_id TEXT, status TEXT, ordinal INT, payload_json TEXT);' +
    'CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, run_id TEXT, type TEXT, status TEXT, ordinal INT, payload_json TEXT);' +
    'CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id TEXT, kind TEXT, status TEXT, created_at TEXT);');
  return {
    run(thread, project, messageId, runId, status = 'completed') {
      db.prepare('INSERT INTO orchestration_v2_projection_threads(thread_id,project_id) VALUES(?,?)').run(thread, project);
      db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES(?,?,?,1,?)').run(thread, runId, status, JSON.stringify({ userMessageId: messageId }));
    },
    status(runId, status) { db.prepare("UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?").run(status, runId); },
    reply(thread, runId, text, phase, ordinal) {
      db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES(?,?,'assistant_message','completed',?,?)")
        .run(thread, runId, ordinal, JSON.stringify({ phase, text }));
    },
  };
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yotile-room-v2-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('Daemon routes explicit mentions through SQLite, enforces audience and cap, and continues without subscribers', async (t) => {
  const file = path.join(temp(t), 't3.sqlite');
  const fixture = sqlite(t, file), observer = new T3ReceiptObserver(file);
  const repo = new Repository(new SQLiteAdapter(':memory:'));
  t.after(() => repo.close());
  const kernel = new ControlledExecutionKernel({ repo, observer });
  const roomId = randomUUID(), alice = randomUUID(), bob = randomUUID();
  const room = { id: roomId, memberBotIds: [alice, bob], mode: 'smart', audienceEpoch: 'epoch-1', maxAutoHandoffs: 1, lastSeq: 0 };
  const messages = [], dispatches = [], stops = [], rounds = new Map(), cursors = new Map();
  let scope = 'full', reply = '@Bob please follow', hold = false;
  const orchestrator = createRoomOrchestrator({ kernel, observer,
    rooms: {
      getRoom: () => room,
      appendMessage(_, body, authorize) {
        authorize?.();
        const message = { ...body, id: randomUUID(), seq: ++room.lastSeq };
        messages.push(message);
        return { room, message };
      },
      updateLane(_, botId, { lastSeenSeq }) { cursors.set(botId, lastSeenSeq); },
    },
    botFor: (id) => ({ id, name: id === alice ? 'Alice' : 'Bob' }),
    load: (id) => rounds.get(id), save: (id, value) => rounds.set(id, value), allRounds: () => rounds,
    read: async (fn) => fn(), commit: async (fn, write) => { const result = await fn(); write?.(result); return result; }, proof: () => scope,
    prepare(_, botId) {
      const receiver = { threadId: 'lane-' + room.lastSeq, projectId: 'p', environmentId: 'hub' };
      return { metadata: { receiver, scope, historyScope: scope, messageId: randomUUID(), latestSeq: room.lastSeq } };
    },
    transport: {
      stop: async (receipt) => { stops.push(receipt); },
      async dispatch({ active }, authorize) {
        const receipt = { threadId: active.receiver.threadId, projectId: 'p', runId: 'opaque%3A' + dispatches.length };
        await authorize(() => dispatches.push(active.botId));
        fixture.run(receipt.threadId, 'p', active.messageId, receipt.runId, hold ? 'waiting' : 'completed');
        fixture.reply(receipt.threadId, receipt.runId, reply, 'final', 1);
        fixture.reply(receipt.threadId, receipt.runId, '@Alice progress only', 'commentary', 2);
        return receipt;
      },
    },
  });
  orchestrator.send(roomId, alice, { text: 'mail@example.invalid @Alice', expectedAudienceEpoch: 'epoch-1' });
  await orchestrator.tick();
  await orchestrator.tick();
  assert.deepEqual(dispatches, [alice]);
  assert.equal(cursors.get(alice), 1);
  reply = '@Alice now';
  await orchestrator.tick();
  await orchestrator.tick();
  assert.deepEqual(dispatches, [alice, bob]);
  assert.deepEqual(orchestrator.snapshot(roomId).pendingHandoffBotIds, [alice]);
  assert.deepEqual(messages.map(({ text }) => text), ['mail@example.invalid @Alice', '@Bob please follow', '@Alice now']);
  orchestrator.send(roomId, alice, { resume: true });
  hold = true;
  await orchestrator.tick();
  await orchestrator.tick();
  assert.equal(orchestrator.snapshot(roomId).activeRuns[alice].status, 'approval');
  scope = 'read';
  await orchestrator.tick();
  assert.equal(kernel.freezes(() => true)[0].code, 'AUTH_REVOKED_OR_DRIFTED');
  assert.equal(messages.length, 3);
  const freeze = kernel.freezes(() => true)[0];
  const resolve = () => kernel.resolve(freeze.id, { action: 'retry_once', confirmed: true }, () => true, 'test:operator');
  assert.equal(freeze.terminationPending, true);
  assert.ok(orchestrator.snapshot(roomId).activeRuns[alice]);
  assert.throws(resolve, { code: 'T3_TERMINATION_UNCONFIRMED' });
  kernel.pollFrozenRuns(orchestrator.interrupt);
  await waitFor(() => stops.length === 1);
  assert.equal(stops[0].runId, 'opaque%3A2');
  assert.throws(resolve, { code: 'T3_TERMINATION_UNCONFIRMED' });
  fixture.status(stops[0].runId, 'interrupted');
  kernel.pollFrozenRuns(orchestrator.interrupt);
  await orchestrator.tick();
  assert.equal(Object.keys(orchestrator.snapshot(roomId).activeRuns).length, 0);
  assert.deepEqual(dispatches, [alice, bob, alice]);
  resolve();
});

test('Room restart requeues undispatched members and quarantines an ambiguous dispatch', async (t) => {
  const roomId = randomUUID(), botId = randomUUID();
  const room = { memberBotIds: [botId], maxAutoHandoffs: 0 };
  const job = { kind: 'room', ownerId: roomId, id: botId };
  for (const phase of ['missing', 'claimed', 'auth_checked', 'dispatched']) {
    await t.test(phase, async (t) => {
      const repo = new Repository(new SQLiteAdapter(':memory:'));
      t.after(() => repo.close());
      let clock = 100;
      const options = { repo, receiptTimeoutMs: 20, observer: { delivery: () => null }, now: () => clock };
      const oldKernel = new ControlledExecutionKernel(options);
      const runId = randomUUID();
      const receiver = { threadId: 'lane', environmentId: 'hub', projectId: 'p' };
      const active = { runId, botId, receiver, messageId: 'original', scope: 'initial', historyScope: 'initial' };
      let round = { id: 'round', active, actor: botId, epoch: null, topic: null, queue: [], version: 1 };
      if (phase !== 'missing') oldKernel.claim(job, { runId });
      if (['auth_checked', 'dispatched'].includes(phase)) oldKernel.authorize(runId, () => 'initial');
      if (phase === 'dispatched') oldKernel.dispatch(runId, { ...receiver, messageId: 'original' });
      const kernel = new ControlledExecutionKernel(options);
      const dispatches = [];
      const orchestrator = createRoomOrchestrator({ kernel, rooms: { getRoom: () => room },
        load: () => round, save: (_, value) => { round = value; }, allRounds: () => [[roomId, round]],
        read: async (fn) => fn(), commit: async (fn, write) => { const result = await fn(); write?.(result); return result; },
        proof: () => phase === 'dispatched' ? 'initial' : 'after-restart', prepare() { return { metadata: { receiver, messageId: 'after-restart' } }; },
        transport: { async dispatch({ active }, authorize) { await authorize(() => dispatches.push(active)); } },
      });
      clock += 25;
      await orchestrator.tick();
      await orchestrator.tick();
      if (phase === 'dispatched') {
        assert.equal(kernel.state(runId).freeze.code, 'RECEIPT_UNCONFIRMED');
        assert.equal(round.active.runId, runId);
        assert.deepEqual(dispatches, []);
      } else {
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].botId, botId);
        assert.notEqual(dispatches[0].runId, runId);
        assert.equal(kernel.state(dispatches[0].runId).state, 'dispatched');
      }
    });
  }
});

test('Room claims and persisted queue updates roll back together', async (t) => {
  const home = temp(t);
  const storage = createStorageRuntime({ publicRoot: path.join(home, 'bots'), localStateFile: path.join(home, 'local.json'),
    env: { YOTILE_BOTS_DB_PATH: path.join(home, 'ledger.db') } });
  t.after(() => storage.syncEngine.close());
  const kernel = new ControlledExecutionKernel({ repo: storage.repo });
  const job = { kind: 'room', ownerId: randomUUID(), id: randomUUID() };
  const runId = randomUUID();
  const mutate = (writeAutomation) => storage.transact(() => {}, { writes: true, automation: true, actor: 'test:room',
    runtime: () => [{ table: 'host_bindings', key: 'test:host', hostId: 'test', data: { active: runId, queue: [] } }], writeAutomation });
  await assert.rejects(mutate(() => {
    kernel.claim(job, { runId });
    throw new Error('injected commit failure');
  }), /injected commit failure/);
  assert.equal(kernel.state(runId), undefined);
  assert.equal(storage.repo.readRuntime('host_bindings', 'test:host'), undefined);
  await mutate(() => kernel.claim(job, { runId }));
  assert.equal(kernel.state(runId).state, 'claimed');
  assert.deepEqual(storage.repo.readRuntime('host_bindings', 'test:host'), { active: runId, queue: [] });
});

async function waitFor(check) {
  for (let attempt = 0; attempt < 140; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('condition did not settle');
}

async function api(url, method, route, token, body) {
  const response = await fetch(url + route, { method, headers: { Authorization: 'Bearer ' + token,
    ...(body && { 'Content-Type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(6500) });
  return { status: response.status, data: await response.json() };
}

async function start(children, home, mode, extra, botId, token, dbPath) {
  fs.mkdirSync(home, { recursive: true });
  const filename = path.join(home, 'yotile.db');
  const entry = new URL('../daemon/yotile-bot-daemon.mjs', import.meta.url);
  const child = spawn(process.execPath, [entry.pathname], { env: { HOME: home, PATH: process.env.PATH, YOTILE_BOTS_STORAGE: 'sqlite',
    YOTILE_BOTS_MODE: mode, YOTILE_BOTS_PORT: '0', YOTILE_BOTS_DB_PATH: filename, YOTILE_BOTS_DIR: path.join(home, 'bots'),
    YOTILE_BOTS_PROJECT_WRITES: '1', YOTILE_BOTS_DISABLE_SLEEP_TIMER: '1', YOTILE_ROUTINES_DISABLE_TIMER: '1',
    YOTILE_BOTS_T3_DB_PATH: dbPath, YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [botId]: token }), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', stderr = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = once(child, 'exit');
  children.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    try { await done; } finally { clearTimeout(timeout); }
  });
  await waitFor(() => { if (child.exitCode !== null) throw new Error(stderr); return out.includes('Yotile Bots http://'); });
  return { url: /http:\/\/127\.0\.0\.1:\d+/.exec(out)[0], filename, local: path.join(home, 'local.json') };
}

test('Hub local and Agent offline delivery ACK use their own SQLite, and Agent relays Room SSE', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yotile-room-v2-'));
  const hubT3 = path.join(home, 'hub/t3.sqlite'), agentT3 = path.join(home, 'agent/t3.sqlite');
  fs.mkdirSync(path.dirname(hubT3));
  fs.mkdirSync(path.dirname(agentT3));
  const children = [];
  const databases = [];
  const controller = new AbortController();
  let proxy;
  t.after(async () => {
    controller.abort();
    proxy?.closeAllConnections();
    proxy?.close();
    for (const stop of children.reverse()) await stop();
    for (const close of databases) close();
    fs.rmSync(home, { force: true, recursive: true });
  });
  const registerClose = (close) => databases.push(close);
  const hubRuns = sqlite(t, hubT3, registerClose), agentRuns = sqlite(t, agentT3, registerClose);
  const botId = randomUUID(), botToken = randomBytes(32).toString('hex'), deviceId = randomUUID(), hubToken = randomBytes(32).toString('base64url');
  const hubHome = path.join(home, 'hub');
  fs.writeFileSync(path.join(hubHome, 'environment-id'), 'hub');
  fs.writeFileSync(path.join(hubHome, 'local.json'), JSON.stringify({ version: 1, bots: { [botId]: { environmentId: 'hub', projectId: 'hub-project', threadId: 'hub-thread' } }, projectPaths: {} }), { mode: 0o600 });
  const seeded = new Repository(new SQLiteAdapter(path.join(hubHome, 'yotile.db')));
  seeded.changeDocuments({ actor: 'test:setup', initialize: true, changes: [
    { key: botId + '/bot.json', kind: 'text', content: JSON.stringify({ id: botId, name: 'Fixture', projects: [] }) },
    ...['INSTRUCTIONS.md', 'MEMORY.md'].map((file) => ({ key: botId + '/' + file, kind: 'text', content: file === 'MEMORY.md' ? '# Fixture\n\n## Pinned\n\n## Learned\n' : '# Fixture\n' })),
  ] });
  seeded.issueDevice({ id: deviceId, token: hubToken, label: 'agent', actor: 'test:setup' });
  seeded.close();
  const hub = await start(children, hubHome, 'hub', {}, botId, botToken, hubT3);
  let online = true, ackPosts = 0;
  proxy = http.createServer((req, res) => {
    if (!online) { res.writeHead(503); return res.end(); }
    if (req.url === '/hub/v1/ack') ackPosts++;
    const upstream = http.request(hub.url + req.url, { method: req.method, headers: req.headers }, (incoming) => {
      res.writeHead(incoming.statusCode, incoming.headers); incoming.pipe(res);
    });
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const agentHome = path.join(home, 'agent');
  fs.writeFileSync(path.join(agentHome, 'environment-id'), 'agent');
  const projects = new DatabaseSync(agentT3);
  projects.prepare('INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)').run('agent-project', path.join(agentHome, 'bots', botId));
  projects.close();
  fs.writeFileSync(path.join(agentHome, 'local.json'), JSON.stringify({ version: 1, bots: { [botId]: { environmentId: 'agent', projectId: 'agent-project', threadId: 'agent-thread' } }, projectPaths: {} }), { mode: 0o600 });
  const agent = await start(children, agentHome, 'agent', { YOTILE_BOTS_HUB_URL: 'http://127.0.0.1:' + proxy.address().port,
    YOTILE_BOTS_HUB_TOKEN: hubToken }, botId, botToken, agentT3);
  const botPath = '/bots/' + botId;
  const profile = await api(agent.url, 'GET', botPath, botToken);
  const bound = await api(agent.url, 'PATCH', botPath, botToken, { revision: profile.data.revision,
    environmentId: 'agent', projectId: 'agent-project', threadId: 'agent-thread' });
  assert.equal(bound.status, 200, bound.data.error);
  const turnPath = botPath + '/turn';
  const turn = (host, label) => api(host.url, 'POST', turnPath, botToken, { environmentId: label, threadId: label + '-thread',
    projectId: label + '-project', contextVersion: 1, contextEpoch: 'first', messageId: label + '-message', query: 'fixture' });
  const local = await turn(hub, 'hub'), remote = await turn(agent, 'agent');
  assert.equal(local.status, 200, local.data.error);
  assert.equal(remote.status, 200, remote.data.error);
  assert.ok(remote.data.context.daemonReceipt);
  online = false;
  hubRuns.run('hub-thread', 'hub-project', 'hub-message', 'opaque%2Flocal');
  agentRuns.run('agent-thread', 'agent-project', 'agent-message', 'opaque%2Fremote');
  const readLocal = (host) => JSON.parse(fs.readFileSync(host.local));
  const acknowledged = (state, id) => Object.values(state?.threads ?? {}).some((row) => row.acknowledged?.deliveryId === id);
  await waitFor(() => acknowledged(readLocal(hub).contextV1, local.data.context.deliveryId));
  await waitFor(() => readLocal(agent).t3DeliveryQueue?.[remote.data.context.deliveryId]?.runId);
  assert.equal(ackPosts, 0);
  online = true;
  await waitFor(() => acknowledged(readLocal(hub).hubHosts?.[deviceId]?.contextV1, remote.data.context.deliveryId));
  assert.ok(ackPosts > 0);
  await waitFor(() => !readLocal(agent).t3DeliveryQueue?.[remote.data.context.deliveryId]);
  const room = await api(hub.url, 'POST', '/bots/rooms', botToken, { name: 'Fixture', memberBotIds: [botId], mode: 'mention' });
  assert.equal(room.status, 201, room.data.error);
  const route = '/bots/rooms/' + room.data.id;
  const stream = await fetch(agent.url + route + '/events', { headers: { Authorization: 'Bearer ' + botToken, Accept: 'text/event-stream' },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]) });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /event: snapshot/);
  const sent = await api(agent.url, 'POST', route + '/send', botToken, { text: 'A message without a mention', expectedAudienceEpoch: room.data.audienceEpoch ?? null });
  assert.equal(sent.status, 202, sent.data.error);
  let event = '';
  while (!event.includes('"lastSeq":1')) {
    const { done, value } = await reader.read();
    assert.equal(done, false, 'Room event stream ended before the message arrived');
    event += Buffer.from(value).toString();
  }
  controller.abort();
  const saved = await api(hub.url, 'GET', route, botToken);
  assert.equal(saved.data.messages[0].text, 'A message without a mention');
});
