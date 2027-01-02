import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { checkRepository } from "./repository-guards.mjs";
import { assertBaseline, base, git as upstreamGit, overlayPath, overlayRoutes, patchPath, sameTree, upstream } from "./workspace.mjs";
import { call, directory, nativeThreads, nativeWorkspace, pair, start, until } from "./fixtures/hub-v2.mjs";

const started = performance.now();
const loopbackLimit = 1000;
const Origin = "t3code://app";

function verifyWeb(t) {
  if (!fs.existsSync(path.join(upstream, ".git"))) {
    t.diagnostic("Frontend not exercised: no prepared T3 checkout");
    return;
  }
  assertBaseline();
  assert.ok(sameTree(path.join(base, "overlay", overlayPath), path.join(upstream, overlayPath)), "Overlay differs from T3 source; run setup.mjs");
  const changed = execFileSync("git", ["apply", "--numstat", patchPath], { cwd: base, encoding: "utf8" }).trim().split("\n")
    .map(line => line.split("\t")[2]).filter(file => file?.startsWith("apps/web/src/") && !/\.(?:test|spec)\.[jt]sx?$/.test(file));
  const web = path.join(upstream, "apps/web"), dist = path.join(web, "dist");
  const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
  for (const route of overlayRoutes) assert.ok(fs.readFileSync(path.join(base, "overlay", route)).equals(fs.readFileSync(path.join(upstream, route))), route);
  const targets = new Map([...changed, ...overlayRoutes, overlayPath + "/deviceIdentity.ts"].map(file => [path.join(upstream, file), fs.readFileSync(path.join(upstream, file), "utf8")]));
  const assets = path.join(dist, "assets");
  const maps = fs.readdirSync(assets).filter(file => file.endsWith(".js.map"));
  assert.ok(maps.length, "Missing production source maps; build with node setup.mjs");
  const entry = /<script\b[^>]*type="module"[^>]*src="(?:\/|\.\/)?assets\/([^"\/]+\.js)"/.exec(html)?.[1];
  assert.ok(entry && maps.includes(entry + ".map"), "Missing mapped JavaScript entry in dist/index.html");
  const total = targets.size;
  for (const file of maps) {
    if (!fs.existsSync(path.join(assets, file.slice(0, -4)))) continue;
    const map = JSON.parse(fs.readFileSync(path.join(assets, file), "utf8"));
    for (const [i, source] of map.sources.entries()) {
      if (!source) continue;
      const resolved = path.resolve(assets, map.sourceRoot ?? "", source);
      if (targets.has(resolved) && targets.get(resolved) === map.sourcesContent?.[i]) targets.delete(resolved);
    }
  }
  assert.equal(targets.size, 0, "Build map missing or stale for: " + [...targets.keys()].map(file => path.relative(web, file)).join(", ") + "; run setup.mjs");
  t.diagnostic("Frontend: pinned " + upstreamGit("rev-parse", "--short", "HEAD") + ", applied patch and " + total + " compiled sources matched");
}

test("Fast: repository guards and local frontend build", (t) => {
  const { errors, notes } = checkRepository(base);
  assert.deepEqual(errors, [], errors.join("\n"));
  notes.forEach(note => t.diagnostic(note));
  verifyWeb(t);
});

