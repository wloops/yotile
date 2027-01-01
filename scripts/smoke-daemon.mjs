import { ensureMemoryAuditSkill, BUNDLED_MEMORY_AUDIT_SKILL_REL_PATH, localDateKey, offsetDateKey, sha256 } from "../daemon/memory-store.mjs";
import "./smoke-memory-v1.mjs";
import "./smoke-migration-ops.mjs";
import "./smoke-memory-live-preview.mjs";
import "./smoke-context-v1.mjs";
import "./smoke-sync-projects.mjs";
import "./test-delivery-v1.mjs";
import "./test-cleanup-evidence.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createProjectsStore } from "../daemon/projects-store.mjs";
import { createSpacesStore } from "../daemon/spaces-store.mjs";
import { createContextV1 } from "../daemon/context-v1.mjs";
import { investigationBase, verifyInvestigationCheckout } from "../daemon/pipelines/t3.mjs";
import { createLocalPipelineHandoff } from "../daemon/pipelines/service.mjs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { isRoomDivider, privateTopicBoundaries, splitTopics } from "../overlay/apps/web/src/yotile-bots/topics.ts";
import { selectRoomReply } from "../overlay/apps/web/src/yotile-bots/roomReply.ts";
import { sidebarEntries } from "../overlay/apps/web/src/yotile-bots/spaces.ts";
import { loadSidebarPreferences } from "../overlay/apps/web/src/yotile-bots/sidebarPreferences.ts";
import { collectBotSkillSnapshots } from "../overlay/apps/web/src/yotile-bots/botSkillDiscovery.ts";
import { hasRetiredProjectChatId } from "../overlay/apps/web/src/yotile-bots/retiredProjectChat.ts";
import { canApproveCleanup, cleanupCountdown } from "../overlay/apps/web/src/yotile-bots/diskSafetyPresentation.ts";
import { directory as hubFixture, start as startSQLite, pair, call as callSQLite, issue, nativeThreads, nativeWorkspace } from "./fixtures/hub-v2.mjs";

import {
  avatarAppearanceForSave,
  resolveAvatarAppearance,
  resolvePlushExpression,
  resolvePlushShape,
  resolveStickerMotion,
  resolveStickerScene,
} from "../overlay/apps/web/src/yotile-bots/avatarAppearance.ts";

import { avatarPointerAim, createPointerLook } from "../overlay/apps/web/src/yotile-bots/avatarHover.ts";
import { createStickerPose } from "../overlay/apps/web/src/yotile-bots/vendor/bloub-sticker.mjs";

const script = path.resolve(import.meta.dirname, "../daemon/yotile-bot-daemon.mjs");
test("disk safety only offers explicitly allowed yellow approval and never implies an expired item was released", () => {
  for (const grade of ["green", "red", "unknown"]) {
    assert.equal(canApproveCleanup({ grade, approvable: true, reasons: [] }), false);
  }
  assert.equal(canApproveCleanup({ grade: "yellow", approvable: false, reasons: [] }), false);
  assert.equal(canApproveCleanup({ grade: "yellow", approvable: true, reasons: [{ grade: "red" }] }), false);
  assert.equal(canApproveCleanup({ grade: "yellow", approvable: true, reasons: [{ grade: "yellow" }] }), true);
  const now = Date.parse("2026-12-31T00:00:00.000Z");
  assert.equal(cleanupCountdown("2027-01-02T00:00:00.000Z", now), "48 h 0 m 0 s");
  assert.equal(cleanupCountdown("2026-12-31T00:00:00.000Z", now), "Expired. Waiting for the daemon to update the status.");
  assert.equal(cleanupCountdown(null, now), "Unknown Expiry");
});

test("PM-058: skill discovery retains independent scans for the Bot workspace", () => {
  const cwd = "/workspace/bot";
  const codex = { cwd, skills: [{ name: "bot-chat-healthcheck" }] };
  const other = { cwd, skills: [] };
  const scans = [
    { instanceId: "codex", providers: [{ instanceId: "codex", workspaceSnapshots: [codex] }] },
    { instanceId: "other", providers: [{ instanceId: "other", workspaceSnapshots: [other] }] },
    { instanceId: "missing", providers: [{ instanceId: "codex", workspaceSnapshots: [codex] }] },
    { instanceId: "fallback", providers: [{ instanceId: "fallback", workspaceSnapshots: [{ ...codex, fallbackCwd: "/elsewhere" }] }] },
  ];
  assert.deepEqual(collectBotSkillSnapshots(cwd, scans), [codex, other]);
  assert.deepEqual(collectBotSkillSnapshots("/another-bot", scans), []);
});
test("PM-065: a SQLite-observed context delivery cannot be acknowledged with another T3 message", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yotile-context-receipt-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const botId = randomUUID();
  await fs.mkdir(path.join(root, botId));
  const authorize = () => ({ bot: { id: botId }, accessScope: "fixture", privateAccess: true, projects: [] });
  const context = createContextV1({ root, authorize, canObserveDelivery: () => true });
  const receiver = { botId, channel: "private", environmentId: "local", threadId: "fixture-thread", projectId: "fixture-project",
    authenticated: true, contextVersion: 1, contextEpoch: "fixture", messageId: "new-message" };
  const traditional = createContextV1({ root, authorize });
  const legacy = await traditional.prepare(receiver);
  assert.equal(legacy.context.daemonReceipt, undefined);
  assert.deepEqual(traditional.pendingDeliveries(), []);
  assert.deepEqual(traditional.ack(legacy.context.deliveryId, botId), { acknowledged: true });
  const first = await context.prepare(receiver);
  assert.equal(first.context.daemonReceipt, true);
  const { deliveryId } = first.context;
  assert.throws(() => context.ack(deliveryId, botId), { status: 409 });
  assert.throws(() => context.ackObserved({ deliveryId, threadId: receiver.threadId, messageId: "old-message" }), { status: 409 });
  assert.deepEqual(context.pendingDeliveries().map(({ messageId }) => messageId), ["new-message"]);
  const second = await context.prepare({ ...receiver, messageId: "retry-message" });
  assert.throws(() => context.ackObserved({ deliveryId, threadId: receiver.threadId, messageId: "new-message" }), { status: 409 });
  const actual = { deliveryId: second.context.deliveryId, threadId: receiver.threadId, messageId: "retry-message" };
  assert.deepEqual(context.ackObserved(actual), { acknowledged: true });
  assert.deepEqual(context.ackObserved(actual), { acknowledged: true });
});
test("PM-012: Working before Active preserves sidebar drag orders", async (t) => {
  const file = path.resolve(
    import.meta.dirname,
    "../t3code/apps/web/src/components/Sidebar.logic.ts",
  );
  const source = await fs.readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (source === null) {
    t.skip("Frontend checkout is not prepared");
    return;
  }
  const start = source.indexOf("const SIDEBAR_MARKER_PREFIX");
  const end = source.indexOf("type SidebarThreadDropPlan", start);
  assert.ok(start >= 0 && end > start, "Sidebar drop resolver source must be available");
  const code = stripTypeScriptTypes(source.slice(start, end));
  const { resolveSidebarDropTarget } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
  const marker = (marker) => ({ kind: "marker", marker });
  const row = (key, section) => ({ kind: "thread", key, section });
  const items = [
    marker("pinned-header"),
    row("p1", "pinned"),
    marker("working-header"),
    row("w1", "working"),
    marker("pinned-divider"),
    row("a1", "active"),
    row("a2", "active"),
    marker("snoozed-header"),
    row("z1", "snoozed"),
    marker("settled-header"),
    row("s1", "settled"),
  ];
  const target = resolveSidebarDropTarget(items, "p1", "a2");
  assert.equal(target.section, "active");
  assert.deepEqual(target.pinnedOrder, []);
  assert.deepEqual(target.activeOrder, ["a1", "a2", "p1"]);
  assert.equal(resolveSidebarDropTarget(items, "a1", "w1"), null);
});

test("avatar defaults preserve legacy seed and override the resting face only while busy", () => {
  const seed = "demo";
  const defaults = resolveAvatarAppearance();
  assert.deepEqual(defaults, { material: "plush", expression: "auto", view: "auto" });
  assert.equal(resolvePlushShape(undefined, seed), "triangle");
  assert.equal(resolvePlushShape("🤖", seed), "triangle");
  assert.equal(resolvePlushShape("plush:nuage", seed), "nuage");
  assert.equal(resolvePlushShape("plush:unknown", seed), "cercle");
  assert.equal(resolvePlushShape("🧭", seed), null);
  assert.equal(resolvePlushExpression("auto", seed), "excite");
  assert.equal(resolvePlushExpression("smile", seed), "heureux");
  assert.equal(avatarAppearanceForSave(defaults), null);
  assert.deepEqual(avatarAppearanceForSave({ expression: "focus", view: "side" }), { expression: "focus" });

  const sticker = resolveAvatarAppearance({ material: "sticker", expression: "smile", view: "up" });
  const scene = (state) => resolveStickerScene("nuage", "#8b5cf6", sticker, state);
  const idle = { shape: "cloud", color: "#8b5cf6", expression: "smile", view: "up", state: "idle" };
  assert.deepEqual(scene("idle"), idle);
  const autoFace = resolveStickerScene("nuage", "#8b5cf6", { ...sticker, expression: "auto" });
  assert.deepEqual(autoFace, { ...idle, expression: "natural" });
  const autoView = resolveStickerScene("nuage", "#8b5cf6", { ...sticker, view: "auto" });
  assert.deepEqual(autoView, { ...idle, view: "auto" });
  assert.deepEqual(avatarAppearanceForSave({ ...sticker, view: "auto" }), {
    material: "sticker", expression: "smile",
  });
  assert.deepEqual(scene("thinking"), { ...idle, expression: "focus", view: "auto", state: "work" });
  assert.deepEqual(scene("notify"), { ...idle, expression: "curious", view: "auto", state: "listen" });
  assert.deepEqual(scene("idle"), idle);
});

test("PM-024: small idle stickers can track the pointer without overriding status", () => {
  for (const size of [20, 28, 32, 48, 58]) {
    assert.equal(resolveStickerMotion("idle", size, true), "hover");
    for (const state of ["work", "listen"]) {
      assert.equal(resolveStickerMotion(state, size, true), size >= 48 ? "status" : "still");
    }
    for (const state of ["idle", "work", "listen"]) {
      assert.equal(resolveStickerMotion(state, size, false), "still");
    }
  }
});

test("PM-024: Bloub projects the eyes without moving the sticker body or retaining a prior gaze", () => {
  for (const size of [20, 32]) {
    const pose = createStickerPose({
      shape: "cloud", color: "#8b5cf6", state: "idle", expression: "surprise", view: "center",
    });
    const resting = pose.sample(0, size);
    const left = pose.sample(0, size, { x: -1, y: 0 });
    const right = pose.sample(0, size, { x: 1, y: 0 });
    const up = pose.sample(0, size, { x: 0, y: -1 });
    const down = pose.sample(0, size, { x: 0, y: 1 });
    for (const frame of [left, right, up, down]) {
      assert.deepEqual(frame.transform, resting.transform);
      assert.deepEqual(frame.body, resting.body);
    }
    for (const eye of [0, 1]) {
      assert.ok(right.eyes[eye].x > left.eyes[eye].x);
      assert.ok(down.eyes[eye].y > up.eyes[eye].y);
    }
    assert.deepEqual(pose.sample(0, size), resting);
  }
});

test("PM-025: local plush gaze interpolates from rest and drops all aim on exit", () => {
  for (const size of [20, 32]) {
    const rect = { left: 100, top: 50, width: size, height: size };
    assert.deepEqual(avatarPointerAim(rect, 100 + size / 2, 50 + size / 2), { x: 0, y: 0 });
    assert.equal(avatarPointerAim({ ...rect, width: 0 }, 100, 50), undefined);
    const pointer = createPointerLook();
    const rest = { yaw: 18, pitch: 22, mix: 0, spin: 0, wander: 0.4, blink: 1 };
    const left = avatarPointerAim(rect, 100, 50 + size / 2);
    const right = avatarPointerAim(rect, 100 + size, 50 + size / 2);
    pointer.set(left);
    assert.deepEqual(pointer.sample(rest, 1), rest);
    const partial = pointer.sample(rest, 1.03);
    const settled = pointer.sample(rest, 1.4);
    assert.ok(rest.yaw > partial.yaw && partial.yaw > settled.yaw && settled.yaw < -20);
    pointer.set(right);
    assert.ok(pointer.sample(rest, 1.8).yaw > 20);
    assert.equal(pointer.sample(rest, 1.9).blink, rest.blink);
    pointer.set(null);
    assert.equal(pointer.sample(rest, 2), rest);
    pointer.set(left);
    assert.deepEqual(pointer.sample(rest, 3), rest);
  }
});

test("PM-015: Bot navigation excludes subordinate sessions with scoped delegated keys", async () => {
  const source = await fs.readFile(
    path.resolve(import.meta.dirname, "../overlay/apps/web/src/yotile-bots/sessions.ts"),
    "utf8",
  );
  const start = source.indexOf("export function isSubordinateBotSession");
  const end = source.indexOf("export function isSessionUnread", start);
  assert.ok(start >= 0 && end > start);
  const helpers = `
    const isListedThreadLineage = (l) => l.relationshipToParent !== "subagent" && !l.sideChat && !l.workflowStep;
    const scopeThreadRef = (environmentId, threadId) => ({ environmentId, threadId });
    const scopedThreadKey = (ref) => ref.environmentId + ":" + ref.threadId;
  `;
  const code = helpers + stripTypeScriptTypes(source.slice(start, end));
  const { isSubordinateBotSession } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
  const parent = { environmentId: "local", id: "parent" };
  const delegated = new Set(["local:parent"]);
  assert.equal(isSubordinateBotSession(parent), false);
  for (const lineage of [{ relationshipToParent: "subagent" }, { sideChat: true }, { workflowStep: true }]) {
    assert.equal(isSubordinateBotSession({ ...parent, lineage }), true);
  }
  assert.equal(isSubordinateBotSession(parent, delegated), true);
  assert.equal(isSubordinateBotSession({ ...parent, environmentId: "remote" }, delegated), false);
});

test("PM-072: opening a Bot restores an ordinary session or its main chat", async () => {
  const source = await fs.readFile(new URL("../overlay/apps/web/src/yotile-bots/SidebarSection.tsx", import.meta.url), "utf8");
  const start = source.indexOf("  async function open(bot: BotSummary)");
  const end = source.indexOf("  async function togglePin", start);
  assert.ok(start >= 0 && end > start);
  const code = stripTypeScriptTypes(source.slice(start, end));
  for (const [recent, bound, expected] of [
    ["unread", true, "unread"],
    ["ongoing", true, "ongoing"],
    [null, true, "main"],
    [null, false, "main"],
  ]) {
    const calls = [];
    const open = new Function("lastSessionTarget", "bind", "navigate", "waitForThreadShell", "refreshBots", "setError", "messageOf", [
      "const busy = false, local = 'local', setBusy = () => {};",
      code,
      "return open;",
    ].join("\n"))(
      async () => recent && { environmentId: "local", threadId: recent },
      async () => { calls.push("bind"); return { environmentId: "local", threadId: "main" }; },
      async ({ params }) => calls.push(params.threadId), async () => {}, async () => {},
      (error) => { if (error) assert.fail(error); }, String,
    );
    await open({ id: "bot", environmentId: bound ? "local" : null, threadId: bound ? "main" : null });
    assert.deepEqual(calls, bound ? [expected] : ["bind", expected]);
  }
});

