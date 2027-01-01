import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import {
  consolidateBotMemory,
  collectAuthorityContext,
  createMemorySleepScheduler,
  DEFAULT_SLEEP_CONFIG,
} from "../daemon/memory-sleep.mjs";
import { ARCHIVE_REL_PATH, readArchive, restoreArchiveEntry, sha256 } from "../daemon/memory-store.mjs";

const NOW = new Date(2026, 11, 27, 12);
const PINNED = "# Memory\r\n\r\n## Pinned\n- 永久遵守的约定  \r\n\r\n";
const OLD_DUP = "[2026-12-20] 每周五备份工作文件";
const NEW_DUP = "[2026-12-22] 工作文件应在周五备份 [source:运维手册]";
const OLD_POLICY = "[2026-12-21] 审批限额为 100 元";
const NEW_POLICY = "[2026-12-25] 审批限额调整为 200 元";
const EXPIRED = "已经结束的临时安排 [expires:2026-12-26]";
const MERGED = "每周五备份所有工作文件";
const MODEL = "mock-tool-model";
const TEST_API_KEY = randomUUID();
const VALID_PLAN = {
  merge: [{ indices: [1, 2, 1], mergedText: MERGED }],
  supersede: [{ removeIndex: 3, supersededByIndex: 4, reason: "新限额已生效" }],
};

function makeMemory(t, entries = [OLD_DUP, NEW_DUP, OLD_POLICY, NEW_POLICY]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-semantic-"));
  t?.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "MEMORY.md");
  const before = PINNED + "## Learned\n" + entries.map((text) => "- " + text + "\n").join("");
  fs.writeFileSync(file, before);
  return { dir, file, before };
}

async function modelServer(t, reply) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url,
      method: req.method,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks)),
    });
    const output = typeof reply === "function" ? reply(res) : reply;
    if (output === undefined) return;
    const content = typeof output === "string" ? output : JSON.stringify(output);
    if (req.url === "/api/chat") {
      res.end(JSON.stringify({ message: { content } }));
    } else if (req.url === "/chat/completions" || req.url === "/v1/chat/completions") {
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  return { requests, baseUrl: "http://127.0.0.1:" + server.address().port };
}

function semanticConfig(baseUrl, provider = "openai-compatible") {
  return { semantic: { enabled: true, baseUrl, provider, toolModel: MODEL } };
}

test("OpenAI-compatible preview only sends Layer 1A survivors and leaves files untouched", async (t) => {
  const { dir, file, before } = makeMemory(t, [OLD_DUP, NEW_DUP, OLD_POLICY, NEW_POLICY, EXPIRED]);
  const mock = await modelServer(t, VALID_PLAN);
  const config = semanticConfig(mock.baseUrl + "/v1/");
  config.semantic.apiKey = TEST_API_KEY;
  const preview = await consolidateBotMemory(dir, { config, dryRun: true, now: NOW });

  assert.equal(preview.semanticStatus, "ok");
  assert.equal(preview.semanticError, null);
  assert.equal(preview.archivedSemantic, 3);
  assert.equal(preview.archivedExpired, 1);
  assert.equal(preview.pinnedProtected, 1);
  assert.deepEqual(
    preview.archiveProposed.map(({ reason, content, mergedInto }) => [reason, content, mergedInto]),
    [
      ["expired", EXPIRED, null],
      ["semantic_merged", OLD_DUP, MERGED],
      ["semantic_merged", NEW_DUP, MERGED],
      ["semantic_superseded", OLD_POLICY, NEW_POLICY],
    ],
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(fs.readdirSync(dir), ["MEMORY.md"]);
  assert.equal(mock.requests.length, 1);
  const request = mock.requests[0];
  assert.deepEqual(JSON.parse(request.body.messages[1].content).authority, { instructions: "", pinned: ["永久遵守的约定"], skills: [] });
  assert.equal(request.path, "/v1/chat/completions");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.authorization, "Bearer " + TEST_API_KEY);
  assert.equal(request.body.model, MODEL);
  assert.deepEqual(request.body.response_format, { type: "json_object" });
  assert.deepEqual(JSON.parse(request.body.messages[1].content).entries, [
    { index: 1, date: "2026-12-20", text: "每周五备份工作文件" },
    { index: 2, date: "2026-12-22", text: "工作文件应在周五备份" },
    { index: 3, date: "2026-12-21", text: "审批限额为 100 元" },
    { index: 4, date: "2026-12-25", text: "审批限额调整为 200 元" },
  ]);
});

