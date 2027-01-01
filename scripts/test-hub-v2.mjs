import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { Repository, jsonDocument } from "../daemon/storage/repository.mjs";
import { mergeHostContext } from "../daemon/host-context-mirror.mjs";

import { directory, start, until, call, success, pair, issue, git, nativeThreads, nativeWorkspace } from "./fixtures/hub-v2.mjs";

function hostRequest(url, host, authorization) {
  return new Promise((resolve, reject) => {
    const req = http.get(url + "/hub/v1/health", { headers: { Host: host, ...authorization } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
  });
}

async function eventStream(url, authorization) {
  const controller = new AbortController();
  const response = await fetch(url + "/hub/v1/events", { headers: authorization, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const revisions = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const events = pending.split("\n\n");
      pending = events.pop();
      for (const event of events) {
        const line = event.split("\n").find((line) => line.startsWith("data: "));
        if (line) revisions.push(JSON.parse(line.slice(6)).revision);
      }
    }
  })().catch(() => {});
  return { revisions, async close() { controller.abort(); await reading; } };
}

test("host context merges reject stale full responses and never clear offline blocks through focus writes", () => {
  const key = "a".repeat(64), botId = randomUUID(), environmentId = "agent", threadId = "main";
  const focusTarget = { bot_id: botId, environment_id: environmentId };
  const row = (mode, version) => ({ bot_id: botId, host_id: "hub-device", environment_id: environmentId, thread_id: threadId,
    mode, project_id: null, version, updated_at: 1, updated_by: "fixture" });
  const snapshot = (complete, revision, scope, focuses, extra = {}) => ({ complete, revision, key, focusTarget,
    contextV1: { version: 1, threads: { [key]: { scope } }, scopes: { [key]: scope } }, threadFocuses: focuses, ...extra });
  const initial = mergeHostContext({}, snapshot(true, 1, "old", [row("auto", 0)]));
  const targeted = mergeHostContext(initial, snapshot(false, 2, "new", [row("none", 1)], { settled: true }));
  assert.equal(targeted.hubThreadFocuses[0].mode, "none");
  assert.equal(targeted.contextV1.scopes[key], "new");
  assert.equal(mergeHostContext(targeted, snapshot(true, 1, "old", [row("auto", 0)])), null);
  assert.equal(targeted.hubThreadFocuses[0].mode, "none");

  const offline = { ...targeted, hubContextDirty: [key], contextV1: { version: 1,
    threads: { [key]: { scope: "offline" } }, scopes: { [key]: "offline" } } };
  const focused = mergeHostContext(offline, snapshot(false, 3, "hub", [row("project", 2)]));
  assert.deepEqual(focused.hubContextDirty, [key]);
  assert.equal(focused.contextV1.scopes[key], "offline");
  const blocked = mergeHostContext(focused, snapshot(false, 4, null, [row("project", 2)]));
  assert.equal(blocked.contextV1.scopes[key], null);
  assert.deepEqual(blocked.hubContextDirty, []);
});

test("Hub and Agent authenticate, mirror writes and events, allow local turns offline, fail controlled writes closed and reconnect", async (t) => {
  const fixture = directory(t);
  const hub = await start(fixture, "hub", "hub", { YOTILE_BOTS_HUB_HOSTS: "hub.test" });
  const device = issue(hub.filename, "Agent fixture");
  const limited = issue(hub.filename, "Read fixture", false);
  assert.equal((await call(hub.url, "GET", "/hub/v1/health")).status, 401);
  assert.equal(await hostRequest(hub.url, "bad.invalid", device.header), 403);
  assert.equal(await hostRequest(hub.url, "hub.test", device.header), 200);
  assert.equal((await call(hub.url, "GET", "/hub/v1/health", undefined, { ...device.header, Origin: "https://untrusted.test" })).status, 403);
  assert.equal((await call(hub.url, "POST", "/hub/v1/mutate", {}, limited.header)).status, 403);
  assert.equal((await call(hub.url, "POST", "/hub/v1/mutate", { request: { method: "POST", url: "/bots", authorization: "", contentType: "", body: "" }, expectedRevision: 0 }, device.header)).status, 401);
  const localHub = await pair(hub.url);
  const owner = await localHub("POST", "/bots", { name: "Hub owner", environmentId: "hub", instructions: "Fixture", issueCredential: true }, 201);
  assert.equal(owner.creationCredential, undefined);
  const stream = await eventStream(hub.url, device.header);
  t.after(() => stream.close());
  await until(() => stream.revisions.length === 1);
  const agent = await start(fixture, "agent", "agent", { ...nativeThreads(fixture, "agent", "agent", []),
    YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token, YOTILE_BOTS_LEGACY_PRIVATE_API: "1" });
  const noIdentity = await call(agent.url, "GET", "/bots/" + owner.id);
  assert.equal(noIdentity.body.privateContentAvailable, false);
  assert.equal(noIdentity.body.instructions, "");
  assert.equal((await call(agent.url, "GET", "/bots")).body.bots[0].latestLearned, undefined);
  const localAgent = await pair(agent.url);
  await localAgent("POST", "/bots/sync", { confirmed: false }, 403);
  assert.equal((await localAgent("POST", "/bots/sync", { confirmed: true })).mode, "agent");
  assert.equal(success(await call(agent.url, "GET", "/bots/sync")).degraded, false);
  await localAgent("PUT", "/bots/sync", { remote: "obsolete" }, 405);
  await localAgent("PUT", "/bots/" + owner.id + "/file?path=ordinary.tmp", { content: "retained file" });
  assert.equal((await localAgent("GET", "/bots/" + owner.id + "/file?path=ordinary.tmp")).content, "retained file");
  await localAgent("PUT", "/bots/" + owner.id + "/file?path=.yotile-temp", { content: "blocked" }, 400);
  assert.equal((await localAgent("PUT", "/bots/" + owner.id + "/memory/state", { content: device.token }, 400)).error,
    "Credentials must remain outside synchronized storage");
  await localAgent("PUT", "/bots/" + owner.id + "/file?path=" + encodeURIComponent(device.token + ".txt"), { content: "blocked" }, 400);
  const readAgent = await start(fixture, "read-agent", "agent", { YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: limited.token });
  const signRead = await pair(readAgent.url);
  assert.deepEqual((await signRead("GET", "/bots/rooms")).rooms, []);
  assert.equal((await signRead("POST", "/bots/rooms", { memberBotIds: [owner.id] }, 503)).code, "HUB_OFFLINE_READ_ONLY");
  const bot = "/bots/" + owner.id;
  assert.equal((await localAgent("GET", bot)).name, "Hub owner");
  assert.equal((await call(agent.url, "PUT", bot + "/memory/state", { content: "Unauthenticated" })).status, 401);
  const state = await localAgent("PUT", bot + "/memory/state", { content: "离线只读检索 Walnut", revision: null });
  assert.equal(state.content, "离线只读检索 Walnut");
  await until(() => stream.revisions.length > 1);
  assert.equal((await localHub("GET", bot + "/memory/state")).revision, state.revision);
  assert.equal((await localAgent("GET", bot + "/memory/search?q=" + encodeURIComponent("只读检索"))).results[0].source, "state");
  const binding = { environmentId: "agent", projectId: "native-agent", threadId: "private-agent" };
  nativeWorkspace(agent, binding.projectId, owner.id);
  await localAgent("PATCH", bot, { ...binding, revision: (await localAgent("GET", bot)).revision });
  const workspace = path.join(agent.home, "business-project");
  fs.mkdirSync(workspace);
  const linked = await localAgent("PATCH", bot, { projects: [{ id: "native-workspace", name: "Agent workspace", path: workspace }],
    revision: (await localAgent("GET", bot)).revision });
  assert.equal(linked.projects[0].path, workspace);
  assert.equal(linked.projects[0].id, "native-workspace");
  assert.equal((await localHub("GET", bot)).projects[0].missing, true);
  assert.ok(!fs.readFileSync(path.join(hub.bots, owner.id, "bot.json"), "utf8").includes(workspace));
  const turn = await localAgent("POST", bot + "/turn", { ...binding, contextVersion: 1, contextEpoch: "test", query: "Walnut" });
  assert.ok(turn.context.deliveryId);
  await localAgent("POST", "/bots/context/ack", { botId: owner.id, deliveryId: turn.context.deliveryId });
  const overview = await localAgent("GET", bot + "/memory/overview");
  await localAgent("PUT", bot + "/memory/pinned", { fact: "Acknowledged write", revision: overview.memoryRevision,
    deliveryId: turn.context.deliveryId, confirmed: true, confirmPinned: true });
  const room = await localAgent("POST", "/bots/rooms", { memberBotIds: [owner.id], name: "Agent Room" }, 201);
  const roomPath = "/bots/rooms/" + room.id;
  const lane = { environmentId: "agent", projectId: "room-project", threadId: "yotile-room-lane-v2-" + room.id + "-" + owner.id };
  await localAgent("PUT", roomPath + "/lanes/" + owner.id, lane);
  const message = await localAgent("POST", roomPath + "/messages", { senderType: "human", text: "Agent request" }, 201);
  const prepared = await localAgent("POST", roomPath + "/prepare-turn", { ...lane, botId: owner.id, userMessageId: message.message.id,
    contextVersion: 1, contextEpoch: "room" });
  await localAgent("POST", "/bots/context/ack", { botId: owner.id, deliveryId: prepared.context.deliveryId });
  await localAgent("POST", roomPath + "/messages", { senderType: "bot", botId: owner.id, sourceThread: lane,
    replyReceipt: prepared.replyReceipt, userMessageId: message.message.id, dedupeKey: "lane-run:" + message.message.id, text: "Agent response" }, 201);
  assert.ok((await localAgent("GET", roomPath)).messages.some((item) => item.text === "Agent response"));
  const agile = await localAgent("POST", bot + "/routines", { name: "Check memory", prompt: "Review the fixture" }, 201);
  assert.equal((await localHub("GET", bot + "/routines")).routines[0].id, agile.id);
  await localAgent("DELETE", bot + "/routines/" + agile.id, undefined, 204);
  const skill = bot + "/file?path=" + encodeURIComponent(".agents/skills/memory-audit/SKILL.md");
  assert.ok((await localAgent("GET", skill)).content.includes("memory/overview"));
  const projectId = randomUUID();
  await localAgent("POST", "/bots/projects", { botId: owner.id, confirmed: true, project: { id: projectId, name: "Fixture project" } }, 201);
  const docPath = "/bots/projects/" + projectId + "/documents/project";
  const doc = await localAgent("GET", docPath + "?botId=" + owner.id);
  await localAgent("PUT", docPath, { botId: owner.id, confirmed: true, revision: doc.revision, content: "Project card" });
  assert.equal((await localHub("GET", docPath + "?botId=" + owner.id)).content, "Project card");
  const sharedSpace = await localAgent("POST", "/bots/spaces", { name: "Fixture space", content: "Space rules" }, 201);
  assert.equal((await localHub("GET", "/bots/spaces/" + sharedSpace.id)).content, "Space rules");
  const dispatch = await localAgent("GET", "/bots/playbooks/dispatch");
  await localAgent("PUT", "/bots/playbooks/dispatch", { content: dispatch.content + "\nFixture rule\n", confirmed: true, expectedRevision: dispatch.revision });
  assert.match((await localHub("GET", "/bots/playbooks/dispatch")).content, /Fixture rule/);
  const hits = success(await call(hub.url, "GET", "/hub/v1/search?q=walnut", undefined, device.header));
  assert.equal(hits.hits[0].scope_id, owner.id);
  assert.ok(success(await call(hub.url, "GET", "/hub/v1/revisions", undefined, device.header)).revisions.length);
  const snapshot = success(await call(hub.url, "GET", "/hub/v1/snapshot", undefined, device.header));
  assert.ok(snapshot.documents.some((doc) => doc.key === owner.id + "/STATE.md"));
  assert.ok(!JSON.stringify(snapshot).includes(device.token));
  assert.equal(fs.readlinkSync(path.join(agent.bots, owner.id, "CLAUDE.md")), "AGENTS.md");

  const update = await localHub("GET", bot);
  await localHub("PATCH", bot, { name: "Live SSE rename", revision: update.revision });
  await until(() => fs.readFileSync(path.join(agent.bots, owner.id, "bot.json"), "utf8").includes("Live SSE rename"));
  await stream.close();
  await hub.stop();
  const offlineTurn = await localAgent("POST", bot + "/turn", { ...binding, contextVersion: 1, contextEpoch: "offline-local", query: "Offline local chat", messageId: randomUUID() });
  assert.ok(offlineTurn.context.deliveryId);
  assert.equal(offlineTurn.context.daemonReceipt, undefined);
  assert.equal(offlineTurn.readOnly, true);
  assert.equal((await call(agent.url, "POST", bot + "/turn", { ...binding, contextVersion: 1 })).status, 401);
  assert.equal((await localAgent("POST", "/bots/context/ack", { botId: owner.id, deliveryId: offlineTurn.context.deliveryId })).acknowledged, true);
  assert.equal((await localAgent("POST", bot + "/turn", { ...binding, remote: true, contextVersion: 1 }, 503)).code, "HUB_OFFLINE_READ_ONLY");
  const reconnectAck = await localAgent("POST", bot + "/turn", { ...binding, contextVersion: 1, contextEpoch: "offline-reconnect", query: "ACK after reconnect", messageId: randomUUID() });
  const offline = await localAgent("GET", bot + "/memory/state");
  assert.equal(offline.content, "离线只读检索 Walnut");
  assert.equal(offline.degraded, true);
  assert.equal(offline.readOnly, true);
  assert.equal((await localAgent("PUT", bot + "/memory/state", { content: "Offline attempt" }, 503)).code, "HUB_OFFLINE_READ_ONLY");
  const restored = await start(fixture, "hub", "hub", { YOTILE_BOTS_PORT: new URL(hub.url).port });
  await until(async () => !(await localAgent("GET", "/bots/storage/status")).degraded);
  assert.equal((await localAgent("POST", "/bots/context/ack", { botId: owner.id, deliveryId: reconnectAck.context.deliveryId })).acknowledged, true);
  await localAgent("PUT", bot + "/memory/state", { content: "Reconnected", revision: state.revision });
  assert.equal((await localHub("GET", bot + "/memory/state")).content, "Reconnected");
  const tokenCLI = spawnSync(process.execPath, [new URL("./hub-device.mjs", import.meta.url).pathname, "list", "--db-path", restored.filename], { encoding: "utf8" });
  assert.equal(tokenCLI.status, 0);
  assert.ok(tokenCLI.stdout.includes(device.id));
  assert.ok(!tokenCLI.stdout.includes(device.token));
  const repo = new Repository(new SQLiteAdapter(restored.filename));
  repo.revokeDevice(device.id, { actor: "test:owner", version: 1 });
  repo.close();
  assert.equal((await call(restored.url, "GET", "/hub/v1/health", undefined, device.header)).status, 401);
  assert.equal((await localAgent("PUT", bot + "/memory/state", { content: "Revoked attempt" }, 503)).code, "HUB_OFFLINE_READ_ONLY");
});

test("local turn fallback reuses a verified proof on relay loss and Hub read-only races", async (t) => {
  const fixture = directory(t);
  const binding = { environmentId: "agent", projectId: "native-agent", threadId: "private-agent" };
  const hub = await start(fixture, "hub", "hub");
  const device = issue(hub.filename, "Race fixture");
  const signHub = await pair(hub.url);
  const { id } = await signHub("POST", "/bots", { name: "Race", environmentId: "agent" }, 201);
  const bot = "/bots/" + id;
  let mode = null;
  const proxy = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      let delegated;
      try { delegated = JSON.parse(raw.toString()); } catch { /* GET requests have no body. */ }
      if (mode && delegated?.request?.url?.endsWith("/turn")) {
        if (mode === "drop") return req.socket.destroy();
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Hub device is read-only", code: "HUB_DEVICE_READ_ONLY" }));
      }
      const upstream = http.request(hub.url + req.url, { method: req.method, headers: req.headers }, (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on("error", () => req.socket.destroy());
      upstream.end(raw);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); return new Promise((resolve) => proxy.close(resolve)); });
  const proxyUrl = "http://127.0.0.1:" + proxy.address().port;
  const agent = await start(fixture, "agent", "agent", { ...nativeThreads(fixture, "agent", "agent", [binding]),
    YOTILE_BOTS_HUB_URL: proxyUrl, YOTILE_BOTS_HUB_TOKEN: device.token });
  const signAgent = await pair(agent.url);
  nativeWorkspace(agent, binding.projectId, id);
  await signAgent("PATCH", bot, { ...binding, revision: (await signAgent("GET", bot)).revision });
  const turn = (change = {}, status = 200) => signAgent("POST", bot + "/turn", { ...binding, contextVersion: 1,
    contextEpoch: "race", messageId: randomUUID(), ...change }, status);
  mode = "drop";
  const dropped = await turn();
  assert.equal(dropped.context.daemonReceipt, undefined);
  mode = null;
  assert.equal((await signAgent("POST", "/bots/context/ack", { botId: id, deliveryId: dropped.context.deliveryId })).acknowledged, true);
  mode = "read-only";
  assert.ok((await turn()).context.deliveryId);
  mode = "drop";
  assert.equal((await turn({ remote: true }, 503)).code, "HUB_OFFLINE_READ_ONLY");
  mode = null;
});

