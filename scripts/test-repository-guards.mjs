import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { checkRepository, ioFingerprint } from "./repository-guards.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
test("repository guards check the current checkout", (t) => {
  const start = performance.now();
  const { errors, notes } = checkRepository(path.resolve(import.meta.dirname, ".."));
  for (const note of notes) t.diagnostic(note);
  t.diagnostic("Repository guard scan: " + Math.round(performance.now() - start) + " ms");
  assert.deepEqual(errors, [], errors.join("\n"));
});
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-guard-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  };
  git(root, "init", "-q");
  write(".gitignore", "/t3code/\n");
  write("scripts/sync-io-baseline.json", "{}");
  const upstream = path.join(root, "t3code");
  write("t3code/web.ts", "export const label = 'old';\n");
  git(upstream, "init", "-q");
  git(upstream, "add", "web.ts");
  write("t3code/web.ts", "export const label = 'new';\n");
  write("t3code.patch", git(upstream, "diff", "--binary"));
  return { write, upstream, check: () => checkRepository(root) };
}

test("repository guard rejects inline sync IO waivers and accepts legacy calls and isolated workers", (t) => {
  const { write, check } = fixture(t);
  const legacy = 'fs.statSync("existing");';
  const file = "daemon/server.mjs";
  write("scripts/sync-io-baseline.json", JSON.stringify({ [file]: [ioFingerprint(legacy)] }));
  write(file, [legacy, legacy, 'db.prepare("VACUUM INTO ?").run(target);'].join("\n"));
  assert.deepEqual(check().errors.map(e => e.split(": new synchronous")[0]), [file + ":2", file + ":3"]);
  const call = 'fs.readdirSync(folder); // yotile-allow-sync-io: dedicated worker\n';
  write(file, legacy + '\n' + call);
  write("daemon/report-worker.mjs", call);
  write("daemon/storage/snapshot-task.mjs", 'db.prepare("VACUUM INTO ?").run(target);\n');
  assert.deepEqual(check().errors.map(e => e.split(": new synchronous")[0]), [file + ":2"]);
  write(file, legacy + '\nawait fs.promises.stat(target);\n');
  assert.deepEqual(check().errors, []);
});

test("repository guard rejects private paths and fixed IDs in production but permits fixtures", (t) => {
  const { write, check } = fixture(t);
  const literal = 'const location = "/' + 'Users' + '/dev/private";\nconst bot = "12345678-1234-4234-8234-123456789abc";\n';
  write("daemon/server.mjs", literal);
  assert.match(check().errors.join("\n"), /personal home path[\s\S]*fixed UUID/);
  write("daemon/server.mjs", 'const location = os.homedir();\nconst bot = settings.botId;\n');
  write("scripts/fixtures/example.mjs", literal);
  assert.deepEqual(check().errors, []);
});

test("repository guard rejects a patch-only change when source is present", (t) => {
  const { write, upstream, check } = fixture(t);
  assert.deepEqual(check().errors, []);
  write("t3code/web.ts", "export const label = 'old';\n");
  assert.match(check().errors.join("\n"), /t3code.patch: expected changes missing/);
  git(upstream, "apply", "../t3code.patch");
  assert.deepEqual(check().errors, []);
  fs.rmSync(upstream, { recursive: true });
  const result = check();
  assert.deepEqual(result.errors, []);
  assert.match(result.notes.join("\n"), /syntax verified; upstream source check requires/);
});