test("Ollama run archives every original before replacing MEMORY.md and supports restore", async (t) => {
  const { dir, file, before } = makeMemory(t);
  const mock = await modelServer(t, VALID_PLAN);
  const renameSync = fs.renameSync;
  const writeOrder = [];
  const atomicRenames = t.mock.method(fs, "renameSync", (source, target) => {
    writeOrder.push(path.relative(dir, target));
    if (target === file) {
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.deepEqual(
        readArchive(dir).map((entry) => entry.rawLine),
        [OLD_DUP, NEW_DUP, OLD_POLICY].map((text) => "- " + text),
      );
    }
    return renameSync(source, target);
  });
  const run = await consolidateBotMemory(dir, {
    config: semanticConfig(mock.baseUrl, "ollama"),
    now: NOW,
  });
  atomicRenames.mock.restore();

  assert.deepEqual(writeOrder, [ARCHIVE_REL_PATH, "MEMORY.md"]);
  assert.equal(run.status, "succeeded");
  assert.equal(run.semanticStatus, "ok");
  assert.equal(run.archivedSemantic, 3);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    PINNED + "## Learned\n- " + MERGED + " [2026-12-22] [source:运维手册]\n- " + NEW_POLICY + "\n",
  );
  const item = readArchive(dir).find((entry) => entry.content === OLD_POLICY);
  assert.equal(item.reason, "semantic_superseded");
  assert.equal(item.mergedInto, NEW_POLICY);
  assert.equal(item.sourceDate, "2026-12-21");
  const restored = restoreArchiveEntry(dir, item.id);
  assert.equal(restored.inserted, true);
  assert.ok(restored.memory.includes("- " + OLD_POLICY));
  assert.ok(fs.readFileSync(file, "utf8").includes("- " + OLD_POLICY));
  assert.equal(
    readArchive(dir).some((entry) => entry.id === item.id),
    false,
  );
  assert.equal(mock.requests[0].path, "/api/chat");
  assert.equal(mock.requests[0].body.stream, false);
  assert.equal(mock.requests[0].body.format, "json");
});

test("authority context is bounded, sorted and excludes bundled tools and symlinks", (t) => {
  const { dir } = makeMemory(t);
  fs.writeFileSync(path.join(dir, "INSTRUCTIONS.md"), "  " + "规".repeat(5000));
  const skills = path.join(dir, ".agents", "skills");
  for (const name of ["z", "a", "memory-search", "memory-audit"]) {
    fs.mkdirSync(path.join(skills, name), { recursive: true });
    fs.writeFileSync(path.join(skills, name, "SKILL.md"), name.repeat(3000));
  }
  fs.symlinkSync(path.join(skills, "a"), path.join(skills, "linked"));
  fs.mkdirSync(path.join(skills, "file-link"));
  fs.symlinkSync(path.join(dir, "INSTRUCTIONS.md"), path.join(skills, "file-link", "SKILL.md"));
  const authority = collectAuthorityContext(dir, [{ text: "固定规则" }]);
  assert.equal(authority.instructions.length, 4000);
  assert.deepEqual(authority.pinned, ["固定规则"]);
  assert.deepEqual(authority.skills.map(({ name }) => name), ["a", "z"]);
  assert.ok(authority.skills.every(({ content }) => content.length === 2000));
  for (const name of ["b", "c", "d", "e"]) {
    fs.mkdirSync(path.join(skills, name));
    fs.writeFileSync(path.join(skills, name, "SKILL.md"), "规".repeat(2500));
  }
  assert.equal(collectAuthorityContext(dir, []).skills.reduce((sum, skill) => sum + skill.content.length, 0), 8000);

  fs.unlinkSync(path.join(dir, "INSTRUCTIONS.md"));
  fs.symlinkSync(path.join(skills, "a", "SKILL.md"), path.join(dir, "INSTRUCTIONS.md"));
  assert.equal(collectAuthorityContext(dir, []).instructions, "");
  fs.renameSync(path.join(dir, ".agents"), path.join(dir, "saved-agents"));
  fs.symlinkSync(path.join(dir, "saved-agents"), path.join(dir, ".agents"));
  assert.deepEqual(collectAuthorityContext(dir, []).skills, []);
});