test("offline mirror survives an Agent restart only for the same Hub configuration", async (t) => {
  const fixture = directory(t);
  const binding = { environmentId: "agent", projectId: "native-agent", threadId: "private-agent" };
  const hub = await start(fixture, "hub", "hub");
  const device = issue(hub.filename, "Restart fixture");
  const signHub = await pair(hub.url);
  const { id } = await signHub("POST", "/bots", { name: "Restart", environmentId: "agent" }, 201);
  const bot = "/bots/" + id;
  const agentEnv = { ...nativeThreads(fixture, "agent", "agent", [binding]),
    YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token };
  const agent = await start(fixture, "agent", "agent", agentEnv);
  const signAgent = await pair(agent.url);
  nativeWorkspace(agent, binding.projectId, id);
  await signAgent("PATCH", bot, { ...binding, revision: (await signAgent("GET", bot)).revision });
  await signAgent("POST", bot + "/turn", { ...binding, contextVersion: 1, contextEpoch: "online" });
  await agent.stop();
  await hub.stop();
  const restarted = await start(fixture, "agent", "agent", agentEnv);
  const signRestarted = await pair(restarted.url);
  assert.ok((await signRestarted("POST", bot + "/turn", { ...binding, contextVersion: 1, contextEpoch: "offline-restart" })).context.deliveryId);
  await restarted.stop();
  const other = issue(hub.filename, "Different configuration");
  const switched = await start(fixture, "agent", "agent", { ...agentEnv, YOTILE_BOTS_HUB_TOKEN: other.token });
  const signSwitched = await pair(switched.url);
  assert.equal((await signSwitched("POST", bot + "/turn", { ...binding, contextVersion: 1 }, 503)).code, "HUB_CONTEXT_UNAVAILABLE");
});

