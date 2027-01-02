import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { SQLiteAdapter } from "../../daemon/storage/sqlite-adapter.mjs";
import { Repository } from "../../daemon/storage/repository.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

const daemon = new URL("../../daemon/yotile-bot-daemon.mjs", import.meta.url).pathname;
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const directory = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-hub-test-"));
  const children = [];
  t.after(async () => {
    for (const child of children.reverse()) await child.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, children };
};

async function start(fixture, name, mode, extra = {}, { blocked = false } = {}) {
  const home = path.join(fixture.root, name);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = extra.YOTILE_BOTS_PORT ?? "0";
  const filename = path.join(home, "storage.db");
  const bots = path.join(home, "bots");
  const env = { HOME: home, PATH: process.env.PATH, YOTILE_BOTS_MODE: mode, YOTILE_BOTS_PORT: port,
    YOTILE_BOTS_DB_PATH: filename, YOTILE_BOTS_DIR: bots, YOTILE_BOTS_PROJECT_WRITES: "1", YOTILE_BOTS_DISABLE_SLEEP_TIMER: "1",
    YOTILE_ROUTINES_DISABLE_TIMER: "1", ...extra };
  const child = spawn(process.execPath, [daemon], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  const ended = once(child, "exit");
  child.stderr.on("data", (buf) => { err += buf.toString(); });
  child.stdout.on("data", (buf) => { out += buf.toString(); });
  const result = { filename, home, bots, child, async stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      try { await ended; } finally { clearTimeout(timeout); }
    }
  } };
  fixture.children.push(result);
  if (blocked) {
    const [code] = await ended;
    assert.equal(code, 1);
    assert.match(err, /REPLICA_SCHEDULES_BLOCKED/);
    assert.doesNotMatch(out, /Yotile Bots http:/);
    return result;
  }
  await until(() => out.includes("Yotile Bots http://127.0.0.1:"), () => err || out, 6000);
  result.url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)[0];
  return result;
}

async function until(check, context = () => "", timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < end);
  assert.fail("Condition timed out: " + context());
}

async function call(url, method, pathname, body, headers = {}) {
  const response = await fetch(url + pathname, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(7000) });
  const type = response.headers.get("content-type");
  const result = type?.startsWith("application/json") ? await response.json() : await response.text();
  return { status: response.status, headers: response.headers, body: result };
}
const success = (result, status = 200) => { assert.equal(result.status, status, result.body?.error); return result.body; };

async function pair(url, code, { headers = {}, challengeQuery = () => "" } = {}) {
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const { id } = success(await call(url, "POST", code ? "/bots/device/pair" : "/bots/device/auto-pair", { key, ...(code && { code }) }, headers), 201);
  return async (method, pathname, body, status = 200, endpoint = url) => {
    const challenge = await call(endpoint, "GET", "/bots/device/challenge" + challengeQuery(method, pathname), undefined, headers);
    const { nonce } = success(challenge);
    if (headers.Origin) assert.equal(challenge.headers.get("access-control-allow-origin"), headers.Origin);
    const raw = body === undefined ? "" : JSON.stringify(body);
    const bytes = Buffer.from(JSON.stringify(["yotile-device-v1", id, nonce, method, pathname, hash(raw)]));
    const signature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, bytes));
    const response = await call(endpoint, method, pathname, body, { ...headers, Authorization: "YotileDevice " + id + " " + nonce + " " + signature.toString("base64") });
    if (headers.Origin) assert.equal(response.headers.get("access-control-allow-origin"), headers.Origin);
    return success(response, status);
  };
}

function issue(filename, label, canWrite = true) {
  const token = randomBytes(32).toString("base64url");
  const repo = new Repository(new SQLiteAdapter(filename));
  const id = randomUUID();
  try { repo.issueDevice({ id, label, token, actor: "test:owner", canWrite }); }
  finally { repo.close(); }
  return { id, token, header: { Authorization: "Bearer " + token } };
}

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function nativeThreads(fixture, name, environmentId, threads) {
  const home = path.join(fixture.root, name);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const filename = path.join(home, "t3.sqlite");
  fs.writeFileSync(path.join(home, "environment-id"), environmentId);
  const db = new DatabaseSync(filename);
  try {
    db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, archived_at TEXT, deleted_at TEXT)");
    db.exec("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, archived_at TEXT, deleted_at TEXT)");
    const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)");
    for (const { threadId, projectId, archivedAt = null } of threads) insert.run(threadId, projectId, archivedAt);
  } finally { db.close(); }
  return { YOTILE_BOTS_T3_DB_PATH: filename };
}

function nativeWorkspace(host, projectId, botId, workspaceRoot = path.join(host.bots, botId)) {
  const db = new DatabaseSync(path.join(host.home, "t3.sqlite"));
  try { db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(projectId, workspaceRoot); }
  finally { db.close(); }
}

export { directory, start, until, call, success, pair, issue, git, nativeThreads, nativeWorkspace };