test("PM-029: the header does not treat another session's wait or cached remote shell as running", async () => {
  const source = await fs.readFile(
    new URL("../overlay/apps/web/src/yotile-bots/BotHeader.tsx", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("function isOtherRunningSession");
  const end = source.indexOf("export function useHeaderBot", start);
  assert.ok(start >= 0 && end > start);
  const isOtherRunningSession = new Function(
    "sessionStatus",
    stripTypeScriptTypes(source.slice(start, end)) + "\nreturn isOtherRunningSession;",
  )((session) => session.hasPendingApprovals ? "approval" : "running");
  const local = { id: "main", environmentId: "local", runtime: { status: "running" } };
  const remote = { ...local, environmentId: "remote" };
  const counts = (session, connected = ["local", "remote"]) =>
    isOtherRunningSession(session, "local", "main", connected);
  assert.equal(counts(local), false);
  assert.equal(counts(remote), true);
  assert.equal(counts(remote, ["local"]), false);
  assert.equal(counts({ ...local, id: "other" }), true);
  assert.equal(counts({ ...remote, runtime: { status: "waiting" } }), false);
  assert.equal(counts({ ...remote, runtime: null, remoteWorking: true }), false);
  assert.equal(counts({ ...remote, blockedOnThreadWait: true }), false);
  assert.equal(counts({ ...remote, hasPendingApprovals: true }), false);
});

test("PM-030: exported topic actions use the native panel slots under custom themes", async () => {
  const source = await fs.readFile(
    new URL("../overlay/apps/web/src/yotile-bots/TopicControls.tsx", import.meta.url),
    "utf8",
  );
  const actions = source.slice(0, source.indexOf("<MenuPopup"));
  assert.match(actions, /data-panel-layout-controls/);
  assert.match(actions, /<Toggle\s/);
  assert.match(actions, /<MenuTrigger\s[^>]*data-slot="toggle"/);
  assert.doesNotMatch(actions, /<Button\s|<span[^>]*>\{label\}/);
});

test("PM-023: launch origin RPC failures remain eligible for lookup after cooldown", async () => {
  const source = await fs.readFile(
    new URL("../overlay/apps/web/src/yotile-bots/threadLaunchOrigins.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function readLaunchOrigin");
  assert.ok(start >= 0);
  const makeLoader = new Function(
    "runAtomCommand",
    "Date",
    "const appAtomRegistry = null, projectionRpc = null;" +
      'const scopedThreadKey = ({environmentId, threadId}) => environmentId + ":" + threadId;' +
      stripTypeScriptTypes(source.slice(start).replace(/^export /gm, "")) +
      "\nreturn { ensureThreadLaunchOrigins, launchOriginRetryDelayMs, getOrigins: () => origins };",
  );
  const ref = { environmentId: "local", threadId: "external" };
  const origin = { threadId: "bot-main" };
  const results = [
    () => ({ _tag: "Failure" }),
    () => { throw new Error("WebSocket disconnected"); },
    () => ({ _tag: "Success", value: { thread: { launchedFrom: origin } } }),
    () => ({ _tag: "Success", value: { thread: {} } }),
  ];
  let now = 0;
  let calls = 0;
  const { ensureThreadLaunchOrigins, launchOriginRetryDelayMs, getOrigins } = makeLoader(
    () => results[calls++](),
    { now: () => now },
  );
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(await ensureThreadLaunchOrigins([ref]), true);
    assert.equal(getOrigins().size, 0);
    assert.equal(await ensureThreadLaunchOrigins([ref]), true);
    assert.equal(calls, attempt);
    now += launchOriginRetryDelayMs;
  }
  assert.deepEqual(await Promise.all([
    ensureThreadLaunchOrigins([ref]),
    ensureThreadLaunchOrigins([ref]),
  ]), [false, false]);
  assert.equal(getOrigins().get("local:external"), origin);
  const noOrigin = { ...ref, threadId: "unrelated" };
  assert.equal(await ensureThreadLaunchOrigins([noOrigin]), false);
  assert.equal(getOrigins().get("local:unrelated"), null);
  assert.equal(await ensureThreadLaunchOrigins([ref, noOrigin]), false);
  assert.equal(calls, 4);
});

test("PM-027: workspace tile border flow is gated on attention, not activity", async () => {
  // The Chromium test covers behavior; this guards the exported overlay without browser dependencies.
  const source = await fs.readFile(
    new URL("../overlay/apps/web/src/yotile-bots/WorkspaceTilesSection.tsx", import.meta.url),
    "utf8",
  );
  const flow = /className="yotile-workspace-flow\b/g;
  const attentionFlow = /\{attention > 0 \? \(\s*<span\s+aria-hidden\s+className="yotile-workspace-flow\b/;
  assert.ok(attentionFlow.test(source), "border flow must render only for attention");
  assert.equal([...source.matchAll(flow)].length, 1);
});

test("PM-019: the mixed sidebar keeps pinned Bots first and missing memberships visible", () => {
  const spaces = [{ id: "work" }, { id: "personal" }];
  const bots = [
    { id: "personal-pin", spaceId: "personal", pinned: true },
    { id: "work-bot", spaceId: "work" },
    { id: "personal-bot", spaceId: "personal" },
    { id: "general-bot" },
  ];
  const rooms = [
    { id: "missing-space-room", spaceId: "removed" },
    { id: "personal-room", spaceId: "personal", pinned: true },
    { id: "work-room", spaceId: "work" },
    { id: "general-room", spaceId: null },
    { id: "archived-work-room", spaceId: "work", archived: true },
  ];
  const ids = (spaceId) => sidebarEntries(bots, rooms, spaces, spaceId).map((entry) =>
    entry.kind === "bot" ? entry.bot.id : entry.room.id,
  );
  assert.deepEqual(ids(null), [
    "personal-pin", "work-bot", "work-room", "personal-bot", "personal-room",
    "general-bot", "missing-space-room", "general-room",
  ]);
  assert.deepEqual(ids("work"), ["work-bot", "work-room"]);
  assert.deepEqual(ids("personal"), ["personal-pin", "personal-bot", "personal-room"]);
});

test("PM-020: sidebar preferences retain hidden Bot IDs across v2 upgrades", () => {
  const stored = {
    activeTab: "rooms",
    list: true,
    names: false,
    hidden: ["bot", null, "offline"],
    collapsed: true,
    activeSpaceId: "work",
  };
  const prefs = loadSidebarPreferences({
    getItem(key) {
      assert.equal(key, "yotile-bots.sidebar.v2");
      return JSON.stringify(stored);
    },
  });
  assert.deepEqual(prefs, {
    list: true,
    names: false,
    collapsed: true,
    activeSpaceId: "work",
    hidden: ["bot", "offline"],
  });
});

test("PM-026: sidebar defaults to named tiles without valid preferences", () => {
  for (const raw of [null, "{}", '{"list":false}', '{"list":"true"}', "null", "invalid JSON"]) {
    assert.equal(loadSidebarPreferences({ getItem: () => raw }).list, false);
  }
  for (const raw of [null, "{}", '{"names":"false"}', "invalid JSON"]) {
    assert.equal(loadSidebarPreferences({ getItem: () => raw }).names, true);
  }
  const unavailable = loadSidebarPreferences({
    getItem() {
      throw new Error("blocked storage");
    },
  });
  assert.equal(unavailable.list, false);
  assert.equal(unavailable.names, true);
});

test("PM-031: classic room rows show a topic, message, attachment or member fallback", async () => {
  const { roomSidebarPreview } = await import("../overlay/apps/web/src/yotile-bots/sidebarPreview.ts");
  const message = { senderType: "bot", senderName: "绘图助手", text: "**场地图**\n已更新。" };
  assert.equal(roomSidebarPreview(message, 2), "绘图助手: 场地图 已更新。");
  assert.equal(
    roomSidebarPreview({ ...message, senderType: "system", kind: "divider", text: "**布展**" }, 2),
    "New Topic: 布展",
  );
  assert.equal(roomSidebarPreview({ senderType: "system", kind: "divider", text: "" }, 2), "New Topic");
  assert.equal(roomSidebarPreview({ ...message, text: "", attachments: [{}] }, 1), "绘图助手: [Image attachment]");
  assert.equal(roomSidebarPreview({ ...message, text: "" }, 2), "2 members · Click to collaborate");
  assert.equal(roomSidebarPreview(null, 0), "Open room");
});

async function startDaemon(t, root, { env = {}, captureStderr = false } = {}) {
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      YOTILE_BOTS_LEGACY_PRIVATE_API: "1",
      YOTILE_BOTS_MAINTENANCE_CONFIG: path.join(path.dirname(root), "maintenance.json"),
      YOTILE_BOTS_PIPELINES_CONFIG: path.join(path.dirname(root), "pipelines.json"),
      YOTILE_ROUTINES_STATE_FILE: path.join(path.dirname(root), "routines-state.json"),
      YOTILE_ROUTINES_DISABLE_TIMER: "1",
      ...env,
      YOTILE_BOTS_DIR: root,
      YOTILE_BOTS_LOCAL_STATE: path.join(path.dirname(root), "local.json"),
      YOTILE_BOTS_PORT: "0",
    },
    stdio: ["ignore", "pipe", captureStderr ? "pipe" : "inherit"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exit;
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    exit.then(() => {
      throw Error("daemon exited before readiness" + (stderr ? ":\n" + stderr : ""));
    }),
  ]);
  lines.close();
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(line)[0] + "/bots";
  const call = (method, suffix = "", body, headers) =>
    fetch(url + suffix, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const rawCall = (method, suffix = "", headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = http.request(url + suffix, { method, headers }, (res) => {
        res.resume();
        res.once("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      });
      req.once("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  return { call, rawCall, child, exit, readStderr: () => stderr };
}
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
async function temporary(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "yotile-bots-smoke-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return temp;
}
async function projectFixture(t, { writes = true, sleep = false, seed } = {}) {
  const temp = await temporary(t);
  const root = path.join(temp, "bots");
  const [owner, reader, contributor, stranger, space] = Array.from({ length: 5 }, () => randomUUID());
  const tokens = {};
  for (const id of [owner, reader, contributor, stranger]) {
    tokens[id] = randomUUID();
    const dir = path.join(root, id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "bot.json"), JSON.stringify({ id, name: id, projects: [],
      spaceId: id === stranger ? space : null }));
    await fs.writeFile(path.join(dir, "INSTRUCTIONS.md"), "PRIVATE");
    await fs.writeFile(path.join(dir, "MEMORY.md"), "# Memory\n\n## Pinned\n- PRIVATE\n\n## Learned\n");
  }
  const spaces = path.join(root, "_spaces", space);
  await fs.mkdir(spaces, { recursive: true });
  await fs.writeFile(path.join(spaces, "space.json"), JSON.stringify({ id: space, name: "不同领域", color: "#667788", order: 1 }));
  await fs.writeFile(path.join(spaces, "SHARED.md"), "domain-secret");
  const local = {
    bots: Object.fromEntries(Object.keys(tokens).map((id) => [id, { environmentId: "local", threadId: "main-" + id, projectId: "native-" + id }])),
    projectPaths: {}, sync: { remote: "", autoSync: false }, deviceId: "mac-mini",
  };
  await seed?.({ root, owner, local });
  await fs.writeFile(path.join(temp, "local.json"), JSON.stringify(local));
  const { call } = await startDaemon(t, root, { env: {
    YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify(tokens), YOTILE_BOTS_PROJECT_WRITES: writes ? "1" : "0",
    YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1",
    YOTILE_BOTS_MEMORY_V1: sleep ? "1" : "0",
    YOTILE_BOTS_RULE_EDITORS: owner,
  } });
  async function api(id, method, route, body, status = method === "POST" && !route ? 201 : 200) {
    const query = method === "GET" ? `${route.includes("?") ? "&" : "?"}botId=${id}` : "";
    const result = await call(method, "/projects" + route + query,
      method === "GET" ? undefined : { botId: id, confirmed: true, ...body },
      { Authorization: "Bearer " + tokens[id] });
    const value = await result.json();
    assert.equal(result.status, status, `${method} ${route}: ${JSON.stringify(value)}`);
    return value;
  }
  const project = { id: randomUUID(), name: "新品", ownerBotId: owner,
    collaborators: [{ botId: reader, permission: "read" }, { botId: contributor, permission: "contribute" }] };
  const create = () => api(owner, "POST", "", { project, confirmAccess: true });
  return { root, temp, owner, reader, contributor, stranger, space, project, create,
    route: "/" + project.id, api, call, tokens };
}

test("V1 HTTP context intersects room audiences, isolates revocation and binds ACK to the sender", async (t) => {
  const { root, temp, owner, reader, stranger, call, tokens, create, route, api } = await projectFixture(t);
  const p = await create();
  const doc = route + "/documents/";
  const card = await api(owner, "GET", doc + "project");
  await api(owner, "PUT", doc + "project", { revision: card.revision, content: "PROJECT_ONLY" });
  const task = { id: randomUUID(), title: "陶瓷报价", date: localDateKey(), status: "active", detail: "核对釉面" };
  const status = await api(owner, "GET", doc + "state");
  await api(owner, "PUT", doc + "state", { revision: status.revision, entries: [task] });
  const botDir = path.join(root, owner);
  await fs.appendFile(path.join(botDir, "MEMORY.md"), "- 陶瓷报价 BOT_LEARNED\n");
  await fs.mkdir(path.join(botDir, "memory"));
  for (const [date, label] of [[localDateKey(), "TODAY_PRIVATE"], [offsetDateKey(-1), "YESTERDAY_PRIVATE"]])
    await fs.writeFile(path.join(botDir, "memory", date + ".md"), "- 陶瓷报价 " + label);
  const headers = (id) => id ? { Authorization: "Bearer " + tokens[id] } : undefined;
  async function request(method, suffix, body, id, expected = 200) {
    const response = await call(method, suffix, body, headers(id));
    const value = await response.json();
    assert.equal(response.status, expected, value.error);
    return value;
  }
  const input = { environmentId: "local", projectId: "native-" + owner, threadId: "main-" + owner,
    contextVersion: 1, contextEpoch: "a", messageId: randomUUID(), query: "新品陶瓷报价" };
  const turn = (extra, id = owner, expected = 200) => request("POST", "/" + owner + "/turn", { ...input, ...extra }, id, expected);
  const block = (value, kind) => value.context.blocks.find((b) => b.kind === kind);
  const ack = (value, id = owner, expected = 200) => request("POST", "/context/ack", { deliveryId: value.context.deliveryId }, id, expected);
  const publicTurn = await turn({}, null);
  assert.equal(publicTurn.context, undefined);
  assert.equal(publicTurn.recall, null);
  assert.doesNotMatch(publicTurn.instructions, /PRIVATE|PROJECT_ONLY|新品/);
  await turn({}, reader, 403);
  await turn({ projectId: p.id }, owner, 409);
  await turn({ signals: { primaryProjectId: input.projectId } }, owner, 400);
  const first = await turn();
  assert.equal(first.context.daemonReceipt, undefined);
  assert.match(block(first, "core").text, /PRIVATE/);
  assert.match(block(first, "project").text, /PROJECT_ONLY/);
  assert.match(block(first, "working").text, /核对釉面/);
  for (const phrase of [/BOT_LEARNED/, /TODAY_PRIVATE/, /YESTERDAY_PRIVATE/]) assert.match(first.recall, phrase);
  const retry = await turn();
  assert.equal(block(retry, "core").action, "replace");
  await ack(first, owner, 409);
  await ack(retry, reader, 403);
  await ack(retry);
  await ack(retry);
  await fs.appendFile(path.join(botDir, "memory", localDateKey() + ".md"), "\n- unrelated");
  const unchanged = await turn();
  assert.equal(block(unchanged, "core").action, "reuse");
  await ack(unchanged);
  const state = await api(owner, "GET", doc + "state");
  await api(owner, "PUT", doc + "state", { revision: state.revision, entries: [{ ...task, status: "done" }] });
  const cleared = await turn();
  assert.equal(block(cleared, "working").action, "clear");
  assert.doesNotMatch(await fs.readFile(path.join(temp, "local.json"), "utf8"), /PRIVATE|PROJECT_ONLY|陶瓷报价/);
  const remote = await turn({ environmentId: "remote", projectId: "yotile-bot-project-" + owner, threadId: "remote-thread", remote: true });
  assert.match(block(remote, "runtime").text, /远端/);
  assert.ok(!JSON.stringify(remote).includes(root));
  const pendingPrivate = await turn();
  const beforeSchedule = await fs.readFile(path.join(temp, "local.json"), "utf8");
  for (const [target, actor] of [
    [{}, owner],
    [{ remote: true, environmentId: "remote", projectId: "yotile-bot-project-" + owner,
      threadId: "yotile-bot-thread-" + owner }, owner],
    [{}, null],
  ]) {
    const schedule = await turn({ ...target, channel: "schedule" }, actor, 403);
    assert.match(schedule.error, /请通过 Bot 定时任务运行受控任务/);
    assert.deepEqual(Object.keys(schedule), ["error"]);
  }
  assert.equal(await fs.readFile(path.join(temp, "local.json"), "utf8"), beforeSchedule);
  await ack(pendingPrivate);

  const room = await request("POST", "/rooms", { memberBotIds: [owner, reader] }, owner, 201);
  const lane = { environmentId: "local", projectId: input.projectId, threadId: "yotile-room-lane-v2-" + room.id + "-" + owner };
  const roomRoute = "/rooms/" + room.id;
  await request("PUT", roomRoute + "/lanes/" + owner, lane, owner);
  const prepare = (id, extra, expected) => request("POST", roomRoute + "/prepare-turn",
    { ...input, ...lane, botId: owner, userMessageId: randomUUID(), ...extra }, id, expected);
  await request("PUT", roomRoute + "/lanes/" + owner, { ...lane, threadId: lane.threadId.replace("-v2-", "-") }, owner, 409);
  const shared = await prepare(owner);
  assert.match(block(shared, "project").text, /PROJECT_ONLY/);
  assert.doesNotMatch(JSON.stringify(shared), /PRIVATE|BOT_LEARNED|本目录记忆/);
  await ack(shared);
  const publish = (snapshot, userMessageId, status = 201) => request("POST", roomRoute + "/messages", {
    botId: owner, senderType: "bot", sourceThread: lane, text: "限定范围样本", replyReceipt: snapshot.replyReceipt,
    userMessageId, dedupeKey: "lane-run:" + userMessageId,
  }, owner, status);
  const messageId = randomUUID();
  const delivered = await prepare(owner, { userMessageId: messageId });
  await ack(delivered);
  await publish(delivered, messageId);
  assert.match(JSON.stringify(await request("GET", roomRoute, undefined, reader)), /限定范围样本/);
  await publish(delivered, "forged", 403);
  await request("POST", roomRoute + "/messages", { senderType: "bot", botId: owner, text: "伪造补发" }, owner, 409);
  await request("GET", roomRoute, undefined, null, 401);
  await request("GET", roomRoute, undefined, stranger, 403);
  assert.deepEqual((await request("GET", "/rooms", undefined, stranger)).rooms, []);
  const upload = await request("POST", roomRoute + "/media", {
    name: "old.txt", mimeType: "text/plain", dataUrl: "data:text/plain;base64,ZXBvY2g=",
  }, owner, 201);
  assert.equal((await call("GET", roomRoute + "/media/" + upload.mediaFile, undefined, headers(stranger))).status, 403);
  assert.equal((await call("GET", roomRoute + "/media/" + upload.mediaFile)).status, 401);
  const oldMessageId = randomUUID();
  const inFlight = await prepare(owner, { userMessageId: oldMessageId });
  await ack(inFlight);
  assert.match((await turn(lane, owner, 409)).error, /群聊线程/);
  const audienceRoute = await request("PATCH", roomRoute, { memberBotIds: [owner, reader, stranger] }, owner);
  assert.equal(audienceRoute.messages.length, 0);
  assert.equal((await prepare(owner, {}, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  await request("POST", roomRoute + "/messages", { senderType: "human", text: "stale", expectedAudienceEpoch: null }, owner, 409);
  await request("POST", roomRoute + "/messages", {
    senderType: "human", text: "rebind old attachment", expectedAudienceEpoch: audienceRoute.audienceEpoch, attachments: [upload],
  }, owner, 409);
  const newLane = { ...lane, threadId: lane.threadId + "-" + audienceRoute.audienceEpoch };
  await request("PUT", roomRoute + "/lanes/" + owner, newLane, owner);
  const newAudience = await prepare(owner, { ...newLane, expectedAudienceEpoch: audienceRoute.audienceEpoch });
  assert.doesNotMatch(newAudience.userPrompt, /限定范围样本/);
  assert.doesNotMatch(JSON.stringify(await request("GET", "/search?scope=rooms&q=" + encodeURIComponent("限定范围样本"), undefined, owner)), /限定范围样本/);
  await publish(inFlight, oldMessageId, 409);
  const narrowed = await request("PATCH", roomRoute, { memberBotIds: [owner, reader] }, owner);
  assert.equal(narrowed.messages.length, 0);
  await publish(inFlight, oldMessageId, 409);
  const oldAudienceLane = { ...lane, threadId: lane.threadId + "-" + narrowed.audienceEpoch, expectedAudienceEpoch: narrowed.audienceEpoch };
  await request("PUT", roomRoute + "/lanes/" + owner, oldAudienceLane, owner);
  const publishOldScope = (snapshot, messageId) => request("POST", roomRoute + "/messages", {
    botId: owner, senderType: "bot", sourceThread: oldAudienceLane, text: "stale scope", replyReceipt: snapshot.replyReceipt,
    userMessageId: messageId, dedupeKey: "lane-run:" + messageId, expectedAudienceEpoch: narrowed.audienceEpoch,
  }, owner, 409);
  const projectMessage = randomUUID();
  const projectDelivery = await prepare(owner, { ...oldAudienceLane, userMessageId: projectMessage, signals: { primaryProjectId: p.id } });
  await ack(projectDelivery);
  const otherRoute = "/" + randomUUID();
  const other = await api(owner, "POST", "", { project: { id: otherRoute.slice(1), name: "其他项目" } });
  const grant = (revision, collaborators) => api(owner, "PATCH", otherRoute, { revision,
    project: { collaborators }, confirmAccess: true });
  const readerGrant = [{ botId: reader, permission: "read" }];
  const granted = await grant(other.revision, readerGrant);
  assert.equal((await publishOldScope(projectDelivery, projectMessage)).error, "CONTEXT_ISOLATION_REQUIRED");
  const restored = await grant(granted.revision, []);
  assert.match((await publishOldScope(projectDelivery, projectMessage)).error, /缺少有效交付凭据/);
  assert.equal((await ack(projectDelivery, owner, 409)).error, "CONTEXT_SUPERSEDED");
  const oldProjectCard = await api(owner, "GET", doc + "project");
  assert.equal((await api(owner, "PUT", doc + "project", {
    revision: oldProjectCard.revision, content: oldProjectCard.content, deliveryId: projectDelivery.context.deliveryId,
  }, 409)).error, "CONTEXT_SUPERSEDED");
  await grant(restored.revision, readerGrant);
  const otherCard = await api(owner, "GET", otherRoute + "/documents/project");
  assert.equal((await prepare(owner, oldAudienceLane, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  // With the new project in the allowed set, use a fresh lane before associating a write.
  const divider = await request("POST", roomRoute + "/messages", { senderType: "system", kind: "divider", text: "新话题", expectedAudienceEpoch: narrowed.audienceEpoch }, owner, 201);
  const updatedLane = { ...lane, threadId: lane.threadId + "-" + divider.message.id, expectedAudienceEpoch: narrowed.audienceEpoch };
  await request("PUT", roomRoute + "/lanes/" + owner, updatedLane, owner);
  const roomWrite = await prepare(owner, { ...updatedLane, signals: { primaryProjectId: p.id } });
  const currentCard = await api(owner, "GET", doc + "project");
  const write = (delivery, status) => api(owner, "PUT", doc + "project", {
    revision: currentCard.revision, content: currentCard.content, deliveryId: delivery.context.deliveryId,
  }, status);
  await write(roomWrite, 409);
  await ack(roomWrite);
  await api(owner, "PUT", "/" + other.id + "/documents/project", {
    revision: otherCard.revision, content: "out of scope", deliveryId: roomWrite.context.deliveryId,
  }, 403);
  await write(roomWrite, 200);
  const pending = await prepare(owner, { ...updatedLane, signals: { primaryProjectId: other.id, relatedProjectIds: [p.id] } });
  await write(pending, 409);
  await write(roomWrite, 409);
  await ack(roomWrite, owner, 409);
  await ack(pending);
  await write(pending, 403);
  const aborted = await prepare(owner, { ...updatedLane, signals: { primaryProjectId: p.id } });
  await api(owner, "PUT", "/" + other.id + "/documents/project", {
    revision: otherCard.revision, content: "unacknowledged", deliveryId: aborted.context.deliveryId,
  }, 409);
  await prepare(owner, { ...updatedLane, contextVersion: null });
  await ack(aborted, owner, 409);
  await write(aborted, 409);
  await prepare(owner, { threadId: "forged" }, 409);
  await prepare(reader, {}, 403);
  await turn(lane, owner, 409);
  const freshRoom = await request("POST", "/rooms", { memberBotIds: [owner, stranger] }, owner, 201);
  const freshLane = { ...lane, threadId: "yotile-room-lane-v2-" + freshRoom.id + "-" + owner };
  await request("PUT", "/rooms/" + freshRoom.id + "/lanes/" + owner, freshLane, owner);
  const withheld = await request("POST", "/rooms/" + freshRoom.id + "/prepare-turn", { ...input, ...freshLane, botId: owner, userMessageId: randomUUID() }, owner);
  assert.doesNotMatch(JSON.stringify(withheld), /PRIVATE|PROJECT_ONLY|新品/);
  const readerTurn = { ...input, projectId: "native-" + reader, threadId: "main-" + reader };
  const earned = await request("POST", "/" + reader + "/turn", readerTurn, reader);
  await api(owner, "PATCH", route, { revision: p.revision, project: { collaborators: [] }, confirmAccess: true });
  assert.equal((await ack(earned, reader, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.equal((await prepare(owner, { ...updatedLane, contextEpoch: "changed", isolated: true }, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  const isolated = await request("POST", "/" + reader + "/turn", { ...readerTurn, threadId: "fresh-thread" }, reader);
  assert.doesNotMatch(JSON.stringify(isolated), /PROJECT_ONLY|新品/);
});

test("PM-054: room publish, ACK, and linked writes retire both credentials on lane mismatch", async (t) => {
  const { owner, reader, call, tokens, create, route, api, temp } = await projectFixture(t);
  const project = await create();
  const doc = route + "/documents/project";
  const card = await api(owner, "GET", doc);
  const headers = { Authorization: "Bearer " + tokens[owner] };
  async function request(method, route, body, status) {
    const response = await call(method, route, body, headers);
    const value = await response.json();
    assert.equal(response.status, status, value.error);
    return value;
  }
  for (const first of ["publish", "ack", "write"]) {
    const room = await request("POST", "/rooms", { memberBotIds: [owner, reader] }, 201);
    const roomRoute = "/rooms/" + room.id;
    const laneRoute = roomRoute + "/lanes/" + owner;
    const lane = { environmentId: "local", projectId: "native-" + owner, threadId: "yotile-room-lane-v2-" + room.id + "-" + owner };
    await request("PUT", laneRoute, lane, 200);
    const userMessageId = randomUUID();
    const turn = await request("POST", roomRoute + "/prepare-turn", { ...lane, userMessageId, botId: owner,
      contextVersion: 1, contextEpoch: "a", signals: { primaryProjectId: project.id } }, 200);
    const deliveryId = turn.context.deliveryId;
    const ack = (status) => request("POST", "/context/ack", { deliveryId }, status);
    const write = () => api(owner, "PUT", doc, { revision: card.revision, content: card.content, deliveryId }, 409);
    const publish = () => request("POST", roomRoute + "/messages", { botId: owner, senderType: "bot", text: "stale reply",
      dedupeKey: "lane-run:" + userMessageId, sourceThread: lane, userMessageId, replyReceipt: turn.replyReceipt }, 409);
    if (first !== "ack") await ack(200);
    await request("PUT", laneRoute, { ...lane, projectId: "moved-native" }, 200);
    const result = first === "publish" ? await publish() : first === "ack" ? await ack(409) : await write();
    assert.equal(result.error, "CONTEXT_ISOLATION_REQUIRED");
    await request("PUT", laneRoute, lane, 200);
    assert.match((await publish()).error, /缺少有效交付凭据/);
    assert.equal((await ack(409)).error, "CONTEXT_SUPERSEDED");
    assert.equal((await write()).error, "CONTEXT_SUPERSEDED");
    const key = sha256(JSON.stringify([lane.environmentId, lane.threadId]));
    const { contextV1 } = JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8"));
    assert.equal(contextV1.scopes[key], null);
    assert.deepEqual(contextV1.threads[key], { blocked: true });
  }
});

test("PM-054: authenticated private project additions reset context and invalidate old deliveries", async (t) => {
  const { root, temp, owner, tokens, call, create, api } = await projectFixture(t);
  const headers = { Authorization: "Bearer " + tokens[owner] };
  const receiver = { environmentId: "local", projectId: "native-" + owner, threadId: "main-" + owner };
  const input = { ...receiver, contextEpoch: "a", contextVersion: 1, query: "陶瓷报价" };
  const threadKey = sha256(JSON.stringify([receiver.environmentId, receiver.threadId]));
  async function request(method, route, body, status = 200) {
    const response = await call(method, route, body, headers);
    const value = await response.json();
    assert.equal(response.status, status, value.error);
    return value;
  }
  const turn = (extra) => request("POST", "/" + owner + "/turn", { ...input, ...extra });
  const ack = (turn, status) => request("POST", "/context/ack", { deliveryId: turn.context.deliveryId }, status);
  const ledger = async () => JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8")).contextV1;
  const blocks = (turn) => Object.fromEntries(turn.context.blocks.map((block) => [block.kind, block]));
  const assertRestored = (turn, project) => {
    const { core, working, project: focus, runtime, recall } = blocks(turn);
    assert.match(core.text, new RegExp(project.id));
    assert.equal(core.action, "replace");
    assert.equal(focus.action, "clear");
    assert.equal(working.action, "clear");
    assert.equal(runtime.action, "clear");
    assert.equal(recall.action, "append");
    assert.match(recall.text, /BOT_RECALL_FIXTURE/);
    assert.equal(turn.context.diagnostics.focus.primaryProjectId, null);
  };
  await fs.appendFile(path.join(root, owner, "MEMORY.md"), "- 陶瓷报价 BOT_RECALL_FIXTURE\n");
  const empty = await turn();
  await ack(empty);
  const firstScope = (await ledger()).scopes[threadKey];
  assert.deepEqual(firstScope.scopeMeta.projects, []);
  const pendingEmpty = await turn();
  const one = await create();
  assert.equal((await ack(pendingEmpty, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.deepEqual((await ledger()).scopes[threadKey], firstScope);
  const first = await turn();
  assertRestored(first, one);
  await ack(first);
  assert.equal((await ack(pendingEmpty, 409)).error, "CONTEXT_SUPERSEDED");

  const focused = await turn({ signals: { primaryProjectId: one.id } });
  assert.equal(blocks(focused).recall.action, "reuse");
  await ack(focused);
  const previous = await ledger();
  assert.equal(previous.threads[threadKey].focus.primaryProjectId, one.id);
  assert.ok(previous.threads[threadKey].seen.length > 0);
  const two = await api(owner, "POST", "", { project: { id: randomUUID(), name: "新项目" } });
  const next = await turn({ signals: { continuation: true } });
  assertRestored(next, two);
  assert.match(blocks(next).core.text, new RegExp(one.id));
  const changed = await ledger();
  assert.notEqual(changed.scopes[threadKey].scope, previous.scopes[threadKey].scope);
  assert.deepEqual(changed.scopes[threadKey].scopeMeta.projects.map(([id]) => id), [one.id, two.id].sort());
  const row = changed.threads[threadKey];
  assert.equal(row.focus, undefined);
  assert.equal(row.revisions, undefined);
  assert.equal(row.seen, undefined);
  assert.equal(row.acknowledged, null);
  assert.equal(row.sequence, next.context.deliveryId);
  assert.equal(row.pending.focus.primaryProjectId, null);
  const card = await api(owner, "GET", "/" + one.id + "/documents/project");
  assert.equal((await api(owner, "PUT", "/" + one.id + "/documents/project", {
    revision: card.revision, content: card.content, deliveryId: focused.context.deliveryId,
  }, 409)).error, "CONTEXT_SUPERSEDED");
  assert.equal((await ack(focused, 409)).error, "CONTEXT_SUPERSEDED");
  await ack(next);
  const unchanged = await turn();
  assert.ok(unchanged.context.blocks.every((block) => block.action === "reuse"));
});

test("PM-054: private project downgrades, removal, revocation, and ownership changes stay blocked", async (t) => {
  const { root, temp, owner, reader, contributor, space, tokens, call, api, create, route } = await projectFixture(t);
  let project = await create();
  const patch = async (change) => {
    project = await api(owner, "PATCH", route, { revision: project.revision, project: change,
      confirmAccess: true, confirmCrossSpace: true });
  };
  const readerGrant = { botId: reader, permission: "read" };
  const contributorGrant = { botId: contributor, permission: "contribute" };
  const both = [readerGrant, contributorGrant];
  const threads = {
    downgrade: [reader, "downgrade"], paused: [owner, "paused"], archived: [owner, "archived"],
    revoked: [reader, "revoked"], removed: [owner, "removed"], moved: [owner, "moved"], transferred: [reader, "transferred"],
  };
  async function prepare([actor, threadId], expected = 200) {
    const response = await call("POST", "/" + actor + "/turn", { environmentId: "local", threadId,
      projectId: "native-" + actor, contextVersion: 1, contextEpoch: "a" }, { Authorization: "Bearer " + tokens[actor] });
    const value = await response.json();
    assert.equal(response.status, expected, value.error);
    if (expected === 409) {
      assert.equal(value.error, "CONTEXT_ISOLATION_REQUIRED");
      const key = sha256(JSON.stringify(["local", threadId]));
      const { contextV1 } = JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8"));
      assert.deepEqual(contextV1.threads[key], { blocked: true });
      assert.equal(contextV1.scopes[key], null);
    }
    return value;
  }
  await prepare(threads.downgrade);
  await patch({ collaborators: [{ ...readerGrant, permission: "contribute" }, contributorGrant] });
  const promoted = await prepare(threads.downgrade);
  assert.equal(promoted.context.blocks[0].action, "replace");
  await patch({ collaborators: both });
  await prepare(threads.downgrade, 409);
  await prepare(threads.paused);
  await patch({ status: "paused" });
  await prepare(threads.paused, 409);
  await patch({ status: "active" });
  await prepare(threads.paused, 409);
  await prepare(threads.archived);
  await patch({ status: "archived" });
  await prepare(threads.archived, 409);
  await patch({ status: "active" });
  await prepare(threads.revoked);
  await patch({ collaborators: [contributorGrant] });
  await prepare(threads.revoked, 409);
  await patch({ collaborators: both });
  await prepare(threads.removed);
  const projectDir = path.join(root, "_projects", project.id);
  const movedDir = path.join(temp, project.id);
  await fs.rename(projectDir, movedDir);
  await prepare(threads.removed, 409);
  await fs.rename(movedDir, projectDir);
  await prepare(threads.removed, 409);
  await prepare(threads.moved);
  await patch({ spaceId: space });
  await prepare(threads.moved, 409);
  await prepare(threads.transferred);
  await patch({ ownerBotId: contributor, collaborators: [readerGrant] });
  await prepare(threads.transferred, 409);
});

test("PM-054: legacy private hashes require an exact match and blocked scopes stay blocked", async (t) => {
  const threadKey = (threadId) => sha256(JSON.stringify(["local", threadId]));
  const { temp, owner, tokens, call, create } = await projectFixture(t, { seed: ({ owner, local }) => {
    const access = JSON.stringify([true, null, null, null, []]);
    const oldScope = sha256(JSON.stringify(["private", null, owner, false, "native-" + owner, true, access, null, null, []]));
    local.contextV1 = { version: 1, threads: {}, scopes: {
      [threadKey("legacy-unchanged")]: oldScope,
      [threadKey("legacy-expanded")]: oldScope,
      [threadKey("previously-blocked")]: null,
    } };
  } });
  const ledger = async () => JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8")).contextV1;
  const initial = await ledger();
  async function prepare(threadId, status = 200, authenticated = true) {
    const response = await call("POST", "/" + owner + "/turn", { environmentId: "local", threadId,
      projectId: "native-" + owner, contextVersion: 1, contextEpoch: "new", isolated: true },
    authenticated ? { Authorization: "Bearer " + tokens[owner] } : undefined);
    const value = await response.json();
    assert.equal(response.status, status, value.error);
    if (status === 409) assert.equal(value.error, "CONTEXT_ISOLATION_REQUIRED");
  }
  await prepare("legacy-unchanged");
  const upgraded = await ledger();
  const sameKey = threadKey("legacy-unchanged");
  assert.equal(upgraded.scopes[sameKey].scope, initial.scopes[sameKey]);
  assert.equal(upgraded.scopes[sameKey].scopeMeta.authenticated, true);
  await prepare("legacy-unchanged", 409, false);
  assert.deepEqual(await ledger(), upgraded);
  await create();
  await prepare("legacy-unchanged");
  await prepare("legacy-expanded", 409);
  await prepare("previously-blocked", 409);
  const blocked = await ledger();
  assert.deepEqual(blocked.threads[threadKey("legacy-expanded")], { blocked: true });
  assert.equal(blocked.scopes[threadKey("legacy-expanded")], null);
  assert.equal(blocked.scopes[threadKey("previously-blocked")], null);
});

test("PM-054: private recall rechecks the issued scope across asynchronous authorization changes", async (t) => {
  const root = await temporary(t);
  const bot = { id: randomUUID(), name: "Fixture", spaceId: null };
  const botDir = path.join(root, bot.id);
  await fs.mkdir(botDir);
  await fs.writeFile(path.join(botDir, "MEMORY.md"), "# Memory\n\n## Pinned\n\n## Learned\n- 陶瓷报价 复核样本\n");
  const projects = ["one", "two"].map((name) => ({ id: randomUUID(), name, permission: "owner", status: "active",
    spaceId: null, ownerBotId: bot.id }));
  const access = { bot, privateAccess: true, accessScope: "authenticated-private", projects: [] };
  let ledger, gate, started;
  const context = createContextV1({ root, authorize: () => access, timeoutMs: 5000,
    load: () => ledger, save: (value) => { ledger = value; },
    semanticProvider: { async search({ documents }) {
      if (gate) {
        started.resolve();
        await gate.promise;
      }
      return documents.map(() => 1);
    } },
  });
  const input = { botId: bot.id, channel: "private", authenticated: true, environmentId: "local", threadId: "race",
    contextVersion: 1, contextEpoch: "a", query: "陶瓷报价" };
  const key = sha256(JSON.stringify([input.environmentId, input.threadId]));
  const pausePrepare = async (request = input) => {
    gate = Promise.withResolvers();
    started = Promise.withResolvers();
    const turn = context.prepare(request);
    await started.promise;
    return { turn, resume: () => { gate.resolve(); gate = null; } };
  };
  const initial = await context.prepare(input);
  const before = ledger.scopes[key];
  access.projects = [projects[0]];
  const overlapping = await pausePrepare();
  assert.throws(() => context.ack(initial.context.deliveryId), /CONTEXT_ISOLATION_REQUIRED/);
  overlapping.resume();
  const expanded = await overlapping.turn;
  assert.notEqual(ledger.scopes[key].scope, before.scope);
  assert.throws(() => context.ack(initial.context.deliveryId), /CONTEXT_SUPERSEDED/);

  const inFlight = await pausePrepare();
  access.projects = projects;
  inFlight.resume();
  await assert.rejects(inFlight.turn, /CONTEXT_ISOLATION_REQUIRED/);
  assert.equal(ledger.threads[key].blocked, undefined);
  assert.throws(() => context.ack(expanded.context.deliveryId), /CONTEXT_SUPERSEDED/);
  const current = await context.prepare(input);
  context.ack(current.context.deliveryId);
  assert.deepEqual(ledger.scopes[key].scopeMeta.projects.map(([id]) => id), projects.map(({ id }) => id).sort());

  access.projects = [projects[0]];
  const raceInput = { ...input, threadId: "revoked-during-prepare" };
  const old = await context.prepare(raceInput);
  const race = await pausePrepare(raceInput);
  access.projects = projects;
  assert.throws(() => context.ack(old.context.deliveryId), /CONTEXT_ISOLATION_REQUIRED/);
  access.projects = [projects[1]];
  race.resume();
  await assert.rejects(race.turn, /CONTEXT_ISOLATION_REQUIRED/);
  const raceKey = sha256(JSON.stringify([raceInput.environmentId, raceInput.threadId]));
  assert.equal(ledger.scopes[raceKey], null);
  assert.deepEqual(ledger.threads[raceKey], { blocked: true });
  access.projects = [projects[0]];
  await assert.rejects(context.prepare(raceInput), /CONTEXT_ISOLATION_REQUIRED/);
});

test("PM-054: private expansion requires the same receiver and a nonshrinking visible space set", async (t) => {
  const root = await temporary(t);
  const ids = [randomUUID(), randomUUID()];
  const space = { id: randomUUID() };
  for (const botId of ids) await fs.mkdir(path.join(root, botId));
  const base = { botId: ids[0], channel: "private", authenticated: true, environmentId: "local", projectId: "native" };
  let botSpace = space.id, visibleSpace = space;
  const context = createContextV1({ root, authorize: (who) => ({
    bot: { id: who.botId, name: "Fixture", spaceId: botSpace }, space: visibleSpace,
    privateAccess: who.channel === "private" && who.authenticated, accessScope: String(who.authenticated), projects: [],
  }) });
  for (const change of [{ botId: ids[1] }, { remote: true }, { projectId: "another-native" },
    { authenticated: false }, { channel: "room", roomId: "room" }]) {
    const input = { ...base, threadId: randomUUID() };
    await context.prepare(input);
    await assert.rejects(context.prepare({ ...input, ...change }), /CONTEXT_ISOLATION_REQUIRED/);
  }
  const domain = { ...base, threadId: "domain" };
  await context.prepare(domain);
  visibleSpace = null;
  await assert.rejects(context.prepare(domain), /CONTEXT_ISOLATION_REQUIRED/);
  const migrated = { ...base, threadId: "migrated" };
  await context.prepare(migrated);
  botSpace = randomUUID();
  await assert.rejects(context.prepare(migrated), /CONTEXT_ISOLATION_REQUIRED/);
});

test("PM-054: stored private grants must match their hash and a blocked ledger rejects stale deliveries", async (t) => {
  const root = await temporary(t);
  const bot = { id: randomUUID(), name: "Fixture", spaceId: null };
  await fs.mkdir(path.join(root, bot.id));
  const input = { botId: bot.id, channel: "private", authenticated: true, environmentId: "local",
    threadId: "stored-grants", contextVersion: 1 };
  const key = sha256(JSON.stringify([input.environmentId, input.threadId]));
  const project = { id: randomUUID(), name: "Fixture project", permission: "owner", status: "active", spaceId: null, ownerBotId: bot.id };
  const access = { bot, privateAccess: true, accessScope: "authenticated-private", projects: [project] };
  let ledger;
  const context = createContextV1({ root, authorize: () => access, load: () => ledger, save: (value) => { ledger = value; } });
  const first = await context.prepare(input);
  const deliveryId = first.context.deliveryId;
  const original = structuredClone(ledger);
  ledger.scopes[key] = null;
  assert.throws(() => context.ack(deliveryId, bot.id), /CONTEXT_ISOLATION_REQUIRED/);
  assert.equal(ledger.scopes[key], null);
  assert.deepEqual(ledger.threads[key], original.threads[key]);

  ledger = structuredClone(original);
  context.ack(deliveryId, bot.id);
  ledger.scopes[key] = null;
  assert.throws(() => context.validateAcknowledged(deliveryId, bot.id), /CONTEXT_ISOLATION_REQUIRED/);
  assert.equal(ledger.scopes[key], null);

  ledger = structuredClone(original);
  ledger.scopes[key].scopeMeta.projects = [];
  access.projects = [];
  await assert.rejects(context.prepare(input), /CONTEXT_ISOLATION_REQUIRED/);
  assert.equal(ledger.scopes[key], null);

  access.projects = [project];
  ledger = structuredClone(original);
  const boundary = ledger.scopes[key];
  const { scopeMeta } = boundary;
  scopeMeta.projects.push([...scopeMeta.projects[0]]);
  boundary.scope = sha256(JSON.stringify(["private", null, bot.id, false, null, true, access.accessScope, null, null, scopeMeta.projects]));
  await assert.rejects(context.prepare(input), /CONTEXT_ISOLATION_REQUIRED/);
  assert.equal(ledger.scopes[key], null);
});

test("V1 HTTP cutover verifies duplicates while authorized and suppresses revoked sources without focus", async (t) => {
  const id = randomUUID();
  const date = localDateKey();
  const daily = "memory/" + date + ".md";
  const line = "- 新品陶瓷报价 迁移前原文";
  const digest = (record) => sha256(JSON.stringify(record));
  const { root, owner, reader, call, tokens, api } = await projectFixture(t, { seed: async ({ root, owner, local }) => {
    const p = { schemaVersion: 1, id, name: "新品", slug: "新品", description: "", aliases: [],
      spaceId: null, ownerBotId: owner, status: "active", collaborators: [], resources: [] };
    const sourceFile = owner + "/" + daily;
    const sourceId = digest([sourceFile, line, 0]);
    const file = "_projects/" + id + "/" + daily;
    const record = { id: randomUUID(), date, source: "migration:" + sourceId, text: "新品陶瓷报价 项目记录" };
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, "_projects", id, "project.json"), JSON.stringify(p));
    await fs.writeFile(path.join(root, file), "# " + date + "\n\n- " + JSON.stringify(record) + "\n");
    await fs.mkdir(path.dirname(path.join(root, sourceFile)));
    await fs.writeFile(path.join(root, sourceFile), line + "\n- 新品陶瓷报价 同日未迁移记录\n");
    local.memoryV1 = { readMode: "project", paused: false, ledger: [{ sourceFile, sourceId, botId: owner, projectId: id, file,
      visibilityRevision: digest({ spaceId: null, ownerBotId: owner, ownerSpaceId: null, collaborators: [] }),
      targetId: record.id, targetRevision: digest(record) }] };
  } });
  const headers = { Authorization: "Bearer " + tokens[owner] };
  const run = async (threadId, query) => {
    const response = await call("POST", "/" + owner + "/turn", { environmentId: "local", projectId: "native-" + owner,
      threadId, contextVersion: 1, contextEpoch: "a", query }, headers);
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value.recall;
  };
  const initial = await run("cutover", "新品陶瓷报价");
  assert.match(initial, /项目记录/);
  assert.doesNotMatch(initial, /迁移前原文/);
  assert.match(await run("no-focus", "陶瓷报价"), /迁移前原文/);
  const oldRoute = "/" + owner + "/memory/notes/" + date;
  const old = await (await call("GET", oldRoute, undefined, headers)).json();
  assert.match(old.content, /同日未迁移记录/);
  assert.equal((await call("PUT", oldRoute, { content: "overwrite", revision: old.revision }, headers)).status, 409);
  assert.match(await fs.readFile(path.join(root, owner, daily), "utf8"), /迁移前原文/);
  const migrated = await api(owner, "GET", "/" + id + "/documents/daily/" + date);
  await fs.writeFile(path.join(root, migrated.path), "# " + date + "\n\n- " + JSON.stringify({ ...migrated.entries[0], text: "新品陶瓷报价 目标变更" }) + "\n");
  assert.match(await run("changed-target", "新品陶瓷报价"), /迁移前原文/);
  const before = await api(owner, "GET", "/" + id);
  await api(owner, "PATCH", "/" + id, { revision: before.revision, project: { ownerBotId: reader }, confirmAccess: true });
  for (const query of ["陶瓷报价", "新品陶瓷报价", "历史陶瓷报价"]) {
    assert.doesNotMatch((await run(randomUUID(), query)) ?? "", /迁移前原文|目标变更/);
  }
  for (const url of ["/search?scope=memory&q=", "/" + owner + "/memory/search?q="]) {
    const result = await call("GET", url + encodeURIComponent("陶瓷报价"), undefined, headers);
    assert.equal(result.status, 200);
    const hits = await result.text();
    assert.doesNotMatch(hits, /迁移前原文/);
    assert.match(hits, /同日未迁移记录/);
  }
});

test("V1 HTTP controlled rule edits, explicit Bot Pinned, and project Sleep recheck permissions and revisions", async (t) => {
  const { root, owner, reader, tokens, call, api, create, route } = await projectFixture(t, { sleep: true });
  await create();
  async function request(method, suffix, body, id, status = 200) {
    const response = await call(method, suffix, body, id ? { Authorization: "Bearer " + tokens[id] } : undefined);
    const value = await response.json();
    assert.equal(response.status, status, value.error);
    return value;
  }
  const manual = await request("GET", "/playbooks/dispatch");
  const edit = { confirmed: true, expectedRevision: manual.revision, content: manual.content + "\nTEST_MANUAL_BODY\n" };
  await request("PUT", "/playbooks/dispatch", edit, null, 401);
  await request("PUT", "/playbooks/dispatch", edit, reader, 403);
  await request("PUT", "/playbooks/dispatch", { ...edit, confirmed: false }, owner, 403);
  await request("PUT", "/playbooks/dispatch", edit, owner);
  await request("PUT", "/playbooks/dispatch", edit, owner, 409);
  await request("GET", "/playbooks/unknown", undefined, null, 404);
  assert.doesNotMatch(await fs.readFile(path.join(root, owner, "AGENTS.md"), "utf8"), /TEST_MANUAL_BODY/);
  const shared = await request("GET", "/playbooks/shared");
  await request("PUT", "/shared", { revision: shared.revision, content: "bypass" }, null, 401);
  await request("PUT", "/playbooks/shared", { ...edit, expectedRevision: shared.revision, content: "共享规范" }, owner);
  assert.match(await fs.readFile(path.join(root, owner, "AGENTS.md"), "utf8"), /共享规范/);
  const overview = await request("GET", "/" + owner + "/memory/overview", undefined, owner);
  const pin = { revision: overview.memoryRevision, fact: "本 Bot 私有偏好", confirmed: true, confirmPinned: true };
  const pinRoute = "/" + owner + "/memory/pinned";
  await request("PUT", pinRoute, pin, reader, 403);
  await request("PUT", pinRoute, { ...pin, confirmPinned: false }, owner, 403);
  assert.equal((await request("PUT", pinRoute, pin, owner)).added, true);
  assert.equal((await request("PUT", pinRoute, pin, owner)).added, false);
  assert.doesNotMatch(await fs.readFile(path.join(root, owner, "AGENTS.md"), "utf8"), /本 Bot 私有偏好/);
  const bot = await request("GET", "/" + owner, undefined, owner);
  const replacement = { revision: bot.revision, confirmed: true, memory: bot.memory.replace("本 Bot 私有偏好", "已确认的偏好") };
  await request("PATCH", "/" + owner, replacement, owner, 403);
  const saved = await request("PATCH", "/" + owner, { ...replacement, confirmPinned: true }, owner);
  assert.match(saved.memory, /已确认的偏好/);
  const memoryRoute = route + "/documents/memory";
  const memory = await api(owner, "GET", memoryRoute);
  await api(owner, "PUT", memoryRoute, { revision: memory.revision, content: memory.content + "\n- 临时经验 [expires: 2000-01-01]\n" });
  const sleepRoute = "/projects" + route + "/sleep";
  await request("GET", sleepRoute + "/preview?botId=" + reader, undefined, reader, 403);
  const preview = await request("GET", sleepRoute + "/preview?botId=" + owner, undefined, owner);
  assert.equal(preview.changed, true);
  const run = { botId: owner, revision: preview.revision, confirmed: true };
  await request("POST", sleepRoute + "/run", { ...run, revision: memory.revision }, owner, 409);
  assert.equal((await request("POST", sleepRoute + "/run", run, owner)).run.archivedExpired, 1);
  assert.equal((await request("GET", sleepRoute + "/status?botId=" + owner, undefined, owner)).lastRun.status, "succeeded");
});

test("PM-079: retired project chat routes leave project assets and ordinary turns in service", async (t) => {
  const fixture = hubFixture(t);
  const environmentId = "local", threadId = "ordinary-thread", projectId = randomUUID();
  const workspaceId = "ordinary-workspace", retiredWorkspaceId = "yotile-project-chat-" + randomUUID();
  const retiredThreadId = "yotile-project-chat-" + projectId + "-" + randomUUID();
  assert.equal(hasRetiredProjectChatId(retiredWorkspaceId), true);
  assert.equal(hasRetiredProjectChatId(workspaceId), false);
  const env = nativeThreads(fixture, "standalone", environmentId, [
    { threadId, projectId: workspaceId }, { threadId: retiredThreadId, projectId: workspaceId },
    { threadId: "retired-workspace-thread", projectId: retiredWorkspaceId },
  ]);
  const host = await startSQLite(fixture, "standalone", "standalone", env);
  const request = await pair(host.url);
  const { id: botId, revision } = await request("POST", "/bots", { name: "Project owner", environmentId }, 201);
  nativeWorkspace(host, workspaceId, botId);
  nativeWorkspace(host, retiredWorkspaceId, botId);
  const botRoute = "/bots/" + botId;
  await request("PATCH", botRoute, { revision, environmentId, threadId, projectId: workspaceId });
  await request("POST", "/bots/projects", { botId, confirmed: true, project: { id: projectId, name: "Project assets" } }, 201);

  const projectRoute = "/bots/projects/" + projectId;
  const asBot = "?botId=" + botId;
  assert.equal((await request("GET", projectRoute + asBot)).ownerBotId, botId);
  await request("GET", projectRoute + "/sessions" + asBot, undefined, 405);
  await request("POST", projectRoute + "/sessions/open", { botId, confirmed: true }, 405);
  await request("GET", "/bots/project-chats" + asBot, undefined, 404);
  await request("POST", "/bots/project-chats/" + projectId + "/pin", { botId, pinned: true, confirmed: true }, 404);
  const focus = botRoute + "/thread-focus";
  const rejected = async (method, route, body) => {
    assert.match((await request(method, route, body, 409)).error, /旧项目主聊已退役/);
  };
  for (const target of [
    { environmentId, threadId: retiredThreadId, projectId: workspaceId },
    { environmentId, threadId, projectId: retiredWorkspaceId },
  ]) {
    await rejected("POST", botRoute + "/turn", { ...target, contextVersion: 1 });
    await rejected("POST", botRoute + "/memory/remember", { ...target, requestId: randomUUID(), fact: "待核对记忆" });
    await rejected("GET", focus + "?" + new URLSearchParams(target));
    await rejected("PUT", focus, { ...target, mode: "project" });
  }
  await rejected("PUT", focus, { environmentId, threadId: retiredThreadId, mode: "none" });
  await rejected("PUT", focus, { environmentId, threadId: "retired-workspace-thread", mode: "none" });
  assert.deepEqual((await request("GET", focus)).focuses, []);

  await request("PUT", botRoute + "/thread-focus", { environmentId, threadId, mode: "project", projectId });
  const prepared = await request("POST", botRoute + "/turn", { environmentId, threadId,
    projectId: workspaceId, contextVersion: 1, query: "继续" });
  assert.equal(prepared.context.diagnostics.focus.primaryProjectId, projectId);
});

test("PM-074: ordinary Bot focus changes reset delivery while a live ACL revocation isolates", async (t) => {
  const fixture = hubFixture(t);
  const environmentId = "local", nativeProject = "ordinary-bot", threadId = "main";
  const target = { environmentId, threadId };
  const env = nativeThreads(fixture, "standalone", environmentId, [
    { threadId, projectId: nativeProject }, { threadId: "another", projectId: nativeProject },
    { threadId: "foreign-bot", projectId: "foreign" },
    { threadId: "archived", projectId: nativeProject, archivedAt: "2026-01-01" },
  ]);
  const host = await startSQLite(fixture, "standalone", "standalone", env);
  const { url } = host;
  const request = await pair(url);
  const { id: owner, revision } = await request("POST", "/bots", { name: "Focus Bot", environmentId }, 201);
  const { id: peer, revision: peerRevision } = await request("POST", "/bots", { name: "Peer", environmentId }, 201);
  const bot = "/bots/" + owner, focusPath = bot + "/thread-focus";
  const peerPath = "/bots/" + peer;
  const alias = path.join(host.home, "workspace-alias");
  await fs.symlink(path.join(host.bots, owner), alias);
  nativeWorkspace(host, nativeProject, owner, alias);
  nativeWorkspace(host, "foreign", peer);
  assert.match((await request("PATCH", peerPath, { ...target, projectId: nativeProject, revision: peerRevision }, 409)).error,
    /工作区与 Bot 家目录不一致/);
  assert.match((await request("PUT", peerPath + "/thread-focus", { ...target, mode: "none" }, 409)).error,
    /工作区与 Bot 家目录不一致/);
  await request("PATCH", bot, { ...target, projectId: nativeProject, revision });
  assert.match((await request("PATCH", peerPath, { ...target, projectId: nativeProject, revision: peerRevision }, 409)).error,
    /工作区已绑定其他 Bot/);
  assert.deepEqual((await request("GET", focusPath)).focuses, []);
  const project = async (botId, name, description) => {
    const id = randomUUID();
    await request("POST", "/bots/projects", { botId, confirmed: true, project: { id, name, description } }, 201);
    return id;
  };
  const a = await project(owner, "甲项目", "focus-secret-a");
  const b = await project(owner, "乙项目", "focus-secret-b");
  const hidden = await project(peer, "外部项目", "other-bot-secret");
  const set = (mode, projectId, status, change) => request("PUT", focusPath, { ...target, ...change, mode, projectId }, status);
  const turn = (query, signals, status, receiver = target) => request("POST", bot + "/turn", { ...receiver, projectId: nativeProject,
    contextVersion: 1, contextEpoch: "fixed", query, signals }, status);
  const ack = (turn, status) => request("POST", "/bots/context/ack", { botId: owner, deliveryId: turn.context.deliveryId }, status);
  const block = (turn) => turn.context.blocks.find(({ kind }) => kind === "project");

  assert.equal((await callSQLite(url, "GET", focusPath)).status, 401);
  assert.equal((await callSQLite(url, "PUT", focusPath, { ...target, mode: "none" })).status, 401);
  assert.equal((await callSQLite(url, "PUT", focusPath, { ...target, mode: "none" }, { Origin: "https://untrusted.test" })).status, 403);
  assert.deepEqual((await request("GET", focusPath)).focuses, []);
  await set("invalid", null, 400);
  await set("project", undefined, 400);
  await set("auto", a, 400);
  await set("project", hidden, 403);
  await set("project", randomUUID(), 403);
  await set("auto", null, 400, { threadId: "../main" });
  await set("auto", null, 409, { environmentId: "foreign" });
  for (const threadId of ["yotile-room-lane-old", "foreign-bot", "archived", "missing"])
    await set("auto", null, 409, { threadId });

  const initial = await turn("乙项目");
  assert.match(block(initial).text, /focus-secret-b/);
  await ack(initial);
  await set("none", null, 400, { expectedVersion: -1 });
  const first = await set("project", a, 200, { expectedVersion: 0 });
  assert.equal(first.version, 1);
  assert.equal(first.accessible, true);
  assert.equal(first.projectName, "甲项目");
  assert.equal((await set("none", null, 409, { expectedVersion: 0 })).code, "VERSION_CONFLICT");
  assert.equal((await set("project", a, 409, { expectedVersion: 0 })).code, "VERSION_CONFLICT");
  assert.deepEqual(await set("project", a), first);
  assert.equal((await ack(initial, 409)).error, "CONTEXT_SUPERSEDED");
  const locked = await turn("乙项目", { primaryProjectId: b, relatedProjectIds: [b] });
  assert.equal(block(locked).action, "replace");
  assert.match(block(locked).text, /focus-secret-a/);
  assert.doesNotMatch(block(locked).text, /focus-secret-b/);
  await ack(locked);
  const memoryRoute = bot + "/memory/remember";
  const fact = { ...target, projectId: nativeProject, requestId: randomUUID(), fact: "待核对记忆" };
  const intent = await request("POST", memoryRoute, fact);
  assert.equal(intent.status, "confirm");
  assert.equal((await set("project", b)).version, 2);
  await request("POST", memoryRoute, { ...fact, scope: a, confirmation: intent.confirmation, confirmed: true }, 409);
  const cardRoute = "/bots/projects/" + a + "/documents/project";
  const card = await request("GET", cardRoute + "?botId=" + owner);
  const staleWrite = await request("PUT", cardRoute, { botId: owner, confirmed: true, content: card.content,
    revision: card.revision, deliveryId: locked.context.deliveryId }, 409);
  assert.equal(staleWrite.error, "CONTEXT_SUPERSEDED");
  const replaced = await turn("继续甲项目");
  assert.equal(block(replaced).action, "replace");
  assert.match(block(replaced).text, /focus-secret-b/);
  await ack(replaced);
  assert.equal((await set("none")).version, 3);
  const cleared = await turn("乙项目", { primaryProjectId: b });
  assert.equal(block(cleared).action, "clear");
  assert.doesNotMatch(JSON.stringify(cleared), /focus-secret-[ab]/);
  await ack(cleared);
  assert.equal((await set("project", b)).version, 4);
  const pending = await turn("乙项目");
  assert.equal((await set("auto")).version, 5);
  assert.equal((await ack(pending, 409)).error, "CONTEXT_SUPERSEDED");
  const auto = await turn("继续", { continuation: true, referencedProjectId: b });
  assert.equal(auto.context.diagnostics.focus.primaryProjectId, null);
  await ack(auto);
  assert.equal((await turn("甲项目")).context.diagnostics.focus.primaryProjectId, a);
  const unusedTarget = { ...target, threadId: "another" };
  await set("project", a, 200, unusedTarget);
  assert.deepEqual((await request("GET", focusPath)).focuses.map(({ threadId }) => threadId), ["another", "main"]);
  assert.equal((await request("GET", focusPath + "?environmentId=local")).focuses.length, 2);
  await request("GET", focusPath + "?environmentId=other", undefined, 503);
  assert.deepEqual((await request("GET", "/bots/" + peer + "/thread-focus")).focuses, []);
  assert.equal((await set("project", a)).version, 6);
  const beforeTransfer = await turn("甲项目");
  await ack(beforeTransfer);
  const projectRoute = "/bots/projects/" + a;
  const current = await request("GET", projectRoute + "?botId=" + owner);
  await request("PATCH", projectRoute, { botId: owner, revision: current.revision, confirmed: true, confirmAccess: true,
    project: { ownerBotId: peer, collaborators: [] } });
  const stale = (await request("GET", focusPath)).focuses.find((row) => row.threadId === threadId);
  assert.equal(stale.accessible, false);
  assert.equal(stale.projectName, null);
  const unused = await turn("乙项目", undefined, 200, unusedTarget);
  assert.equal(unused.context.diagnostics.focus.reason, "unavailable");
  assert.equal(block(unused).action, "clear");
  assert.doesNotMatch(JSON.stringify(unused), /focus-secret-a|focus-secret-b/);
  const rejected = await turn("继续甲项目", undefined, 409);
  assert.equal(rejected.error, "CONTEXT_ISOLATION_REQUIRED");
  assert.doesNotMatch(JSON.stringify(rejected), /focus-secret-a/);
  assert.equal((await ack(beforeTransfer, 409)).error, "CONTEXT_SUPERSEDED");
});

test("PM-077: thread-only bindings and turns must match the live Bot workspace", async (t) => {
  const fixture = hubFixture(t);
  const target = { environmentId: "local", threadId: "main" };
  const env = nativeThreads(fixture, "standalone", target.environmentId, [{ ...target, projectId: "native" }]);
  const host = await startSQLite(fixture, "standalone", "standalone", env);
  const request = await pair(host.url);
  const create = (name) => request("POST", "/bots", { name, environmentId: target.environmentId }, 201);
  const owner = await create("Owner"), peer = await create("Peer");
  const bot = "/bots/" + owner.id;
  nativeWorkspace(host, "native", owner.id);
  assert.match((await request("PATCH", "/bots/" + peer.id, { ...target, revision: peer.revision }, 409)).error, /家目录不一致/);
  const bound = await request("PATCH", bot, { ...target, revision: owner.revision });
  assert.equal(bound.projectId, null);
  const turn = (status) => request("POST", bot + "/turn", { ...target, contextVersion: 1 }, status);
  assert.ok((await turn(200)).context.deliveryId);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(host.home, "t3.sqlite"));
  try { db.prepare("UPDATE projection_projects SET workspace_root = ?").run(path.join(host.bots, peer.id)); }
  finally { db.close(); }
  assert.match((await turn(409)).error, /家目录不一致/);
  const retiredProject = "yotile-project-chat-workspace";
  nativeWorkspace(host, retiredProject, owner.id);
  const projection = new DatabaseSync(path.join(host.home, "t3.sqlite"));
  try { projection.prepare("UPDATE orchestration_v2_projection_threads SET project_id = ?").run(retiredProject); }
  finally { projection.close(); }
  assert.match((await turn(409)).error, /旧项目主聊已退役/);
});

test("PM-077: V1 inherits a pre-routing revocation without importing the old delivery", async (t) => {
  const root = await temporary(t);
  const bot = { id: randomUUID(), name: "Fixture", spaceId: null };
  await fs.mkdir(path.join(root, bot.id));
  const project = { id: randomUUID(), name: "Old project", permission: "owner", status: "active", spaceId: null, ownerBotId: bot.id };
  const authorize = (projects) => () => ({ bot, accessScope: "fixture", privateAccess: true, projects });
  let sourceLedger;
  const source = createContextV1({ root, authorize: authorize([project]), load: () => sourceLedger, save: (next) => { sourceLedger = next; } });
  const input = { botId: bot.id, channel: "private", authenticated: true, environmentId: "target", threadId: "old-thread",
    projectId: "native", contextVersion: 1, contextEpoch: "first" };
  const old = await source.prepare({ ...input, remote: true });
  let projects = [];
  const owner = createContextV1({ root, authorize: () => authorize(projects)() });
  await assert.rejects(owner.prepare(input, { previousContext: sourceLedger }), /CONTEXT_ISOLATION_REQUIRED/);
  projects = [project];
  await assert.rejects(owner.prepare(input), /CONTEXT_ISOLATION_REQUIRED/);
  assert.throws(() => owner.ack(old.context.deliveryId, bot.id), { status: 409 });
  const sameGrants = createContextV1({ root, authorize: authorize(projects) });
  const current = await sameGrants.prepare(input, { previousContext: sourceLedger });
  assert.equal(current.context.blocks.find(({ kind }) => kind === "core").reason, "new");
  assert.throws(() => sameGrants.ack(old.context.deliveryId, bot.id), { status: 409 });
  const prepared = createContextV1({ root, authorize: authorize([]) });
  await prepared.prepare(input);
  await assert.rejects(prepared.prepare(input, { previousContext: sourceLedger }), /CONTEXT_ISOLATION_REQUIRED/);
  await assert.rejects(prepared.prepare(input), /CONTEXT_ISOLATION_REQUIRED/);
});

test("PM-085: remote focus checks the owner's current workspace and cannot fall back when the owner disconnects", async (t) => {
  const fixture = hubFixture(t);
  const thread = { environmentId: "owner", threadId: "main", projectId: "native" };
  const hub = await startSQLite(fixture, "hub", "hub", nativeThreads(fixture, "hub", "hub", [thread]));
  const device = issue(hub.filename, "Owner");
  const agent = await startSQLite(fixture, "owner", "agent", {
    ...nativeThreads(fixture, "owner", thread.environmentId, [thread]),
    YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token,
  });
  const local = await pair(hub.url), remote = await pair(agent.url);
  const { id } = await local("POST", "/bots", { name: "Focus", environmentId: "hub" }, 201);
  const bot = "/bots/" + id, focus = bot + "/thread-focus";
  const native = { ...thread, environmentId: "hub" };
  for (const [host, sign, binding] of [[hub, local, native], [agent, remote, thread]]) {
    nativeWorkspace(host, thread.projectId, id);
    await sign("PATCH", bot, { ...binding, revision: (await sign("GET", bot)).revision });
  }
  const own = await local("PUT", focus, { environmentId: "hub", threadId: thread.threadId, mode: "none" });
  const target = { environmentId: thread.environmentId, threadId: thread.threadId, mode: "auto", expectedVersion: 0 };
  const row = await local("PUT", focus, target);
  assert.equal(row.hostId, device.id);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(agent.home, "t3.sqlite"));
  try { db.prepare("UPDATE projection_projects SET workspace_root=?").run(agent.home); }
  finally { db.close(); }
  const change = { ...target, mode: "none", expectedVersion: row.version };
  assert.match((await local("PUT", focus, change, 409)).error, /家目录不一致/);
  await agent.stop();
  assert.equal((await local("PUT", focus, change, 503)).code, "THREAD_FOCUS_HOST_OFFLINE");
  assert.deepEqual((await local("GET", focus)).focuses, [own]);
  assert.deepEqual((await local("GET", focus + "?environmentId=owner")).focuses, [row]);
});

for (const sourceBound of [false, true]) test("PM-086: focus relay cannot claim another paired device's environment (source bound: " + sourceBound + ")", async (t) => {
  const fixture = hubFixture(t);
  const target = { environmentId: "owner", threadId: "main" };
  const hub = await startSQLite(fixture, "hub", "hub", nativeThreads(fixture, "hub", "hub", []));
  const source = issue(hub.filename, "Source"), owner = issue(hub.filename, "Owner");
  const local = await pair(hub.url);
  const { id } = await local("POST", "/bots", { name: "Focus ownership", environmentId: "hub" }, 201);
  const bot = "/bots/" + id, focus = bot + "/thread-focus";
  const projectId = "yotile-bot-project-" + id;
  const agent = (name, device) => startSQLite(fixture, name, "agent", {
    ...nativeThreads(fixture, name, name, [{ threadId: target.threadId, projectId }]),
    YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token,
  });
  const sourceAgent = await agent("source", source), ownerAgent = await agent("owner", owner);
  const signSource = await pair(sourceAgent.url), signOwner = await pair(ownerAgent.url);
  const bind = async (host, sign, environmentId) => {
    nativeWorkspace(host, projectId, id);
    await sign("PATCH", bot, { environmentId, projectId, revision: (await sign("GET", bot)).revision });
  };
  await bind(ownerAgent, signOwner, target.environmentId);
  const token = randomUUID();
  await fs.writeFile(path.join(hub.home, "local.json.identities"), JSON.stringify({ [id]: sha256(token) }), { mode: 0o600 });
  const authorization = "Bearer " + token;
  const put = (receiver, nativeEnvironmentId, includeProof = true) => callSQLite(hub.url, "POST", "/hub/v1/mutate", {
    request: { method: "PUT", url: focus, authorization, contentType: "application/json", nativeEnvironmentId,
      ...(includeProof && { threadFocusTarget: { ...receiver, projectId } }),
      body: Buffer.from(JSON.stringify({ ...receiver, mode: "none", expectedVersion: 0 })).toString("base64") },
  }, source.header);
  const rejected = async (pending, status, reason) => {
    const { status: outer, body } = await pending;
    const response = outer === 200 ? JSON.parse(Buffer.from(body.body, "base64")) : body;
    assert.equal(outer === 200 ? body.status : outer, status, JSON.stringify(response));
    if (typeof reason === "string") assert.equal(response.code, reason);
    else assert.match(response.error, reason);
    assert.deepEqual((await signSource("GET", focus)).focuses, []);
  };
  if (sourceBound) await bind(sourceAgent, signSource, "source");
  else await rejected(put({ ...target, environmentId: "source" }, "source"), 503, "THREAD_FOCUS_HOST_UNVERIFIED");
  const conflict = /Agent 环境与 Hub 登记不一致/;
  await rejected(put(target, target.environmentId), 409, conflict);
  await rejected(put(target, "source"), 400, /Invalid Agent thread environment/);
  const legitimate = await signSource("PUT", focus, { ...target, mode: "auto", expectedVersion: 0 });
  assert.equal(legitimate.hostId, owner.id);
  await ownerAgent.stop();
  await rejected(put(target, target.environmentId), 409, conflict);
  await rejected(put(target, "source", false), 503, "THREAD_FOCUS_HOST_OFFLINE");
  assert.deepEqual((await local("GET", focus + "?environmentId=owner")).focuses, [legitimate]);
});

test("PM-078: Agent turns authorize before reporting T3 state and adopt a verified thread-only binding", async (t) => {
  const fixture = hubFixture(t);
  const environmentId = "agent";
  const target = { environmentId, threadId: "owner-thread" };
  const peerTarget = { environmentId, threadId: "peer-thread" };
  const hub = await startSQLite(fixture, "hub", "hub");
  const device = issue(hub.filename, "Legacy Agent");
  const signHub = await pair(hub.url);
  const { id: peer } = await signHub("POST", "/bots", { name: "Peer", environmentId }, 201);
  const native = nativeThreads(fixture, "agent", environmentId, [
    { ...target, projectId: "owner-project" }, { ...peerTarget, projectId: "peer-project" },
  ]);
  const agentHome = path.join(fixture.root, "agent");
  const agentEnv = { ...native, YOTILE_BOTS_HUB_URL: hub.url, YOTILE_BOTS_HUB_TOKEN: device.token };
  const initial = await startSQLite(fixture, "agent", "agent", agentEnv);
  const code = sha256(randomUUID());
  await fs.writeFile(path.join(agentHome, "local.json.pair"), JSON.stringify({ hash: sha256(code), expires: Date.now() + 60_000 }), { mode: 0o600 });
  const scoped = await pair(initial.url, code);
  assert.deepEqual((await scoped("GET", "/bots/device/session")).botIds, [peer]);

  const { id: owner } = await signHub("POST", "/bots", { name: "Owner", environmentId }, 201);
  const token = randomUUID(), peerToken = randomUUID();
  await fs.writeFile(path.join(hub.home, "local.json.identities"), JSON.stringify({ [owner]: sha256(token), [peer]: sha256(peerToken) }), { mode: 0o600 });
  const bot = "/bots/" + owner;
  const route = bot + "/turn";
  const input = (thread = target) => ({ ...thread, contextVersion: 1 });
  nativeWorkspace(initial, "owner-project", owner);
  nativeWorkspace(initial, "peer-project", peer);
  const missing = { ...target, threadId: "missing" };
  for (const thread of [missing, peerTarget, target]) {
    assert.deepEqual(await scoped("POST", route, input(thread), 403), { error: "设备未获此 Bot 授权" });
    const invalid = await callSQLite(initial.url, "POST", route, input(thread), { Authorization: "Bearer " + randomUUID() });
    assert.equal(invalid.status, 401);
    assert.deepEqual(invalid.body, { error: "需要有效的本机项目凭据" });
    const wrongBot = await callSQLite(initial.url, "POST", route, input(thread), { Authorization: "Bearer " + peerToken });
    assert.equal(wrongBot.status, 403);
    assert.deepEqual(wrongBot.body, { error: "凭据与 Bot 身份不匹配" });
  }
  const auth = { Authorization: "Bearer " + token };
  for (const [thread, error] of [[missing, "本机无可用的会话"], [peerTarget, "本机 T3 工作区与 Bot 家目录不一致"]]) {
    const result = await callSQLite(initial.url, "POST", route, input(thread), auth);
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { error });
  }

  await initial.stop();
  const stateFile = path.join(agentHome, "local.json");
  const state = JSON.parse(await fs.readFile(stateFile, "utf8"));
  state.bots = { ...state.bots, [owner]: { ...target, projectId: null }, [peer]: { ...target, projectId: null } };
  await fs.writeFile(stateFile, JSON.stringify(state));
  const agent = await startSQLite(fixture, "agent", "agent", agentEnv);
  const authorized = await pair(agent.url);
  const hubHost = async () => JSON.parse(await fs.readFile(path.join(hub.home, "local.json"), "utf8")).hubHosts?.[device.id];
  assert.equal((await hubHost())?.bots?.[owner], undefined);
  await authorized("POST", route, input({ ...target, environmentId: "other-host" }), 503);
  assert.equal((await hubHost())?.bots?.[owner], undefined);
  assert.match((await authorized("POST", "/bots/" + peer + "/turn", input(), 409)).error, /家目录不一致/);
  assert.equal((await hubHost())?.bots?.[peer], undefined);
  assert.ok((await authorized("POST", route, { threadId: target.threadId, contextVersion: 1 })).context.deliveryId);
  assert.deepEqual((await hubHost()).bots[owner], { ...target, projectId: null });
  assert.ok((await authorized("POST", route, input())).context.deliveryId);
});

test("PM-073: SQLite daemon sees owner CLI rules in warmed HTTP and turn caches without a restart", async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "bots"), filename = path.join(temp, "yotile.db");
  const owner = randomUUID(), token = randomUUID();
  const nativeProject = "yotile-bot-project-" + owner;
  const env = { HOME: temp, PATH: process.env.PATH, YOTILE_BOTS_MODE: "standalone",
    YOTILE_BOTS_DIR: root, YOTILE_BOTS_DB_PATH: filename, YOTILE_BOTS_COMPAT_MIRROR: "1" };
  const { Repository, jsonDocument } = await import("../daemon/storage/repository.mjs");
  const { SQLiteAdapter } = await import("../daemon/storage/sqlite-adapter.mjs");
  const repo = new Repository(new SQLiteAdapter(filename));
  try {
    repo.changeDocuments({ actor: "test:owner", initialize: true, changes: [
      jsonDocument(owner + "/bot.json", { id: owner, name: "Rule fixture", projects: [] }),
      { key: owner + "/INSTRUCTIONS.md", kind: "text", content: "Fixture instructions" },
      { key: owner + "/MEMORY.md", kind: "text", content: "# Memory\n\n## Pinned\n\n## Learned\n" },
    ] });
  } finally { repo.close(); }
  await fs.writeFile(path.join(temp, "local.json"), JSON.stringify({
    bots: { [owner]: { environmentId: "local", projectId: nativeProject } }, projectPaths: {},
  }));
  const { call } = await startDaemon(t, root, { env: { ...env, YOTILE_BOTS_STORAGE: "sqlite",
    YOTILE_BOTS_PROJECT_WRITES: "1", YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [owner]: token }),
    YOTILE_BOTS_RULE_EDITORS: owner, YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1", YOTILE_BOTS_T3_DB_PATH: path.join(temp, "t3.sqlite") } });
  async function request(method, route, body, status = 200, headers) {
    const response = await call(method, route, body, headers);
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    return result;
  }
  const auth = { Authorization: "Bearer " + token };
  const turn = () => request("POST", "/" + owner + "/turn", {
    environmentId: "local", projectId: nativeProject, threadId: "rules-fixture", contextVersion: 1, contextEpoch: "rules",
  }, 200, auth);
  const core = (turn) => turn.context.blocks.find(({ kind }) => kind === "core");
  const shared = await request("GET", "/shared");
  const manual = await request("GET", "/playbooks/dispatch");
  await request("PUT", "/shared", { confirmed: true, revision: shared.revision, content: "拒绝未授权共享写入" }, 401);
  await request("PUT", "/playbooks/dispatch", { confirmed: true, expectedRevision: manual.revision, content: manual.content }, 401);
  const initial = await turn();
  assert.match(core(initial).text, /dispatch Dispatch and recovery/);
  await request("POST", "/context/ack", { deliveryId: initial.context.deliveryId }, 200, auth);
  const warmed = await turn();
  assert.equal(core(warmed).action, "reuse");
  await request("POST", "/context/ack", { deliveryId: warmed.context.deliveryId }, 200, auth);

  const sharedText = "CLI 全局规则\n";
  const playbookText = "---\nid: dispatch\nname: CLI 派活\ntrigger: 新任务\n---\n仅按需读取的手册正文\n";
  const write = (command, revision, content, ...args) => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, "yotile-admin.mjs"), command, "--confirm", "--expected-revision", revision,
      "--content-file", "-", ...args], { env, input: content, encoding: "utf8" }));
  const updatedShared = write("update-shared", shared.revision, sharedText);
  const updatedManual = write("update-playbook", manual.revision, playbookText, "--id", "dispatch");
  const next = core(await turn());
  assert.equal(next.action, "replace");
  assert.match(next.text, /CLI 全局规则/);
  assert.match(next.text, /dispatch CLI 派活：新任务/);
  assert.doesNotMatch(next.text, /仅按需读取的手册正文|dispatch Dispatch and recovery/);
  assert.deepEqual(await request("GET", "/shared"), { ...shared, content: sharedText, revision: updatedShared.revision });
  assert.deepEqual(await request("GET", "/playbooks/dispatch"), { id: "dispatch", name: "CLI 派活", trigger: "新任务",
    content: playbookText, revision: updatedManual.revision });
  const agents = await fs.readFile(path.join(root, owner, "AGENTS.md"), "utf8");
  assert.match(agents, /CLI 全局规则/);
  assert.match(agents, /dispatch CLI 派活：新任务/);
});

test("V1 projects: fail closed on missing credentials, disabled writes, scope changes and legacy edits", async (t) => {
  const { root, call, owner, stranger, project, api, tokens } = await projectFixture(t, { writes: false });
  const url = `/projects?botId=${owner}`;
  assert.equal((await call("GET", url)).status, 401);
  assert.equal((await call("GET", url, undefined, { Authorization: "Bearer " + tokens[stranger] })).status, 403);
  const preflight = await call("OPTIONS", url, undefined, { Origin: "t3code://app", "Sec-Fetch-Site": "cross-site" });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/i);
  assert.equal((await call("OPTIONS", url, undefined, { Origin: "https://example.org" })).status, 403);
  assert.equal((await api(owner, "GET", "")).writesEnabled, false);
  await api(owner, "POST", "", { project, confirmAccess: true }, 403);
  await assert.rejects(fs.stat(path.join(root, "_projects")), { code: "ENOENT" });
  const dir = path.join(root, owner);
  await fs.writeFile(path.join(dir, "STATE.md"), "PRIVATE STATE");
  await fs.appendFile(path.join(dir, "MEMORY.md"), "- PRIVATE LEARNED\n");
  const auth = (id) => ({ Authorization: "Bearer " + tokens[id] });
  const detail = "/" + owner;
  const summary = await (await call("GET", detail)).json();
  assert.equal(summary.instructions, "");
  assert.equal(summary.memory, "");
  assert.equal(summary.workingState, "");
  assert.doesNotMatch(await (await call("GET")).text(), /PRIVATE LEARNED/);
  assert.equal((await call("GET", detail, undefined, auth(stranger))).status, 403);
  for (const endpoint of ["/file?path=MEMORY.md", "/memory/overview", "/memory/search?q=PRIVATE"]) {
    assert.equal((await call("GET", detail + endpoint)).status, 401);
    assert.equal((await call("GET", detail + endpoint, undefined, auth(stranger))).status, 403);
  }
  assert.equal((await call("GET", "/search?q=PRIVATE")).status, 401);
  assert.doesNotMatch(await (await call("GET", "/search?q=LEARNED", undefined, auth(stranger))).text(), /PRIVATE LEARNED/);
  const authorized = await (await call("GET", detail, undefined, auth(owner))).json();
  assert.match(authorized.memory, /PRIVATE LEARNED/);
  assert.match(authorized.workingState, /PRIVATE STATE/);
  const replaceMemory = { revision: authorized.revision, confirmed: true, confirmPinned: true,
    memory: authorized.memory.replace("- PRIVATE", "- replacement") };
  assert.equal((await call("PATCH", detail, replaceMemory)).status, 401);
  assert.equal((await call("PATCH", detail, replaceMemory, auth(stranger))).status, 403);
  assert.equal((await call("PATCH", detail, replaceMemory, auth(owner))).status, 403);
  assert.equal(await fs.readFile(path.join(dir, "MEMORY.md"), "utf8"), authorized.memory);
  assert.equal((await call("PATCH", detail, { revision: authorized.revision, name: "renamed" }, auth(owner))).status, 200);
});

test("V1 HTTP defaults to public Bot metadata before any credentials are configured", async (t) => {
  const temp = await temporary(t);
  const { call } = await startDaemon(t, path.join(temp, "bots"), { env: {
    YOTILE_BOTS_LEGACY_PRIVATE_API: "0", YOTILE_BOTS_PROJECT_WRITES: "0",
  } });
  const created = await call("POST", "", { name: "Public name", environmentId: "local", instructions: "PRIVATE" });
  assert.equal(created.status, 201);
  const bot = await created.json();
  const response = await call("GET", "/" + bot.id);
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /PRIVATE/);
  assert.equal((await call("GET", "/" + bot.id + "/memory/overview")).status, 401);
  const turn = { environmentId: "local", projectId: "yotile-bot-project-" + bot.id, threadId: "fixture-private", contextVersion: 1 };
  const privateRoute = "/" + bot.id + "/turn";
  const before = await (await call("POST", privateRoute, turn)).json();
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE/);
  assert.equal((await call("POST", privateRoute, { ...turn, remember: "fixture" })).status, 403);
  await call("PUT", "/sync", { remote: "file://" + path.join(temp, "unreachable.git"), autoSync: false });
  assert.equal((await (await call("POST", "/sync")).json()).state, "error");
  const offline = await call("POST", privateRoute, turn);
  assert.equal(offline.status, 200);
  assert.doesNotMatch(await offline.text(), /PRIVATE/);
  assert.equal((await call("PATCH", "/" + bot.id, { revision: bot.revision, memory: "## Pinned\n- injected\n## Learned\n" })).status, 401);
});

test("V1 projects: scoped registration, ACL handoff, revocation, cross-space pins and archive", async (t) => {
  const { root, owner, reader, contributor, stranger, space, project, create, route, api, call, tokens } = await projectFixture(t);
  await api(owner, "POST", "", { project }, 403);
  await api(owner, "POST", "", { project, confirmAccess: true, confirmed: false }, 403);
  await api(owner, "POST", "", { project: { ...project, ownerBotId: reader }, confirmAccess: true }, 403);
  const p = await create();
  assert.deepEqual(await create(), p);
  assert.deepEqual(await fs.readdir(path.join(root, "_projects", p.id)), ["project.json"]);
  assert.deepEqual((await api(stranger, "GET", "")).projects, []);
  await api(stranger, "GET", route, undefined, 403);
  assert.equal((await api(contributor, "GET", route)).permission, "contribute");
  const patch = { revision: p.revision, project: { ownerBotId: stranger }, confirmAccess: true };
  await api(reader, "PATCH", route, patch, 403);
  await api(owner, "PATCH", route, { ...patch, botId: reader }, 403);
  await api(owner, "PATCH", route, patch, 403);
  const auth = { Authorization: "Bearer " + tokens[owner] };
  assert.equal((await call("DELETE", `/${owner}`, undefined, auth)).status, 409);
  const oldBot = await (await call("GET", `/${owner}`)).json();
  assert.equal((await call("PATCH", `/${owner}`, { revision: oldBot.revision, spaceId: space }, auth)).status, 409);
  const moved = await api(owner, "PATCH", route, { ...patch, confirmCrossSpace: true });
  assert.deepEqual(moved, { id: p.id, transferred: true });
  await api(owner, "GET", route, undefined, 403);
  const current = await api(stranger, "GET", route);
  assert.equal(current.ownerSpaceId, space);
  assert.equal((await call("DELETE", `/spaces/${space}`)).status, 409);
  await api(stranger, "PATCH", route, { revision: p.revision, project: { name: "旧版本" } }, 409);
  const archived = await api(stranger, "PATCH", route, { revision: current.revision, project: {
    status: "archived", collaborators: [], name: "新品归档" }, confirmAccess: true, confirmCrossSpace: true });
  assert.equal(archived.id, p.id);
  assert.equal((await api(stranger, "GET", "")).projects.length, 0);
  assert.equal((await api(stranger, "GET", "?includeArchived=1")).projects.length, 1);
  await api(reader, "GET", route, undefined, 403);
  await api(stranger, "PUT", route + "/documents/project", { content: "不写" }, 409);
  const meta = path.join(root, stranger, "bot.json");
  const bot = JSON.parse(await fs.readFile(meta, "utf8"));
  await fs.writeFile(meta, JSON.stringify({ ...bot, spaceId: null }));
  await api(stranger, "GET", route, undefined, 409);
});

test("V1 projects: explicit Pinned, evidence, immutable decisions, task end markers and scoped daily contributions", async (t) => {
  const { root, owner, contributor, reader, stranger, create, route, api } = await projectFixture(t);
  const p = await create();
  const doc = route + "/documents/";
  const dir = path.join(root, "_projects", p.id);
  const memory = await api(owner, "GET", doc + "memory");
  assert.equal(memory.exists, false);
  assert.doesNotMatch(memory.content, /PRIVATE/);
  const pin = { revision: memory.revision, content: memory.content.replace("## Pinned", "## Pinned\n- 禁止直接推 main") };
  await api(owner, "PUT", doc + "memory", pin, 403);
  await api(contributor, "PUT", doc + "memory", { ...pin, confirmPinned: true }, 403);
  await api(owner, "PUT", doc + "memory", { ...pin, confirmPinned: true });
  assert.match((await api(reader, "GET", doc + "memory")).content, /禁止直接推 main/);
  assert.doesNotMatch(await fs.readFile(path.join(root, owner, "MEMORY.md"), "utf8"), /main/);
  const date = "2026-12-29";
  const daily = doc + "daily/" + date;
  const event = { id: randomUUID(), date, source: contributor, text: "待确认的建议" };
  const entry = { revision: (await api(contributor, "GET", daily)).revision, entries: [event] };
  await api(contributor, "PUT", daily, { ...entry, entries: [{ ...event, source: owner }] }, 403);
  await api(reader, "PUT", daily, entry, 403);
  const recorded = await api(contributor, "PUT", daily, entry);
  await api(contributor, "PUT", daily, entry, 409);
  await api(contributor, "PUT", daily, { revision: recorded.revision, entries: [] }, 409);
  assert.deepEqual((await api(owner, "GET", daily)).entries, [event]);
  await api(owner, "GET", doc + "daily/2026-02-30", undefined, 400);
  await api(owner, "GET", doc + "people/..%2FPRIVATE", undefined, 400);
  const decisions = doc + "decisions";
  const first = { id: randomUUID(), date, conclusion: "先暂停", basis: "ADR-001", status: "active", supersedes: [] };
  const initial = { revision: (await api(owner, "GET", decisions)).revision, entries: [first] };
  await api(owner, "PUT", decisions, { ...initial, entries: [{ ...first, basis: "" }] }, 400);
  const record = await api(owner, "PUT", decisions, initial);
  const second = { ...first, id: randomUUID(), conclusion: "已恢复", supersedes: [first.id] };
  const replaced = { ...first, status: "superseded" };
  const replace = { revision: record.revision, entries: [replaced, second] };
  await api(owner, "PUT", decisions, { ...replace, entries: [replaced, second, { ...second, id: randomUUID() }] }, 409);
  await api(owner, "PUT", decisions, { ...replace, entries: [{ ...replaced, supersedes: [second.id] }, { ...second, status: "superseded" }] }, 409);
  await api(owner, "PUT", decisions, replace);
  assert.deepEqual((await api(reader, "GET", decisions)).entries, replace.entries);
  const state = doc + "state";
  const task = { id: randomUUID(), title: "核对排期", date, detail: "本次不发布", status: "active" };
  const active = await api(owner, "PUT", state, { revision: (await api(owner, "GET", state)).revision, entries: [task] });
  const done = await api(owner, "PUT", state, { revision: active.revision, entries: [{ ...task, status: "done" }] });
  await api(owner, "PUT", state, { revision: done.revision, entries: [task] }, 409);
  const card = await api(owner, "GET", doc + "project");
  await api(owner, "PATCH", route, { revision: p.revision, project: { name: "改名" } });
  await api(owner, "PUT", doc + "project", { revision: card.revision, content: "旧授权" }, 409);
  await fs.symlink(path.join(root, stranger, "MEMORY.md"), path.join(dir, "PROJECT.md"));
  await api(owner, "GET", doc + "project", undefined, 409);
  await fs.symlink(path.join(root, stranger), path.join(dir, "people"));
  await api(owner, "GET", doc + "people/MEMORY", undefined, 409);
  await fs.writeFile(path.join(dir, "DECISIONS.md"), "<<<<<<< unresolved");
  await api(owner, "GET", decisions, undefined, 409);
});

test("V1 projects: local-only mappings recheck Git identity and do not merge projects or guess a path", async (t) => {
  const { root, temp, owner, reader, project, create, route, api } = await projectFixture(t);
  const resource = { id: randomUUID(), type: "git", key: "example.org/team/app", purpose: "前端" };
  project.resources = [resource];
  const p = await create();
  const binding = route + "/bindings/" + resource.id;
  const unbound = await api(owner, "GET", binding);
  assert.equal(unbound.status, "missing");
  await api(reader, "GET", binding, undefined, 403);
  const candidates = [];
  for (const name of ["app", "checkout2", "no-origin"]) {
    const workspaceRoot = path.join(temp, name);
    await fs.mkdir(workspaceRoot);
    git(workspaceRoot, "init", "-q");
    if (name !== "no-origin") git(workspaceRoot, "remote", "add", "origin", "git@example.org:team/app.git");
    candidates.push({ workspaceRoot: await fs.realpath(workspaceRoot), t3ProjectId: randomUUID() });
  }
  const match = (items) => api(owner, "POST", binding, { candidates: items, confirmed: undefined });
  assert.equal((await match(candidates)).match, null);
  assert.deepEqual((await match([candidates[0], candidates[2]])).match, candidates[0]);
  assert.equal((await match([candidates[2]])).match, null);
  assert.equal((await api(owner, "GET", binding)).status, "missing");
  const save = { binding: candidates[0], revision: unbound.revision };
  await api(owner, "PUT", binding, { ...save, binding: candidates[2] }, 409);
  const mapped = await api(owner, "PUT", binding, save);
  assert.equal(mapped.status, "confirmed");
  assert.deepEqual((await match(candidates)).match, candidates[0]);
  await api(owner, "PUT", binding, save, 409);
  const local = JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8"));
  assert.deepEqual(local.projectBindings[resource.id], candidates[0]);
  const synced = await fs.readFile(path.join(root, "_projects", p.id, "project.json"), "utf8");
  assert.ok(!synced.includes(temp) && !synced.includes(candidates[0].t3ProjectId));
  const second = { ...project, id: randomUUID(), collaborators: [] };
  await api(owner, "POST", "", { project: second }, 409);
  second.resources = [{ ...resource, id: randomUUID() }];
  await api(owner, "POST", "", { project: second });
  const other = `/${second.id}/bindings/${second.resources[0].id}`;
  assert.equal((await api(owner, "GET", other)).binding, null);
  assert.equal((await api(owner, "GET", "")).projects.length, 2);
  git(candidates[0].workspaceRoot, "remote", "set-url", "origin", "https://example.org/renamed.git");
  const stale = await api(owner, "GET", binding);
  assert.equal(stale.status, "stale");
  assert.equal(stale.binding, null);
  const cleared = await api(owner, "PUT", binding, { revision: stale.revision, binding: null });
  assert.equal(cleared.status, "missing");
  const manual = await api(owner, "PUT", binding, { revision: cleared.revision, binding: candidates[2], confirmMismatch: true });
  assert.equal(manual.status, "confirmed");
  await fs.rename(candidates[2].workspaceRoot, candidates[2].workspaceRoot + "-moved");
  assert.equal((await api(owner, "GET", binding)).status, "stale");
});

test("V1 projects: recipient intersection and conflict/pause gates", async (t) => {
  const { root, owner, reader, stranger, route, create } = await projectFixture(t);
  const p = await create();
  const sync = { enabled: true, state: "idle", lastSyncAt: null, conflict: null, paused: true };
  const store = createProjectsStore({ root, spaceStore: createSpacesStore(root), writesEnabled: true,
    getSyncStatus: () => sync, scheduleSync: () => assert.fail("must not write") });
  assert.equal(store.visible(owner, { recipients: [reader] }).length, 1);
  assert.deepEqual(store.visible(owner, { recipients: [reader, stranger] }), []);
  const url = new URL(`http://localhost/bots/projects${route}?botId=${owner}`);
  const patch = () => store.request(owner, "PATCH", url, { botId: owner, confirmed: true, revision: p.revision,
    project: { collaborators: [] }, confirmAccess: true });
  assert.throws(patch, { status: 409 });
  sync.paused = false;
  sync.conflict = { file: `_projects/${p.id}/project.json`, reason: "concurrent ACL" };
  assert.throws(() => store.visible(owner), { status: 409 });
  assert.throws(() => store.request(owner, "GET", url), { status: 409 });
  assert.throws(patch, { status: 409 });
  assert.equal(JSON.parse(await fs.readFile(path.join(root, "_projects", p.id, "project.json"), "utf8")).collaborators.length, 2);
});

function assertBackgroundWork(instructions) {
  assert.match(instructions, /同任务追改先核实并续原线程.*只传增量/);
  assert.match(instructions, /不跳过仓库必跑项/);
  assert.match(instructions, /高风险改动须独立评审/);
  assert.match(instructions, /\/bots\/playbooks\/dispatch/);
  assert.doesNotMatch(instructions, /每轮先重读/);
}
test("Bot home and loopback API", { timeout: 20_000 }, async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "bots");
  const { call, rawCall, child, exit } = await startDaemon(t, root);
  let bot;
  await t.test("CORS preflight and origin restrictions", async () => {
    for (const Origin of ["t3code://app", "http://localhost:5173", "http://127.0.0.1:5733"]) {
      const res = await call("OPTIONS", "", undefined, {
        Origin,
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "content-type",
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), Origin);
      assert.match(res.headers.get("access-control-allow-headers"), /content-type/i);
      assert.match(res.headers.get("access-control-allow-methods"), /PATCH/);
      assert.equal(
        (await call("GET", "", undefined, { Origin })).headers.get("access-control-allow-origin"),
        Origin,
      );
    }
    for (const method of ["GET", "OPTIONS"]) {
      assert.equal((await call(method)).headers.get("access-control-allow-origin"), "*");
    }
    assert.equal(
      (await rawCall("GET", "", { "Sec-Fetch-Site": "cross-site" })).status,
      403,
    );
    assert.equal(
      (
        await rawCall("GET", "", {
          Origin: "http://localhost:5173",
          "Sec-Fetch-Site": "cross-site",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await rawCall(
          "POST",
          "",
          {
            Origin: "http://localhost:5173",
            "Sec-Fetch-Mode": "no-cors",
            "Content-Type": "application/json",
          },
          JSON.stringify({ name: "blocked" }),
        )
      ).status,
      403,
    );
    const res = await call(
      "POST",
      "",
      { name: "unwanted" },
      { Origin: "https://localhost.example.org" },
    );
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
  await t.test("create global Bot and verify generated files", async () => {
    assert.deepEqual((await (await call("GET")).json()).bots, []);
    const res = await call("POST", "", {
      name: "demo-bot",
      instructions: "回答用中文。",
      environmentId: "local",
    });
    assert.equal(res.status, 201);
    bot = await res.json();
    assert.equal(bot.dir, path.join(root, bot.id));
    assert.deepEqual(bot.projects, []);
    assert.equal(bot.icon, "🤖");
    assert.equal(bot.defaultModel, null);
    assert.equal(bot.defaultRuntimeMode, null);
    assert.equal(bot.latestLearned, null);
    assert.equal(await fs.readlink(path.join(bot.dir, "CLAUDE.md")), "AGENTS.md");
    const content = await fs.readFile(path.join(bot.dir, "CLAUDE.md"), "utf8");
    for (const phrase of [
      "demo-bot",
      "/bots/playbooks/schedule",
    ])
      assert.ok(content.includes(phrase), phrase);
    assertBackgroundWork(content);
    assert.doesNotMatch(content, /回答用中文。|## Pinned|## Learned/);
  });
  await t.test("legacy bot without icon reads through without rewriting its config", async () => {
    const file = path.join(bot.dir, "bot.json");
    const config = JSON.parse(await fs.readFile(file));
    delete config.icon;
    delete config.defaultModel;
    delete config.defaultRuntimeMode;
    const raw = JSON.stringify(config);
    await fs.writeFile(file, raw);
    bot = await (await call("GET", "/" + bot.id)).json();
    assert.equal(bot.icon, "🤖");
    const [summary] = (await (await call("GET")).json()).bots;
    assert.equal(summary.icon, "🤖");
    assert.equal(summary.defaultModel, null);
    assert.equal(summary.defaultRuntimeMode, null);
    assert.equal(summary.revision, bot.revision);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  });
  await t.test("PM-068: legacy model options are decoded without rewriting the profile", async () => {
    const file = path.join(bot.dir, "bot.json");
    const config = JSON.parse(await fs.readFile(file));
    const model = { instanceId: "codex", model: "example" };
    config.defaultModel = { ...model, options: { reasoningEffort: "medium", fastMode: false } };
    const raw = JSON.stringify(config);
    await fs.writeFile(file, raw);
    const [summary] = (await (await call("GET")).json()).bots;
    bot = await (await call("GET", "/" + bot.id)).json();
    const expected = { ...model, options: [
      { id: "reasoningEffort", value: "medium" }, { id: "fastMode", value: false },
    ] };
    assert.deepEqual(bot.defaultModel, expected);
    assert.deepEqual(summary.defaultModel, expected);
    assert.equal(await fs.readFile(file, "utf8"), raw);
    const invalid = await call("PATCH", "/" + bot.id, {
      revision: bot.revision,
      defaultModel: { ...model, options: [{ id: "fastMode", value: 1 }] },
    });
    assert.equal(invalid.status, 400);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  });
  await t.test(
    "edit profile, link a project, bind native IDs, protect concurrent edits",
    async () => {
      const before = bot;
      const project = { id: "business", name: "工作区", path: path.join(temp, "business") };
      await fs.mkdir(project.path);
      const defaultModel = { instanceId: "codex", model: "example", options: [{ id: "fastMode", value: true }] };
      const res = await call("PATCH", "/" + bot.id, {
        revision: bot.revision,
        name: "北灯",
        icon: "👩🏽‍🚀",
        defaultModel,
        defaultRuntimeMode: "approval-required",
        projects: [project],
        projectId: "project-test",
        threadId: "thread-test",
        memory: "## Pinned\n- 静音\n\n## Learned\n- 用户使用 macOS\n",
      });
      assert.equal(res.status, 200);
      bot = await res.json();
      assert.equal(bot.icon, "👩🏽‍🚀");
      const [summary] = (await (await call("GET")).json()).bots;
      assert.equal(summary.icon, bot.icon);
      assert.deepEqual(summary.defaultModel, defaultModel);
      assert.equal(summary.defaultRuntimeMode, "approval-required");
      assert.equal(summary.latestLearned, "用户使用 macOS");
      assert.notEqual(summary.memoryHash, before.memoryHash);
      assert.equal(summary.revision, bot.revision);
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(bot.dir, "bot.json"))).projects, [
        { key: "name:工作区", name: "工作区" },
      ]);
      assert.deepEqual(bot.projects, [{ ...project, key: "name:工作区" }]);
      assert.match(
        await fs.readFile(path.join(bot.dir, "AGENTS.md"), "utf8"),
        /^# 北灯/,
      );
      assert.equal(
        (await call("PATCH", "/" + bot.id, { revision: before.revision, name: "stale" })).status,
        409,
      );
      assert.equal(
        (
          await call("PATCH", "/" + bot.id, {
            revision: bot.revision,
            projects: [{ ...project, path: bot.dir }],
          })
        ).status,
        400,
      );
      assert.equal((await (await call("GET", "/" + bot.id)).json()).memory, bot.memory);
      assert.equal((await (await call("GET")).json()).bots.length, 1);
    },
  );
  await t.test("Legacy Remember does not change Pinned", async () => {
    const file = path.join(bot.dir, "MEMORY.md");
    const before = await fs.readFile(file, "utf8");
    const body = { environmentId: "local", threadId: "thread-test", remember: "周一发简报" };
    assert.equal((await call("POST", "/" + bot.id + "/turn", { ...body, threadId: "other" })).status, 409);
    assert.equal((await call("POST", "/" + bot.id + "/turn", body)).status, 403);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
  await t.test(
    "external Markdown edits regenerate instructions and preserve the Claude link",
    async () => {
      const file = path.join(bot.dir, "MEMORY.md");
      await fs.writeFile(
        file + ".tmp",
        "## Pinned\n\n## Learned\n- 首条\n- 直接编辑的事实\n~~~\n- 示例\n~~~\n## Other\n- 其他\n",
      );
      await fs.rename(file + ".tmp", file);
      assert.doesNotMatch(await fs.readFile(path.join(bot.dir, "CLAUDE.md"), "utf8"), /直接编辑的事实/);
      assert.equal(await fs.readlink(path.join(bot.dir, "CLAUDE.md")), "AGENTS.md");
      const updated = await (await call("GET", "/" + bot.id)).json();
      assert.match(updated.memory, /直接编辑的事实/);
      const [summary] = (await (await call("GET")).json()).bots;
      assert.equal(summary.latestLearned, "直接编辑的事实");
      assert.notEqual(summary.memoryHash, bot.memoryHash);
      const res = await call("PATCH", "/" + bot.id, {
        revision: updated.revision,
        projects: [],
        instructions: "新指令",
        defaultModel: null,
        defaultRuntimeMode: null,
      });
      assert.equal(res.status, 200);
      const cleared = await res.json();
      assert.equal(cleared.defaultModel, null);
      assert.equal(cleared.defaultRuntimeMode, null);
      assert.equal(cleared.memoryHash, summary.memoryHash);
      assert.doesNotMatch(await fs.readFile(path.join(bot.dir, "AGENTS.md"), "utf8"), /新指令/);
    },
  );
  await t.test("unconfigured private sessions retain persona and memory after binding checks", async () => {
    const turn = (body) => call("POST", "/" + bot.id + "/turn", body);
    const scope = { environmentId: bot.environmentId, projectId: bot.projectId };
    assert.equal((await turn({ ...scope, threadId: "second" })).status, 200);
    for (const body of [
      { ...scope, environmentId: "other" },
      { ...scope, projectId: "other", threadId: bot.threadId },
      { projectId: bot.projectId },
    ])
      assert.equal((await turn(body)).status, 409);
    const main = await turn({ threadId: bot.threadId });
    assert.equal(main.status, 200);
    const snapshot = await main.json();
    assert.match(snapshot.instructions, /直接编辑的事实/);
    assert.match(snapshot.instructions, /新指令/);

    // Remote device turns succeed with portable (path-free) instructions and still validate project identity.
    const remoteMain = await turn({
      environmentId: "remote-fedora",
      projectId: "yotile-bot-project-" + bot.id,
      threadId: "yotile-bot-thread-" + bot.id,
      remote: true,
    });
    assert.equal(remoteMain.status, 200);
    const remoteTurn = await remoteMain.json();
    assert.equal(remoteTurn.remembered, null);
    assertBackgroundWork(remoteTurn.instructions);
    assert.doesNotMatch(remoteTurn.instructions, new RegExp(bot.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const remoteWorkspace = await turn({
      environmentId: "remote-fedora",
      projectId: "mcp:custom-project-id",
      workspaceRoot: "/home/user/.yotile/bots/" + bot.id,
      threadId: "custom-remote-thread",
      remote: true,
    });
    assert.equal(remoteWorkspace.status, 200);

    // Invalid remote requests are still rejected.
    for (const badRemote of [
      { environmentId: "remote-fedora", projectId: "unrelated", threadId: "t", remote: true },
      { environmentId: bot.environmentId, projectId: "yotile-bot-project-" + bot.id, threadId: "t", remote: true },
      { environmentId: "remote-fedora", projectId: "yotile-bot-project-" + bot.id, remote: true },
    ]) {
      assert.equal((await turn(badRemote)).status, 409);
    }
  });
  await t.test("directory browsing, text CRUD, managed files and confined paths", async () => {
    const base = "/" + bot.id;
    const file = (method, name, body) =>
      call(method, base + "/file?path=" + encodeURIComponent(name), body);
    await fs.mkdir(path.join(bot.dir, "notes"));
    const name = "notes/例子.md";
    assert.equal((await file("PUT", name, { content: "正文", revision: null })).status, 200);
    const original = await (await file("GET", name)).json();
    assert.equal(original.content, "正文");
    const listing = await (await call("GET", base + "/files?path=notes")).json();
    assert.equal(listing.entries[0].name, "例子.md");
    assert.equal(
      (await file("PUT", name, { content: "更新", revision: original.revision })).status,
      200,
    );
    assert.equal((await file("DELETE", name, { revision: original.revision })).status, 409);
    assert.equal((await file("DELETE", name)).status, 200);
    assert.equal((await file("GET", name)).status, 404);
    const outside = path.join(temp, "outside.txt");
    await fs.writeFile(outside, "original");
    await fs.symlink(temp, path.join(bot.dir, "linked-dir"));
    await fs.symlink(outside, path.join(bot.dir, "linked-file"));
    for (const method of ["GET", "PUT", "DELETE"]) {
      for (const target of ["../outside.txt", outside, "linked-dir/outside.txt", "linked-file"]) {
        const result = await file(
          method,
          target,
          method === "PUT" ? { content: "modified" } : undefined,
        );
        assert.ok([400, 403].includes(result.status), method + " " + target + " " + result.status);
      }
    }
    assert.equal((await call("GET", base + "/files?path=linked-dir")).status, 403);
    for (const target of ["bot.json", "AGENTS.md", "MEMORY.md", "CLAUDE.md", "INSTRUCTIONS.md"])
      assert.equal((await file("PUT", target, { content: "modified" })).status, 403);
    assert.equal(await fs.readFile(outside, "utf8"), "original");
  });
  await t.test("delete home and shut down cleanly", async () => {
    assert.equal((await call("DELETE", "/" + bot.id, { revision: "stale" })).status, 409);
    const latest = await (await call("GET", "/" + bot.id)).json();
    assert.equal((await call("DELETE", "/" + bot.id, { revision: latest.revision })).status, 204);
    const memory = "## Pinned\r\n- 已锁定\r\n\r\n~~~md\r\n## Learned\r\n~~~\r\n\r\n## Learned\r\n";
    const other = await (
      await call("POST", "", { name: "新建", environmentId: "local", icon: "🧭", memory })
    ).json();
    assert.equal(other.icon, "🧭");
    assert.equal(await fs.readFile(path.join(other.dir, "MEMORY.md"), "utf8"), memory);
    assert.equal((await call("DELETE", "/" + other.id)).status, 204);
    assert.equal((await call("GET", "/" + bot.id)).status, 404);
    assert.deepEqual(await fs.readdir(root), []);
    child.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
  });
});

test("shared instructions reach healthy bots while another profile is invalid", { timeout: 15_000 }, async (t) => {
  const root = path.join(await temporary(t), "bots");
  const { call, readStderr } = await startDaemon(t, root, { captureStderr: true });
  for (const name of ["秋分", "冬至"]) {
    assert.equal((await call("POST", "", { name, environmentId: "local" })).status, 201);
  }
  const [first, second] = (await fs.readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const agents = (id) => fs.readFile(path.join(root, id, "AGENTS.md"), "utf8");
  const config = path.join(root, first, "bot.json");
  const original = await fs.readFile(config, "utf8");
  const originalRule = "月报先写上月数据";
  const updatedRule = "月报先写本月目标";
  assert.equal((await call("PUT", "/shared", { content: originalRule })).status, 200);
  assert.ok((await agents(first)).includes(originalRule));
  assert.ok((await agents(second)).includes(originalRule));

  const diagnosticOffset = readStderr().length;
  await fs.writeFile(config, '{"id":');
  const updated = await call("PUT", "/shared", { content: updatedRule });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).content, updatedRule);
  assert.ok((await agents(second)).includes(updatedRule));
  const diagnosticDeadline = Date.now() + 5_000;
  while (!readStderr().slice(diagnosticOffset).includes(first)) {
    assert.ok(Date.now() < diagnosticDeadline, "missing diagnostic for invalid profile " + first);
    await delay(20);
  }

  await fs.writeFile(config + ".tmp", original);
  await fs.rename(config + ".tmp", config);
  const recoveryDeadline = Date.now() + 5_000;
  while (!(await agents(first)).includes(updatedRule)) {
    assert.ok(Date.now() < recoveryDeadline, "restored bot did not receive shared instructions");
    await delay(20);
  }
});

test("v1.1 migration, project matching and Git synchronization", { timeout: 60_000 }, async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "A/bots"),
    peer = path.join(temp, "B/bots");
  const id = "11111111-1111-4111-8111-111111111111";
  let avatarId;
  const dir = path.join(root, id),
    endpoint = "/" + id;
  const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
  const project = { id: "first", name: "Repo", path: path.join(temp, "repo-a") };
  const absent = { id: "away", name: "Away", path: path.join(temp, "absent") };
  const repoKey = "github.com/org/repo";
  const bindings = { environmentId: "env", projectId: "project", threadId: "thread" };
  const memory = "# Memory\n\n## Pinned\n- prior pin\n\n## Learned\n- prior fact\n";
  await fs.mkdir(dir, { recursive: true });
  git(temp, "init", project.path);
  git(project.path, "remote", "add", "origin", "git@GitHub.com:Org/Repo.git");
  await fs.writeFile(
    path.join(dir, "bot.json"),
    JSON.stringify({ id, name: "Legacy", ...bindings, projects: [project, absent] }),
  );
  await fs.writeFile(path.join(dir, "MEMORY.md"), memory);
  await fs.writeFile(path.join(dir, "INSTRUCTIONS.md"), "Original instructions");
  const { call } = await startDaemon(t, root);
  async function api(call, method, route, body) {
    const response = await call(method, route, body);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  }
  await t.test("legacy bindings and paths move outside the synchronized tree", async () => {
    const local = await readJson(path.join(temp, "A/local.json"));
    assert.deepEqual(local.bots[id], bindings);
    assert.deepEqual(local.projectPaths[repoKey], project);
    assert.deepEqual(await readJson(root + ".project-paths.json"), {
      [repoKey]: project.path,
      "name:away": absent.path,
    });
    const soul = await readJson(path.join(dir, "bot.json"));
    for (const key of Object.keys(bindings)) assert.ok(!(key in soul));
    assert.deepEqual(soul.projects, [
      { key: repoKey, name: "Repo" },
      { key: "name:away", name: "Away" },
    ]);
    const bot = await api(call, "GET", endpoint);
    assert.equal(bot.memory, memory);
    assert.equal(bot.instructions, "Original instructions");
    for (const key of Object.keys(bindings)) assert.equal(bot[key], bindings[key]);
    assert.deepEqual(bot.projects[1], {
      key: "name:away",
      name: "Away",
      path: "",
      id: "",
      missing: true,
    });
  });
  await t.test("avatar creation, replacement, metadata preservation and size limit", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/isAAAAASUVORK5CYII=",
      "base64",
    );
    const bot = await api(call, "POST", "", {
      name: "Avatar",
      environmentId: "env",
      avatarImage: { mime: "image/png", data: png.toString("base64") },
    });
    avatarId = bot.id;
    assert.equal(bot.icon, "🤖");
    assert.equal(bot.avatarAppearance, undefined);
    const meta = path.join(bot.dir, "t3.json");
    assert.deepEqual(await fs.readFile(path.join(bot.dir, "avatar.png")), png);
    assert.equal((await readJson(meta)).iconPath, "avatar.png");
    await fs.writeFile(meta, JSON.stringify({ iconPath: "avatar.png", other: true }));
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const sticker = { material: "sticker", expression: "smile", view: "up" };
    const profile = path.join(bot.dir, "bot.json");
    const edited = await api(call, "PATCH", "/" + bot.id, {
      revision: bot.revision,
      icon: "plush:nuage",
      avatarAppearance: sticker,
      avatarImage: { mime: "image/svg+xml", data: svg.toString("base64") },
    });
    assert.deepEqual((await readJson(profile)).avatarAppearance, sticker);
    assert.equal(edited.icon, "plush:nuage");
    assert.deepEqual(edited.avatarAppearance, sticker);
    const pinned = await api(call, "PATCH", "/" + bot.id, { revision: edited.revision, pinned: true });
    assert.deepEqual(pinned.avatarAppearance, sticker);
    for (const avatarAppearance of [{ material: "matrix" }, { expression: "broken" }, { view: "right" }, []]) {
      const invalid = await call("PATCH", "/" + bot.id, { revision: pinned.revision, avatarAppearance });
      assert.equal(invalid.status, 400);
    }
    assert.equal((await api(call, "GET", "/" + bot.id)).revision, pinned.revision);
    const freshSticker = await api(call, "POST", "", {
      name: "New sticker", environmentId: "env", icon: "plush:triangle", avatarAppearance: sticker,
    });
    assert.deepEqual(freshSticker.avatarAppearance, sticker);
    const reset = await api(call, "PATCH", "/" + freshSticker.id, {
      revision: freshSticker.revision, icon: "🧭", avatarAppearance: null,
    });
    assert.equal(reset.icon, "🧭");
    assert.equal(reset.avatarAppearance, undefined);
    assert.equal((await call("DELETE", "/" + freshSticker.id)).status, 204);
    assert.deepEqual(await fs.readFile(path.join(bot.dir, "avatar.svg")), svg);
    await assert.rejects(fs.access(path.join(bot.dir, "avatar.png")), { code: "ENOENT" });
    assert.deepEqual(await readJson(meta), { iconPath: "avatar.svg", other: true });
    const res = await call("POST", "", {
      name: "Oversized",
      environmentId: "env",
      avatarImage: { mime: "image/png", data: Buffer.alloc(512 * 1024 + 1).toString("base64") },
    });
    assert.equal(res.status, 413);
  });
  const remote = path.join(temp, "remote.git");
  git(temp, "init", "--bare", remote);
  const configure = async (machine) => {
    const status = await api(machine, "PUT", "/sync", { remote, autoSync: false });
    assert.equal(status.enabled, true);
    assert.equal(status.autoSync, false);
  };
  const sync = async (machine) => {
    const status = await api(machine, "POST", "/sync");
    assert.equal(status.state, "idle", status.lastError);
    assert.ok(status.lastSyncAt);
  };
  await configure(call);
  await sync(call);
  git(temp, "clone", remote, peer);
  const { call: second } = await startDaemon(t, peer);
  await configure(second);
  await t.test(
    "a second machine resolves a renamed checkout and retains missing projects",
    async () => {
      const bot = await api(second, "GET", endpoint);
      for (const key of Object.keys(bindings)) assert.equal(bot[key], null);
      assert.ok(bot.projects.every((p) => p.missing));
      assert.deepEqual(await readJson(peer + ".project-paths.json"), {});
      const unboundRemote = await second("POST", endpoint + "/turn", {
        environmentId: "env",
        projectId: "yotile-bot-project-" + id,
        threadId: "yotile-bot-thread-" + id,
        remote: true,
      });
      assert.equal(unboundRemote.status, 200);
      const bypass = await second("POST", endpoint + "/turn", {
        environmentId: "env", threadId: "ordinary", remote: true,
        projectId: "yotile-project-chat-retired", workspaceRoot: "/.yotile/bots/" + id,
      });
      assert.equal(bypass.status, 409);
      assert.match((await bypass.json()).error, /旧项目主聊已退役/);
      const unboundTurn = await unboundRemote.json();
      assert.match(unboundTurn.instructions, /Original instructions/);
      assert.doesNotMatch(unboundTurn.instructions, /repo-a|repo-b/);
      const projectOnly = await api(second, "POST", "", {
        name: "仅绑定项目",
        environmentId: "env-local",
      });
      const boundProjectOnly = await api(second, "PATCH", "/" + projectOnly.id, {
        revision: projectOnly.revision,
        projectId: "mcp:custom-local-project",
      });
      assert.equal(boundProjectOnly.threadId, null);
      assert.equal(
        (
          await second("POST", "/" + projectOnly.id + "/turn", {
            environmentId: "env-local",
            projectId: "mcp:custom-local-project",
            threadId: "new-local-session",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await second("POST", "/" + projectOnly.id + "/turn", {
            environmentId: "env-local",
            projectId: "wrong-project",
            threadId: "new-local-session",
          })
        ).status,
        409,
      );
      await second("DELETE", "/" + projectOnly.id);
      const other = { id: "second", name: "Renamed", path: path.join(temp, "repo-b") };
      git(temp, "init", other.path);
      git(other.path, "remote", "add", "origin", "https://github.com/ORG/REPO.git");
      assert.deepEqual(await api(second, "POST", "/match-projects", { projects: [other] }), {
        matched: 1,
        updated: 1,
      });
      const matched = await api(second, "GET", endpoint);
      assert.deepEqual(await readJson(peer + ".project-paths.json"), { [repoKey]: other.path });
      assert.equal((await readJson(root + ".project-paths.json"))[repoKey], project.path);
      assert.equal(matched.projects[0].path, other.path);
      assert.ok(matched.projects[1].missing);
      const saved = await api(second, "PATCH", endpoint, {
        revision: matched.revision,
        projects: [matched.projects[0]],
        environmentId: "new-env",
        projectId: "new-project",
        threadId: "new-thread",
      });
      assert.ok(saved.projects[1].missing);
      assert.equal(saved.environmentId, "new-env");
      const agents = await fs.readFile(path.join(saved.dir, "AGENTS.md"), "utf8");
      assert.ok(!agents.includes(other.path));
      assert.doesNotMatch(agents, /Away（本机未检出）/);
    },
  );
  await t.test(
    "divergent memories rebase into an ordered union and propagate to both machines",
    async () => {
      const memoryFor = (machine) =>
        memory
          .replace("- prior pin", "- prior pin\n- shared\n- pin " + machine)
          .replace("- prior fact", "- prior fact\n- fact " + machine);
      for (const [machine, label] of [
        [call, "A"],
        [second, "B"],
      ]) {
        const bot = await api(machine, "GET", endpoint);
        await api(machine, "PATCH", endpoint, { revision: bot.revision, memory: memoryFor(label) });
      }
      await sync(call);
      await Promise.all([sync(second), sync(second)]);
      await sync(call);
      const merged = memoryFor("A")
        .replace("- pin A", "- pin A\n- pin B")
        .replace("- fact A", "- fact A\n- fact B");
      for (const machine of [call, second])
        assert.equal((await api(machine, "GET", endpoint)).memory, merged);
      assert.equal(git(peer, "status", "--porcelain"), "");
      assert.equal(git(remote, "show", "HEAD:" + id + "/MEMORY.md"), merged.trim());
      assert.doesNotMatch(
        git(remote, "ls-tree", "-r", "--name-only", "HEAD"),
        /AGENTS\.md|CLAUDE\.md|local\.json/,
      );
    },
  );
  await t.test("memory sync preserves edits, deletions, moves and surrounding Markdown", async () => {
    const baseline = [
      "# Memory",
      "说明：使用本季度预算。",
      "",
      "## Pinned",
      "- 预算上限 5 万",
      "- 停止执行的规则",
      "- 这条改为经验",
      "",
      "## Learned",
      "- 继续跟踪",
      "",
      "~~~md",
      "- 示例，勿当作条目",
      "~~~",
      "",
    ].join("\r\n");
    const bot = await api(call, "POST", "", {
      environmentId: "env", name: "Budget", memory: baseline,
    });
    await sync(call);
    await sync(second);
    const route = "/" + bot.id;
    const setMemory = async (machine, content) => {
      const { revision } = await api(machine, "GET", route);
      await api(machine, "PATCH", route, { revision, memory: content });
    };
    const revised = baseline
      .replace("5 万", "8 万")
      .replace("- 停止执行的规则\r\n- 这条改为经验\r\n", "")
      .replace("- 继续跟踪", "- 继续跟踪\r\n- 这条改为经验");
    const annotated = baseline
      .replace("- 预算上限 5 万", "- 预算上限 5 万\r\n- 汇报用人民币")
      .replace("- 示例，勿当作条目", "- 示例，来自第二台机器");
    await setMemory(call, revised);
    await setMemory(second, annotated);
    await sync(call);
    await sync(second);
    await sync(call);
    const expected = revised
      .replace("- 预算上限 8 万", "- 预算上限 8 万\r\n- 汇报用人民币")
      .replace("- 示例，勿当作条目", "- 示例，来自第二台机器");
    for (const machine of [call, second])
      assert.equal((await api(machine, "GET", route)).memory, expected);

    // This time the offline machine updates the Learned row and the remote adds its neighbour.
    await setMemory(call, expected.replace("- 继续跟踪", "- 继续跟踪\r\n- 补充说明"));
    await setMemory(second, expected.replace("- 继续跟踪", "- 已完成跟踪"));
    await sync(call);
    await sync(second);
    await sync(call);
    for (const machine of [call, second])
      assert.equal((await api(machine, "GET", route)).memory, expected.replace("- 继续跟踪", "- 已完成跟踪\r\n- 补充说明"));
  });
  await t.test("add/add memory keeps both machines' entries and source Markdown", async () => {
    const relative = "imported/MEMORY.md";
    const common = "# Memory\n\n## Pinned\n- 双机共有\n\n## Learned\n";
    for (const [worktree, value] of [[root, "机器 A"], [peer, "机器 B"]]) {
      await fs.mkdir(path.join(worktree, "imported"));
      await fs.writeFile(path.join(worktree, relative), common + "- " + value + "\n");
    }
    await sync(call);
    await sync(second);
    await sync(call);
    for (const worktree of [root, peer]) {
      assert.equal(await fs.readFile(path.join(worktree, relative), "utf8"), common + "- 机器 A\n- 机器 B\n");
    }
  });
  await t.test("conflicting rewrites report the memory file and keep both versions", async (t) => {
    const other = path.join(temp, "conflict-peer/bots");
    git(temp, "clone", remote, other);
    const { call: offline } = await startDaemon(t, other);
    await configure(offline);
    const original = (await api(call, "GET", endpoint)).memory;
    const editA = original.replace("- prior pin", "- budget 8");
    const editB = original.replace("- prior pin", "- budget 9");
    await fs.writeFile(path.join(dir, "MEMORY.md"), editA);
    await fs.writeFile(path.join(other, id, "MEMORY.md"), editB);
    await sync(call);
    const result = await api(offline, "POST", "/sync");
    assert.equal(result.state, "error");
    assert.match(result.lastError, /MEMORY\.md/);
    assert.equal(await fs.readFile(path.join(other, id, "MEMORY.md"), "utf8"), editB);
    assert.equal(git(remote, "show", "HEAD:" + id + "/MEMORY.md"), editA.trim());
    for (const name of ["rebase-merge", "rebase-apply"])
      await assert.rejects(fs.access(path.join(other, ".git", name)), { code: "ENOENT" });
    await sync(second);
  });
  await t.test("automatic first pull and debounced Markdown and profile pushes", async () => {
    const freshRoot = path.join(temp, "C/bots");
    const { call: fresh } = await startDaemon(t, freshRoot);
    await api(fresh, "PUT", "/sync", { remote, autoSync: true });
    const waitFor = async (check) => {
      const deadline = Date.now() + 10_000;
      while (!(await check())) {
        assert.ok(Date.now() < deadline, "timed out waiting for automatic Git sync");
        await delay(100);
      }
    };
    await waitFor(async () => (await api(fresh, "GET", "/sync")).lastSyncAt);
    const file = path.join(freshRoot, id, "INSTRUCTIONS.md");
    assert.equal(await fs.readFile(file, "utf8"), "Original instructions");
    await fs.writeFile(file, "Updated outside the daemon");
    await waitFor(
      () => git(remote, "show", "HEAD:" + id + "/INSTRUCTIONS.md") === "Updated outside the daemon",
    );
    const profile = path.join(freshRoot, avatarId, "bot.json");
    const renamed = { ...(await readJson(profile)), name: "Renamed outside the daemon" };
    await fs.writeFile(profile + ".tmp", JSON.stringify(renamed, null, 2) + "\n");
    await fs.rename(profile + ".tmp", profile);
    await waitFor(
      () => JSON.parse(git(remote, "show", "HEAD:" + avatarId + "/bot.json")).name === renamed.name,
    );
    await api(fresh, "PUT", "/sync", { autoSync: false });
  });
  await t.test("SHARED.md global memory and pinned sync across machines", async () => {
    const emptyShared = await api(call, "GET", "/shared");
    assert.equal(emptyShared.content, "");
    const savedShared = await api(call, "PUT", "/shared", {
      revision: emptyShared.revision,
      content: "# 全局背景\n- 主力双机开发\n",
    });
    assert.match(savedShared.content, /主力双机开发/);
    assert.equal(
      (await call("PUT", "/shared", { revision: emptyShared.revision, content: "stale" })).status,
      409,
    );
    const botA = await api(call, "GET", endpoint);
    assert.equal(botA.pinned, false);
    const pinnedA = await api(call, "PATCH", endpoint, { revision: botA.revision, pinned: true });
    assert.equal(pinnedA.pinned, true);
    const agentsA = await fs.readFile(path.join(pinnedA.dir, "AGENTS.md"), "utf8");
    assert.match(agentsA, /## 全局规则[\s\S]*主力双机开发/);
    const turn1 = await api(call, "POST", endpoint + "/turn", {
      environmentId: pinnedA.environmentId,
      projectId: pinnedA.projectId,
      threadId: pinnedA.threadId,
    });
    assert.match(turn1.instructions, /主力双机开发/);
    assert.notEqual(turn1.revision, pinnedA.revision);
    const savedShared2 = await api(call, "PUT", "/shared", {
      revision: savedShared.revision,
      content: "# 全局背景\n- 主力双机开发\n- 新增全局规则\n",
    });
    const turn2 = await api(call, "POST", endpoint + "/turn", {
      environmentId: pinnedA.environmentId,
      projectId: pinnedA.projectId,
      threadId: pinnedA.threadId,
    });
    assert.notEqual(turn2.revision, turn1.revision);
    assert.match(turn2.instructions, /新增全局规则/);
    // Editing SHARED.md does not invalidate a Bot's own revision.
    assert.equal((await api(call, "GET", endpoint)).revision, pinnedA.revision);
    assert.ok(savedShared2.revision);
    await sync(call);
    await sync(second);
    const botB = await api(second, "GET", endpoint);
    assert.equal(botB.pinned, true);
    const syncedAvatar = await api(second, "GET", "/" + avatarId);
    assert.equal(syncedAvatar.name, "Renamed outside the daemon");
    assert.equal(syncedAvatar.icon, "plush:nuage");
    assert.deepEqual(syncedAvatar.avatarAppearance, { material: "sticker", expression: "smile", view: "up" });
    assert.equal((await readJson(path.join(syncedAvatar.dir, "t3.json"))).iconPath, "avatar.svg");
    assert.match(await fs.readFile(path.join(syncedAvatar.dir, "avatar.svg"), "utf8"), /^<svg/);
    assert.match((await api(second, "GET", "/shared")).content, /新增全局规则/);
    assert.match(await fs.readFile(path.join(botB.dir, "AGENTS.md"), "utf8"), /新增全局规则/);
  });
  await t.test("unmergeable Markdown aborts the rebase and keeps the local edit", async () => {
    const file = path.join(peer, id, "MEMORY.md");
    const saved = await fs.readFile(file, "utf8");
    await fs.writeFile(path.join(dir, "MEMORY.md"), saved.replace("- pin A", "- pin A amended"));
    await sync(call);
    await fs.writeFile(file, "Incomplete local edit\n");
    const status = await api(second, "POST", "/sync");
    assert.equal(status.state, "error");
    assert.match(status.lastError, /MEMORY\.md/);
    assert.equal(await fs.readFile(file, "utf8"), "Incomplete local edit\n");
    for (const name of ["rebase-merge", "rebase-apply"]) {
      await assert.rejects(fs.access(path.join(peer, ".git", name)), { code: "ENOENT" });
    }
  });
});

test("a failed rebase keeps transient Git files out of Bot state", { timeout: 25_000 }, async (t) => {
  const temp = await temporary(t);
  const author = path.join(temp, "author");
  const root = path.join(temp, "peer/bots");
  const remote = path.join(temp, "remote.git");
  const id = "eeeeeeee-1111-4111-8111-111111111111";
  const botFile = id + "/bot.json";
  const memoryFile = id + "/MEMORY.md";
  const agentsFile = path.join(root, id, "AGENTS.md");
  const localFile = path.join(path.dirname(root), "local.json");
  const config = { id, name: "采购", projects: [] };
  const memory = "# Memory\n\n## Pinned\n- 预算 50\n\n## Learned\n";
  const remoteMemory = memory.replace("50", "80");
  const localMemory = memory.replace("50", "90");
  const localBindings = async () => JSON.parse(await fs.readFile(localFile, "utf8")).bots;
  const commit = (message) => {
    git(author, "add", "-A");
    git(author, "commit", "-m", message);
  };
  git(temp, "init", "--bare", remote);
  git(temp, "clone", remote, author);
  git(author, "config", "user.name", "Fixture");
  git(author, "config", "user.email", "fixture@local");
  await fs.mkdir(path.join(author, id));
  await fs.writeFile(path.join(author, botFile), JSON.stringify(config));
  await fs.writeFile(path.join(author, memoryFile), memory);
  await fs.writeFile(path.join(author, id, "INSTRUCTIONS.md"), "先确认预算。");
  commit("common baseline");
  git(author, "push", "origin", "HEAD");
  await fs.mkdir(path.dirname(root));
  git(temp, "clone", remote, root);

  // Git writes the conflicted working tree before updating its index. Hold exactly this checkout
  // open so the daemon's live watcher has a chance to see it before the automatic abort.
  const paused = path.join(temp, "conflict-ready");
  const release = path.join(temp, "release-conflict");
  const hooks = path.join(temp, "hooks");
  await fs.mkdir(hooks);
  git(root, "config", "core.hooksPath", hooks);
  const hook = [
    "#!/bin/sh",
    '[ -n "$(git ls-files --unmerged)" ] || exit 0',
    ': > "$TEST_CONFLICT_READY"',
    "attempts=120",
    'while [ ! -f "$TEST_CONFLICT_RELEASE" ]; do',
    '  [ "$attempts" -gt 0 ] || exit 1',
    "  attempts=$((attempts - 1))",
    "  sleep 0.1",
    "done",
  ].join("\n");
  await fs.writeFile(path.join(hooks, "post-index-change"), hook, { mode: 0o755 });
  const { call, readStderr } = await startDaemon(t, root, {
    env: { TEST_CONFLICT_READY: paused, TEST_CONFLICT_RELEASE: release },
    captureStderr: true,
  });
  const configured = await call("PUT", "/sync", { remote, autoSync: false });
  assert.equal(configured.status, 200);
  const before = await localBindings();
  assert.equal(before[id], undefined);
  const legacyConfig = {
    ...config,
    environmentId: "remote-env",
    projectId: "remote-project",
    threadId: "remote-thread",
  };
  await fs.writeFile(path.join(author, botFile), JSON.stringify(legacyConfig));
  await fs.writeFile(path.join(author, memoryFile), remoteMemory);
  commit("update the budget from a machine with the legacy profile format");
  git(author, "push", "origin", "HEAD");
  await fs.writeFile(path.join(root, memoryFile), localMemory);
  const syncing = call("POST", "/sync").then((response) => response.json());
  let result;
  let botRequest;
  try {
    const deadline = Date.now() + 7_000;
    while (!(await fs.stat(paused).catch(() => null))) {
      assert.ok(Date.now() < deadline, "Git never reached the conflicted index");
      await delay(10);
    }
    botRequest = call("GET", "/" + id);
    const syncStatus = await call("GET", "/sync");
    assert.equal(syncStatus.status, 200);
    assert.equal((await syncStatus.json()).state, "syncing");
    assert.match(await fs.readFile(path.join(root, memoryFile), "utf8"), /^<<<<<<< /m);
    const agents = await fs.readFile(agentsFile, "utf8");
    assert.ok(!/^<<<<<<< /m.test(agents), "AGENTS.md used a conflicted checkout");
    assert.deepEqual(await localBindings(), before);
  } finally {
    await fs.writeFile(release, "");
    result = await syncing;
  }
  assert.equal(result.state, "error");
  assert.match(result.lastError, /MEMORY\.md/);
  const botResponse = await botRequest;
  assert.equal(botResponse.status, 200);
  const bot = await botResponse.json();
  assert.equal(bot.memory, localMemory);
  assert.deepEqual([bot.environmentId, bot.projectId, bot.threadId], [null, null, null]);
  assert.deepEqual(await localBindings(), before);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, botFile), "utf8")), config);
  assert.equal(await fs.readFile(path.join(root, memoryFile), "utf8"), localMemory);
  assert.equal(git(remote, "show", "HEAD:" + memoryFile), remoteMemory.trim());
  const finalAgents = await fs.readFile(agentsFile, "utf8");
  assert.doesNotMatch(finalAgents, /预算 90/);
  assert.doesNotMatch(finalAgents, /^<<<<<<< |预算 80/m);
  assert.equal(readStderr(), "");
});

test(
  "Alma layered memory: daily notes, people, search, pre-turn recall, sleep & git merge",
  { timeout: 60_000 },
  async (t) => {
    const temp = await temporary(t);
    const rootA = path.join(temp, "A/bots");
    const rootB = path.join(temp, "B/bots");
    const { call: callA } = await startDaemon(t, rootA);
    async function api(call, method, route, body) {
      const response = await call(method, route, body);
      const data = await response.json();
      assert.ok(response.ok, `${method} ${route} -> ${response.status}: ${JSON.stringify(data)}`);
      return data;
    }

    const bot = await api(callA, "POST", "", {
      name: "工厂对接",
      instructions: "负责跟进打样与交期。",
      environmentId: "local-a",
      memory: [
        "# Memory",
        "",
        "## Pinned",
        "- 永远先给结论",
        "",
        "## Learned",
        "- 永远先给结论 [2025-12-01]",
        "- 周五发工厂排期表 [2025-12-01]",
        "- 周五发工厂排期表 [2025-12-10]",
        "- 临时跟进样本物流 [2025-11-01] [expires: 2025-11-15]",
        "- 短期测试方案 [2025-10-01] [temp]",
        "- 长期保留：常规打样周期 15 天 [2025-12-20]",
        "",
      ].join("\n"),
    });
    const bound = await api(callA, "PATCH", "/" + bot.id, {
      revision: bot.revision,
      projectId: "yotile-bot-project-" + bot.id,
      threadId: "yotile-bot-thread-" + bot.id,
    });
    const base = "/" + bot.id;
    const overview0 = await api(callA, "GET", base + "/memory/overview");
    const { today, yesterday } = overview0;
    const oldDate = "2025-11-10";

    await t.test("working state STATE.md CRUD, context injection & bundled memory-search skill", async () => {
      const auditFile = path.join(bound.dir, ".agents", "skills", "memory-audit", "SKILL.md");
      const auditText = await fs.readFile(auditFile, "utf8");
      assert.match(auditText, /name: "memory-audit"/);
      assert.match(auditText, /Phase 0/);
      assert.match(auditText, /Phase 6/);
      assert.match(auditText, /rule_conflict \/ skill_redundant \/ merged/);
      await fs.appendFile(auditFile, "\n<!-- custom-audit -->\n");
      assertBackgroundWork(await fs.readFile(path.join(bound.dir, "AGENTS.md"), "utf8"));
      const skillFile = path.join(bound.dir, ".agents", "skills", "memory-search", "SKILL.md");
      const skillText = await fs.readFile(skillFile, "utf8");
      assert.match(skillText, /name:\s*"memory-search"/);
      assert.match(skillText, new RegExp(`/bots/${bot.id}/memory/search`));

      // User customization to the bundled skill must be preserved across re-compose.
      await fs.appendFile(skillFile, "\n<!-- custom-note -->\n");

      const emptyState = await api(callA, "GET", base + "/memory/state");
      assert.equal(emptyState.exists, false);
      const savedState = await api(callA, "PUT", base + "/memory/state", {
        content: "# 当前工作态\n- 正在等潮州陶瓷厂确认最新釉面样品\n",
        revision: null,
      });
      assert.equal(savedState.exists, true);
      assert.equal(
        (
          await callA("PUT", base + "/memory/state", {
            content: "stale",
            revision: "wrong-rev",
          })
        ).status,
        409,
      );
      const agentsWithState = await fs.readFile(path.join(bound.dir, "AGENTS.md"), "utf8");
      assert.doesNotMatch(agentsWithState, /潮州陶瓷厂确认最新釉面样品/);
      const stateSearch = await api(
        callA,
        "GET",
        base + "/memory/search?q=" + encodeURIComponent("釉面样品"),
      );
      assert.ok(stateSearch.results.some((h) => h.source === "state" && h.relPath === "STATE.md"));

      // Clearing STATE.md removes the section from AGENTS.md and keeps custom skill intact.
      await api(callA, "DELETE", base + "/memory/state", { revision: savedState.revision });
      const agentsWithoutState = await fs.readFile(path.join(bound.dir, "AGENTS.md"), "utf8");
      assert.doesNotMatch(agentsWithoutState, /## 当前工作态（STATE\.md）/);
      assert.match(await fs.readFile(skillFile, "utf8"), /<!-- custom-note -->/);
      assert.match(await fs.readFile(auditFile, "utf8"), /<!-- custom-audit -->/);
    });

    await t.test("daily notes CRUD, tail truncation, context injection & portability", async () => {
      assert.equal((await callA("GET", base + "/memory/notes/2025-02-31")).status, 400);
      assert.equal((await callA("GET", base + "/memory/notes/" + today)).status, 404);

      const longPrefix = "历史填充内容".repeat(2500) + "\n";
      const todayTail = "- 今日最新进展：硅胶模具已签样\n";
      const savedToday = await api(callA, "PUT", base + "/memory/notes/" + today, {
        content: longPrefix + todayTail,
        revision: null,
      });
      assert.equal(savedToday.exists, true);
      assert.equal(
        (
          await callA("PUT", base + "/memory/notes/" + today, {
            content: "stale write",
            revision: "wrong-rev",
          })
        ).status,
        409,
      );
      await api(callA, "PUT", base + "/memory/notes/" + yesterday, {
        content: "# " + yesterday + "\n- 昨日确认包装盒尺寸\n",
        revision: null,
      });
      await api(callA, "PUT", base + "/memory/notes/" + oldDate, {
        content: "# " + oldDate + "\n- 李明反馈金属支架打样报价 52 元一件\n",
        revision: null,
      });

      const agents = await fs.readFile(path.join(bound.dir, "AGENTS.md"), "utf8");
      assert.doesNotMatch(agents, /硅胶模具已签样|昨日确认包装盒尺寸|金属支架打样报价/);

      const remoteTurn = await api(callA, "POST", base + "/turn", {
        environmentId: "remote-device",
        projectId: "yotile-bot-project-" + bot.id,
        threadId: "yotile-bot-thread-" + bot.id,
        remote: true,
      });
      assert.match(remoteTurn.instructions, /硅胶模具已签样/);
      assert.doesNotMatch(
        remoteTurn.instructions,
        new RegExp(bound.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
    });

    await t.test("people profiles, CJK bigram search & pre-turn on-demand recall", async () => {
      for (const bad of ["../outside", ".secret", "README"]) {
        assert.equal(
          (
            await callA("PUT", base + "/memory/people/" + encodeURIComponent(bad), {
              content: "x",
            })
          ).status,
          400,
        );
      }
      const person = await api(callA, "PUT", base + "/memory/people/" + encodeURIComponent("李明"), {
        content: "# 李明\n- 样例供应商联系人，负责确认打样报价\n",
        revision: null,
      });
      assert.equal(person.name, "李明");

      const searchRes = await api(
        callA,
        "GET",
        base + "/memory/search?q=" + encodeURIComponent("金属打样报价"),
      );
      assert.equal(searchRes.mode, "lexical");
      assert.ok(searchRes.results.some((hit) => hit.source === "note" && hit.date === oldDate));
      assert.ok(searchRes.results.some((hit) => hit.source === "person" && hit.name === "李明"));

      const recallTurn = await api(callA, "POST", base + "/turn", {
        environmentId: bound.environmentId,
        projectId: bound.projectId,
        threadId: bound.threadId,
        query: "之前李明那边金属打样报价是多少？",
      });
      assert.match(recallTurn.recall, /陶瓷|打样/);
      assert.ok(recallTurn.recallHits > 0);

      const trivialTurn = await api(callA, "POST", base + "/turn", {
        environmentId: bound.environmentId,
        projectId: bound.projectId,
        threadId: bound.threadId,
        query: "你好",
      });
      assert.equal(trivialTurn.recall, null);
      assert.equal(trivialTurn.recallHits, 0);
    });

    await t.test("Memory Sleep preview, Layer 1 run, Pinned protection & restore", async () => {
      const beforeMemory = (await api(callA, "GET", base)).memory;
      const preview = await api(callA, "POST", base + "/memory/sleep/preview");
      assert.equal(preview.dryRun, true);
      assert.equal(preview.pinnedProtected, 1);
      assert.equal(preview.archivedPinnedDup, 1);
      assert.equal(preview.archivedExact, 1);
      assert.equal(preview.archivedExpired, 2);
      assert.equal(preview.archiveProposed.length, 4);
      // Dry run must not touch MEMORY.md or archive.
      assert.equal((await api(callA, "GET", base)).memory, beforeMemory);
      assert.equal((await api(callA, "GET", base + "/memory/archive")).total, 0);

      const ran = await api(callA, "POST", base + "/memory/sleep/run");
      assert.equal(ran.run.status, "succeeded");
      assert.equal(ran.run.archivedPinnedDup, 1);
      assert.equal(ran.run.archivedExact, 1);
      assert.equal(ran.run.archivedExpired, 2);
      assert.equal(ran.archiveCount, 4);
      assert.match(ran.bot.memory, /## Pinned[\s\S]*- 永远先给结论/);
      assert.match(ran.bot.memory, /周五发工厂排期表 \[2025-12-10\]/);
      assert.doesNotMatch(ran.bot.memory, /周五发工厂排期表 \[2025-12-01\]/);
      assert.doesNotMatch(ran.bot.memory, /临时跟进样本物流/);
      assert.doesNotMatch(ran.bot.memory, /短期测试方案/);
      assert.match(ran.bot.memory, /常规打样周期 15 天/);

      const archivePage = await api(callA, "GET", base + "/memory/archive?offset=0&limit=10");
      assert.equal(archivePage.total, 4);
      const expiredItem = archivePage.entries.find((e) => e.reason === "expired");
      assert.ok(expiredItem);

      const restored = await api(
        callA,
        "POST",
        base + "/memory/archive/" + encodeURIComponent(expiredItem.id) + "/restore",
      );
      assert.equal(restored.inserted, true);
      assert.equal(restored.archiveCount, 3);
      assert.match(restored.bot.memory, /临时跟进样本物流/);

      assert.equal((await callA("PUT", base + "/memory/sleep/config", { dailyTime: "04:30" })).status, 401);
    });

    let callB;
    await t.test("multi-machine Git merge preserves concurrent daily notes & archive JSONL", async () => {
      const remote = path.join(temp, "layered-remote.git");
      git(temp, "init", "--bare", remote);
      await api(callA, "PUT", "/sync", { remote, autoSync: false });
      const syncA1 = await api(callA, "POST", "/sync");
      assert.equal(syncA1.state, "idle", syncA1.lastError);

      git(temp, "clone", remote, rootB);
      ({ call: callB } = await startDaemon(t, rootB));
      await api(callB, "PUT", "/sync", { remote, autoSync: false });

      // Diverge on the same daily note and archive JSONL across both machines.
      const noteA = await api(callA, "GET", base + "/memory/notes/" + oldDate);
      const noteB = await api(callB, "GET", base + "/memory/notes/" + oldDate);
      await api(callA, "PUT", base + "/memory/notes/" + oldDate, {
        content: noteA.content + "- 机器 A 补充：运费另算\n",
        revision: noteA.revision,
      });
      await api(callB, "PUT", base + "/memory/notes/" + oldDate, {
        content: noteB.content + "- 机器 B 补充：首单 500 件起订\n",
        revision: noteB.revision,
      });

      const archiveFileA = path.join(rootA, bot.id, "archive/memory-archive.jsonl");
      const archiveFileB = path.join(rootB, bot.id, "archive/memory-archive.jsonl");
      const extraA = JSON.stringify({
        id: "sync-archive-a",
        content: "A 机器归档条目",
        rawLine: "- A 机器归档条目",
        section: "Learned",
        archivedAt: "2026-12-25T10:00:00.000Z",
        reason: "manual",
        mergedInto: null,
        sourceDate: null,
      });
      const extraB = JSON.stringify({
        id: "sync-archive-b",
        content: "B 机器归档条目",
        rawLine: "- B 机器归档条目",
        section: "Learned",
        archivedAt: "2026-12-25T11:00:00.000Z",
        reason: "manual",
        mergedInto: null,
        sourceDate: null,
      });
      await fs.appendFile(archiveFileA, extraA + "\n");
      await fs.appendFile(archiveFileB, extraB + "\n");

      assert.equal((await api(callA, "POST", "/sync")).state, "idle");
      const syncB = await api(callB, "POST", "/sync");
      assert.equal(syncB.state, "idle", syncB.lastError);
      assert.equal((await api(callA, "POST", "/sync")).state, "idle");

      for (const machine of [callA, callB]) {
        const mergedNote = await api(machine, "GET", base + "/memory/notes/" + oldDate);
        assert.match(mergedNote.content, /运费另算/);
        assert.match(mergedNote.content, /首单 500 件起订/);
        const mergedArchive = await api(machine, "GET", base + "/memory/archive?limit=20");
        assert.ok(mergedArchive.entries.some((e) => e.id === "sync-archive-a"));
        assert.ok(mergedArchive.entries.some((e) => e.id === "sync-archive-b"));
      }

      // Tombstone anti-resurrection: Machine A archives an expired Learned entry while Machine B
      // edits MEMORY.md offline still containing that expired entry; rebase must NOT resurrect it.
      const beforeA = await api(callA, "GET", base);
      const beforeB = await api(callB, "GET", base);
      assert.match(beforeA.memory, /临时跟进样本物流/);
      assert.match(beforeB.memory, /临时跟进样本物流/);
      const sleepA = await api(callA, "POST", base + "/memory/sleep/run");
      assert.equal(sleepA.run.archivedExpired, 1);
      assert.doesNotMatch(sleepA.bot.memory, /临时跟进样本物流/);
      await api(callB, "PATCH", base, {
        revision: beforeB.revision,
        memory: beforeB.memory + "- 机器 B 离线新增长期事实 [2026-12-26]\n",
      });
      assert.equal((await api(callA, "POST", "/sync")).state, "idle");
      const syncB2 = await api(callB, "POST", "/sync");
      assert.equal(syncB2.state, "idle", syncB2.lastError);
      assert.equal((await api(callA, "POST", "/sync")).state, "idle");
      for (const machine of [callA, callB]) {
        const latest = await api(machine, "GET", base);
        assert.match(latest.memory, /机器 B 离线新增长期事实/);
        assert.doesNotMatch(latest.memory, /临时跟进样本物流/);
      }
    });

    await t.test("a later Git conflict keeps the Learned facts retained by Memory Sleep", async () => {
      const pin = "- 每次报价保留币种";
      const older = "- 周五发送采购排期 [2025-11-01]";
      const newer = "- 周五发送采购排期 [2025-12-01]";
      // Historical archives store at most 140 characters of mergedInto for display.
      const identical = "- " + "验收时复核采购编号与签字。".repeat(13) + " [2025-12-01]";
      const sample = await api(callA, "POST", "", {
        name: "排期",
        environmentId: "local-a",
        memory: [
          "# Memory", "", "## Pinned", pin, "", "## Learned", older, newer, identical, identical, "",
        ].join("\n"),
      });
      const route = "/" + sample.id;
      const sync = async (machine) => {
        const result = await api(machine, "POST", "/sync");
        assert.equal(result.state, "idle", result.lastError);
      };
      await sync(callA);
      await sync(callB);
      const peers = [callA, callB];
      const additions = ["- A 确认交期", "- B 确认运费"];
      const sleep = await api(callA, "POST", route + "/memory/sleep/run");
      assert.equal(sleep.run.archivedExact, 2);
      for (const [index, machine] of peers.entries()) {
        const bot = await api(machine, "GET", route);
        await api(machine, "PATCH", route, {
          revision: bot.revision,
          memory: bot.memory + additions[index] + "\n",
        });
      }
      await sync(callA);
      await sync(callB);
      await sync(callA);
      for (const machine of peers) {
        const { memory } = await api(machine, "GET", route);
        const [pinned, learned] = memory.split("## Learned");
        assert.ok(pinned.includes(pin));
        assert.deepEqual(learned.trim().split("\n").sort(), [newer, identical, ...additions].sort());
      }
    });
  },
);

test("PM-028: only started conversation resets fold Bot history and paging preserves topic identity", () => {
  const prompt = (id, extra = {}) => ({
    id, kind: "message", message: { role: "user" },
    projectedItem: { item: { type: "user_message", inputIntent: "turn_start", messageId: id,
      runId: id, freshContext: true, ...extra } },
  });
  const rows = [prompt("initial", { freshContext: false }), prompt("scheduled", { scheduledTaskId: "task" }),
    prompt("pending", { status: "pending" }), prompt("rolled"), prompt("cancelled"), prompt("clear"),
    prompt("legacy", { freshContext: undefined })];
  const boundaries = privateTopicBoundaries(rows, [
    { id: "rolled", freshContext: true, status: "rolled_back" },
    { id: "cancelled", freshContext: true, status: "cancelled", startedAt: null },
    { id: "legacy", freshContext: true, status: "completed", userMessageId: "legacy" },
  ]);
  assert.deepEqual([...boundaries], ["clear", "legacy"]);
  const split = (page) => splitTopics(page, (row) => boundaries.has(row.id));
  assert.equal(split(rows).history[0].id, split(rows.slice(2)).history[0].id);
  assert.deepEqual(split(rows).current, [rows.at(-1)]);
  assert.equal(split(rows.slice(0, 5)).history.length, 0);
});

test("a lane posts and hands off only the completed room answer", () => {
  const runId = "room-turn";
  const progress = {
    type: "assistant_message", runId, messageId: "progress", status: "completed",
    streaming: false, phase: "commentary", text: "先看 @采购 的记录",
  };
  const answer = { ...progress, messageId: "answer", phase: "final_answer", text: "" };
  const projection = {
    turnItems: [progress, answer],
    messages: [
      { id: "progress", role: "assistant", runId, text: progress.text, streaming: false },
      { id: "answer", role: "assistant", runId, text: "产品：(no output)", streaming: false },
    ],
  };
  assert.equal(selectRoomReply(projection, runId, "产品"), null);
  projection.messages[1].text = "产品：@设计 请确认排期";
  assert.equal(selectRoomReply(projection, runId, "产品"), "@设计 请确认排期");
  assert.equal(selectRoomReply({ ...projection, turnItems: [] }, runId, "产品"), "@设计 请确认排期");
});

test(
  "Bot collaboration rooms, local lanes/media, and Git sync merge",
  { timeout: 60_000 },
  async (t) => {
    const temp = await temporary(t);
    const remote = path.join(temp, "remote.git");
    await fs.mkdir(remote, { recursive: true });
    git(remote, "init", "--bare");

    const rootA = path.join(temp, "machine-a", "bots");
    const rootB = path.join(temp, "machine-b", "bots");
    const { call: callA } = await startDaemon(t, rootA);
    const { call: callB } = await startDaemon(t, rootB);
    const api = async (call, method, suffix, body) => {
      const res = await call(method, suffix, body);
      const text = await res.text();
      assert.ok(res.ok, `${method} ${suffix} -> ${res.status}: ${text}`);
      return text ? JSON.parse(text) : null;
    };

    const botA = await api(callA, "POST", "", {
      environmentId: "env-a",
      name: "支持助手",
      instructions: "负责工厂出库接口与仓储同步",
    });
    const botB = await api(callA, "POST", "", {
      environmentId: "env-a",
      name: "项目助手",
      instructions: "负责新品前端与出库状态展示",
    });
    await api(callA, "PUT", `/${botA.id}/memory/state`, {
      content: "- 正在联调手机出库页异常枚举",
    });
    const fullBotA = await api(callA, "GET", `/${botA.id}`);
    assert.match(fullBotA.workingState, /手机出库页异常枚举/);

    // Auto-named room creation (defaults to maxAutoHandoffs=6), message append, dedupeKey idempotency, lane persistence, prepare-turn
    const room = await api(callA, "POST", "/rooms", {
      memberBotIds: [botA.id, botB.id],
      description: "打通出库异常状态字段",
      mode: "smart",
    });
    assert.equal(room.name, "支持助手 & 项目助手");
    assert.equal(room.mode, "smart");
    assert.equal(room.maxAutoHandoffs, 6);

    // Local media stored outside ~/.yotile/bots so Git repo remains pure text
    const png1x1 =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const uploaded = await api(callA, "POST", `/rooms/${room.id}/media`, {
      name: "bug.png",
      mimeType: "image/png",
      dataUrl: png1x1,
    });
    assert.match(uploaded.mediaFile, /^[a-f0-9-]+\.png$/);
    const m1 = await api(callA, "POST", `/rooms/${room.id}/messages`, {
      senderType: "human",
      senderName: "主人",
      text: "@支持助手 查一下 outbound_status 返回值",
      mentions: [botA.id],
      attachments: [uploaded],
      dedupeKey: "human-turn-1",
    });
    assert.equal(m1.duplicate, false);
    assert.equal(m1.message.seq, 1);
    const fetchedMedia = await callA("GET", `/rooms/${room.id}/media/${uploaded.mediaFile}`);
    assert.equal(fetchedMedia.status, 200);
    assert.equal(fetchedMedia.headers.get("content-type"), "image/png");
    const badMedia = await callA("GET", `/rooms/${room.id}/media/..%2Froom.json`);
    assert.equal(badMedia.status, 404);
    await assert.rejects(fs.stat(path.join(rootA, "_rooms", room.id, uploaded.mediaFile)));

    const m1Dup = await api(callA, "POST", `/rooms/${room.id}/messages`, {
      senderType: "human",
      senderName: "主人",
      text: "duplicate ignored",
      dedupeKey: "human-turn-1",
    });
    assert.equal(m1Dup.duplicate, true);
    assert.equal(m1Dup.message.id, m1.message.id);

    const lane = await api(callA, "PUT", `/rooms/${room.id}/lanes/${botA.id}`, {
      environmentId: "env-a",
      projectId: "yotile-bot-project-" + botA.id,
      threadId: `yotile-room-lane-v2-${room.id}-${botA.id}`,
      lastSeenSeq: 0,
    });
    assert.equal(lane.lastSeenSeq, 0);
    const localJson = JSON.parse(
      await fs.readFile(path.join(path.dirname(rootA), "local.json"), "utf8"),
    );
    assert.equal(
      localJson.rooms[room.id].lanes[botA.id].threadId,
      `yotile-room-lane-v2-${room.id}-${botA.id}`,
    );

    async function roomProof(call, member, environmentId, extra = {}) {
      const userMessageId = randomUUID();
      const sourceThread = { environmentId, threadId: "yotile-room-lane-v2-" + room.id + "-" + member.id };
      const prepared = await api(call, "POST", "/rooms/" + room.id + "/prepare-turn", {
        botId: member.id, userMessageId, ...sourceThread, ...extra,
      });
      return { prepared, proof: { userMessageId, sourceThread, replyReceipt: prepared.replyReceipt, dedupeKey: "lane-run:" + randomUUID() } };
    }
    const { prepared, proof: proofA } = await roomProof(callA, botA, "env-a", {
      triggerReason: "主人直接 @了你", addressedBy: "主人",
    });
    assert.equal(prepared.latestSeq, 1);
    assert.match(prepared.roomContext, /支持助手（@支持助手 · 你）/);
    assert.match(prepared.roomContext, /\(no output\)/);
    assert.match(prepared.roomContext, /直接写角色名不要加/);
    assert.match(prepared.roomContext, /按「工作约定」派活.*确认工作区可用.*t3_thread_send 续原线程.*阶段交付不结单/);
    assert.doesNotMatch(prepared.roomContext, /delegate_task|在关联项目开独立 worktree/);
    assertBackgroundWork(prepared.instructions);
    assert.equal(prepared.snapshotScope, "room-public-v1");
    assert.match(prepared.userPrompt, /outbound_status/);
    const localDate = new Date(m1.message.createdAt);
    const pad2 = (n) => String(n).padStart(2, "0");
    const expectedStamp = `${localDate.getFullYear()}-${pad2(localDate.getMonth() + 1)}-${pad2(localDate.getDate())} ${pad2(localDate.getHours())}:${pad2(localDate.getMinutes())}`;
    assert.ok(
      prepared.userPrompt.includes(expectedStamp),
      `expected local timestamp ${expectedStamp} in prompt: ${prepared.userPrompt}`,
    );
    assert.doesNotMatch(prepared.instructions, /手机出库页异常枚举/);

    // Multi-machine sync & concurrent messages.jsonl union merge
    for (const call of [callA, callB]) {
      await api(call, "PUT", "/sync", { remote: "file://" + remote, autoSync: false });
    }
    assert.equal((await api(callA, "POST", "/sync")).state, "idle");
    const syncB = await api(callB, "POST", "/sync");
    assert.equal(syncB.state, "idle", syncB.lastError);

    const roomsOnB = await api(callB, "GET", "/rooms");
    assert.equal(roomsOnB.rooms.length, 1);
    assert.equal(roomsOnB.rooms[0].id, room.id);

    await api(callA, "POST", `/rooms/${room.id}/messages`, {
      senderType: "bot",
      botId: botA.id,
      senderName: botA.name,
      text: "A 机器排查：字段为 outbound_status",
      ...proofA,
    });
    const laneFor = (member, environmentId) => api(callB, "PUT", "/rooms/" + room.id + "/lanes/" + member.id, {
      environmentId, projectId: "yotile-bot-project-" + member.id, threadId: "yotile-room-lane-v2-" + room.id + "-" + member.id,
    });
    await laneFor(botB, "env-b");
    const { proof: proofB } = await roomProof(callB, botB, "env-b");
    await api(callB, "POST", `/rooms/${room.id}/messages`, {
      senderType: "bot",
      botId: botB.id,
      senderName: botB.name,
      text: "B 机器排查：前端目前按 status 枚举解析",
      ...proofB,
    });
    assert.equal((await api(callA, "POST", "/sync")).state, "idle");
    const syncB2 = await api(callB, "POST", "/sync");
    assert.equal(syncB2.state, "idle", syncB2.lastError);
    assert.equal((await api(callA, "POST", "/sync")).state, "idle");

    for (const call of [callA, callB]) {
      const merged = await api(call, "GET", `/rooms/${room.id}`);
      assert.equal(merged.messages.length, 3);
      assert.deepEqual(
        merged.messages.map((m) => m.seq),
        [1, 2, 3],
      );
      assert.ok(merged.messages.some((m) => m.text.includes("A 机器排查")));
      assert.ok(merged.messages.some((m) => m.text.includes("B 机器排查")));
    }

    // PM-004 regression: incremental delta skips bot's own messages while delivering interleaved teammate messages,
    // and cross-machine reuseExistingLane skips already-seen history up to the bot's last own message.
    await api(callA, "PUT", `/rooms/${room.id}/lanes/${botA.id}`, {
      environmentId: "env-a",
      projectId: "yotile-bot-project-" + botA.id,
      threadId: `yotile-room-lane-v2-${room.id}-${botA.id}`,
      lastSeenSeq: 1,
    });
    const deltaForA = await api(callA, "POST", `/rooms/${room.id}/prepare-turn`, {
      botId: botA.id,
      triggerReason: "继续接力",
      addressedBy: "主人", userMessageId: randomUUID(),
    });
    assert.match(deltaForA.userPrompt, /B 机器排查/);
    assert.doesNotMatch(deltaForA.userPrompt, /A 机器排查/);

    // Machine B has no local lane cursor yet (lastSeenSeq=0), post #4 from human then wake botA with reuseExistingLane
    await api(callB, "POST", `/rooms/${room.id}/messages`, {
      senderType: "human",
      senderName: "主人",
      text: "@支持助手 跨机追问第 4 条",
      mentions: [botA.id],
      dedupeKey: "cross-machine-4",
    });
    await laneFor(botA, "env-a");
    const reusedOnB = await api(callB, "POST", `/rooms/${room.id}/prepare-turn`, {
      botId: botA.id,
      triggerReason: "主人直接 @了你",
      addressedBy: "主人", userMessageId: randomUUID(),
      reuseExistingLane: true,
    });
    assert.match(reusedOnB.userPrompt, /跨机追问第 4 条/);
    assert.doesNotMatch(reusedOnB.userPrompt, /outbound_status 返回值/);
    assert.doesNotMatch(reusedOnB.userPrompt, /A 机器排查/);

    // PM-028: a recovered lane reply stays in the closing topic as the page grows.
    const post = (body) => api(callA, "POST", "/rooms/" + room.id + "/messages", body);
    const recovered = await post({ senderType: "bot", botId: botA.id, text: "补录回复", ...(await roomProof(callA, botA, "env-a")).proof });
    const divider = await post({ senderType: "system", kind: "divider", text: "新话题", expectedTopicId: null });
    await post({ senderType: "human", text: "新议题", expectedTopicId: divider.message.id });
    const page = await api(callA, "GET", "/rooms/" + room.id + "?limit=3");
    const all = await api(callA, "GET", "/rooms/" + room.id);
    const recent = splitTopics(page.messages, isRoomDivider);
    const entire = splitTopics(all.messages, isRoomDivider);
    assert.equal(recent.history[0].id, entire.history[0].id);
    assert.equal(recent.history[0].rows[0].id, recovered.message.id);
    assert.deepEqual(recent.current, entire.current);
    assert.deepEqual(entire.current.map((m) => m.text), ["新话题", "新议题"]);

    // Deleting a Bot removes it cleanly from room membership
    await api(callA, "DELETE", `/${botB.id}`);
    const afterDelete = await api(callA, "GET", `/rooms/${room.id}`);
    assert.deepEqual(afterDelete.memberBotIds, [botA.id]);

    // Room update (archive / pin / extended handoff cap) & delete
    const updated = await api(callA, "PATCH", `/rooms/${room.id}`, {
      revision: afterDelete.revision,
      name: "出库联调（已结案）",
      maxAutoHandoffs: 12,
      archived: true,
    });
    assert.equal(updated.archived, true);
    assert.equal(updated.name, "出库联调（已结案）");
    assert.equal(updated.maxAutoHandoffs, 12);
    await api(callA, "DELETE", `/rooms/${room.id}`);
    assert.equal((await api(callA, "GET", "/rooms")).rooms.length, 0);
  },
);

// Audit bootstrap must neither overwrite custom text nor traverse any symlink level.
test("memory-audit bootstrap preserves customization and refuses symlinks", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audit-bootstrap-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, BUNDLED_MEMORY_AUDIT_SKILL_REL_PATH);
  assert.equal(ensureMemoryAuditSkill(dir), true);
  await fs.writeFile(file, "custom audit");
  assert.equal(ensureMemoryAuditSkill(dir), false);
  assert.equal(await fs.readFile(file, "utf8"), "custom audit");
  for (const rel of [".agents/skills/memory-audit/SKILL.md", ".agents/skills/memory-audit", ".agents/skills", ".agents"]) {
    const target = path.join(dir, rel);
    const saved = target + ".saved";
    await fs.rename(target, saved);
    await fs.symlink(saved, target);
    assert.equal(ensureMemoryAuditSkill(dir), false);
    await fs.unlink(target);
    await fs.rename(saved, target);
  }
  assert.equal(await fs.readFile(file, "utf8"), "custom audit");
});

test("Spaces store, isolate and synchronize shared memory and memberships", { timeout: 45_000 }, async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "a/bots");
  const peerRoot = path.join(temp, "b/bots");
  const remote = path.join(temp, "spaces.git");
  const { call } = await startDaemon(t, root);
  const api = async (method, route, body, expected = 200, machine = call) => {
    const response = await machine(method, route, body);
    const text = await response.text();
    assert.equal(response.status, expected, method + " " + route + ": " + text);
    return text ? JSON.parse(text) : null;
  };
  assert.deepEqual(await api("GET", "/spaces"), { spaces: [] });
  assert.equal((await call("GET", "/spaces", undefined, { Origin: "https://example.org" })).status, 403);

  for (const invalid of [
    { name: "  " }, { name: "😀".repeat(61) }, { name: "a\0b" }, { color: "#abc" },
    { color: null }, { order: "1" }, { order: null }, { content: null }, { content: "a\0b" },
    { content: "记".repeat(85_334) },
  ]) await api("POST", "/spaces", { name: "有效名称", ...invalid }, 400);
  const work = await api("POST", "/spaces", {
    name: "  项目交付  ", color: "#469cf0", content: "delivery-forecast-547", order: 2,
  }, 201);
  const travel = await api("POST", "/spaces", { name: "旅行计划", content: "travel-itinerary-924" }, 201);
  const empty = await api("POST", "/spaces", { name: "空领域", order: -1 }, 201);
  assert.match(work.id, /^[a-f0-9-]{36}$/);
  assert.equal(work.name, "项目交付");
  assert.equal(travel.color, "#6366f1");
  assert.equal(travel.order, 3);
  assert.equal(empty.content, "");
  assert.deepEqual((await api("GET", "/spaces")).spaces.map(({ id }) => id), [empty.id, work.id, travel.id]);
  const spaceRoute = "/spaces/" + work.id;
  assert.deepEqual(await api("GET", spaceRoute), work);
  await api("PATCH", spaceRoute, { name: "证据改写", revision: "stale" }, 409);
  await api("PATCH", spaceRoute, { name: "缺少版本" }, 409);
  await api("PATCH", spaceRoute, { order: "0", revision: work.revision }, 400);
  await api("DELETE", spaceRoute, { revision: "stale" }, 409);

  await api("PUT", "/shared", { content: "shared-baseline-718" });
  const botBody = { environmentId: "spaces-local", name: "交付 Bot" };
  const missingId = "11111111-1111-4111-8111-111111111111";
  await api("POST", "", { ...botBody, spaceId: missingId }, 400);
  const botA = await api("POST", "", { ...botBody, spaceId: work.id }, 201);
  const botB = await api("POST", "", { ...botBody, name: "旅行 Bot", spaceId: travel.id }, 201);
  const general = await api("POST", "", { ...botBody, name: "通用 Bot" }, 201);
  const botRoute = "/" + botA.id;
  await api("PATCH", botRoute, { revision: botA.revision, spaceId: "../SHARED.md" }, 400);
  const moved = await api("PATCH", "/" + general.id, { revision: general.revision, spaceId: empty.id });
  assert.equal(moved.spaceId, empty.id);
  assert.doesNotMatch(await fs.readFile(path.join(general.dir, "AGENTS.md"), "utf8"), /领域共享记忆/);
  assert.equal((await api("PATCH", "/" + general.id, { revision: moved.revision, spaceId: null })).spaceId, null);
  const memberBotIds = [botA.id, botB.id, general.id];
  await api("POST", "/rooms", { memberBotIds, spaceId: missingId }, 400);
  const room = await api("POST", "/rooms", { memberBotIds, spaceId: travel.id }, 201);
  const roomRoute = "/rooms/" + room.id;
  await api("PATCH", roomRoute, { revision: room.revision, spaceId: {} }, 400);
  const movedRoom = await api("PATCH", roomRoute, { revision: room.revision, spaceId: work.id });
  assert.equal(movedRoom.spaceId, work.id);
  await api("POST", roomRoute + "/messages", { senderType: "human", text: "检查规划", expectedAudienceEpoch: movedRoom.audienceEpoch }, 201);
  const counts = await api("GET", spaceRoute);
  assert.equal(counts.botCount, 1);
  assert.equal(counts.roomCount, 1);

  const turn = (bot, remote = false) => api("POST", "/" + bot.id + "/turn", {
    remote, environmentId: remote ? "spaces-remote" : botBody.environmentId,
    projectId: "yotile-bot-project-" + bot.id, threadId: "thread",
  });
  const prepare = async (bot, remote = false) => {
    const current = await api("GET", roomRoute);
    await api("PUT", roomRoute + "/lanes/" + bot.id, { environmentId: "fixture", projectId: "native-" + bot.id,
      threadId: "yotile-room-lane-v2-" + room.id + "-" + bot.id + (current.audienceEpoch ? "-" + current.audienceEpoch : "") });
    return api("POST", roomRoute + "/prepare-turn", { botId: bot.id, userMessageId: randomUUID(), expectedAudienceEpoch: current.audienceEpoch, remote });
  };
  const agents = (bot) => fs.readFile(path.join(bot.dir, "AGENTS.md"), "utf8");
  for (const bot of [botA, botB, general]) {
    for (const text of [await agents(bot), (await prepare(bot)).instructions, (await prepare(bot, true)).instructions]) {
      assert.match(text, /## 全局规则\s+shared-baseline-718/);
      assert.ok(!text.includes(work.content) && !text.includes(travel.content));
    }
  }
  assert.match((await turn(botA)).instructions, /shared-baseline-718/);
  assert.ok((await turn(botA)).instructions.includes(work.content));
  const updated = await api("PATCH", spaceRoute, {
    revision: counts.revision, name: "项目交付二组", color: "#b45309", order: 4,
  });
  assert.equal(updated.path, work.path);
  assert.equal(updated.content, work.content);
  assert.notEqual(updated.revision, work.revision);
  assert.deepEqual((await api("GET", "/spaces")).spaces.map(({ id }) => id), [empty.id, travel.id, work.id]);
  await api("PATCH", spaceRoute, { revision: work.revision, content: "陈旧版本" }, 409);
  const changed = await api("PATCH", spaceRoute, { revision: updated.revision, content: "delivery-target-743" });

  git(temp, "init", "--bare", remote);
  await api("PUT", "/sync", { remote, autoSync: true });
  const sync = async (machine = call) => {
    const status = await api("POST", "/sync", undefined, 200, machine);
    assert.equal(status.state, "idle", status.lastError);
  };
  await sync();
  const relPath = "_spaces/" + work.id + "/SHARED.md";
  const waitFor = async (check, message) => {
    const deadline = Date.now() + 10_000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, message);
      await delay(75);
    }
  };
  await fs.writeFile(changed.path, "watcher-verified-349");
  assert.doesNotMatch(await agents(botA), /watcher-verified-349/);
  assert.doesNotMatch(await agents(botB), /watcher-verified-349/);
  const spaceConfigFile = path.join(path.dirname(changed.path), "space.json");
  const spaceConfig = JSON.parse(await fs.readFile(spaceConfigFile, "utf8"));
  await fs.writeFile(spaceConfigFile + ".tmp", JSON.stringify({ ...spaceConfig, name: "外部改名" }));
  await fs.rename(spaceConfigFile + ".tmp", spaceConfigFile);
  assert.doesNotMatch(await agents(botA), /外部改名/);
  assert.doesNotMatch(await agents(botB), /外部改名/);
  await waitFor(() =>
    git(remote, "show", "HEAD:" + relPath) === "watcher-verified-349" &&
    JSON.parse(git(remote, "show", "HEAD:" + path.dirname(relPath) + "/space.json")).name === "外部改名",
  "space watcher did not sync");
  const { hits } = await api("GET", "/search?scope=memory&q=watcher-verified-349");
  assert.ok(hits.some((hit) => hit.kind === "shared_memory" && hit.spaceId === work.id && hit.spaceName === "外部改名"));
  await api("PUT", "/sync", { autoSync: false });

  git(temp, "clone", remote, peerRoot);
  const { call: peer } = await startDaemon(t, peerRoot);
  await api("PUT", "/sync", { remote, autoSync: false }, 200, peer);
  const peerDoc = await api("GET", spaceRoute, undefined, 200, peer);
  assert.equal(peerDoc.content, "watcher-verified-349");
  assert.equal((await api("GET", botRoute, undefined, 200, peer)).spaceId, work.id);
  const peerAgents = path.join(peerRoot, botA.id, "AGENTS.md");
  assert.doesNotMatch(await fs.readFile(peerAgents, "utf8"), /watcher-verified-349/);

  await api("PATCH", spaceRoute, { revision: peerDoc.revision, content: "branch-a" });
  await api("PATCH", spaceRoute, { revision: peerDoc.revision, content: "branch-b" }, 200, peer);
  await sync();
  const conflict = await api("POST", "/sync", undefined, 200, peer);
  assert.equal(conflict.state, "error");
  assert.ok(conflict.lastError.includes(relPath));
  assert.equal(git(remote, "show", "HEAD:" + relPath), "branch-a");
  assert.equal((await api("GET", spaceRoute, undefined, 200, peer)).content, "branch-b");
  assert.doesNotMatch(await fs.readFile(peerAgents, "utf8"), /branch-b/);
  // Reconcile the edits, then verify a deletion is synced without resurrecting members or memory.
  git(peerRoot, "reset", "--hard", "origin/HEAD");
  await api("DELETE", spaceRoute, { revision: (await api("GET", spaceRoute)).revision }, 204);
  assert.doesNotMatch(await agents(botA), /领域共享记忆|branch-a/);
  assert.equal((await api("GET", botRoute)).spaceId, null);
  const remainingRoom = await api("GET", roomRoute);
  assert.equal(remainingRoom.spaceId, null);
  assert.deepEqual(remainingRoom.memberBotIds, memberBotIds);
  assert.equal(remainingRoom.messages.length, 0);
  for (const file of [path.join(botA.dir, "bot.json"), path.join(root, "_rooms", room.id, "room.json")]) {
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).spaceId, null);
  }
  await api("GET", spaceRoute, undefined, 404);
  await sync();
  await sync(peer);
  assert.equal((await api("GET", roomRoute, undefined, 200, peer)).spaceId, null);
  assert.doesNotMatch(await fs.readFile(peerAgents, "utf8"), /领域共享记忆/);

  const travelDir = path.dirname(travel.path);
  await fs.rename(travelDir, travelDir + ".offline");
  const staleBot = await api("GET", "/" + botB.id);
  assert.equal(staleBot.spaceId, null);
  await api("PATCH", "/" + botB.id, { revision: staleBot.revision, pinned: true });
  const travelRoom = await api("PATCH", roomRoute, { spaceId: empty.id });
  await fs.rm(path.dirname(empty.path), { recursive: true });
  assert.equal((await api("GET", "/rooms")).rooms.find((item) => item.id === travelRoom.id).spaceId, null);
  await waitFor(async () => !(await agents(botB)).includes(travel.content), "removed space persisted in Bot instructions");
  await fs.rename(travelDir + ".offline", travelDir);
  await api("DELETE", "/spaces/" + travel.id, undefined, 204);
});

test("PM-016: Space membership survives single-sided rebases and blocks divergent assignments", { timeout: 45_000 }, async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "a/bots");
  const peerRoot = path.join(temp, "b/bots");
  const remote = path.join(temp, "spaces.git");
  const { call } = await startDaemon(t, root, { captureStderr: true });
  const api = async (machine, method, route, body, expected = 200) => {
    const response = await machine(method, route, body);
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const sync = (machine) => api(machine, "POST", "/sync");
  const publish = async (machine) => {
    const status = await sync(machine);
    assert.equal(status.state, "idle", status.lastError);
  };
  const first = await api(call, "POST", "/spaces", { name: "交付", content: "first-domain" }, 201);
  const second = await api(call, "POST", "/spaces", { name: "阅读", content: "second-domain" }, 201);
  const bot = await api(call, "POST", "", { name: "Bot", environmentId: "local" }, 201);
  const room = await api(call, "POST", "/rooms", { memberBotIds: [bot.id] }, 201);
  const botFile = bot.id + "/bot.json";
  const roomFile = "_rooms/" + room.id + "/room.json";
  const readProfile = async (dir, rel) => JSON.parse(await fs.readFile(path.join(dir, rel), "utf8"));
  const writeProfile = (dir, rel, config) =>
    fs.writeFile(path.join(dir, rel), JSON.stringify(config) + "\n");
  const remoteProfile = (rel) => JSON.parse(git(remote, "show", "HEAD:" + rel));

  git(temp, "init", "--bare", remote);
  await api(call, "PUT", "/sync", { remote, autoSync: false });
  await publish(call);
  git(temp, "clone", remote, peerRoot);
  const { call: peer } = await startDaemon(t, peerRoot, { captureStderr: true });
  await api(peer, "PUT", "/sync", { remote, autoSync: false });

  // A single-line profile forces Git to ask the resolver about otherwise independent field edits.
  for (const rel of [botFile, roomFile]) await writeProfile(root, rel, await readProfile(root, rel));
  await publish(call);
  await publish(peer);
  const botBase = await readProfile(root, botFile);
  const roomBase = await readProfile(root, roomFile);

  for (const [rel, base] of [[botFile, botBase], [roomFile, roomBase]]) {
    await t.test(rel.endsWith("bot.json") ? "divergent Bot assignments" : "divergent Room assignments", async () => {
      await writeProfile(root, rel, { ...base, spaceId: first.id });
      await writeProfile(peerRoot, rel, { ...base, spaceId: second.id });
      await publish(call);
      const incoming = git(remote, "rev-parse", "HEAD");
      const result = await sync(peer);
      assert.equal(result.state, "error");
      assert.ok(result.lastError.includes(rel), result.lastError);
      assert.equal(git(remote, "rev-parse", "HEAD"), incoming);
      assert.equal(git(peerRoot, "status", "--porcelain"), "");
      await assert.rejects(fs.stat(path.join(peerRoot, ".git/rebase-merge")), { code: "ENOENT" });
      assert.equal(remoteProfile(rel).spaceId, first.id);
      assert.equal((await readProfile(peerRoot, rel)).spaceId, second.id);
      if (rel === botFile) {
        const agents = await fs.readFile(path.join(peerRoot, bot.id, "AGENTS.md"), "utf8");
        assert.doesNotMatch(agents, /second-domain/);
        assert.doesNotMatch(agents, /first-domain/);
      }
      git(peerRoot, "reset", "--hard", incoming);
    });
  }

  await t.test("merge independent Bot and Room name and membership edits in both directions", async () => {
    for (const rel of [botFile, roomFile]) {
      const base = await readProfile(root, rel);
      await writeProfile(root, rel, { ...base, spaceId: second.id });
      await writeProfile(peerRoot, rel, { ...base, name: "本机改名" });
    }
    await publish(call);
    await publish(peer);
    for (const rel of [botFile, roomFile]) {
      assert.equal(remoteProfile(rel).spaceId, second.id);
      assert.equal(remoteProfile(rel).name, "本机改名");
    }
    assert.doesNotMatch(await fs.readFile(path.join(peerRoot, bot.id, "AGENTS.md"), "utf8"), /second-domain/);
    await publish(call);

    // Restore single-line formatting in the shared base before the second conflict.
    for (const rel of [botFile, roomFile]) {
      const base = await readProfile(root, rel);
      await writeProfile(root, rel, { ...base, removeUpstream: true, removeLocally: true, both: "base" });
    }
    await publish(call);
    await publish(peer);
    for (const rel of [botFile, roomFile]) {
      const base = await readProfile(root, rel);
      const upstream = { ...base, name: "对端改名", both: "upstream" };
      const local = { ...base, spaceId: first.id, both: "local" };
      delete upstream.removeUpstream;
      delete local.removeLocally;
      await writeProfile(root, rel, upstream);
      await writeProfile(peerRoot, rel, local);
    }
    await publish(call);
    await publish(peer);
    for (const rel of [botFile, roomFile]) {
      const merged = remoteProfile(rel);
      assert.equal(merged.spaceId, first.id);
      assert.equal(merged.name, "对端改名");
      assert.equal(merged.both, "local");
      assert.equal(Object.hasOwn(merged, "removeUpstream"), false);
      assert.equal(Object.hasOwn(merged, "removeLocally"), false);
    }
    await publish(call);
  });

  await t.test("add/add without a base, malformed JSON and delete/modify", async () => {
    const rel = "_rooms/11111111-1111-4111-8111-111111111111/room.json";
    const profile = { ...roomBase, id: path.basename(path.dirname(rel)) };
    for (const dir of [root, peerRoot]) await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeProfile(root, rel, { ...profile, spaceId: first.id, upstreamOnly: { enabled: true } });
    await writeProfile(peerRoot, rel, { ...profile, name: "本机新群聊", spaceId: null });
    await publish(call);
    await publish(peer);
    assert.equal(remoteProfile(rel).spaceId, first.id);
    assert.equal(remoteProfile(rel).name, "本机新群聊");
    assert.deepEqual(remoteProfile(rel).upstreamOnly, { enabled: true });
    await publish(call);

    await writeProfile(root, rel, { ...profile, spaceId: second.id });
    await fs.writeFile(path.join(peerRoot, rel), "{ malformed\n");
    await publish(call);
    const result = await sync(peer);
    assert.equal(result.state, "error");
    assert.ok(result.lastError.includes(rel), result.lastError);
    assert.match(result.lastError, /无法读取成员配置/);
    assert.equal(await fs.readFile(path.join(peerRoot, rel), "utf8"), "{ malformed\n");
    assert.equal(git(peerRoot, "status", "--porcelain"), "");
    assert.equal(remoteProfile(rel).spaceId, second.id);

    git(peerRoot, "reset", "--hard", git(remote, "rev-parse", "HEAD"));
    await fs.rm(path.join(root, rel));
    await writeProfile(peerRoot, rel, { ...profile, spaceId: first.id });
    await publish(call);
    const deleted = await sync(peer);
    assert.equal(deleted.state, "error");
    assert.ok(deleted.lastError.includes(rel), deleted.lastError);
    assert.match(deleted.lastError, /需要两侧的普通配置文件/);
    assert.equal((await readProfile(peerRoot, rel)).spaceId, first.id);
    assert.equal(git(peerRoot, "status", "--porcelain"), "");
  });
});

test("PM-017/018: Space deletion can be retried after preflight, write and rollback failures", { timeout: 20_000 }, async (t) => {
  const temp = await temporary(t);
  const root = path.join(temp, "bots");
  const fault = path.join(temp, "write-fault");
  const trace = path.join(temp, "writes.jsonl");
  const preload = path.join(temp, "write-fault.mjs");
  // Exercise rollback of the saved files without watcher callbacks regenerating the legacy fixture.
  await fs.writeFile(preload, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const watch = fs.watch;',
    'fs.watch = (dir, options, listener) => watch(dir, options,',
    '  dir === process.env.YOTILE_BOTS_DIR ? () => {} : listener);',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  const file = path.basename(to);',
    '  const fault = process.env.YOTILE_TEST_WRITE_FAULT;',
    '  if (fs.existsSync(fault) && ["AGENTS.md", "bot.json", "room.json"].includes(file)) {',
    '    const mode = fs.readFileSync(fault, "utf8");',
    '    const content = fs.readFileSync(from, "utf8");',
    '    const trace = process.env.YOTILE_TEST_WRITE_TRACE;',
    '    const writes = fs.readFileSync(trace, "utf8").split("\\n").filter(Boolean).map(JSON.parse);',
    '    fs.appendFileSync(trace, JSON.stringify({ file, to }) + "\\n");',
    '    if (mode === "context" && file === "AGENTS.md" && writes.some((write) => write.file === file))',
    '      throw new Error("injected context write or rollback failure");',
    '    if (file === "room.json") throw new Error("injected room write failure");',
    '    if (mode === "profile" && file === "bot.json" && JSON.parse(content).spaceId !== null)',
    '      throw new Error("injected profile rollback failure");',
    '  }',
    '  return rename(from, to);',
    '};',
  ].join("\n"));
  const { call } = await startDaemon(t, root, {
    captureStderr: true,
    env: {
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" "),
      YOTILE_TEST_WRITE_FAULT: fault,
      YOTILE_TEST_WRITE_TRACE: trace,
    },
  });
  const create = async (route, body) => {
    const res = await call("POST", route, body);
    assert.equal(res.status, 201);
    return res.json();
  };
  const space = await create("/spaces", { name: "交付", content: "old-space-memory-824" });
  const bot = await create("", { name: "Bot", environmentId: "local", spaceId: space.id });
  const second = await create("", { name: "Bot 2", environmentId: "local", spaceId: space.id });
  const room = await create("/rooms", { memberBotIds: [bot.id, second.id], spaceId: space.id });
  const spaceRoute = "/spaces/" + space.id;
  const remove = () => call("DELETE", spaceRoute, { revision: space.revision });
  const instructions = path.join(second.dir, "INSTRUCTIONS.md");
  const roomProfile = path.join(root, "_rooms", room.id, "room.json");
  const tracked = [path.join(bot.dir, "bot.json"), path.join(second.dir, "bot.json"), roomProfile];
  const agents = [bot, second].map(({ dir }) => path.join(dir, "AGENTS.md"));
  const snapshot = async () => Promise.all([...tracked, ...agents, space.path].map((file) => fs.readFile(file, "utf8")));
  // Simulate an older daemon whose generated files still carry domain text.
  for (const file of agents) await fs.appendFile(file, space.content);
  const before = await snapshot();
  assert.ok(before.slice(3, 5).every((content) => content.includes(space.content)));

  const assertFailure = async (status, detail) => {
    const error = await remove();
    assert.equal(error.status, status);
    assert.match((await error.json()).error, detail);
    assert.equal((await call("GET", spaceRoute)).status, 200);
  };
  await fs.rename(instructions, instructions + ".offline");
  await assertFailure(409, /INSTRUCTIONS\.md/);
  assert.deepEqual(await snapshot(), before);
  await fs.rename(instructions + ".offline", instructions);

  await fs.writeFile(roomProfile, "{ invalid JSON\n");
  await assertFailure(409, /_rooms\/.*\/room\.json/);
  await fs.writeFile(roomProfile, before[2]);
  await fs.rename(tracked[0], tracked[0] + ".offline");
  await assertFailure(409, /bot\.json/);
  await fs.rename(tracked[0] + ".offline", tracked[0]);
  const orphan = path.join(root, "22222222-2222-4222-8222-222222222222");
  await fs.mkdir(path.join(orphan, "memory"), { recursive: true });
  await fs.writeFile(path.join(orphan, "AGENTS.md"), "derived instructions");
  await fs.symlink("AGENTS.md", path.join(orphan, "CLAUDE.md"));
  await fs.writeFile(path.join(orphan, ".DS_Store"), "");
  await fs.writeFile(path.join(orphan, "bot.json"), "{ malformed\n");
  await assertFailure(409, /22222222-2222-4222-8222-222222222222\/bot\.json/);
  await fs.rm(path.join(orphan, "bot.json"));
  assert.deepEqual(await snapshot(), before);

  const inject = async (mode) => {
    await fs.writeFile(trace, "");
    await fs.writeFile(fault, mode);
  };
  const writeOrder = async () => (await fs.readFile(trace, "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line).file);

  await inject("room");
  await assertFailure(500, /injected room write failure/);
  assert.deepEqual((await writeOrder()).slice(0, 5), ["AGENTS.md", "AGENTS.md", "bot.json", "bot.json", "room.json"]);
  assert.deepEqual(await snapshot(), before);
  await fs.rm(fault);

  await inject("context");
  await assertFailure(500, /injected context write or rollback failure.*回滚失败/);
  assert.deepEqual(await writeOrder(), ["AGENTS.md", "AGENTS.md", "AGENTS.md"]);
  const afterContextFailure = await snapshot();
  assert.deepEqual(afterContextFailure.slice(0, 3), before.slice(0, 3));
  assert.equal(afterContextFailure.slice(3, 5).filter((content) => content.includes(space.content)).length, 1);
  await fs.rm(fault);

  await inject("profile");
  await assertFailure(500, /injected room write failure.*回滚失败.*bot\.json/);
  for (const file of tracked.slice(0, 2)) assert.equal(JSON.parse(await fs.readFile(file, "utf8")).spaceId, null);
  for (const file of agents) assert.doesNotMatch(await fs.readFile(file, "utf8"), /领域共享记忆|old-space-memory-824/);
  await fs.rm(fault);

  assert.equal((await remove()).status, 204);
  await assert.rejects(fs.stat(path.dirname(space.path)), { code: "ENOENT" });
  for (const file of tracked) assert.equal(JSON.parse(await fs.readFile(file, "utf8")).spaceId, null);
  for (const file of agents) assert.doesNotMatch(await fs.readFile(file, "utf8"), /领域共享记忆|old-space-memory-824/);
});

test("PM-039: versioned delivery isolates scopes and confirms only a matching completed run", async () => {
  const {
    beginDelivery, checkContext, continuity, deliveryOutcome, diagnosticRows, forgetContext,
    trackDelivery, usesLegacySnapshot,
  } = await import("../overlay/apps/web/src/yotile-bots/contextDelivery.ts");
  const receiver = { botId: "fixture-bot", environmentId: "local", threadId: "private", remote: false };
  const room = { ...receiver, roomId: "fixture-room", threadId: "lane" };
  const completed = { id: "run-1", userMessageId: "message-1", status: "completed", ordinal: 1 };
  const live = { runs: [completed], turnItems: [] };
  const context = {
    version: 1, deliveryId: "fixture-delivery",
    blocks: ["core", "project", "working", "recall", "runtime"].map((kind) => ({
      kind, action: kind === "working" ? "clear" : kind === "core" ? "replace" : "reuse",
      reason: "changed", text: kind === "working" ? "清空旧状态" : kind === "core" ? "private fixture" : "",
    })),
    diagnostics: { focus: { primaryProjectId: "allowed", relatedProjectIds: ["reference"] },
      recall: { hits: [{ relPath: "STATE.md", chars: 12, text: "private fixture" }] } },
  };
  assert.equal(usesLegacySnapshot(receiver, undefined), true);
  assert.equal(usesLegacySnapshot(room, undefined), false);
  assert.equal(usesLegacySnapshot(room, undefined, "room-public-v1"), true);
  assert.throws(() => checkContext(undefined));
  checkContext(context);
  for (const blocks of [context.blocks.slice(1), context.blocks.map((b) => b.action === "clear" ? { ...b, text: "" } : b),
    context.blocks.map((b) => b.kind === "core" ? { ...b, kind: "working" } : b)]) {
    assert.throws(() => checkContext({ ...context, blocks }));
  }
  assert.equal(deliveryOutcome(live, "another"), "pending");
  for (const status of ["running", "queued", "preparing"]) {
    assert.equal(deliveryOutcome({ runs: [{ ...completed, status }] }, "message-1"), "pending");
  }
  for (const status of ["failed", "cancelled", "interrupted", "rolled_back"]) {
    assert.equal(deliveryOutcome({ runs: [{ ...completed, status }] }, "message-1"), "failed");
  }
  assert.equal(deliveryOutcome(live, "message-1"), "completed");
  let acks = 0;
  const first = beginDelivery(receiver, "model");
  const finish = trackDelivery(receiver, context, first, async () => { acks++; });
  assert.equal(acks, 0);
  assert.equal(usesLegacySnapshot(receiver, undefined), false);
  assert.equal(usesLegacySnapshot(room, undefined, "room-public-v1"), false);
  assert.equal(diagnosticRows()[0].primary, "allowed");
  assert.deepEqual(diagnosticRows()[0].related, ["reference"]);
  assert.ok(!JSON.stringify(diagnosticRows()).includes("private fixture"));
  await finish(completed.id);
  await finish(completed.id);
  assert.equal(acks, 1);
  const observed = continuity(live, completed.id);
  const next = beginDelivery(receiver, "model", false, observed);
  assert.equal(next.contextEpoch, first.contextEpoch);
  const cancelled = trackDelivery(receiver, context, next, async () => { acks++; });
  await cancelled();
  await cancelled(completed.id);
  assert.equal(acks, 1);
  const retry = beginDelivery(receiver, "model", false, observed);
  assert.notEqual(retry.contextEpoch, next.contextEpoch);
  const failedAck = trackDelivery(receiver, context, retry, async () => { throw Error("conflict"); });
  await failedAck(completed.id);
  assert.notEqual(beginDelivery(receiver, "model", false, observed).contextEpoch, retry.contextEpoch);
  for (const changed of [room, { ...receiver, remote: true }, { ...receiver, environmentId: "other" },
    { ...receiver, botId: "other" }, { ...receiver, threadId: "other" }]) {
    const original = beginDelivery(receiver, "model");
    original.confirm(completed.id);
    assert.notEqual(beginDelivery(changed, "model", false, observed).contextEpoch, original.contextEpoch);
  }
  for (const [provider, fresh, state] of [["other", false, observed], ["model", true, observed],
    ["model", false, continuity(undefined)], ["model", false, continuity(live, "other")],
    ["model", false, continuity({ ...live, turnItems: [{ id: "compact", type: "compaction" }] })]]) {
    const original = beginDelivery(receiver, "model");
    original.confirm(completed.id);
    assert.notEqual(beginDelivery(receiver, provider, fresh, state).contextEpoch, original.contextEpoch);
  }
  const stale = beginDelivery(receiver);
  const stop = trackDelivery(receiver, context, stale, async () => { acks++; });
  forgetContext(receiver.botId);
  await stop(completed.id);
  assert.equal(acks, 1);
  assert.deepEqual(diagnosticRows(), []);
  assert.equal(usesLegacySnapshot(receiver, undefined), false);
  assert.equal(usesLegacySnapshot(room, undefined, "room-public-v1"), false);
});

test("PM-048: default upgrade provisions existing identities and new Bots can bind privately", async (t) => {
  const dir = await temporary(t);
  const root = path.join(dir, "bots");
  const { call } = await startDaemon(t, root, { env: { YOTILE_BOTS_LEGACY_PRIVATE_API: "0", YOTILE_BOTS_PROJECT_WRITES: "1" } });
  const input = { name: "Fixture Bot", environmentId: "fixture", instructions: "private persona fixture" };
  const oldBot = await (await call("POST", "", input)).json();
  const detail = "/" + oldBot.id;
  const oldToken = randomUUID();
  const auth = (token) => ({ Authorization: "Bearer " + token });
  assert.equal((await (await call("GET", detail)).json()).privateContentAvailable, false);
  await fs.writeFile(path.join(dir, "local.json.identities"), JSON.stringify({ [oldBot.id]: sha256(oldToken) }), { mode: 0o600 });
  assert.equal((await (await call("GET", detail, undefined, auth(oldToken))).json()).instructions, input.instructions);
  const { creationCredential, ...bot } = await (await call("POST", "", { ...input, issueCredential: true })).json();
  assert.equal(typeof creationCredential, "string");
  assert.equal((await call("GET", "/projects?botId=" + bot.id, undefined, auth(creationCredential))).status, 200);
  const binding = { revision: bot.revision, projectId: "yotile-bot-project-" + bot.id, threadId: "yotile-bot-thread-" + bot.id };
  assert.equal((await call("PATCH", "/" + bot.id, binding, auth(oldToken))).status, 403);
  assert.equal((await call("PATCH", "/" + bot.id, binding, auth(creationCredential))).status, 200);
  assert.equal((await fs.readFile(path.join(dir, "local.json"), "utf8")).includes(creationCredential), false);
  const overview = await (await call("GET", "/" + bot.id + "/memory/overview", undefined, auth(creationCredential))).json();
  const memory = { fact: "confirmed fixture", revision: overview.memoryRevision, confirmed: true };
  assert.equal((await call("PUT", "/" + bot.id + "/memory/pinned", memory, auth(creationCredential))).status, 403);
  assert.equal((await call("PUT", "/" + bot.id + "/memory/pinned", { ...memory, confirmPinned: true }, auth(creationCredential))).status, 200);
});

test("PM-050: device pairing survives daemon restart and chat memory respects scope", async (t) => {
  const { webcrypto } = await import("node:crypto");
  const dir = await temporary(t);
  const root = path.join(dir, "bots");
  const env = { YOTILE_BOTS_LEGACY_PRIVATE_API: "0", YOTILE_BOTS_PROJECT_WRITES: "1" };
  let daemon = await startDaemon(t, root, { env });
  const { id: owner } = await (await daemon.call("POST", "", { name: "Fixture", environmentId: "local", instructions: "private fixture" })).json();
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  assert.equal(keys.privateKey.extractable, false);
  const key = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const code = sha256(randomUUID());
  const pairingFile = path.join(dir, "local.json.pair");
  await fs.writeFile(pairingFile, JSON.stringify({ hash: sha256(code), expires: Date.now() - 1 }), { mode: 0o600 });
  assert.equal((await daemon.call("POST", "/device/pair", { key, code })).status, 401);
  await fs.writeFile(pairingFile, JSON.stringify({ hash: sha256(code), expires: Date.now() + 60_000 }));
  const pair = await daemon.call("POST", "/device/pair", { key, code });
  assert.equal(pair.status, 201);
  const { id, botIds } = await pair.json();
  assert.deepEqual(botIds, [owner]);
  assert.equal((await daemon.call("POST", "/device/pair", { key, code })).status, 401);
  async function proof(method, suffix, body) {
    const { nonce } = await (await daemon.call("GET", "/device/challenge")).json();
    const message = JSON.stringify(["yotile-device-v1", id, nonce, method, "/bots" + suffix, sha256(body === undefined ? "" : JSON.stringify(body))]);
    const signature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(message))).toString("base64");
    return { Authorization: "YotileDevice " + id + " " + nonce + " " + signature };
  }
  async function run(method, suffix, body, expected = 200) {
    const response = await daemon.call(method, suffix, body, await proof(method, suffix, body));
    const data = await response.json();
    assert.equal(response.status, expected, data.error);
    return data;
  }
  const sleepSettings = "/engines/memory-sleep";
  const sleepPatch = { dailyTime: "05:20", confirmed: true };
  assert.deepEqual(await run("PATCH", sleepSettings, sleepPatch), { dailyTime: "05:20" });
  const replay = await proof("GET", "/" + owner);
  assert.equal((await daemon.call("GET", "/" + owner, undefined, replay)).status, 200);
  assert.equal((await daemon.call("GET", "/" + owner, undefined, replay)).status, 401);
  const forged = await proof("POST", "", { name: "Fixture", environmentId: "local" });
  assert.equal((await daemon.call("POST", "", { name: "Changed", environmentId: "local" }, forged)).status, 401);
  const stranger = await (await daemon.call("POST", "", { name: "Outside", environmentId: "local" })).json();
  await run("GET", "/" + stranger.id, undefined, 403);
  const created = await run("POST", "", { name: "New fixture", environmentId: "local", issueCredential: true }, 201);
  assert.equal(created.creationCredential, undefined);
  const bound = await run("PATCH", "/" + owner, { revision: (await run("GET", "/" + owner)).revision, projectId: "native", threadId: "main" });
  assert.equal(bound.instructions, "private fixture");
  const room = await run("POST", "/rooms", { memberBotIds: [stranger.id, owner] }, 201);
  assert.ok((await run("GET", "/rooms")).rooms.some((r) => r.id === room.id));
  assert.equal((await daemon.call("GET", "/rooms/" + room.id)).status, 401);
  const memoryPath = "/" + owner + "/memory/remember";
  const input = { requestId: randomUUID(), fact: "Bot: remember fixture", environmentId: "local", projectId: "native", threadId: "main" };
  const privateTurn = () => run("POST", "/" + owner + "/turn", {
    environmentId: input.environmentId, projectId: input.projectId, threadId: input.threadId, contextVersion: 1, contextEpoch: "a",
  });
  await privateTurn();
  assert.equal((await run("POST", memoryPath, input)).scope, "bot");
  assert.equal((await run("POST", memoryPath, input)).scope, "bot");
  await run("POST", memoryPath, { ...input, threadId: "yotile-room-lane-forged" }, 409);
  const project = await run("POST", "/projects", { botId: owner, confirmed: true, project: { id: randomUUID(), name: "Fixture Project" } }, 201);
  assert.equal((await run("POST", memoryPath, input, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  await privateTurn();
  assert.match((await run("POST", memoryPath, input, 409)).error, /本轮记忆内容或授权已变化/);
  const explicit = { ...input, requestId: randomUUID(), fact: "项目 Fixture Project: project fixture" };
  assert.equal((await run("POST", memoryPath, explicit)).id, project.id);
  const ambiguous = { ...input, requestId: randomUUID(), fact: "ambiguous fixture" };
  const ambiguousDraft = await run("POST", memoryPath, ambiguous);
  assert.equal(ambiguousDraft.status, "confirm");
  assert.equal((await run("POST", memoryPath, { ...ambiguous, scope: "bot", confirmed: true, confirmation: ambiguousDraft.confirmation })).scope, "bot");
  const makeInventory = (slug, collaborators = []) => run("POST", "/projects", { botId: owner, confirmed: true, confirmAccess: true,
    project: { id: randomUUID(), name: "库存", slug, collaborators } }, 201);
  const shared = await makeInventory("shared", [{ botId: stranger.id, permission: "read" }]);
  const privateInventory = await makeInventory("private");
  await run("POST", "/projects", { botId: created.id, confirmed: true, confirmAccess: true,
    project: { id: randomUUID(), name: "库存", slug: "read-only", collaborators: [{ botId: owner, permission: "read" }] } }, 201);
  await privateTurn();
  const share = { ...input, requestId: randomUUID(), fact: "项目 库存: shared row" };
  const draft = await run("POST", memoryPath, share);
  assert.deepEqual(draft.options.map(({ id }) => id).sort(), [shared.id, privateInventory.id].sort());
  const selected = draft.options.find(({ id }) => id === shared.id);
  assert.equal(selected.slug, "shared");
  assert.equal(selected.path, "_projects/" + shared.id + "/MEMORY.md");
  assert.deepEqual(selected.readers.map(({ id }) => id), [owner, stranger.id]);
  const natural = await run("POST", memoryPath, { ...input, requestId: randomUUID(), fact: "这个项目月底盘点" });
  assert.equal(natural.status, "confirm");
  assert.ok(natural.options.every(({ id }) => id !== "bot"));
  assert.doesNotMatch(await fs.readFile(path.join(root, owner, "MEMORY.md"), "utf8"), /月底盘点/);
  for (const fact of ["所有 Bot 统一用这个规则", "工作域内都必须执行这条规则"])
    await run("POST", memoryPath, { ...input, requestId: randomUUID(), fact }, 403);
  await run("PATCH", "/projects/" + shared.id, { botId: owner, revision: shared.revision, confirmed: true, confirmAccess: true,
    project: { collaborators: [{ botId: created.id, permission: "read" }] } });
  const confirm = { ...share, scope: shared.id, confirmed: true, confirmation: draft.confirmation };
  const revised = await run("POST", memoryPath, confirm);
  assert.equal(revised.conflict, true);
  assert.deepEqual(revised.options.find(({ id }) => id === shared.id).readers.map(({ id }) => id), [owner, created.id]);
  const doc = path.join(root, "_projects", shared.id, "MEMORY.md");
  await assert.rejects(fs.stat(doc), { code: "ENOENT" });
  assert.equal((await run("POST", memoryPath, confirm)).status, "confirm");
  await fs.writeFile(doc, ["# Memory", "", "## Pinned", "- concurrent fixture", "", "## Learned", ""].join("\n"));
  const changedVersion = await run("POST", memoryPath, { ...confirm, confirmation: revised.confirmation });
  assert.equal(changedVersion.conflict, true);
  assert.equal((await run("POST", memoryPath, { ...confirm, confirmation: changedVersion.confirmation })).scope, "project");

  const oldTurn = await privateTurn();
  const revokedDraftInput = { ...input, requestId: randomUUID(), fact: "fixture draft across revocation" };
  const revokedDraft = await run("POST", memoryPath, revokedDraftInput);
  assert.equal(revokedDraft.status, "confirm");
  const oldConfirmation = { ...revokedDraftInput, scope: "bot", confirmed: true, confirmation: revokedDraft.confirmation };
  const memoryFirstInput = { ...revokedDraftInput, threadId: "memory-first", requestId: randomUUID() };
  const memoryFirstKey = sha256(JSON.stringify([memoryFirstInput.environmentId, memoryFirstInput.threadId]));
  const memoryFirstDraft = await run("POST", memoryPath, memoryFirstInput);
  assert.equal(memoryFirstDraft.status, "confirm");
  const memoryFirstConfirmation = { ...memoryFirstInput, scope: "bot", confirmed: true, confirmation: memoryFirstDraft.confirmation };
  const { contextV1: issued } = JSON.parse(await fs.readFile(path.join(dir, "local.json"), "utf8"));
  assert.equal(issued.threads[memoryFirstKey], undefined);
  assert.ok(issued.scopes[memoryFirstKey].scopeMeta.projects.some(([id]) => id === shared.id));
  const sharedRoute = "/projects/" + shared.id;
  const beforeRevocation = await run("GET", sharedRoute + "?botId=" + owner);
  await run("PATCH", sharedRoute, { botId: owner, revision: beforeRevocation.revision, confirmed: true, confirmAccess: true,
    project: { ownerBotId: created.id, collaborators: [] } });
  assert.equal((await run("POST", memoryPath, oldConfirmation, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.equal((await run("POST", memoryPath, memoryFirstConfirmation, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  const transferred = await run("GET", sharedRoute + "?botId=" + created.id);
  await run("PATCH", sharedRoute, { botId: created.id, revision: transferred.revision, confirmed: true, confirmAccess: true,
    project: { ownerBotId: owner, collaborators: beforeRevocation.collaborators } });
  assert.equal((await run("POST", memoryPath, oldConfirmation, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.equal((await run("POST", "/" + owner + "/turn", { environmentId: memoryFirstInput.environmentId,
    projectId: memoryFirstInput.projectId, threadId: memoryFirstInput.threadId, contextVersion: 1 }, 409)).error, "CONTEXT_ISOLATION_REQUIRED");
  assert.equal((await run("POST", "/context/ack", { botId: owner, deliveryId: oldTurn.context.deliveryId }, 409)).error, "CONTEXT_SUPERSEDED");
  const threadKey = sha256(JSON.stringify([input.environmentId, input.threadId]));
  const { contextV1: blocked } = JSON.parse(await fs.readFile(path.join(dir, "local.json"), "utf8"));
  assert.equal(blocked.scopes[threadKey], null);
  assert.equal(blocked.scopes[memoryFirstKey], null);
  assert.deepEqual(blocked.threads[threadKey], { blocked: true });
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env });
  assert.deepEqual((await run("GET", "/device/session")).botIds, [owner, created.id]);
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env: { ...env, YOTILE_BOTS_PROJECT_WRITES: "0" } });
  await run("POST", memoryPath, { ...input, requestId: randomUUID(), fact: "Bot: disabled fixture" }, 403);
  await run("DELETE", "/device/session");
  await run("GET", "/" + owner, undefined, 401);
  assert.equal((await daemon.call("GET", "/" + owner).then((r) => r.json())).instructions, "");
});

test("PM-053: local auto-pair grants dynamic Bot scope, allows default rule writes, and scopes legacy file fences", async (t) => {
  const { webcrypto } = await import("node:crypto");
  const dir = await temporary(t);
  const root = path.join(dir, "bots");
  const env = { YOTILE_BOTS_LEGACY_PRIVATE_API: "0", YOTILE_BOTS_PROJECT_WRITES: "1" };
  let daemon = await startDaemon(t, root, { env });
  const { id: first } = await (await daemon.call("POST", "", { name: "First", environmentId: "local", instructions: "secret-1" })).json();
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const key = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const pair = await daemon.call("POST", "/device/auto-pair", { key });
  assert.equal(pair.status, 201);
  const { id, botIds } = await pair.json();
  assert.deepEqual(botIds, [first]);
  async function proof(method, suffix, body) {
    const { nonce } = await (await daemon.call("GET", "/device/challenge")).json();
    const message = JSON.stringify(["yotile-device-v1", id, nonce, method, "/bots" + suffix, sha256(body === undefined ? "" : JSON.stringify(body))]);
    const signature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(message))).toString("base64");
    return { Authorization: "YotileDevice " + id + " " + nonce + " " + signature };
  }
  async function run(method, suffix, body, expected = 200) {
    const response = await daemon.call(method, suffix, body, await proof(method, suffix, body));
    const data = await response.json();
    assert.equal(response.status, expected, data.error);
    return data;
  }
  // A Bot created externally (e.g. synced from another machine) is automatically in scope for auto-paired clients.
  const { id: synced } = await (await daemon.call("POST", "", { name: "Synced", environmentId: "local", instructions: "secret-2" })).json();
  const session = await run("GET", "/device/session");
  assert.ok(session.botIds.includes(first) && session.botIds.includes(synced));
  assert.equal((await run("GET", "/" + synced)).instructions, "secret-2");
  // Default single-owner daemon allows paired client to save global rules without YOTILE_BOTS_RULE_EDITORS.
  const shared = await run("GET", "/shared");
  const updated = await run("PUT", "/shared", { content: "# Updated global rule\n", revision: shared.revision, confirmed: true });
  assert.match(updated.content, /Updated global rule/);
  // Revoking invalidates the auto-paired session.
  await run("DELETE", "/device/session");
  await run("GET", "/" + first, undefined, 401);
  // Strict opt-in disables auto-pair.
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env: { ...env, YOTILE_BOTS_REQUIRE_PAIRING_CODE: "1" } });
  assert.equal((await daemon.call("POST", "/device/auto-pair", { key })).status, 403);
});

test("PM-067: a triage gateway failure freezes a Pipeline when its project binding disappears in flight", async (t) => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { Repository, jsonDocument } = await import("../daemon/storage/repository.mjs");
  const { SQLiteAdapter } = await import("../daemon/storage/sqlite-adapter.mjs");
  const home = await temporary(t);
  const root = path.join(home, "bots"), filename = path.join(home, "fixture.db");
  const workspace = await fs.realpath(home).then((dir) => path.join(dir, "repository"));
  await fs.mkdir(workspace);
  const botId = randomUUID(), projectKey = "name:fixture", deviceId = randomUUID();
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  await fs.writeFile(path.join(home, "local.json"), JSON.stringify({ version: 1, bots: {}, devices: { [deviceId]: { key, botIds: [botId] } },
    projectPaths: { [projectKey]: { id: "native-project", path: workspace } } }));
  const repo = new Repository(new SQLiteAdapter(filename));
  t.after(() => repo.close());
  repo.changeDocuments({ actor: "test:fixture", initialize: true, changes: [jsonDocument(botId + "/bot.json",
    { id: botId, name: "Fixture", projects: [{ key: projectKey, name: "Fixture" }] }),
    { key: botId + "/INSTRUCTIONS.md", kind: "text", content: "Fixture" },
    { key: botId + "/MEMORY.md", kind: "text", content: "# Memory\n\n## Pinned\n\n## Learned\n" }] });
  let triageCalls = 0;
  const gateway = http.createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the fixture request. */ }
    triageCalls++;
    await fs.rmdir(workspace);
    res.writeHead(500).end();
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const adapters = path.join(home, ".yotile/pipeline-adapters");
  await fs.mkdir(adapters, { recursive: true });
  await fs.writeFile(path.join(adapters, "fixture.mjs"), 'export const createAdapter = () => ({identity:"fixture", poll:async()=>({messages:[{id:"fixture",sender:"Example",senderId:"example",text:"Example feedback",images:[],createdAt:new Date(Date.now()-600000).toISOString()}]})});');
  await fs.writeFile(path.join(home, "pipelines.json"), JSON.stringify({ enabled: true,
    gateway: { model: "fixture", url: "http://127.0.0.1:" + gateway.address().port },
    pipelines: [{ id: "review", botId, projectName: "Fixture", adapter: "fixture", module: "fixture.mjs", options: {},
      t3: { projectKey, executable: "/bin/false", baseDir: home, baseRef: "main", provider: "fixture", model: "fixture", checkCommands: ["test"] } }] }));
  const daemon = await startDaemon(t, root, { env: { HOME: home, YOTILE_BOTS_STORAGE: "sqlite", YOTILE_BOTS_MODE: "standalone",
    YOTILE_BOTS_DB_PATH: filename, YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1" } });
  async function signed(method, suffix, body) {
    const { nonce } = await (await daemon.call("GET", "/device/challenge")).json();
    const input = Buffer.from(JSON.stringify(["yotile-device-v1", deviceId, nonce, method, "/bots" + suffix,
      sha256(body === undefined ? "" : JSON.stringify(body))]));
    const signature = sign("sha256", input, { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
    const response = await daemon.call(method, suffix, body, { Authorization: "YotileDevice " + deviceId + " " + nonce + " " + signature });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  }
  const result = await signed("POST", "/" + botId + "/pipelines/review/run", {});
  assert.equal(triageCalls, 1);
  assert.equal(result.results[0].error, "AUTH_REVOKED_OR_DRIFTED");
  const { freezes: [freeze] } = await signed("GET", "/kernel/freezes");
  assert.equal(freeze.code, "AUTH_REVOKED_OR_DRIFTED");
  assert.equal(repo.readRuntime("job_runs", freeze.id).state, "frozen");
});

test("PM-081: a changed local Bot binding blocks a queued handoff before dispatch", async (t) => {
  const publicRoot = await temporary(t);
  const botId = randomUUID();
  const workspace_root = path.join(publicRoot, botId);
  await fs.mkdir(workspace_root);
  const binding = { threadId: "owner", environmentId: "local" };
  const observer = {
    read: (read) => read({ prepare: () => ({ get: () => ({ project_id: "project", workspace_root,
      title: "Owner", interaction_mode: "default", payload_json: JSON.stringify({ modelSelection: { model: "fixture" } }) }) }) }),
    messageDelivered: () => false, delivery: () => null, handoffTarget: () => "populated",
  };
  const send = t.mock.fn();
  const rpc = { environmentId: () => "local", call: async (method, payload, authorize) => {
    assert.equal(payload.type, "message.dispatch");
    binding.environmentId = "remote";
    await authorize(send);
  } };
  const notify = createLocalPipelineHandoff({ publicRoot, observer, rpc, botBinding: () => binding });
  const row = { investigationCommentClientId: "fixture" };
  await assert.rejects(notify({ pipeline: { botId, t3: {} }, row, text: "Feedback", authorize: (run) => run(),
    persist: () => {} }), /主责 Bot 尚无可用的本机交棒入口/);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(row.handoff.threadId, "owner");
});

test("PM-079: investigation checkout allows local rehearsal files and rejects repository drift", async (t) => {
  const root = await fs.realpath(await temporary(t));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  const commit = (cwd, message) => git(cwd, "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid",
    "commit", "-qm", message);
  git(repo, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "app.txt"), "Application\n");
  git(repo, "add", "app.txt");
  commit(repo, "Base");
  const baseSha = investigationBase(repo, "main");
  const branch = "feedback/smoke/fixture";
  const worktree = path.join(root, "worktree");
  git(repo, "worktree", "add", "-qb", branch, worktree, baseSha);
  const row = { threadId: "thread-fixture", projectId: "project-fixture", checkout: { branch, baseSha } };
  const observer = { read: (read) => read({ prepare: () => ({ get: (threadId, projectId) => {
    assert.equal(threadId, row.threadId);
    assert.equal(projectId, row.projectId);
    return { path: worktree };
  } }) }) };
  const verify = () => verifyInvestigationCheckout(observer, row, repo);
  await fs.writeFile(path.join(worktree, "reproduce.mjs"), "console.log('fixture');\n");
  assert.equal(verify(), true);
  const remote = "refs/remotes/origin/" + branch;
  git(repo, "update-ref", remote, baseSha);
  assert.equal(verify(), false);
  git(repo, "update-ref", "-d", remote);
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    git(worktree, "update-index", "--" + flag, "app.txt");
    assert.equal(verify(), false);
    await fs.writeFile(path.join(worktree, "app.txt"), "Hidden application change\n");
    assert.equal(verify(), false);
    await fs.writeFile(path.join(worktree, "app.txt"), "Application\n");
    git(worktree, "update-index", "--no-" + flag, "app.txt");
    assert.equal(verify(), true);
  }
  await fs.writeFile(path.join(worktree, "app.txt"), "Changed application\n");
  assert.equal(verify(), false);
  git(worktree, "add", "app.txt");
  commit(worktree, "Changed application");
  assert.equal(verify(), false);
});

test("pipeline HTTP status, overview, toggles and manual runs respect signed Bot scope", async (t) => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const temp = await temporary(t);
  const root = path.join(temp, "bots");
  const configPath = path.join(temp, "pipelines.json");
  const stateDir = path.join(temp, "pipeline-state");
  const workspace = path.join(temp, "workspace");
  const [owner, other] = [randomUUID(), randomUUID()];
  const deviceKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const scoped = deviceKey(), unrelated = deviceKey();
  const [deviceId, otherDeviceId] = [randomUUID(), randomUUID()];
  const entry = (keys, botId) => ({ key: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"), botIds: [botId] });
  const projectKey = "name:fixture-project";
  const local = { version: 1, deviceId: "peer-fixture", bots: {}, devicePairingEnabled: true,
    devices: { [deviceId]: entry(scoped, owner), [otherDeviceId]: entry(unrelated, other) },
    projectPaths: { [projectKey]: { id: "fixture-project", name: "Fixture", path: workspace } }, sync: { remote: "", autoSync: false } };
  const sleepRun = (botId, status, archivedSemantic) => ({ id: randomUUID(), botId, startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: status === "succeeded" ? "2026-01-01T00:00:03.000Z" : "2026-01-01T00:00:02.000Z",
    status, trigger: "scheduled", examined: 4, archivedExact: 1, archivedSemantic, error: status === "failed" ? "PRIVATE_SLEEP_ERROR" : null });
  local.sleepRuns = [sleepRun(other, "succeeded", 8), sleepRun(owner, "succeeded", 2), sleepRun(owner, "failed", 0)];
  local.memorySleep = { semantic: { apiKey: "PRIVATE_SLEEP_KEY" } };
  await fs.mkdir(workspace);
  for (const botId of [owner, other]) {
    const bot = path.join(root, botId);
    await fs.mkdir(bot, { recursive: true });
    await fs.writeFile(path.join(bot, "bot.json"), JSON.stringify({ id: botId, name: "Fixture", projects: [{ key: projectKey, name: "Fixture" }] }));
    await fs.writeFile(path.join(bot, "INSTRUCTIONS.md"), "Fixture instructions");
    await fs.writeFile(path.join(bot, "MEMORY.md"), "# Memory\n\n## Pinned\n\n## Learned\n");
  }
  await fs.writeFile(path.join(temp, "local.json"), JSON.stringify(local));
  const source = http.createServer((_req, res) => res.end(JSON.stringify({ items: [], hasMore: false })));
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  t.after(() => new Promise((resolve) => source.close(resolve)));
  const url = "http://127.0.0.1:" + source.address().port;
  const adapters = path.join(temp, ".yotile/pipeline-adapters");
  await fs.mkdir(adapters, { recursive: true });
  await fs.writeFile(path.join(adapters, "fixture.mjs"),
    'export const createAdapter = (opts, ctx) => ({identity:"fixture",poll:async()=>({messages:(await (await ctx.fetch(opts.url)).json()).items})});');
  const config = { enabled: true, schedulerDeviceId: "primary-fixture", stateDir, custom: { preserve: true },
    gateway: { model: "fixture", url, credential: { value: "PRIVATE_GATEWAY_KEY" } },
    pipelines: [{ id: "example", botId: owner, projectName: "Fixture",
      adapter: "fixture", module: "fixture.mjs", options: { url, credential: { value: "PRIVATE_SOURCE_TOKEN" } },
      t3: { projectKey, executable: process.execPath, baseDir: temp, baseRef: "main", provider: "fixture", model: "fixture", checkCommands: ["npm test"] },
    }],
  };
  await fs.writeFile(configPath, JSON.stringify(config));
  const token = sha256("pipeline bearer fixture");
  const env = { HOME: temp, YOTILE_BOTS_PIPELINES_CONFIG: configPath, YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1", YOTILE_BOTS_MEMORY_V1: "1",
    YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [owner]: token }) };
  const bearer = { Authorization: "Bearer " + token };
  let daemon = await startDaemon(t, root, { env });
  const status = "/" + owner + "/pipelines/example/status", run = "/" + owner + "/pipelines/example/run";
  const toggle = "/" + owner + "/pipelines/example", overview = "/engines/status";
  const body = { dryRun: true, lookbackHours: 24 };
  async function headers(method, suffix, data, allowed = true) {
    const keys = allowed ? scoped : unrelated;
    const id = allowed ? deviceId : otherDeviceId;
    const { nonce } = await (await daemon.call("GET", "/device/challenge")).json();
    const input = Buffer.from(JSON.stringify(["yotile-device-v1", id, nonce, method, "/bots" + suffix, sha256(data === undefined ? "" : JSON.stringify(data))]));
    const signature = sign("sha256", input, { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
    return { Authorization: "YotileDevice " + id + " " + nonce + " " + signature };
  }
  async function signed(method, suffix, data, expected = 200, allowed = true) {
    const response = await daemon.call(method, suffix, data, await headers(method, suffix, data, allowed));
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  }
  assert.equal((await daemon.call("GET", status)).status, 401);
  assert.equal((await daemon.call("POST", run, body, { Authorization: "Bearer " + randomUUID() })).status, 401);
  assert.equal((await daemon.call("GET", status, undefined, await headers("GET", status, undefined, false))).status, 403);
  assert.equal((await daemon.call("POST", run, body, await headers("POST", run, body, false))).status, 403);
  const signature = await headers("GET", status);
  assert.equal((await daemon.call("GET", status, undefined, { ...signature, Origin: "https://example.invalid" })).status, 403);
  const response = await daemon.call("GET", status, undefined, signature);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: true, pipelineId: "example", scheduled: false, running: false,
    lastSeenAt: null, sourceStatuses: [], seen: 0, issues: 0, threads: 0, pending: false, lastRun: null,
    lastRunAt: null, lastRunOk: null, lastDryRunAt: null });
  assert.equal((await daemon.call("GET", status, undefined, signature)).status, 401);
  for (const [method, suffix] of [["GET", overview], ["PATCH", toggle]]) {
    assert.equal((await daemon.call(method, suffix)).status, 401);
    assert.equal((await daemon.call(method, suffix, undefined, { Authorization: "Bearer " + randomUUID() })).status, 401);
  }
  const panel = await signed("GET", overview);
  const ownerRoutines = "/" + owner + "/routines";
  const otherRoutines = "/" + other + "/routines";
  const routine = await signed("POST", ownerRoutines, { name: "引擎烟测任务", prompt: "检查样例项目" }, 201);
  await signed("GET", ownerRoutines, undefined, 403, false);
  await signed("POST", otherRoutines, { name: "其他 Bot 任务", prompt: "检查本机样例" }, 201, false);
  const routinePanel = await signed("GET", overview);
  assert.deepEqual(routinePanel.routines.map(({ botId, id }) => [botId, id]), [[owner, routine.id]]);
  assert.equal(Object.hasOwn(routinePanel.routines[0], "prompt"), false);
  const rawRoutine = "/" + owner + "/file?path=routines.json";
  await signed("GET", rawRoutine, undefined, 403);
  await signed("PUT", rawRoutine, { content: "{}" }, 403);
  const routineState = { version: 1, bots: { [owner]: { [routine.id]: { active: {
    id: randomUUID(), phase: "uncertain", scope: null, silent: false,
    receipt: { threadId: "mcp:fixture-thread", runId: "mcp:launch:mcp%3Afixture-thread:initial:0" },
  } } } } };
  await fs.writeFile(path.join(temp, "routines-state.json"), JSON.stringify(routineState), { mode: 0o600 });
  assert.equal((await signed("POST", ownerRoutines + "/" + routine.id + "/run", undefined, 409)).error, "任务正在运行或投递待核对");
  assert.equal(panel.deviceId, "peer-fixture");
  assert.equal(panel.pipelinesEnabled, true);
  assert.equal(panel.diskCheck, null);
  assert.deepEqual(panel.pipelines, [{ botId: owner, botName: "Fixture", id: "example", projectName: "Fixture",
    adapter: "fixture", adapterLabel: "fixture", bindings: [], optionSchema: [], optionValues: {}, revision: panel.pipelines[0].revision,
    t3: { model: "fixture", baseRef: "main" }, targets: [
      { role: "scope", label: "绑定项目", value: projectKey }, { role: "scope", label: "执行模型", value: "fixture" },
      { role: "scope", label: "基线分支", value: "main" },
    ], enabled: true, schedulerDeviceId: "primary-fixture", isSchedulerHost: false, intervalSeconds: 1800,
    running: false, stateOwnerMismatch: false, seenCount: 0, issueCount: 0, threadCount: 0, pendingCount: 0,
    lastRunAt: null, lastRunOk: null, lastDryRunAt: null, lastSeenAt: null, sourceStatuses: [], lastError: null }]);
  assert.equal(panel.memorySleep.isPrimaryHost, false);
  assert.deepEqual(panel.memorySleep.recentRuns.map(({ botId, botName, archivedCount }) => [botId, botName, archivedCount]),
    [[owner, "Fixture", 3], [owner, "Fixture", 1]]);
  assert.equal(Object.hasOwn(panel.memorySleep, "runs"), false);
  assert.deepEqual(panel.memorySleep.batches, [{ id: "2026-01-01T00:00:00.000Z", startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:03.000Z", trigger: "scheduled", totalTargets: 2, succeededCount: 1, failedCount: 1,
    archivedTotal: 4, items: local.sleepRuns.slice(1).map(({ id, status, archivedSemantic }) => ({ id, botId: owner,
      botName: "Fixture", projectId: null, projectName: null, status, examined: 4, archivedCount: 1 + archivedSemantic,
      error: status === "failed" ? "记忆整理失败，请查看本机日志" : null })) }]);
  const sleepSettings = "/engines/memory-sleep";
  const legacySleepSettings = "/" + owner + "/memory/sleep/config";
  const scheduleSettings = "/engines/pipelines/global";
  assert.equal(panel.canManageHost, true);
  assert.deepEqual(panel.pipelinesGlobal, { enabled: true, intervalSeconds: 1800, schedulerDeviceId: "primary-fixture",
    isSchedulerHost: false, revision: panel.pipelines[0].revision });
  assert.equal((await daemon.call("PATCH", sleepSettings, { dailyTime: "04:25", confirmed: true })).status, 401);
  for (const [method, endpoint, body] of [["PATCH", sleepSettings, { dailyTime: "04:25", confirmed: true }],
    ["PUT", legacySleepSettings, { dailyTime: "04:25" }], ["PATCH", scheduleSettings, { intervalSeconds: 30, confirmed: true }]]) {
    assert.equal((await daemon.call(method, endpoint, body, bearer)).status, 403);
  }
  await signed("PUT", legacySleepSettings, { dailyTime: "24:00" }, 400);
  const legacySaved = await signed("PUT", legacySleepSettings, { dailyTime: "04:20", temporaryTtlDays: 14 }, 200, false);
  assert.equal(legacySaved.config.dailyTime, "04:20");
  assert.equal(legacySaved.config.temporaryTtlDays, 14);
  assert.equal(legacySaved.lastRun, null);
  assert.doesNotMatch(JSON.stringify(legacySaved), /PRIVATE_SLEEP_KEY/);
  await signed("PATCH", sleepSettings, { dailyTime: "24:00", confirmed: true }, 400);
  await signed("PATCH", sleepSettings, { dailyTime: "04:25", semantic: {}, confirmed: true }, 400);
  assert.deepEqual(await signed("PATCH", sleepSettings, { dailyTime: "04:25", confirmed: true }), { dailyTime: "04:25" });
  assert.equal((await signed("GET", overview)).memorySleep.dailyTime, "04:25");
  assert.equal(JSON.parse(await fs.readFile(path.join(temp, "local.json"), "utf8")).memorySleep.semantic.apiKey, "PRIVATE_SLEEP_KEY");
  assert.equal(panel.memorySleep.primaryDeviceId, "mac-mini");
  assert.doesNotMatch(JSON.stringify(panel), /PRIVATE_|credential|apiKey|fixture\.mjs/);
  assert.deepEqual((await signed("GET", overview, undefined, 200, false)).pipelines, []);
  const pause = { enabled: false, confirmed: true };
  await signed("PATCH", toggle, pause, 403, false);
  await signed("PATCH", toggle, { enabled: false }, 400);
  await signed("PATCH", toggle, { ...pause, options: { credential: { value: "forbidden" } } }, 400);
  const initialConfig = await fs.stat(configPath);
  assert.deepEqual(await signed("PATCH", toggle, pause), { enabled: false });
  const pausedConfig = await fs.stat(configPath);
  assert.notEqual(pausedConfig.ino, initialConfig.ino);
  assert.equal(pausedConfig.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), { ...config, pipelines: [{ ...config.pipelines[0], enabled: false }] });
  assert.equal((await signed("GET", status)).enabled, false);
  assert.equal((await signed("GET", overview)).pipelines[0].enabled, false);
  const current = JSON.parse(await fs.readFile(configPath, "utf8"));
  const edited = { ...current, schedulerDeviceId: "new-host" };
  await fs.writeFile(configPath, JSON.stringify(edited));
  await signed("PATCH", toggle, { enabled: true, confirmed: true }, 409);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), edited);
  assert.equal((await signed("GET", status)).enabled, false);
  await fs.writeFile(configPath, JSON.stringify(current));
  const { revision } = (await signed("GET", overview)).pipelines[0];
  for (const patch of [{ intervalSeconds: 120 }, { schedulerToThisHost: true }, { schedulerDeviceId: "other-host" }]) {
    await signed("PATCH", toggle, { ...patch, revision, confirmed: true }, 400);
  }
  await signed("PATCH", scheduleSettings, { intervalSeconds: 29, confirmed: true }, 400);
  await signed("PATCH", scheduleSettings, { intervalSeconds: 120, confirmed: false }, 400);
  await signed("PATCH", toggle, { projectName: "Missing revision", confirmed: true }, 400);
  await signed("PATCH", toggle, { t3: { model: "example-model" }, revision, confirmed: true });
  const afterBotEdit = (await signed("GET", overview)).pipelines[0];
  const scheduled = await signed("PATCH", scheduleSettings,
    { intervalSeconds: 120, schedulerToThisHost: true, revision: afterBotEdit.revision, confirmed: true });
  assert.deepEqual(scheduled, { ok: true, intervalSeconds: 120, schedulerDeviceId: "peer-fixture", isSchedulerHost: true, revision: scheduled.revision });
  await signed("PATCH", scheduleSettings, { intervalSeconds: 30, revision: afterBotEdit.revision, confirmed: true }, 409);
  const changed = (await signed("GET", overview)).pipelines[0];
  assert.equal(changed.isSchedulerHost, true);
  assert.equal(changed.intervalSeconds, 120);
  assert.equal(changed.t3.model, "example-model");
  await signed("PATCH", toggle, { revision: panel.pipelines[0].revision, enabled: true, confirmed: true }, 409);
  assert.equal((await daemon.call("POST", run, { dryRun: false }, await headers("POST", run, body))).status, 401);
  const invalid = { dryRun: "yes" };
  assert.equal((await daemon.call("POST", run, invalid, await headers("POST", run, invalid))).status, 400);
  const trigger = await daemon.call("POST", run, body, await headers("POST", run, body));
  assert.equal(trigger.status, 200);
  const report = await trigger.json();
  assert.equal(report.results[0].error, undefined);
  assert.equal(report.dryRun, true);
  assert.equal(report.results[0].threads, 0);
  await assert.rejects(fs.stat(stateDir), { code: "ENOENT" });

  await signed("PATCH", toggle, { enabled: true, confirmed: true });
  assert.equal((await signed("GET", status)).enabled, true);

  const live = { dryRun: false };
  const liveRun = await daemon.call("POST", run, live, await headers("POST", run, live));
  assert.equal(liveRun.status, 200);
  assert.equal((await liveRun.json()).results[0].error, undefined);
  const stateFile = path.join(stateDir, "state.json");
  const state = JSON.parse(await fs.readFile(stateFile, "utf8"));
  const previous = state.pipelines.example;
  assert.ok(previous.binding);
  previous.lastSeenAt = "2026-01-01T00:00:00.000Z";
  previous.seenIds = { "old-feedback": previous.lastSeenAt };
  previous.issues = { "old-batch": { id: "old-issue" } };
  previous.threads = { "old-batch": "old-thread" };
  previous.pending = { old: true };
  await fs.writeFile(stateFile, JSON.stringify(state));
  const own = await daemon.call("GET", status, undefined, await headers("GET", status));
  assert.equal(own.status, 200);
  assert.equal((await own.json()).pending, true);
  const owned = (await signed("GET", overview)).pipelines[0];
  assert.equal(owned.pendingCount, 1);
  assert.equal(owned.seenCount, 1);
  assert.ok(Date.parse(owned.lastRunAt));
  assert.equal(owned.lastRunOk, true);
  assert.ok(Date.parse(owned.lastDryRunAt));
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env });
  assert.equal((await signed("GET", overview)).pipelines[0].lastRunAt, owned.lastRunAt);

  daemon.child.kill("SIGTERM");
  await daemon.exit;
  config.pipelines[0].botId = other;
  await fs.writeFile(configPath, JSON.stringify(config));
  daemon = await startDaemon(t, root, { env });
  const rebound = "/" + other + "/pipelines/example/status";
  const isolated = await daemon.call("GET", rebound, undefined, await headers("GET", rebound, undefined, false));
  assert.equal(isolated.status, 409);
  assert.deepEqual(await isolated.json(), { error: "无法核对流水线历史状态归属" });
  const hidden = (await signed("GET", overview, undefined, 200, false)).pipelines[0];
  assert.equal(hidden.stateOwnerMismatch, true);
  assert.equal(hidden.seenCount, null);
  assert.equal(hidden.pendingCount, null);
  assert.doesNotMatch(JSON.stringify(hidden), /old-feedback|old-issue|old-thread/);
});