test("thread focus follows the authenticated host across Hub and Agent, even with identical T3 IDs", async (t) => {
  const fixture = directory(t);
  const thread = { environmentId: "local", threadId: "main", projectId: "native" };
  const hub = await start(fixture, "hub", "hub", nativeThreads(fixture, "hub", "hub", [thread]));
  const device = issue(hub.filename, "Agent focus");
  const agent = await start(fixture, "agent", "agent", { ...nativeThreads(fixture, "agent", thread.environmentId, [thread]),
    YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token });
  const local = await pair(hub.url), remote = await pair(agent.url);
  const { id } = await local("POST", "/bots", { name: "Focus", environmentId: "local" }, 201);
  const bot = "/bots/" + id, focus = bot + "/thread-focus";
  nativeWorkspace(hub, thread.projectId, id);
  nativeWorkspace(agent, thread.projectId, id);
  await remote("PATCH", bot, { ...thread, revision: (await remote("GET", bot)).revision });
  // Exercise a previously registered Agent after the Hub acquires the same native ID.
  fs.writeFileSync(path.join(hub.home, "environment-id"), thread.environmentId);
  await local("PATCH", bot, { ...thread, revision: (await local("GET", bot)).revision });
  const projectId = randomUUID();
  await local("POST", "/bots/projects", { botId: id, confirmed: true, project: { id: projectId, name: "Agent project" } }, 201);
  const target = { environmentId: thread.environmentId, threadId: thread.threadId };
  const own = await local("PUT", focus, { ...target, mode: "none" });
  assert.deepEqual((await remote("GET", focus)).focuses, []);
  const other = await remote("PUT", focus, { ...target, mode: "project", projectId });
  assert.equal(other.hostId, device.id);
  assert.equal(other.version, 1);
  assert.deepEqual((await remote("GET", focus + "?environmentId=local")).focuses, [other]);
  assert.deepEqual((await local("GET", focus)).focuses, [own]);
  await remote("GET", focus + "?hostId=" + own.hostId, undefined, 403);
  await remote("PUT", focus, { ...target, environmentId: "foreign", mode: "none" }, 503);
  const turn = (sign) => sign("POST", bot + "/turn", { ...thread, contextVersion: 1, contextEpoch: "same", query: "Agent project" });
  assert.equal((await turn(local)).context.diagnostics.focus.primaryProjectId, null);
  const pending = await turn(remote);
  assert.equal(pending.context.diagnostics.focus.primaryProjectId, projectId);
  await remote("POST", bot + "/turn", { ...thread, remote: true, contextVersion: 1 }, 503);
  await remote("PUT", focus, { ...target, mode: "auto" });
  await remote("POST", "/bots/context/ack", { botId: id, deliveryId: pending.context.deliveryId }, 409);
  await remote("PUT", focus, { ...target, mode: "none" });
  await hub.stop();
  assert.equal((await turn(remote)).context.diagnostics.focus.primaryProjectId, null);
  await remote("GET", focus, undefined, 503);
  await remote("PUT", focus, { ...target, mode: "none" }, 503);
});