test("Fast: signed desktop traffic stays responsive during a real snapshot", { timeout: 45_000 }, async (t) => {
  const fixture = directory(t);
  const environmentId = randomUUID(), projectId = randomUUID(), threadId = randomUUID();
  const native = nativeThreads(fixture, "hub", environmentId, [{ projectId, threadId }]);
  const snapshot = path.join(fixture.root, "snapshot"), backups = path.join(fixture.root, "backups");
  const preload = path.join(fixture.root, "pause-snapshot.mjs");
  const gate = path.join(fixture.root, "resume");
  // Hold the backup subprocess request open so the read probes overlap it deterministically.
  fs.writeFileSync(preload, [
    'import fs from "node:fs";',
    'import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { setTimeout as delay } from "node:timers/promises";',
    'const original = cp.execFile, custom = Symbol.for("nodejs.util.promisify.custom");',
    'cp.execFile = (...args) => original(...args);',
    'cp.execFile[custom] = async (program, args, options) => {',
    '  if (args[0]?.endsWith("/snapshot-task.mjs") && args[1] === "vacuum") {',
    '    await fs.promises.writeFile(new URL("./started", import.meta.url), "");',
    '    while (!fs.existsSync(new URL("./resume", import.meta.url))) await delay(10, undefined, { signal: options.signal });',
    '  }',
    '  return original[custom](program, args, options);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const hub = await start(fixture, "hub", "hub", { ...native, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
    YOTILE_BOTS_SNAPSHOT_DIR: snapshot, YOTILE_BOTS_BACKUP_DIR: backups });
  const read = await pair(hub.url, undefined, { headers: { Origin }, challengeQuery: (method, route) =>
    method === "GET" ? "?local=1" : route.endsWith("/turn") ? "?preferLocal=1" : "" });
  try {
    const preflight = await call(hub.url, "OPTIONS", "/bots/device/challenge?local=1", undefined, { Origin, "Access-Control-Request-Method": "GET" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), Origin);
    const result = await call(hub.url, "GET", "/bots/device/challenge?local=1", undefined, { Origin: "https://example.invalid" });
    assert.equal(result.status, 403);
    t.diagnostic("Negative control: non-desktop Origin rejected with 403");
    const { id } = await read("POST", "/bots", { name: "Fast fixture", environmentId }, 201);
    nativeWorkspace(hub, projectId, id);
    const bot = "/bots/" + id;
    await read("PATCH", bot, { environmentId, projectId, threadId, revision: (await read("GET", bot)).revision });
    assert.ok((await read("GET", "/bots")).bots.some(b => b.id === id));
    await read("GET", "/bots/device/session");
    const turn = await read("POST", bot + "/turn", { projectId, threadId, environmentId, contextVersion: 1, contextEpoch: randomUUID(), query: "Continue" });
    assert.ok(turn.context.deliveryId);
    assert.equal((await read("POST", "/bots/context/ack", { botId: id, deliveryId: turn.context.deliveryId })).acknowledged, true);
    const publish = read("POST", "/bots/storage/snapshot", { confirmed: true });
    publish.catch(() => {});
    let samples;
    try {
      await until(() => fs.existsSync(path.join(fixture.root, "started")), () => "backup subprocess did not start");
      const batch = ["/bots", "/bots/storage/status", "/bots/device/session"];
      samples = await Promise.all([...batch, ...batch, ...batch].map(async route => {
        const at = performance.now();
        await read("GET", route);
        return [route, Math.ceil(performance.now() - at)];
      }));
      assert.equal(fs.existsSync(path.join(snapshot, ".yotile-snapshot.json")), false, "read probes must finish before snapshot completes");
    } finally {
      fs.writeFileSync(gate, "");
      await publish;
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(snapshot, ".yotile-snapshot.json"), "utf8")).format, 1);
    const max = Math.max(...samples.map(([, ms]) => ms));
    t.diagnostic("Concurrent signed reads including challenge and signing: " + JSON.stringify(samples) + " ms; max " + max + " ms");
    assert.ok(max <= loopbackLimit, "Concurrent signed read exceeded " + loopbackLimit + " ms");
  } finally {
    assert.equal((await read("DELETE", "/bots/device/session")).revoked, true);
    await read("GET", "/bots/device/session", undefined, 401);
  }
  t.diagnostic("Fast checks elapsed " + Math.ceil(performance.now() - started) + " ms (before fixture teardown)");
  assert.ok(performance.now() - started < 60_000, "Fast checks exceeded 60 s");
});