test("maintenance status and trigger require a live local device signature", async (t) => {
  const { webcrypto } = await import("node:crypto");
  const dir = await fs.realpath(await temporary(t));
  const config = path.join(dir, "maintenance.json");
  const output = path.join(dir, "audit");
  const reportPath = path.join(output, "report.txt");
  const root = path.join(dir, "bots");
  const dfStarted = path.join(dir, "df-started");
  const dfRelease = path.join(dir, "df-release");
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "df"), ["#!/bin/sh",
    'printf "%s\n" "$PPID" > "$DISK_FIXTURE_STARTED"',
    'while [ ! -e "$DISK_FIXTURE_RELEASE" ]; do sleep 0.02; done',
    "printf '%s\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' 'fixture 104857600 62914560 41943040 60% /fixture'",
  ].join("\n"), { mode: 0o700 });
  t.after(() => fs.writeFile(dfRelease, "").catch(() => {}));
  const settings = {
    enabled: true, allowHttpApply: false, volume: dir, defaultCaches: false, worktreeDirs: [],
    reportPath, trendsPath: path.join(output, "trends.jsonl"), statePath: path.join(output, "state.json"),
  };
  const env = { HOME: dir, YOTILE_BOTS_MAINTENANCE_CONFIG: config, YOTILE_BOTS_REQUIRE_PAIRING_CODE: "1",
    PATH: bin + path.delimiter + process.env.PATH, DISK_FIXTURE_STARTED: dfStarted, DISK_FIXTURE_RELEASE: dfRelease };
  let daemon = await startDaemon(t, root, { env });
  const statusPath = "/maintenance/disk-check/status";
  const runPath = "/maintenance/disk-check/run";
  const patchPath = "/maintenance/disk-check";
  const reportEndpoint = "/maintenance/disk-check/report";
  const overview = "/engines/status";
  assert.equal((await daemon.call("GET", overview)).status, 401);
  for (const [method, suffix] of [["GET", statusPath], ["POST", runPath], ["PATCH", patchPath], ["GET", reportEndpoint]]) {
    assert.equal((await daemon.call(method, suffix)).status, 401);
    assert.equal((await daemon.call(method, suffix, undefined, { Authorization: "Bearer " + sha256("fixture") })).status, 401);
    assert.equal((await daemon.call(method, suffix, undefined, { Authorization: "YotileDevice invalid" })).status, 401);
  }
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const key = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const code = sha256("disk test pairing fixture");
  await fs.writeFile(path.join(dir, "local.json.pair"), JSON.stringify({ hash: sha256(code), expires: Date.now() + 60_000 }), { mode: 0o600 });
  const pair = await daemon.call("POST", "/device/pair", { key, code });
  assert.equal(pair.status, 201);
  const { id } = await pair.json();
  async function proof(method, suffix, body) {
    const { nonce } = await (await daemon.call("GET", "/device/challenge")).json();
    const message = JSON.stringify(["yotile-device-v1", id, nonce, method, "/bots" + suffix, sha256(body === undefined ? "" : JSON.stringify(body))]);
    const signature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(message))).toString("base64");
    return { Authorization: "YotileDevice " + id + " " + nonce + " " + signature };
  }
  async function signed(method, suffix, body, expected = 200) {
    const response = await daemon.call(method, suffix, body, await proof(method, suffix, body));
    const data = await response.json();
    assert.equal(response.status, expected, data.error);
    return data;
  }
  const cleanupPath = "/maintenance/cleanup";
  assert.equal((await daemon.call("GET", cleanupPath)).status, 401);
  const cleanupStatus = await signed("GET", cleanupPath);
  assert.equal(cleanupStatus.canManageHost, false);
  assert.equal(cleanupStatus.available, false);
  assert.equal(cleanupStatus.settings.enabled, false);
  assert.deepEqual(cleanupStatus.candidates, []);
  await signed("POST", cleanupPath + "/settings", { enabled: true, projects: [], batchLimit: 1, confirmed: true }, 403);
  assert.deepEqual(await signed("GET", statusPath), { enabled: false, running: false, nextRunAt: null, lastRun: null,
    canCleanLogs: true, activeRunId: null, reportVersion: null, reportScan: null, stateError: null });
  await signed("POST", runPath, undefined, 409);
  await signed("PATCH", patchPath, { enabled: true, confirmed: true }, 404);
  assert.deepEqual(await signed("GET", reportEndpoint), { report: null, reportVersion: null, reportScan: null, generatedAt: null });
  await assert.rejects(fs.stat(output), { code: "ENOENT" });
  const created = await daemon.call("POST", "", { name: "Disk check fixture", environmentId: "local" });
  assert.equal(created.status, 201);
  const { id: botId } = await created.json();
  const token = sha256("project fixture");
  const saved = { diskCheck: { ...settings, enabled: false }, sibling: { preserve: true } };
  await fs.writeFile(config, JSON.stringify(saved));
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env: { ...env, YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [botId]: token }) } });
  const bearer = { Authorization: "Bearer " + token };
  assert.equal((await daemon.call("GET", "/" + botId + "/files", undefined, bearer)).status, 200);
  assert.equal((await daemon.call("GET", statusPath, undefined, bearer)).status, 401);
  assert.equal((await daemon.call("POST", runPath, { mode: "clean-logs", confirmed: true }, bearer)).status, 403);
  assert.equal((await daemon.call("PATCH", patchPath, { cleanClosedRotatedLogs: true, confirmed: true }, bearer)).status, 403);
  assert.equal((await daemon.call("GET", reportEndpoint, undefined, bearer)).status, 401);
  const panel = await signed("GET", overview);
  assert.equal(panel.canManageHost, true);
  const paused = panel.diskCheck;
  assert.equal(paused.canCleanLogs, true);
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, null);
  assert.equal(paused.schedule.type, "weekly");
  assert.equal(paused.cleanClosedRotatedLogs, false);
  assert.equal(paused.lastScan, null);
  for (const key of ["allowHttpApply", "reportPath", "trendsPath", "statePath", "t3LogsDir", "volume"]) {
    await signed("PATCH", patchPath, { enabled: true, confirmed: true, [key]: true }, 400);
  }
  await signed("PATCH", patchPath, { enabled: true, confirmed: false }, 400);
  assert.deepEqual(JSON.parse(await fs.readFile(config, "utf8")), saved);
  const initialConfig = await fs.stat(config);
  assert.deepEqual(await signed("PATCH", patchPath, { enabled: true, confirmed: true }), { enabled: true });
  const written = await fs.stat(config);
  assert.notEqual(written.ino, initialConfig.ino);
  assert.equal(written.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(config, "utf8")), { ...saved, diskCheck: settings });
  const status = await signed("GET", statusPath);
  assert.equal(status.enabled, true);
  assert.equal(status.running, false);
  assert.ok(Date.parse(status.nextRunAt) > Date.now());
  assert.equal(status.lastRun, null);
  const replay = await proof("GET", statusPath);
  assert.equal((await daemon.rawCall("GET", statusPath, { ...replay, Origin: "https://example.invalid" })).status, 403);
  assert.equal((await daemon.call("GET", statusPath, undefined, replay)).status, 200);
  assert.equal((await daemon.call("GET", statusPath, undefined, replay)).status, 401);
  const tampered = await proof("POST", runPath, { dryRun: true });
  assert.equal((await daemon.call("POST", runPath, { dryRun: false }, tampered)).status, 401);
  await signed("POST", runPath, { reportPath }, 400);
  await signed("POST", runPath, { dryRun: "false" }, 400);
  await signed("GET", runPath, undefined, 405);
  const waitForRun = async (dryRun, mode) => {
    for (let i = 0; i < 100; i++) {
      const current = await signed("GET", statusPath);
      if (!current.running && current.lastRun?.dryRun === dryRun && (!mode || current.lastRun.mode === mode)) return current.lastRun;
      await delay(20);
    }
    assert.fail("maintenance run did not finish");
  };
  const firstRun = await signed("POST", runPath, undefined, 202);
  assert.equal(firstRun.mode, "dry-run");
  assert.equal(firstRun.accepted, true);
  try {
    let workerPid;
    for (let i = 0; i < 100 && !workerPid; i++) {
      workerPid = await fs.readFile(dfStarted, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!workerPid) await delay(20);
    }
    assert.ok(Number(workerPid) > 0);
    assert.notEqual(Number(workerPid), daemon.child.pid);
    assert.equal((await signed("GET", statusPath)).activeRunId, firstRun.runId);
    await signed("POST", runPath, { dryRun: true }, 409);
  } finally {
    await fs.writeFile(dfRelease, "");
  }
  const finishedDryRun = await waitForRun(true);
  assert.equal(finishedDryRun.outcome, "completed");
  assert.equal(finishedDryRun.runId, firstRun.runId);
  assert.ok(Date.parse(finishedDryRun.finishedAt) >= Date.parse(finishedDryRun.startedAt));
  assert.equal(finishedDryRun.error, null);
  assert.equal((await signed("GET", statusPath)).activeRunId, null);
  const drySummary = (await signed("GET", overview)).diskCheck.lastScan;
  assert.equal(drySummary.availKib, 41943040);
  assert.equal(drySummary.capacity, "60%");
  assert.equal(drySummary.lowSpace, false);
  await signed("PATCH", patchPath, { enabled: false, confirmed: true });
  assert.equal((await signed("GET", statusPath)).nextRunAt, null);
  await signed("POST", runPath, { dryRun: true }, 409);
  await signed("PATCH", patchPath, { enabled: true, confirmed: true });
  await signed("POST", runPath, { mode: "clean-logs" }, 403);
  await signed("POST", runPath, { mode: "clean-logs", confirmed: false }, 403);
  await signed("POST", runPath, { mode: "clean-logs", confirmed: "true" }, 400);
  await assert.rejects(fs.stat(output), { code: "ENOENT" });
  const worktree = path.join(dir, "scan-fixtures/project/fix-demo_sample_234567890");
  await fs.mkdir(worktree, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "fix/demo_sample_234567890", worktree]);
  const cache = path.join(dir, "demo_cache_234567890");
  await fs.mkdir(cache);
  const patch = { cleanClosedRotatedLogs: true, logRetentionDays: 1, schedule: { type: "interval", intervalHours: 6 },
    thresholdGiB: 42, extraWorktreeDirs: ["~/scan-fixtures"], extraCachePaths: { fixture: "~/demo_cache_234567890" } };
  await signed("PATCH", patchPath, { ...patch, confirmed: true });
  const settingsStatus = await signed("GET", statusPath);
  assert.equal(settingsStatus.canCleanLogs, true);
  assert.equal(settingsStatus.settings.schedule.intervalHours, 6);
  assert.deepEqual(settingsStatus.settings.extraCachePaths, patch.extraCachePaths);
  assert.equal(settingsStatus.stateError, null);
  await signed("POST", runPath, { mode: "report", dryRun: true }, 400);
  const reportRun = await signed("POST", runPath, { mode: "report" }, 202);
  assert.equal((await waitForRun(false, "report")).runId, reportRun.runId);
  const reportStatus = await signed("GET", statusPath);
  assert.equal(reportStatus.reportVersion, reportRun.runId);
  assert.equal(reportStatus.reportScan.thresholdGiB, 42);
  assert.deepEqual(reportStatus.reportScan.advisory.worktrees.map(({ path, branch }) => [path, branch]),
    [["~/scan-fixtures/project/fix-demo_sample_234567890", "fix/demo_sample_234567890"]]);
  const firstReport = await signed("GET", reportEndpoint);
  assert.match(firstReport.report, /刷新报告/);
  assert.match(firstReport.report, /fix\/demo_sample_234567890/);
  assert.match(firstReport.report, /demo_cache_234567890/);
  assert.equal(firstReport.reportVersion, reportRun.runId);
  assert.deepEqual(firstReport.reportScan, reportStatus.reportScan);
  assert.ok(Date.parse(firstReport.generatedAt));
  await fs.symlink(output, path.join(dir, "linked-scan"));
  await signed("PATCH", patchPath, { extraCachePaths: { sample: "~/linked-scan/report.txt" }, confirmed: true }, 400);
  const oldState = await fs.readFile(settings.statePath, "utf8");
  const cleanup = await signed("POST", runPath, { mode: "clean-logs", confirmed: true }, 202);
  const lastRun = await waitForRun(false, "clean-logs");
  assert.equal(lastRun.runId, cleanup.runId);
  assert.equal(lastRun.outcome, "completed");
  assert.equal(lastRun.deletedLogs, 0);
  assert.equal(JSON.stringify(lastRun).includes(dir), false);
  const report = await fs.readFile(reportPath, "utf8");
  const secondReport = await signed("GET", reportEndpoint);
  assert.equal(secondReport.report, report);
  assert.equal(secondReport.reportVersion, cleanup.runId);
  assert.notEqual(secondReport.reportVersion, firstReport.reportVersion);
  const newState = await fs.readFile(settings.statePath, "utf8");
  // Simulate the window after the report rename and before the corresponding state rename.
  await fs.writeFile(settings.statePath, oldState);
  await signed("GET", reportEndpoint, undefined, 409);
  await fs.writeFile(settings.statePath, "{ malformed");
  assert.match((await signed("GET", statusPath)).stateError, /无法读取/);
  await signed("GET", reportEndpoint, undefined, 409);
  const failed = await signed("POST", runPath, { mode: "report" }, 202);
  const failedRun = await waitForRun(false, "report");
  assert.equal(failedRun.runId, failed.runId);
  assert.equal(failedRun.outcome, "failed");
  assert.match(failedRun.error, /磁盘巡检失败/);
  await fs.writeFile(settings.statePath, newState);
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env });
  assert.equal((await signed("GET", overview)).diskCheck.lastScan.capacity, "60%");
  assert.deepEqual(await signed("GET", reportEndpoint), secondReport);
  await fs.appendFile(reportPath, "changed report");
  await signed("GET", reportEndpoint, undefined, 409);
  const moved = reportPath + ".moved";
  await fs.rename(reportPath, moved);
  for (const link of [fs.symlink, fs.link]) {
    await link(moved, reportPath);
    await signed("GET", reportEndpoint, undefined, 409);
    await fs.unlink(reportPath);
  }
  await fs.writeFile(reportPath, "PRIVATE_NON_REPORT");
  await signed("GET", reportEndpoint, undefined, 409);
  await fs.writeFile(config, JSON.stringify({ diskCheck: { ...settings, enabled: false,
    reportPath: path.join(root, botId, "MEMORY.md") } }));
  daemon.child.kill("SIGTERM");
  await daemon.exit;
  daemon = await startDaemon(t, root, { env });
  await signed("GET", reportEndpoint, undefined, 409);
  await signed("DELETE", "/device/session");
  await signed("GET", overview, undefined, 401);
  await signed("GET", reportEndpoint, undefined, 401);
  await signed("GET", statusPath, undefined, 401);
  await signed("POST", runPath, undefined, 401);
});