for (const source of ["INSTRUCTIONS.md", "Pinned", "skill:workflow"]) {
  test(source + " conflicts preview, archive before memory and restore", async (t) => {
    const { dir, file, before } = makeMemory(t);
    fs.writeFileSync(path.join(dir, "INSTRUCTIONS.md"), "审批限额为 200 元");
    const skills = path.join(dir, ".agents", "skills", "workflow");
    fs.mkdirSync(skills, { recursive: true });
    fs.writeFileSync(path.join(skills, "SKILL.md"), "审批限额为 200 元");
    const mock = await modelServer(t, { merge: [], supersede: [], conflict: [{ removeIndex: 3, source, reason: "规则已替代旧限额" }] });
    const config = semanticConfig(mock.baseUrl);
    config.semantic.apiKey = TEST_API_KEY;
    const preview = await consolidateBotMemory(dir, { config, dryRun: true, now: NOW });
    assert.equal(preview.semanticStatus, "ok");
    assert.equal(preview.archiveProposed[0].reason, "rule_conflict");
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(readArchive(dir), []);
    const authority = JSON.parse(mock.requests[0].body.messages[1].content).authority;
    assert.equal(authority.instructions, "审批限额为 200 元");
    assert.equal(authority.pinned.length, 1);
    assert.deepEqual(authority.skills, [{ name: "workflow", content: "审批限额为 200 元" }]);
    const rename = fs.renameSync;
    const order = [];
    const spy = t.mock.method(fs, "renameSync", (from, to) => {
      order.push(path.relative(dir, to));
      if (to === file) {
        assert.equal(fs.readFileSync(file, "utf8"), before);
        assert.equal(readArchive(dir)[0].reason, "rule_conflict");
      }
      return rename(from, to);
    });
    await consolidateBotMemory(dir, { config, now: NOW });
    spy.mock.restore();
    assert.deepEqual(order, [ARCHIVE_REL_PATH, "MEMORY.md"]);
    assert.equal(fs.readFileSync(file, "utf8"), before.replace("- " + OLD_POLICY + "\n", ""));
    const entry = readArchive(dir)[0];
    assert.equal(entry.mergedInto, source + ": 规则已替代旧限额");
    assert.equal(entry.rawLine, "- " + OLD_POLICY);
    assert.equal(entry.sourceDate, "2026-12-21");
    assert.equal(restoreArchiveEntry(dir, entry.id).inserted, true);
    assert.ok(fs.readFileSync(file, "utf8").includes(OLD_POLICY));
    assert.deepEqual(readArchive(dir), []);
  });
}

const invalidPlans = [
  ["invented skill source", { merge: [], supersede: [], conflict: [{ removeIndex: 1, source: "skill:imaginary", reason: "冲突" }] }, /不存在的权威来源/],
  ["missing instructions source", { merge: [], supersede: [], conflict: [{ removeIndex: 1, source: "INSTRUCTIONS.md", reason: "冲突" }] }, /不存在的权威来源/],
  ["conflict merge overlap", { ...VALID_PLAN, conflict: [{ removeIndex: 2, source: "Pinned", reason: "冲突" }] }, /重叠/],
  ["conflict supersede overlap", { ...VALID_PLAN, conflict: [{ removeIndex: 3, source: "Pinned", reason: "冲突" }] }, /重叠/],
  ["conflict supersede survivor overlap", { ...VALID_PLAN, conflict: [{ removeIndex: 4, source: "Pinned", reason: "冲突" }] }, /重叠/],
  ["conflict duplicate", { merge: [], supersede: [], conflict: [1, 1].map(removeIndex => ({ removeIndex, source: "Pinned", reason: "冲突" })) }, /重叠/],
  ["conflict deleting over half", { merge: [], supersede: [], conflict: [1, 2, 3].map(removeIndex => ({ removeIndex, source: "Pinned", reason: "冲突" })) }, /超过一半/],
  ["conflict leaks key", { merge: [], supersede: [], conflict: [{ removeIndex: 1, source: "Pinned", reason: TEST_API_KEY }] }, /一行有效文本/],
  ["conflict invalid array", { merge: [], supersede: [], conflict: {} }, /格式无效/],
  ["conflict extra fields", { merge: [], supersede: [], conflict: [{ removeIndex: 1, source: "Pinned", reason: "冲突", extra: true }] }, /一行有效文本/],

  ["malformed JSON", '{"merge": "invalid JSON', /无效 JSON/],
  [
    "deleting over half",
    { merge: [{ indices: [1, 2, 3, 4], mergedText: MERGED }], supersede: [] },
    /超过一半/,
  ],
  [
    "out-of-range index",
    { merge: [{ indices: [1, 5], mergedText: MERGED }], supersede: [] },
    /无效条目编号/,
  ],
  [
    "empty merge text",
    { merge: [{ indices: [1, 2], mergedText: " " }], supersede: [] },
    /一行有效文本/,
  ],
  [
    "reversed dates",
    { merge: [], supersede: [{ removeIndex: 4, supersededByIndex: 3, reason: "过时" }] },
    /先后日期/,
  ],
  [
    "reusing archived wording",
    { merge: [{ indices: [1, 2], mergedText: "每周五备份工作文件" }], supersede: [] },
    /归档冲突/,
  ],
];

