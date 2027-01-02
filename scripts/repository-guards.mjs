import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const source = /\.(?:[cm]?[jt]sx?|py|sh|rs)$/;
const testSource = /(?:^|\/)(?:fixtures?|__tests__|test|tests)\/|(?:^|\/)(?:smoke-|test-)|\.(?:spec|test)\./;
const blocking = /\b(?:readdirSync|[lf]?statSync|readFileSync|writeFileSync|copyFileSync|cpSync|rmSync|globSync|f?datasyncSync|fsyncSync|spawnSync|execFileSync|execSync|VACUUM)\b/i;
const isolatedEntry = /-(?:worker|task)\.mjs$/;
const privatePath = /\/(?:Users|home)\/[\w.-]+|\b[A-Z]:[\\/]Users[\\/][\w.-]+/i;
const uuid = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;
const sentinel = /^(?:0{8}(?:-0{4}){3}-0{12}|f{8}(?:-f{4}){3}-f{12})$/i;
const literalIdWaiver = /\/\/ yotile-allow-literal-id: \S/;
const production = (file) => source.test(file) && !testSource.test(file);
export const ioFingerprint = (line) => createHash("sha256").update(line.trim()).digest("hex").slice(0, 16);
export const isBlockingLine = (line) => blocking.test(line) && !/^\s*(?:\/\/|\/\*|\*)/.test(line);

export function checkRepository(root) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  const baseline = JSON.parse(readFileSync(path.join(root, "scripts/sync-io-baseline.json"), "utf8"));
  const errors = [], notes = [];
  function checkLiteral(file, line, number) {
    if (privatePath.test(line)) errors.push(file + ":" + number + ": personal home path; resolve it from the host at runtime");
    if ([...line.matchAll(uuid)].some(([id]) => !sentinel.test(id)) && !literalIdWaiver.test(line))
      errors.push(file + ":" + number + ": fixed UUID; use configuration or move synthetic data to a fixture");
  }
  for (const file of new Set(files.split("\0"))) {
    if (!production(file) || !existsSync(path.join(root, file))) continue;
    const checkSyncIO = file.startsWith("daemon/") && !isolatedEntry.test(file);
    const existing = [...(baseline[file] ?? [])];
    for (const [index, line] of readFileSync(path.join(root, file), "utf8").split("\n").entries()) {
      checkLiteral(file, line, index + 1);
      if (!checkSyncIO || !isBlockingLine(line)) continue;
      const match = existing.indexOf(ioFingerprint(line));
      if (match < 0) errors.push(file + ":" + (index + 1) + ": new synchronous IO; use async IO or move the work to an independent worker or child process");
      else existing.splice(match, 1);
    }
  }
  const patch = path.join(root, "t3code.patch"), checkout = path.join(root, "t3code");
  if (!existsSync(patch)) throw new Error("Missing t3code.patch");
  let target, number;
  for (const line of readFileSync(patch, "utf8").split("\n")) {
    if (line.startsWith("+++ b/")) target = line.slice(6);
    else if (line.startsWith("diff --git ")) target = undefined;
    else if (line.startsWith("@@ ")) number = Number(/\+(\d+)/.exec(line)?.[1]);
    else if (target && line.startsWith("+")) { if (production(target)) checkLiteral("t3code.patch → " + target, line.slice(1), number); number++; }
    else if (line.startsWith(" ")) number++;
  }
  try {
    const options = { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
    if (!execFileSync("git", ["apply", "--numstat", patch], options).trim()) throw new Error("empty patch");
    if (existsSync(path.join(checkout, ".git"))) {
      execFileSync("git", ["apply", "--reverse", "--check", patch], { ...options, cwd: checkout });
      notes.push("t3code.patch: verified against checked-out source");
    } else if (existsSync(path.join(checkout, "apps"))) {
      throw new Error("t3code sources exist without a Git checkout");
    } else notes.push("t3code.patch: syntax verified; upstream source check requires a prepared t3code checkout");
  } catch (error) {
    errors.push("t3code.patch: expected changes missing from the checkout or invalid patch. Apply/build with node setup.mjs.\n" +
      (error.stderr?.trim() || error.message));
  }
  return { errors, notes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const start = performance.now();
  const { errors, notes } = checkRepository(path.resolve(import.meta.dirname, ".."));
  for (const note of notes) console.log(note);
  for (const error of errors) console.error(error);
  console.log("Repository guards: %s (%d ms)", errors.length ? "failed" : "passed", Math.round(performance.now() - start));
  if (errors.length) process.exitCode = 1;
}