test("PM-071: loopback and Bot Bearer see only schedule counts while management sees other Bots' schedules", async (t) => {
  const { directory, start, call, success, issue, pair } = await import("./fixtures/hub-v2.mjs");
  const { randomBytes } = await import("node:crypto");
  const { Repository, jsonDocument } = await import("../daemon/storage/repository.mjs");
  const { SQLiteAdapter } = await import("../daemon/storage/sqlite-adapter.mjs");
  const fixture = directory(t);
  const botId = randomUUID();
  const botToken = randomBytes(32).toString("base64url");
  const home = path.join(fixture.root, "hub");
  const filename = path.join(home, "storage.db");
  const repo = new Repository(new SQLiteAdapter(filename));
  repo.changeDocuments({ actor: "test:health", initialize: true, changes: [
    jsonDocument(botId + "/bot.json", { id: botId, name: "Health Bot", projects: [] }),
    { key: botId + "/INSTRUCTIONS.md", kind: "text", content: "" },
    { key: botId + "/MEMORY.md", kind: "text", content: "# Memory\n\n## Pinned\n\n## Learned\n" },
  ] });
  repo.close();
  const device = issue(filename, "Health fixture");
  const hub = await start(fixture, "hub", "hub", { YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify({ [botId]: botToken }) });
  const credential = { Authorization: "Bearer " + botToken };
  const signed = await pair(hub.url);
  const other = await signed("POST", "/bots", { name: "Scheduled Bot", environmentId: "hub" }, 201);
  const schedulerDeviceId = randomUUID();
  const task = await signed("POST", "/bots/" + other.id + "/routines", {
    name: "Daily review", prompt: "Review", schedule: { type: "daily", time: "10:00" }, schedulerDeviceId,
  }, 201);
  const overview = await signed("GET", "/bots/storage/overview");
  assert.deepEqual(overview.orphanedSchedules, [{ kind: "routine", botId: other.id, id: task.id, schedulerDeviceId, reason: "HUB_DEVICE_UNKNOWN" }]);
  assert.deepEqual(overview.blockedSchedules, []);
  const healthPath = "/bots/storage/status";
  const allowed = new Set(["storage", "mode", "sqliteVersion", "fts5", "degraded", "readOnly", "latestRevision", "hubDeviceId",
    "orphanedScheduleCount", "blockedScheduleCount", "scheduleScanErrors"]);
  for (const headers of [{}, credential]) {
    const health = success(await call(hub.url, "GET", healthPath, undefined, headers));
    assert.equal(health.storage, "sqlite");
    assert.equal(health.mode, "hub");
    assert.equal(health.fts5, true);
    assert.equal(health.readOnly, false);
    assert.ok(Number.isSafeInteger(health.latestRevision));
    assert.ok(Object.keys(health).every((key) => allowed.has(key)));
    assert.equal(health.orphanedScheduleCount, 1);
    assert.equal(health.blockedScheduleCount, 0);
    for (const privateValue of [home, device.id, botToken, device.token, other.id, task.id, schedulerDeviceId])
      assert.ok(!JSON.stringify(health).includes(privateValue));
  }
  for (const endpoint of ["/bots/storage/overview", "/bots/storage/devices", "/bots/revisions"]) {
    assert.equal((await call(hub.url, "GET", endpoint, undefined, credential)).status, 403);
    assert.equal((await call(hub.url, "GET", endpoint)).status, 401);
  }
  assert.equal((await call(hub.url, "POST", "/bots/storage/snapshot", { confirmed: true }, credential)).status, 403);
  assert.equal((await call(hub.url, "GET", healthPath, undefined, { Origin: "https://invalid.example" })).status, 403);
  assert.equal((await call(hub.url, "GET", healthPath, undefined, device.header)).status, 401);
});