for (const [name, plan, message] of invalidPlans) {
  test(name + " falls back to Layer 1A", async (t) => {
    const { dir, file, before } = makeMemory(t, [
      OLD_DUP,
      NEW_DUP,
      OLD_POLICY,
      NEW_POLICY,
      EXPIRED,
    ]);
    const mock = await modelServer(t, plan);
    const config = semanticConfig(mock.baseUrl);
    config.semantic.apiKey = TEST_API_KEY;
    const preview = await consolidateBotMemory(dir, { config, dryRun: true, now: NOW });
    assert.equal(preview.semanticStatus, "error");
    assert.match(preview.semanticError, message);
    assert.equal(preview.archivedSemantic, 0);
    assert.deepEqual(
      preview.archiveProposed.map((entry) => entry.reason),
      ["expired"],
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);

    const run = await consolidateBotMemory(dir, { config, now: NOW });
    assert.equal(run.status, "succeeded");
    assert.equal(run.semanticStatus, "error");
    assert.match(run.semanticError, message);
    assert.equal(run.archivedSemantic, 0);
    assert.equal(mock.requests[0].path, "/chat/completions");
    assert.deepEqual(
      readArchive(dir).map((entry) => entry.reason),
      ["expired"],
    );
    assert.equal(fs.readFileSync(file, "utf8"), before.replace("- " + EXPIRED + "\n", ""));
  });
}

test("scheduled runs await the provider and status omits API credentials and provider error details", async (t) => {
  const { dir } = makeMemory(t, [OLD_DUP, NEW_DUP, EXPIRED]);
  const mock = await modelServer(t, (res) => {
    res.writeHead(401).end(TEST_API_KEY);
  });
  let config = DEFAULT_SLEEP_CONFIG;
  let runs = [];
  const scheduler = createMemorySleepScheduler({
    listBots: () => [{ id: "bot", dir }],
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    getRuns: () => runs,
    setRuns: (next) => {
      runs = next;
    },
    disableTimers: true,
  });
  const before = await scheduler.previewForBot("bot", dir, NOW);
  assert.equal(before.semanticStatus, "skipped");
  assert.equal(mock.requests.length, 0);
  const patch = semanticConfig(mock.baseUrl);
  patch.semantic.apiKey = TEST_API_KEY;
  scheduler.configure(patch);

  const pending = scheduler.tick(NOW);
  assert.equal(scheduler.status("bot").sleeping, true);
  await pending;
  const status = scheduler.status("bot");
  assert.equal(status.sleeping, false);
  assert.equal(status.config.semantic.hasApiKey, true);
  assert.equal(Object.hasOwn(status.config.semantic, "apiKey"), false);
  assert.equal(status.lastRun.status, "succeeded");
  assert.equal(status.lastRun.semanticStatus, "error");
  assert.match(status.lastRun.semanticError, /HTTP 401/);
  assert.equal(status.lastRun.archivedExpired, 1);
  assert.equal(JSON.stringify(status).includes(TEST_API_KEY), false);
});

test("a provider timeout preserves Layer 1A output", async (t) => {
  const { dir } = makeMemory(t, [OLD_DUP, NEW_DUP, EXPIRED]);
  const mock = await modelServer(t, () => undefined);
  const timeout = AbortSignal.timeout;
  const timeoutMock = t.mock.method(AbortSignal, "timeout", (ms) =>
    timeout(ms === 25_000 ? 30 : ms),
  );
  const run = await consolidateBotMemory(dir, { config: semanticConfig(mock.baseUrl), now: NOW });
  assert.ok(timeoutMock.mock.calls.some(({ arguments: args }) => args[0] === 25_000));
  assert.equal(run.status, "succeeded");
  assert.equal(run.semanticStatus, "error");
  assert.match(run.semanticError, /超时/);
  assert.equal(run.archivedExpired, 1);
});