test("remote turns and ACKs share the owning host's focus and V1 revocation boundary", async (t) => {
  const fixture = directory(t);
  const thread = { environmentId: "host-b", threadId: "main", projectId: "native-b" };
  const hub = await start(fixture, "hub", "hub", nativeThreads(fixture, "hub", "hub", []));
  const deviceA = issue(hub.filename, "Host A"), deviceB = issue(hub.filename, "Host B");
  const agent = (name, device, threads) => start(fixture, name, "agent", {
    ...nativeThreads(fixture, name, name, threads), YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token,
  });
  const peerThread = { environmentId: "host-b", threadId: "peer-main" };
  const hostA = await agent("host-a", deviceA, []);
  const retired = { ...thread, threadId: "yotile-project-chat-old" };
  const hostB = await agent("host-b", deviceB, [thread, retired, { ...peerThread, projectId: "native-peer" }]);
  const signA = await pair(hostA.url), signB = await pair(hostB.url);
  const signHub = await pair(hub.url);
  const { id } = await signB("POST", "/bots", { name: "Receiver", environmentId: thread.environmentId }, 201);
  const { id: peer, revision: peerRevision } = await signB("POST", "/bots", { name: "Peer", environmentId: thread.environmentId }, 201);
  const bot = "/bots/" + id, focus = bot + "/thread-focus", projectId = randomUUID();
  const target = { environmentId: thread.environmentId, threadId: thread.threadId };
  nativeWorkspace(hostB, thread.projectId, id);
  await signB("PATCH", "/bots/" + peer, { ...target, revision: peerRevision }, 409);
  await signB("PATCH", "/bots/" + peer, { ...thread, revision: peerRevision }, 409);
  await signB("PUT", "/bots/" + peer + "/thread-focus", { ...target, mode: "none" }, 409);
  nativeWorkspace(hostB, "native-peer", peer);
  await signB("PATCH", "/bots/" + peer, { ...peerThread, revision: peerRevision });
  const peerTurn = await signB("POST", "/bots/" + peer + "/turn", { ...peerThread, contextVersion: 1 });
  assert.ok(peerTurn.context.deliveryId);
  await signB("PATCH", bot, { ...thread, revision: (await signB("GET", bot)).revision });
  const remoteFocus = focus + "?environmentId=host-b";
  for (const sign of [signB, signA, signHub]) {
    const remote = sign !== signB;
    const rejected = async (method, route, body) => {
      assert.match((await sign(method, route, body, 409)).error, /旧项目主聊已退役/);
    };
    await rejected("POST", bot + "/turn", { ...retired, remote, contextVersion: 1 });
    await rejected("POST", bot + "/memory/remember", { ...retired, remote, requestId: randomUUID(), fact: "待核对记忆" });
    await rejected("GET", remoteFocus + "&threadId=" + retired.threadId);
    await rejected("PUT", focus, { environmentId: retired.environmentId, threadId: retired.threadId, mode: "none" });
  }
  await signA("GET", focus + "?environmentId=unpaired", undefined, 503);
  await signA("PUT", focus, { ...target, environmentId: "unpaired", mode: "none" }, 503);
  await signA("PUT", focus, { ...target, mode: "none", hostId: deviceA.id }, 400);
  await signA("PUT", focus + "?hostId=" + deviceA.id, { ...target, mode: "none" }, 403);
  await signA("PUT", focus, { ...peerThread, mode: "none" }, 409);
  await signHub("PUT", "/bots/" + peer + "/thread-focus", { ...target, mode: "none" }, 409);
  await signA("PUT", focus, { ...target, mode: "project", projectId: randomUUID() }, 403);
  await signA("PUT", focus, { ...target, mode: "none", threadId: "missing" }, 409);
  assert.equal((await call(hostA.url, "PUT", focus, { ...target, mode: "none" })).status, 401);
  assert.deepEqual((await signA("GET", remoteFocus)).focuses, []);
  await signB("POST", "/bots/projects", { botId: id, confirmed: true, project: { id: projectId, name: "Target project", description: "target-only-context" } }, 201);
  const turn = (sign, change = {}, status = 200) => sign("POST", bot + "/turn", {
    ...thread, contextVersion: 1, contextEpoch: "shared", query: "Target project", messageId: randomUUID(), ...change,
  }, status);
  await turn(signA, { projectId: undefined, remote: true }, 409);
  const first = await signA("PUT", focus, { ...target, mode: "none", expectedVersion: 0 });
  assert.equal(first.hostId, deviceB.id);
  assert.deepEqual((await signB("GET", focus)).focuses, [first]);
  assert.equal((await turn(signB)).context.diagnostics.focus.primaryProjectId, null);
  const none = await turn(signA, { remote: true });
  assert.equal(none.threadHostVerified, true);
  assert.equal(none.context.diagnostics.focus.primaryProjectId, null);
  assert.doesNotMatch(JSON.stringify(none), /target-only-context/);
  assert.equal(none.context.daemonReceipt, undefined);
  const ack = (delivery, change = {}) => signA("POST", "/bots/context/ack", {
    botId: id, deliveryId: delivery.context.deliveryId, ...target, remote: true, ...change,
  }, change.threadId ? 409 : 200);
  await ack(none, { threadId: "other" });
  assert.equal((await ack(none)).acknowledged, true);
  assert.equal((await turn(signA)).threadHostVerified, true);
  await turn(signA, { environmentId: "unknown", remote: true }, 503);

  const auto = await signHub("PUT", focus, { ...target, mode: "auto", expectedVersion: first.version });
  assert.equal(auto.hostId, deviceB.id);
  assert.deepEqual((await signB("GET", focus)).focuses, [auto]);
  assert.equal((await turn(signB)).context.diagnostics.focus.primaryProjectId, projectId);
  assert.equal((await signA("PUT", focus, { ...target, mode: "none", expectedVersion: first.version }, 409)).code, "VERSION_CONFLICT");
  const row = await signA("PUT", focus, { ...target, mode: "project", projectId, expectedVersion: auto.version });
  assert.deepEqual((await signB("GET", focus)).focuses, [row]);
  assert.deepEqual((await signHub("GET", focus)).focuses, []);
  assert.deepEqual(await signA("GET", remoteFocus), { hostId: deviceB.id, focuses: [row] });
  assert.deepEqual(await signHub("GET", remoteFocus), { hostId: deviceB.id, focuses: [row] });
  assert.deepEqual((await signA("GET", focus)).focuses, []);
  assert.deepEqual((await signA("GET", "/bots/" + peer + "/thread-focus?environmentId=host-b")).focuses, []);
  await signA("GET", remoteFocus + "&hostId=" + deviceB.id, undefined, 403);
  assert.equal((await call(hostA.url, "GET", remoteFocus)).status, 401);
  const lockedRemote = await turn(signA, { remote: true, query: "无关内容" });
  assert.equal(lockedRemote.context.diagnostics.focus.primaryProjectId, projectId);
  assert.match(lockedRemote.instructions, /target-only-context/);
  const locked = await turn(signB, { messageId: undefined, query: "无关内容" });
  assert.equal(locked.context.diagnostics.focus.primaryProjectId, projectId);
  await signB("POST", "/bots/context/ack", { botId: id, deliveryId: locked.context.deliveryId });
  const route = "/bots/projects/" + projectId;
  const project = await signB("GET", route + "?botId=" + id);
  await signB("PATCH", route, { botId: id, revision: project.revision, confirmed: true, confirmAccess: true,
    project: { ownerBotId: peer, collaborators: [] } });
  const redacted = await signA("GET", remoteFocus);
  assert.equal(redacted.focuses[0].accessible, false);
  assert.equal(redacted.focuses[0].projectName, null);
  assert.doesNotMatch(JSON.stringify(redacted), /Target project/);
  await signA("PUT", focus, { ...target, mode: "project", projectId }, 403);
  assert.equal((await turn(signA, { remote: true }, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.equal((await turn(signB, {}, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  await signHub("POST", "/bots/storage/devices/" + deviceB.id + "/revoke", { confirmed: true, version: 1 });
  await signA("GET", remoteFocus, undefined, 503);
  await signHub("GET", remoteFocus, undefined, 503);
  assert.equal((await signA("PUT", focus, { ...target, mode: "none" }, 503)).code, "THREAD_FOCUS_HOST_REVOKED");
  await signHub("PUT", focus, { ...target, mode: "none" }, 503);
  assert.deepEqual((await signA("GET", focus)).focuses, []);
  await turn(signA, { remote: true }, 503);
  await hub.stop();
  await turn(signB, {}, 409);
  assert.equal((await turn(signA, { remote: true }, 503)).code, "HUB_OFFLINE_READ_ONLY");
  assert.equal((await signA("PUT", focus, { ...target, mode: "none" }, 503)).code, "HUB_OFFLINE_READ_ONLY");
});

test("remote turn carries forward the initiating host's pre-routing V1 revocation records", async (t) => {
  const fixture = directory(t);
  const environmentId = "owner", projectId = randomUUID(), botId = randomUUID();
  const nativeProject = "yotile-bot-project-" + botId;
  const names = ["blocked", "revoked", "allowed", "owner-boundary", "owner-boundary-revoked"];
  const native = nativeThreads(fixture, "hub", environmentId, names.map((threadId) => ({ threadId, projectId: nativeProject })));
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const key = (threadId) => hash([environmentId, threadId]);
  const accessScope = JSON.stringify([true, null, null, null, []]);
  const boundary = (remote, projects) => ({
    scope: hash(["private", null, botId, remote, nativeProject, true, accessScope, null, null, projects]),
    scopeMeta: { channel: "private", roomId: null, botId, remote, projectId: nativeProject, authenticated: true,
      privateAccess: true, accessScope, spaceId: null, visibleSpaces: [], projects },
  });
  const source = issue(path.join(fixture.root, "hub", "storage.db"), "Requesting host");
  const stateFile = path.join(fixture.root, "hub", "local.json");
  fs.writeFileSync(stateFile, JSON.stringify({ bots: {}, projectPaths: {},
    hubHosts: { [source.id]: { nativeEnvironmentId: "source", contextV1: { version: 1,
      scopes: { [key("revoked")]: boundary(true, [[projectId, "owner", "active", null, botId]]), [key("allowed")]: boundary(true, []),
        [key("owner-boundary")]: null, [key("owner-boundary-revoked")]: boundary(true, [[projectId, "owner", "active", null, botId]]) },
      threads: { [key("blocked")]: { blocked: true } },
    } } },
    contextV1: { version: 1, scopes: Object.fromEntries(names.filter((threadId) => threadId.startsWith("owner-boundary"))
      .map((threadId) => [key(threadId), boundary(false, [])])), threads: {} },
  }));
  const hub = await start(fixture, "hub", "hub", native);
  const sign = await pair(hub.url);
  const repo = new Repository(new SQLiteAdapter(hub.filename));
  try {
    repo.changeDocuments({ actor: "test:legacy-fixture", changes: [
      jsonDocument(botId + "/bot.json", { id: botId, name: "Legacy Bot", projects: [] }),
      { key: botId + "/INSTRUCTIONS.md", kind: "text", content: "" },
      { key: botId + "/MEMORY.md", kind: "text", content: "# Memory\n\n## Pinned\n\n## Learned\n" },
    ] });
  } finally { repo.close(); }
  nativeWorkspace(hub, nativeProject, botId);
  const bot = "/bots/" + botId;
  await sign("PATCH", bot, { environmentId, projectId: nativeProject, revision: (await sign("GET", bot)).revision });
  const agent = await start(fixture, "source", "agent", {
    ...nativeThreads(fixture, "source", "source", []), YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: source.token,
  });
  const remote = await pair(agent.url);
  const turn = (request, threadId, status) => request("POST", bot + "/turn", {
    environmentId, projectId: nativeProject, threadId, contextVersion: 1, contextEpoch: "cross-host",
    remote: request === remote,
  }, status);
  for (const threadId of ["owner-boundary", "owner-boundary-revoked"]) await turn(sign, threadId, 200);
  for (const threadId of ["blocked", "revoked", "owner-boundary", "owner-boundary-revoked"]) {
    assert.equal((await turn(remote, threadId, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
    assert.equal((await turn(sign, threadId, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  }
  assert.equal((await turn(remote, "allowed", 200)).threadHostVerified, true);
});

test("snapshot follower fetches only a verified commit and discards projection drift", async (t) => {
  const fixture = directory(t);
  const remote = path.join(fixture.root, "remote.git"), snapshot = path.join(fixture.root, "snapshot");
  git(fixture.root, "init", "--quiet", "--bare", remote);
  const hub = await start(fixture, "hub", "hub", { YOTILE_BOTS_SNAPSHOT_DIR: snapshot, YOTILE_BOTS_SNAPSHOT_REMOTE: remote });
  const sign = await pair(hub.url);
  const bot = await sign("POST", "/bots", { name: "Snapshot owner", environmentId: "hub" }, 201);
  await sign("POST", "/bots/storage/snapshot", { confirmed: true });
  const follower = await start(fixture, "follower", "snapshot-follower", { YOTILE_BOTS_SNAPSHOT_REMOTE: remote, YOTILE_BOTS_SNAPSHOT_POLL_MS: "150" });
  const signFollower = await pair(follower.url);
  assert.equal((await signFollower("GET", "/bots/storage/status")).readOnly, true);
  assert.equal(success(await call(follower.url, "GET", "/bots")).bots[0].name, "Snapshot owner");
  fs.writeFileSync(path.join(follower.bots, bot.id, "bot.json"), "local conflicting edit\n");
  const current = await sign("GET", "/bots/" + bot.id);
  await sign("PATCH", "/bots/" + bot.id, { name: "New snapshot", revision: current.revision });
  await sign("POST", "/bots/storage/snapshot", { confirmed: true });
  await until(async () => (await call(follower.url, "GET", "/bots")).body.bots[0]?.name === "New snapshot");
  assert.equal(JSON.parse(fs.readFileSync(path.join(follower.bots, bot.id, "bot.json"), "utf8")).name, "New snapshot");
  assert.equal(fs.existsSync(path.join(follower.bots, ".git")), false);
  assert.equal(git(remote, "rev-list", "--min-parents=2", "refs/heads/yotile-v2-snapshot"), "");
  assert.equal((await call(follower.url, "POST", "/bots", { name: "Forbidden", environmentId: "local" })).status, 503);
  const device = issue(hub.filename, "Follow to Agent fixture");
  await follower.stop();
  const agent = await start(fixture, "follower", "snapshot-follower", { YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token });
  const signAgent = await pair(agent.url);
  assert.equal((await signAgent("GET", "/bots/storage/status")).mode, "agent");
});


for (const changeAt of ["triage", "poll-revoke", "poll-pause", "poll-archive", "poll-binding"]) test(
  "a manual Pipeline HTTP run freezes on project authorization drift during " + changeAt, async (t) => {
  const fixture = directory(t);
  const home = path.join(fixture.root, "pipeline-hub");
  const botId = randomUUID(), newOwner = randomUUID(), projectId = randomUUID(), resourceId = randomUUID();
  const resourceKey = "name:fixture";
  const projectPath = "_projects/" + projectId + "/project.json";
  const workspaceRoot = path.join(home, "workspace");
  const adapters = path.join(home, ".yotile/pipeline-adapters");
  fs.mkdirSync(adapters, { recursive: true });
  fs.mkdirSync(workspaceRoot);
  fs.writeFileSync(path.join(home, "local.json"), JSON.stringify({ version: 1, bots: {}, projectPaths: {}, sync: {},
    projectBindings: { [resourceId]: { t3ProjectId: "fixture-native", workspaceRoot: fs.realpathSync(workspaceRoot) } },
    projectBindingScopes: { [resourceId]: { projectId, key: resourceKey, origin: null } } }));
  const filename = path.join(home, "storage.db");
  const repo = new Repository(new SQLiteAdapter(filename));
  t.after(() => repo.close());
  const project = { schemaVersion: 1, id: projectId, name: "Fixture", slug: "fixture", aliases: [], description: "", spaceId: null,
    status: "active", ownerBotId: botId, collaborators: [], resources: [{ id: resourceId, key: resourceKey, type: "git", purpose: "Test" }] };
  repo.changeDocuments({ actor: "test:owner", initialize: true, changes: [
    ...[botId, newOwner].flatMap((id) => [jsonDocument(id + "/bot.json", { id, name: "Fixture", projects: [] }),
      { key: id + "/INSTRUCTIONS.md", kind: "text", content: "Fixture" },
      { key: id + "/MEMORY.md", kind: "text", content: "# Memory\n\n## Pinned\n\n## Learned\n" }]),
    jsonDocument(projectPath, project),
  ] });
  let triageCalls = 0, issueWrites = 0;
  const drift = () => {
    const next = { ...project };
    if (changeAt === "poll-pause") next.status = "paused";
    else if (changeAt === "poll-archive") next.status = "archived";
    else if (changeAt === "poll-binding") next.resources = [{ ...next.resources[0], key: "name:changed" }];
    else next.ownerBotId = newOwner;
    repo.changeDocuments({ actor: "governance:owner-cli", changes: [jsonDocument(projectPath, next)] });
  };
  const gateway = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain fixture input */ }
    if (req.url === "/issues") {
      issueWrites++;
      res.end('{"id":"unexpected"}');
      return;
    }
    if (req.url === "/poll") {
      if (changeAt !== "triage") drift();
      res.end('{}');
      return;
    }
    triageCalls++;
    drift();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: "bug", title: "Fixture", summary: "Fixture",
      reason: "Fixture", draftReply: "Fixture", riskLevel: "low", autoFixEligible: true }) } }] }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const serviceUrl = "http://127.0.0.1:" + gateway.address().port;
  fs.writeFileSync(path.join(adapters, "fixture.mjs"), [
    'export function createAdapter(options, { fetch }) {',
    '  return { identity: "fixture",',
    '    poll: async () => { await fetch(options.origin + "/poll"); return { messages: [{ id: "sample", sender: "Fixture", senderId: "fixture",',
    '      text: "Example feedback", images: [], createdAt: new Date(Date.now() - 600000).toISOString() }] }; },',
    '    planIssue: async () => ({ action: "create" }),',
    '    applyIssue: async () => (await fetch(options.origin + "/issues", { method: "POST" })).json(),',
    '  };',
    '}',
  ].join("\n"));
  const pipelineFile = path.join(home, "pipelines.json");
  fs.writeFileSync(pipelineFile, JSON.stringify({ enabled: true, gateway: { url: serviceUrl, model: "test" }, pipelines: [
    { id: "review", botId, adapter: "fixture", module: "fixture.mjs", projectName: "Fixture", options: { origin: serviceUrl },
      t3: { yotileProjectId: projectId, resourceId, executable: "/bin/true", baseDir: home,
        baseRef: "main", provider: "codex", model: "fixture", checkCommands: ["test"] } },
  ] }));
  const hub = await start(fixture, "pipeline-hub", "hub", { YOTILE_BOTS_PIPELINES_CONFIG: pipelineFile });
  const sign = await pair(hub.url);
  const result = await sign("POST", "/bots/" + botId + "/pipelines/review/run", {}, 409);
  assert.equal(result.code, "CONTEXT_OR_ACL_STALE");
  assert.equal(triageCalls, Number(changeAt === "triage"));
  const { freezes: [freeze] } = await sign("GET", "/bots/kernel/freezes");
  assert.equal(freeze.code, "AUTH_REVOKED_OR_DRIFTED");
  assert.equal(repo.readRuntime("job_runs", freeze.id).state, "frozen");
  assert.equal(issueWrites, 0);
});

test("replica cutover blocks locally assigned Routine and Pipeline schedules and exposes them after acknowledgment", async (t) => {
  const fixture = directory(t);
  const snapshot = path.join(fixture.root, "snapshot");
  const hubHome = path.join(fixture.root, "hub");
  fs.mkdirSync(hubHome);
  const local = (deviceId) => JSON.stringify({ version: 1, deviceId, bots: {}, projectPaths: {}, sync: {} });
  fs.writeFileSync(path.join(hubHome, "local.json"), local("mac-mini"));
  const hub = await start(fixture, "hub", "hub", { YOTILE_BOTS_SNAPSHOT_DIR: snapshot });
  const sign = await pair(hub.url);
  const bot = await sign("POST", "/bots", { name: "Scheduled Bot", environmentId: "hub" }, 201);
  const target = "/bots/" + bot.id + "/routines";
  const schedule = { type: "daily", time: "10:00" };
  const routine = await sign("POST", target, { name: "Fedora routine", prompt: "Review", schedule, schedulerDeviceId: "fedora" }, 201);
  await sign("POST", target, { name: "Hub routine", prompt: "Review", schedule, schedulerDeviceId: "mac-mini" }, 201);
  await sign("POST", target, { name: "Disabled routine", enabled: false, prompt: "Review", schedule, schedulerDeviceId: "fedora" }, 201);
  await sign("POST", target, { name: "Manual routine", prompt: "Review", schedulerDeviceId: "fedora" }, 201);
  await sign("POST", "/bots/storage/snapshot", { confirmed: true });
  assert.deepEqual((await sign("GET", "/bots/storage/overview")).orphanedSchedules,
    [{ kind: "routine", id: routine.id, botId: bot.id, schedulerDeviceId: "fedora", reason: "NON_HUB_DEVICE" }]);
  const credentials = issue(hub.filename, "Fedora schedule test");
  for (const [mode, remote] of [
    ["agent", { YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: credentials.token }],
    ["snapshot-follower", { YOTILE_BOTS_SNAPSHOT_DIR: snapshot }],
  ]) {
    const home = path.join(fixture.root, mode);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "local.json"), local("fedora"));
    const pipelineFile = path.join(home, "pipelines.json");
    const pipeline = { id: "review", botId: bot.id, adapter: "fixture", module: "fixture.mjs", projectName: "Fixture", options: {},
      t3: { projectKey: "name:fixture", executable: "/bin/true", baseDir: home, baseRef: "main", provider: "codex", model: "fixture", checkCommands: ["test"] } };
    fs.writeFileSync(pipelineFile, JSON.stringify({ enabled: true, schedulerDeviceId: "fedora",
      gateway: { url: "http://127.0.0.1", model: "fixture" }, pipelines: [pipeline, { ...pipeline, id: "disabled", enabled: false }] }));
    const config = { ...remote, YOTILE_BOTS_HUB_DEVICE_ID: "mac-mini", YOTILE_BOTS_PIPELINES_CONFIG: pipelineFile };
    await start(fixture, mode, mode, config, { blocked: true });
    const replica = await start(fixture, mode, mode, { ...config, YOTILE_BOTS_CONFIRM_REPLICA_SCHEDULE_PAUSE: "1" });
    const signed = await pair(replica.url);
    const status = await signed("GET", "/bots/storage/overview");
    const expected = [{ kind: "routine", id: routine.id, botId: bot.id, schedulerDeviceId: "fedora" },
      { kind: "pipeline", id: "review", botId: bot.id, schedulerDeviceId: "fedora" }];
    assert.deepEqual(status.blockedSchedules, expected);
    assert.deepEqual(status.orphanedSchedules, expected.map((task) => ({ ...task, reason: "NON_HUB_DEVICE" })));
    const health = success(await call(replica.url, "GET", "/bots/storage/status"));
    assert.equal(health.orphanedScheduleCount, 2);
    assert.equal(health.blockedScheduleCount, 2);
    assert.ok(!JSON.stringify(health).includes(bot.id) && !JSON.stringify(health).includes(routine.id));
    assert.ok(!JSON.stringify(health).includes("fedora") && !JSON.stringify(health).includes("review"));
  }
});

test("storage operator snapshots, revokes, pages and rolls back through an Agent; offline fails closed", async (t) => {
  const fixture = directory(t);
  const remoteGit = path.join(fixture.root, "snapshot.git");
  git(fixture.root, "init", "--quiet", "--bare", remoteGit);
  const hub = await start(fixture, "hub", "hub", { YOTILE_BOTS_SNAPSHOT_DIR: path.join(fixture.root, "export"), YOTILE_BOTS_SNAPSHOT_REMOTE: remoteGit });
  const sign = await pair(hub.url);
  assert.equal((await call(hub.url, "GET", "/bots/storage/overview")).status, 401);
  assert.equal(success(await call(hub.url, "GET", "/bots/storage/status")).mode, "hub");
  assert.equal((await call(hub.url, "GET", "/bots/storage/devices")).status, 401);
  assert.equal((await call(hub.url, "POST", "/bots/sync", { confirmed: true })).status, 401);
  const { id } = await sign("POST", "/bots", { name: "audit", environmentId: "hub-t3" }, 201);
  const archived = await sign("POST", "/bots", { name: "archived fixture", environmentId: "hub-t3" }, 201);
  execFileSync(process.execPath, [path.join(import.meta.dirname, "yotile-admin.mjs"), "remove-bot", "--confirm",
    "--soft-archive", "--bot", archived.id, "--version", "1", "--db-path", hub.filename, "--bots-dir", hub.bots],
  { env: { ...process.env, YOTILE_BOTS_MODE: "hub", YOTILE_BOTS_LOCAL_STATE: path.join(hub.home, ".yotile", "local.json") } });
  const state = "/bots/" + id + "/memory/state";
  const first = await sign("PUT", state, { content: "first" });
  await sign("PUT", state, { content: "second", revision: first.revision });
  const snapshot = await sign("POST", "/bots/storage/snapshot", { confirmed: true });
  assert.equal(snapshot.snapshot.remoteState, "pushed");
  assert.equal(snapshot.snapshot.commit, git(remoteGit, "rev-parse", "refs/heads/yotile-v2-snapshot"));
  assert.ok(snapshot.backups.count >= 1);
  assert.equal(snapshot.backups.keep, 14);
  const initialOverview = await sign("GET", "/bots/storage/overview");
  assert.equal(initialOverview.fts5, true);
  assert.equal(initialOverview.counts.active_bots, 1);
  assert.equal(initialOverview.counts.bots, 2);
  await sign("POST", "/bots/storage/snapshot", { confirmed: false }, 403);
  const follower = await start(fixture, "follower", "snapshot-follower", { YOTILE_BOTS_STORAGE: "sqlite", YOTILE_BOTS_SNAPSHOT_REMOTE: remoteGit });
  const follow = await pair(follower.url);
  assert.equal((await follow("POST", "/bots/storage/snapshot", { confirmed: true })).snapshot.commit, snapshot.snapshot.commit);

  const agentKey = issue(hub.filename, "Audit Agent"), victim = issue(hub.filename, "Revoke fixture", false);
  const agent = await start(fixture, "agent", "agent", { YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: agentKey.token });
  const relay = await pair(agent.url);
  await until(async () => (await relay("GET", "/bots/storage/overview")).sseOnline);
  const listed = await sign("GET", "/bots/storage/devices");
  assert.ok(listed.devices.some((row) => row.id === victim.id && row.version === 1 && row.can_write === 0));
  for (const credential of [victim.token, agentKey.token, "digest"]) assert.ok(!JSON.stringify(listed).includes(credential));
  const revoke = "/bots/storage/devices/" + victim.id + "/revoke";
  await sign("POST", revoke, { version: 1 }, 403);
  await sign("POST", revoke, { version: 2, confirmed: true }, 409);
  await sign("POST", revoke, { version: 1, confirmed: true });
  assert.equal((await call(hub.url, "GET", "/hub/v1/health", undefined, victim.header)).status, 401);
  await sign("POST", revoke, { version: 1, confirmed: true }, 409);

  const hubOverview = await sign("GET", "/bots/storage/overview");
  assert.equal(hubOverview.counts.active_hub_devices, 1);
  assert.equal(hubOverview.counts.hub_devices, 2);
  await until(async () => (await relay("GET", "/bots/storage/overview")).counts.active_hub_devices === 1);

  const firstContent = await relay("GET", "/bots/revisions?contentOnly=1&limit=1");
  assert.equal(firstContent.revisions[0]?.summary, id + "/STATE.md");
  assert.equal(firstContent.revisions[0]?.targetName, "audit");
  const olderContent = await relay("GET", "/bots/revisions?contentOnly=1&limit=100&before=" + firstContent.nextBefore);
  assert.ok(olderContent.revisions.length > 0);
  assert.ok(olderContent.revisions.every((row) => row.entity === "documents" && row.sequence < firstContent.nextBefore));

  const page = await relay("GET", "/bots/revisions?limit=2");
  const older = await relay("GET", "/bots/revisions?limit=2&before=" + page.nextBefore);
  assert.ok(page.revisions[0].sequence > page.revisions[1].sequence && page.revisions[1].sequence > older.revisions[0].sequence);
  const entries = (await relay("GET", "/bots/revisions?limit=100")).revisions;
  assert.ok(entries.some((row) => row.operation === "storage:snapshot" && row.actor.startsWith("device:")));
  assert.ok(entries.some((row) => row.entity === "hub_devices" && row.summary === victim.id && row.operation === "update"));
  const change = entries.find((row) => row.summary === id + "/STATE.md" && row.operation === "update");
  assert.ok(change.previewable);
  const base = "/bots/revisions/" + change.id;
  const preview = await relay("GET", base + "/preview");
  assert.equal(preview.current, "second");
  assert.equal(preview.previous, "first");
  await relay("POST", base + "/rollback", { expectedRevision: preview.expectedRevision }, 403);
  await relay("POST", base + "/rollback", { expectedRevision: preview.expectedRevision, confirmed: true });
  assert.equal((await sign("GET", state)).content, "first");
  assert.equal((await relay("GET", base + "/preview")).canRollback, false);
  await relay("POST", base + "/rollback", { expectedRevision: preview.expectedRevision, confirmed: true }, 409);
  const audit = (await sign("GET", "/bots/revisions?limit=10")).revisions;
  assert.ok(audit.some((row) => row.operation === "rollback:" + change.id && row.actor.startsWith("hub:" + agentKey.id)));
  const [rollback] = (await sign("GET", "/bots/revisions?contentOnly=1&limit=1")).revisions;
  assert.equal(rollback.summary, id + "/STATE.md");
  assert.equal(rollback.rolledBack, true);
  await hub.stop();
  assert.equal((await relay("POST", base + "/rollback", { expectedRevision: preview.expectedRevision, confirmed: true }, 503)).code, "HUB_OFFLINE_READ_ONLY");
});