async function cleanupFixture(t) {
  const { createAssetLifecycle } = await import("../daemon/maintenance/lifecycle.mjs");
  const home = await fs.realpath(await temporary(t));
  const repository = path.join(home, "yotile-bots");
  const tree = path.join(home, ".t3/worktrees/yotile-bots/fixture");
  const host = "fixture-host";
  const owner = "fixture-owner";
  const projectId = "fixture-project";
  await fs.mkdir(repository);
  await fs.mkdir(path.dirname(tree), { recursive: true });
  git(repository, "init", "-b", "main");
  await fs.writeFile(path.join(repository, ".gitignore"), "node_modules/\ndist/\n*.ignored\n");
  git(repository, "add", ".gitignore");
  git(repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  git(repository, "worktree", "add", "--detach", tree, "HEAD");
  const head = git(tree, "rev-parse", "HEAD");
  const digest = sha256("stable fixture evidence");
  const data = { now: Date.UTC(2026, 11, 31), checks: [], owner, safe: true, level: "green" };
  async function candidate(kind = "worktree", file = tree) {
    const stat = await fs.lstat(file, { bigint: true });
    return { kind, projectId, path: file, grade: data.level, approvable: data.level === "yellow",
      identity: { host, path: file, dev: String(stat.dev), ino: String(stat.ino), head: kind === "backup" ? null : head, digest } };
  }
  const options = { home, host, now: () => data.now, authorizeOwner: (actor) => actor === data.owner,
    eligibleProject: (id) => id === projectId,
    inspect: async (request) => {
      data.checks.push(request);
      await data.beforeCheck?.(request);
      const { identity } = await candidate(request.kind, request.path);
      return { ...request, ...identity, level: data.level, safe: data.safe, summary: data.summary ?? digest,
        repository: request.kind === "worktree" ? repository : null };
    },
  };
  const open = (overrides = {}) => {
    const instance = createAssetLifecycle({ ...options, ...overrides });
    t.after(() => instance.close());
    return instance;
  };
  const service = open();
  const settings = { enabled: true, projects: [projectId], batchLimit: 2 };
  const location = (item) => path.join(home, ".yotile/cleanup/quarantine", item.id, path.basename(item.asset.path));
  return { data, service, settings, open, owner, candidate, location, tree, repository, home, options };
}

test("PM-087: cleanup persists worktree quarantine, refuses overwrite and rechecks at 48h", async (t) => {
  const { data, service, settings, open, owner, candidate, location, tree, repository } = await cleanupFixture(t);
  const asset = await candidate();
  await service.run([asset]);
  assert.equal(data.checks.length, 0);
  assert.throws(() => service.updateSettings({ ...settings, projects: ["another-project"] }, owner), /首发项目/);
  service.updateSettings(settings, owner);
  await service.run([{ ...asset, grade: "yellow" }, { ...asset, grade: "red" }]);
  assert.equal(data.checks.length, 0);
  await service.run([asset]);
  const [item] = service.status().items;
  assert.equal(item.state, "quarantined");
  assert.equal(item.noticePending, true);
  assert.equal(Date.parse(item.expiresAt), data.now + 48 * 3_600_000);
  assert.ok(git(repository, "worktree", "list", "--porcelain").includes(location(item)));
  assert.equal(git(location(item), "rev-parse", "HEAD"), asset.identity.head);
  service.close();
  const restarted = open();
  assert.deepEqual(restarted.status().items[0], item);
  await fs.mkdir(tree);
  await assert.rejects(restarted.restore(item.id, owner), /占用/);
  await fs.rmdir(tree);
  await restarted.restore(item.id, owner);
  assert.equal(git(tree, "rev-parse", "HEAD"), asset.identity.head);
  await restarted.run([asset]);
  assert.equal(restarted.status().items[0].state, "restored");
  const backup = path.join(path.dirname(repository), ".yotile-v2-migration-backups/old");
  await fs.mkdir(backup, { recursive: true });
  await restarted.run([await candidate("backup", backup)]);
  const [old] = restarted.status().items;
  assert.equal(old.state, "quarantined");
  data.now = Date.parse(old.expiresAt) - 1;
  await restarted.run();
  assert.equal(restarted.status().items[0].state, "quarantined");
  data.now++;
  restarted.updateSettings({ ...settings, enabled: false }, owner);
  const checks = data.checks.length;
  await restarted.run();
  assert.equal(data.checks.length, checks);
  restarted.updateSettings(settings, owner);
  await restarted.run();
  assert.equal(restarted.status().items[0].state, "purged");
  assert.deepEqual(data.checks.at(-1), { phase: "quarantined", path: location(old), originalPath: backup,
    kind: "backup", projectId: old.asset.projectId, host: old.asset.identity.host });
  await assert.rejects(fs.stat(location(old)), { code: "ENOENT" });
});

for (const change of ["ignored", "untracked", "modified", "locked", "digest", "unsafe", "red", "yellow", "missing"]) {
  test("PM-087: cleanup blocks worktree release after " + change, async (t) => {
    const { data, service, settings, owner, candidate, location, repository } = await cleanupFixture(t);
    service.updateSettings(settings, owner);
    await service.run([await candidate()]);
    const [item] = service.status().items;
    const target = location(item);
    if (change === "ignored") await fs.writeFile(path.join(target, "new.ignored"), "new");
    if (change === "untracked") await fs.writeFile(path.join(target, "new"), "new");
    if (change === "modified") await fs.appendFile(path.join(target, ".gitignore"), "new");
    if (change === "locked") git(repository, "worktree", "lock", target);
    if (change === "digest") data.summary = sha256("changed");
    if (change === "unsafe") data.safe = false;
    if (change === "red" || change === "yellow") data.level = change;
    if (change === "missing") data.beforeCheck = () => { throw new Error("missing evidence"); };
    data.now = Date.parse(item.expiresAt);
    await service.run();
    assert.equal(service.status().items[0].state, "needs-review");
    assert.ok(git(repository, "worktree", "list", "--porcelain").includes(target));
    assert.ok((await fs.stat(target)).isDirectory());
  });
}

test("PM-087: cleanup batch fuse, exclusive lease and switch withdrawal during recheck", async (t) => {
  const { data, service, settings, open, owner, candidate, tree } = await cleanupFixture(t);
  const candidates = [];
  for (const name of ["node_modules", "dist"]) {
    const file = path.join(tree, name);
    await fs.mkdir(file);
    candidates.push(await candidate("artifact", file));
  }
  service.updateSettings({ ...settings, batchLimit: 1 }, owner);
  await service.run(candidates);
  assert.equal(data.checks.length, 0);
  assert.equal(service.status().items.length, 0);
  service.updateSettings(settings, owner);
  const other = open();
  data.beforeCheck = async () => {
    await assert.rejects(other.run(candidates), /正在运行/);
    other.updateSettings({ ...settings, enabled: false }, owner);
  };
  await service.run(candidates);
  assert.equal(data.checks.length, 1);
  assert.equal(service.status().items[0].state, "needs-review");
  for (const asset of candidates) assert.ok((await fs.stat(asset.path)).isDirectory());
});

test("PM-087: cleanup requires a live Owner, safe yellow evidence and an unexpired bound approval", async (t) => {
  const { data, service, open, owner, candidate, tree, location } = await cleanupFixture(t);
  data.level = "yellow";
  const asset = await candidate();
  await assert.rejects(open({ inspect: undefined }).approve(asset, owner), /未就绪/);
  await assert.rejects(service.approve(asset, "other"), /Owner/);
  await assert.rejects(service.approve({ ...asset, identity: { ...asset.identity, host: "remote" } }, owner), /另一台主机/);
  await assert.rejects(service.approve({ ...asset, identity: { ...asset.identity, path: path.join(tree, ".git") } }, owner), /白名单/);
  data.beforeCheck = () => { data.now += 10 * 60_000; };
  await assert.rejects(service.approve(asset, owner), /过期/);
  assert.ok((await fs.stat(tree)).isDirectory());
  const file = path.join(path.dirname(tree), "alternate", "dist");
  await fs.mkdir(file, { recursive: true });
  const artifact = await candidate("artifact", file);
  data.beforeCheck = undefined;
  await service.approve(artifact, owner);
  const [item] = service.status().items;
  assert.equal(item.state, "quarantined");
  await assert.rejects(service.release(item.id, owner, false), /二次确认/);
  assert.ok((await fs.stat(location(item))).isDirectory());
  data.level = "green";
  await service.release(item.id, owner, true);
  assert.equal(service.status().items[0].state, "purged");
});

test("PM-091: shrinking the cleanup batch limit during inspection stops all remaining moves", async (t) => {
  const { data, service, settings, owner, candidate, tree } = await cleanupFixture(t);
  const candidates = [];
  for (const name of ["node_modules", "dist"]) {
    const file = path.join(tree, name);
    await fs.mkdir(file);
    candidates.push(await candidate("artifact", file));
  }
  service.updateSettings(settings, owner);
  data.beforeCheck = () => service.updateSettings({ ...settings, batchLimit: 1 }, owner);
  assert.match((await service.run(candidates)).reason, /熔断/);
  assert.equal(data.checks.length, 1);
  for (const { path: file } of candidates) assert.ok((await fs.stat(file)).isDirectory());
});

test("PM-091: a reviewed worktree can be restored after a blocked release and changed merge evidence", async (t) => {
  const { data, service, settings, owner, candidate, tree } = await cleanupFixture(t);
  service.updateSettings(settings, owner);
  const asset = await candidate();
  await service.run([asset]);
  const [item] = service.status().items;
  data.summary = sha256("target advanced");
  await assert.rejects(service.release(item.id, owner, true), { status: 409 });
  assert.equal(service.status().items[0].state, "needs-review");
  await service.restore(item.id, owner);
  assert.ok((await fs.stat(tree)).isDirectory());
  await service.run([{ ...asset, identity: { ...asset.identity, digest: data.summary } }]);
  assert.deepEqual(service.status().items.map(({ state }) => state), ["restored"]);
});


test("PM-087: cleanup reopens interrupted operations without replaying deletion", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { service, settings, owner, candidate, location, home, open, data } = await cleanupFixture(t);
  service.updateSettings(settings, owner);
  await service.run([await candidate()]);
  const [item] = service.status().items;
  service.close();
  const db = new DatabaseSync(path.join(home, ".yotile/cleanup/lifecycle.sqlite"));
  db.prepare("UPDATE items SET data=? WHERE id=?").run(JSON.stringify({ ...item, pending: { operation: "release" } }), item.id);
  db.prepare("INSERT INTO lease VALUES(1, 'orphan', 2147483647, 0)").run();
  db.close();
  const restarted = open();
  data.now = Date.parse(item.expiresAt);
  assert.equal(restarted.status().items[0].state, "needs-review");
  await restarted.run();
  assert.equal(restarted.status().items[0].state, "needs-review");
  assert.ok((await fs.stat(location(item))).isDirectory());
  await assert.rejects(restarted.release(item.id, owner, true), /无法释放/);
  const read = new DatabaseSync(path.join(home, ".yotile/cleanup/lifecycle.sqlite"), { readOnly: true });
  assert.deepEqual(read.prepare("SELECT event FROM audit ORDER BY seq").all().map(({ event }) => event),
    ["settings", "auto_queued", "recheck", "quarantine_started", "quarantine_completed", "interrupted"]);
  read.close();
});