test("a concurrent edit is preserved while the model request is pending", async (t) => {
  const { dir, file, before } = makeMemory(t);
  const edited = before + "- 用户刚刚补充的新条目\n";
  const mock = await modelServer(t, () => {
    fs.writeFileSync(file, edited);
    return VALID_PLAN;
  });
  await assert.rejects(
    consolidateBotMemory(dir, { config: semanticConfig(mock.baseUrl), now: NOW }),
    { status: 409 },
  );
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  assert.deepEqual(readArchive(dir), []);
});

test("daemon awaits semantic preview and run over HTTP", { timeout: 5_000 }, async (t) => {
  const { dir, before } = makeMemory();
  let stopDaemon;
  t.after(async () => {
    await stopDaemon?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const mock = await modelServer(t, VALID_PLAN);
  const config = semanticConfig(mock.baseUrl);
  config.semantic.apiKey = TEST_API_KEY;
  fs.writeFileSync(path.join(dir, "local.json"), JSON.stringify({ bots: {}, projectPaths: {}, memorySleep: config }), { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [path.resolve(import.meta.dirname, "../daemon/yotile-bot-daemon.mjs")],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        YOTILE_BOTS_DIR: path.join(dir, "bots"),
        YOTILE_BOTS_LOCAL_STATE: path.join(dir, "local.json"),
        YOTILE_BOTS_MAINTENANCE_CONFIG: path.join(dir, "maintenance.json"),
        YOTILE_BOTS_PIPELINES_CONFIG: path.join(dir, "pipelines.json"),
        YOTILE_BOTS_REQUIRE_PAIRING_CODE: "0",
        YOTILE_BOTS_PROJECT_WRITES: "1",
        YOTILE_BOTS_PORT: "0",
        YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1",
        YOTILE_BOTS_LEGACY_PRIVATE_API: "1",
        YOTILE_ROUTINES_DISABLE_TIMER: "1",
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exit = once(child, "exit");
  stopDaemon = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exit;
  };
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    exit.then(() => {
      throw new Error("daemon exited before readiness");
    }),
  ]);
  lines.close();
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(line)[0] + "/bots";
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let deviceId;
  const request = async (suffix, method = "GET", body) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const headers = { "Content-Type": "application/json" };
    if (deviceId) {
      const { nonce } = await (await fetch(url + "/device/challenge")).json();
      const proof = JSON.stringify(["yotile-device-v1", deviceId, nonce, method, "/bots" + suffix, sha256(raw ?? "")]);
      const signature = sign("sha256", Buffer.from(proof), { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
      headers.Authorization = "YotileDevice " + deviceId + " " + nonce + " " + signature;
    }
    const response = await fetch(url + suffix, {
      method,
      headers,
      body: raw,
    });
    const result = await response.json();
    assert.ok(response.ok, result.error);
    return result;
  };

  const bot = await request("", "POST", {
    environmentId: "local",
    name: "Semantic Sleep",
    memory: before,
  });
  ({ id: deviceId } = await request("/device/auto-pair", "POST", {
    key: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  }));
  const route = "/" + bot.id;
  const status = await request(route + "/memory/sleep/status");
  assert.equal(status.config.semantic.hasApiKey, true);
  assert.equal(Object.hasOwn(status.config.semantic, "apiKey"), false);
  const overview = await request(route + "/memory/overview");
  assert.equal(Object.hasOwn(overview.sleep.config.semantic, "apiKey"), false);

  const preview = await request(route + "/memory/sleep/preview", "POST");
  assert.equal(preview.semanticStatus, "ok");
  assert.equal(preview.archivedSemantic, 3);
  assert.equal((await request(route)).memory, before);
  const result = await request(route + "/memory/sleep/run", "POST");
  assert.equal(result.run.semanticStatus, "ok");
  assert.equal(result.status.lastRun.archivedSemantic, 3);
  assert.equal(result.archiveCount, 3);
  const { memorySleep } = await request("/engines/status");
  assert.equal(memorySleep.recentRuns[0].archivedCount, 3);
  const [batch] = memorySleep.batches;
  assert.equal(batch.archivedTotal, 3);
  assert.equal(batch.finishedAt, result.run.endedAt);
  assert.deepEqual(batch.items.map(({ botName, archivedCount }) => [botName, archivedCount]), [["Semantic Sleep", 3]]);
  const archive = await request(route + "/memory/archive");
  const archived = archive.entries.find((entry) => entry.content === NEW_DUP);
  const restored = await request(route + "/memory/archive/" + archived.id + "/restore", "POST");
  assert.equal(restored.inserted, true);
  assert.ok(restored.bot.memory.includes("- " + NEW_DUP));
});