test("PM-087: cleanup rejects symlink substitution and changed inode after inspection", async (t) => {
  const { data, service, settings, owner, candidate, tree } = await cleanupFixture(t);
  const file = path.join(tree, "node_modules");
  const original = path.join(tree, "original");
  await fs.mkdir(file);
  const asset = await candidate("artifact", file);
  service.updateSettings(settings, owner);
  data.beforeCheck = async () => {
    await fs.rename(file, original);
    await fs.symlink(original, file);
  };
  await service.run([asset]);
  assert.equal(service.status().items[0].state, "needs-review");
  assert.ok((await fs.lstat(file)).isSymbolicLink());
  assert.ok((await fs.stat(original)).isDirectory());
});

test("PM-087: cleanup worktree release uses the registered repository and leaves no worktree", async (t) => {
  const { service, settings, owner, candidate, location, repository, data } = await cleanupFixture(t);
  service.updateSettings(settings, owner);
  await service.run([await candidate()]);
  const [item] = service.status().items;
  data.now = Date.parse(item.expiresAt);
  await service.run();
  assert.equal(service.status().items[0].state, "purged");
  assert.equal(git(repository, "worktree", "list", "--porcelain").includes(location(item)), false);
  await assert.rejects(fs.stat(location(item)), { code: "ENOENT" });
});

test("PM-087: cleanup settings follow the Owner that authorized automation", async (t) => {
  const { data, service, settings, owner, candidate, tree } = await cleanupFixture(t);
  service.updateSettings(settings, owner);
  data.owner = "replacement-owner";
  assert.equal(service.status().settings.enabled, false);
  await service.run([await candidate()]);
  assert.equal(data.checks.length, 0);
  assert.ok((await fs.stat(tree)).isDirectory());
  service.updateSettings(settings, data.owner);
  await service.run([await candidate()]);
  assert.equal(service.status().items[0].state, "quarantined");
});

test("PM-087: cleanup cannot be enabled before the first evidence report", async (t) => {
  const { startCleanupService } = await import("../daemon/maintenance/cleanup-service.mjs");
  const home = await fs.realpath(await temporary(t));
  const host = "fixture-host";
  const owner = "fixture-owner";
  const project = { projectId: "fixture-project", path: home, eligible: true };
  const { promise, resolve } = Promise.withResolvers();
  const service = startCleanupService({ home, host, authorizeOwner: (actor) => actor === owner,
    authorizeAutomation: () => true, collect: () => promise,
    inspect: async () => assert.fail("there are no candidates") });
  t.after(() => service.close());
  const settings = { enabled: true, projects: [], batchLimit: 1, confirmed: true };
  assert.equal(service.status(true).available, false);
  await assert.rejects(service.action("settings", settings, owner), { status: 503 });
  assert.deepEqual(await service.action("settings", { ...settings, enabled: false }, owner), { ok: true });
  resolve({ host, candidates: [], projects: [project] });
  await delay(0);
  assert.equal(service.status(true).available, true);
  assert.deepEqual(service.status(true).projects, [project]);
  assert.deepEqual(await service.action("settings", { ...settings, projects: [project.projectId] }, owner), { ok: true });
});
