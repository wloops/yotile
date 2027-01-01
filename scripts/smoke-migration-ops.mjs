import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runMigration } from "../daemon/migration-ops.mjs";

const bot = "11111111-1111-4111-8111-111111111111";
const date = "2026-01-01";
const ref = { botId: bot, bindingKey: "example.com/ops/pilot" };
const source = bot + "/memory/" + date + ".md";
const avatar = bot + "/avatar.png";
const avatarBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
const original = "# 2026-01-01\n\n- Pilot explicit record\n- unrelated retained record\n";
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {
  stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
});
const read = (file) => JSON.parse(fs.readFileSync(file));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data) + "\n", { mode: 0o600 });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "yotile-ops-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const primary = { root: path.join(dir, "primary"), state: path.join(dir, "primary.json") };
  const peer = { root: path.join(dir, "different paths", "repo"), state: path.join(dir, "different paths", "state.json") };
  fs.mkdirSync(path.dirname(peer.root));
  const origin = path.join(dir, "origin.git");
  const journal = path.join(dir, "journal");
  const peerJournal = path.join(dir, "peer-journal");
  const mapping = path.join(dir, "mapping.json");
  fs.mkdirSync(primary.root);
  fs.mkdirSync(journal, { mode: 0o700 });
  fs.mkdirSync(peerJournal, { mode: 0o700 });
  git(dir, "init", "--bare", "--initial-branch=main", origin);
  git(primary.root, "init", "--initial-branch=main");
  fs.mkdirSync(path.join(primary.root, bot, "memory"), { recursive: true });
  const refs = [ref, ...Array.from({ length: 15 }, (_, index) => ({ botId: bot, bindingKey: "example.com/team/repo-" + index }))];
  write(path.join(primary.root, bot, "bot.json"), { id: bot, name: "Bot", spaceId: null,
    projects: refs.map(({ bindingKey }, index) => ({ key: bindingKey, name: index ? "Repo " + index : "Pilot" })) });
  fs.writeFileSync(path.join(primary.root, bot, "MEMORY.md"), "# Memory\n\n## Pinned\n\n- [2026-01-01] Pilot pinned\n\n## Learned\n\n- [2026-01-01] Pilot learned\n- Pilot undated\n");
  fs.writeFileSync(path.join(primary.root, bot, "STATE.md"), "# State\n\n- [2026-01-01] Pilot state\n- [temp] [2026-01-01] Pilot transient\n");
  fs.writeFileSync(path.join(primary.root, source), original);
  fs.writeFileSync(path.join(primary.root, avatar), avatarBytes);
  fs.writeFileSync(path.join(primary.root, "opaque.dat"), Buffer.from([0, 254, 255]), { mode: 0o700 });
  git(primary.root, "remote", "add", "origin", origin);
  const commit = (message) => {
    if (message === "baseline") git(primary.root, "add", ".");
    else git(primary.root, "add", "_projects");
    git(primary.root, "-c", "user.name=Migration fixture", "-c", "user.email=test@example.test", "commit", "-m", message);
    git(primary.root, "push", "-u", "origin", "main");
  };
  commit("baseline");
  git(dir, "clone", origin, peer.root);
  fs.writeFileSync(path.join(primary.root, bot, "AGENTS.md"), "generated A");
  fs.symlinkSync("AGENTS.md", path.join(primary.root, bot, "CLAUDE.md"));
  fs.writeFileSync(path.join(peer.root, bot, "CLAUDE.md"), "generated B");
  fs.writeFileSync(path.join(peer.root, ".DS_Store"), Buffer.from([0, 255]));
  git(primary.root, "branch", "--unset-upstream");
  for (const [index, device] of [primary, peer].entries()) write(device.state, { version: 1, bots: {}, secret: "fixture-local-secret-" + index, sync: { autoSync: true } });
  const entries = [{ ...ref, date, line: 3 }, { ...ref, kind: "learned", date, line: 9 },
    { ...ref, kind: "state", date, line: 3, title: "Reviewed task", status: "active" }];
  write(mapping, { projects: refs, entries });
  const machine = (device, role, journal) => ({ ...device, role, journal, exclusive: true });
  const options = { primary: machine(primary, "primary", journal), peer: machine(peer, "peer", peerJournal), mapping, commit, refs, entries };
  const transfer = (name, value) => {
    const file = path.join(dir, name + ".json");
    const raw = JSON.stringify(value);
    assert.doesNotMatch(raw, /fixture-local-secret|explicit record|Pilot learned|Pilot state|yotile-ops-test/);
    write(file, value);
    return file;
  };
  return { ...options, transfer };
}

async function start(fixture) {
  const { primary, peer, mapping, transfer } = fixture;
  const incoming = transfer("peer-prepared", await runMigration("prepare", peer));
  await runMigration("prepare", primary);
  const args = { ...primary, mapping, incoming };
  const plan = await runMigration("plan", args);
  return { plan, args: { ...args, confirmation: plan.confirmation } };
}

async function apply(fixture, args) {
  const applied = await runMigration("apply", args);
  const incoming = fixture.transfer("primary-applied", applied);
  return { ...args, incoming };
}



test("split-host migration: 16 registrations, explicitly mapped Daily/Learned/State, and distinct local backups", async (t) => {
  const fx = fixture(t);
  const { primary, peer, transfer, commit } = fx;
  const { plan, args } = await start(fx);
  assert.equal(plan.projects.length, 16);
  const backup = read(path.join(primary.journal, "before.json"));
  assert.deepEqual(Buffer.from(backup.image.bodies[avatar], "base64"), avatarBytes);
  assert.equal(backup.image.entries["opaque.dat"].mode, "100755");
  assert.equal(backup.image.bodies[bot + "/AGENTS.md"], undefined);
  assert.deepEqual(plan.handoff.ledger.map((row) => row.kind), ["daily", "learned", "state"]);
  assert.equal((await runMigration("plan", args)).confirmation, plan.confirmation);
  assert.doesNotMatch(JSON.stringify(plan), /explicit record|Pilot learned|Pilot state|fixture-local-secret/);
  assert.ok(plan.projects.every((project) => project.ownerBotId === bot && !project.collaborators.length));
  await assert.rejects(runMigration("apply", { ...args, exclusive: false }), /独占/);
  await assert.rejects(runMigration("apply", { ...args, role: "peer", root: peer.root, state: peer.state, journal: peer.journal }), /仅主端/);
  const cutArgs = await apply(fx, args);
  assert.ok(fs.statSync(cutArgs.incoming).size < 4096);
  assert.equal(read(cutArgs.incoming).handoff, undefined);
  assert.deepEqual(await runMigration("apply", args), read(cutArgs.incoming));
  const { file } = plan.handoff.ledger[0];
  assert.ok(!fs.existsSync(path.join(peer.root, file)));
  assert.equal(fs.readFileSync(path.join(primary.root, source), "utf8"), original);
  const peerCut = { ...peer, mapping: fx.mapping, confirmation: args.confirmation, incoming: cutArgs.incoming };
  await assert.rejects(runMigration("cutover", peerCut), /迁移提交/);
  commit("migration");
  git(peer.root, "pull", "--ff-only");
  const wrongMapping = transfer("wrong-mapping", { projects: fx.refs, entries: [] });
  await assert.rejects(runMigration("cutover", { ...peerCut, mapping: wrongMapping }), /重算/);
  const cutPrimary = transfer("cut-primary", await runMigration("cutover", cutArgs));
  await assert.rejects(runMigration("resume", { ...args, incoming: cutPrimary }), /对端回执/);
  const cutPeer = transfer("cut-peer", await runMigration("cutover", peerCut));
  assert.deepEqual(read(primary.state).memoryV1, read(peer.state).memoryV1);
  const resumePrimary = { ...args, incoming: cutPeer };
  const resumePeer = { ...peerCut, incoming: cutPrimary };
  assert.equal((await runMigration("resume", resumePrimary)).phase, "active");
  assert.equal((await runMigration("resume", resumePeer)).phase, "active");
  const newDaily = bot + "/memory/2026-01-02.md";
  for (const [index, device] of [primary, peer].entries()) {
    fs.appendFileSync(path.join(device.root, source), "- delta " + index + "\n");
    fs.writeFileSync(path.join(device.root, newDaily), "- new unsynced Daily " + index + "\n");
    write(device.state, { ...read(device.state), extra: index });
  }
  const invalid = path.join(primary.root, bot, "memory", "2026-02-30.md");
  fs.writeFileSync(invalid, "- invalid date\n");
  await assert.rejects(runMigration("backup-rollback", resumePrimary), /未追踪的未知文件/);
  fs.unlinkSync(invalid);
  const linked = path.join(primary.root, bot, "memory", "2026-01-03.md");
  fs.symlinkSync("2026-01-02.md", linked);
  await assert.rejects(runMigration("backup-rollback", resumePrimary), /链接或特殊文件/);
  fs.unlinkSync(linked);
  const backupPrimary = transfer("backup-primary", await runMigration("backup-rollback", resumePrimary));
  await assert.rejects(runMigration("rollback", { ...resumePrimary, incoming: backupPrimary }), /对端回执/);
  const backupPeer = transfer("backup-peer", await runMigration("backup-rollback", resumePeer));
  const pendingDaily = path.join(primary.root, newDaily);
  fs.appendFileSync(pendingDaily, "- changed after backup\n");
  await assert.rejects(runMigration("rollback", { ...resumePrimary, incoming: backupPeer }), /新增内容/);
  fs.writeFileSync(pendingDaily, "- new unsynced Daily 0\n");
  await runMigration("rollback", { ...resumePrimary, incoming: backupPeer });
  await runMigration("rollback", { ...resumePeer, incoming: backupPrimary });
  await runMigration("rollback", { ...resumePrimary, incoming: backupPeer });
  for (const [index, device] of [primary, peer].entries()) {
    const stored = read(path.join(device.journal, "rollback-delta.json"));
    assert.equal(Buffer.from(stored.image.bodies[source], "base64").toString("utf8"), original + "- delta " + index + "\n");
    assert.equal(Buffer.from(stored.image.bodies[newDaily], "base64").toString("utf8"), "- new unsynced Daily " + index + "\n");
    assert.equal(fs.readFileSync(path.join(device.root, newDaily), "utf8"), "- new unsynced Daily " + index + "\n");
    assert.equal(read(device.state).secret, "fixture-local-secret-" + index);
    assert.equal(read(device.state).extra, index);
    assert.equal(read(device.state).memoryV1.readMode, "legacy");
    assert.equal(read(device.state).memoryV1.paused, true);
  }
});

test("split-host migration rejects ambiguous, protected or stale inputs and can replay an exact partial apply", async (t) => {
  const fx = fixture(t);
  const { primary, peer, mapping, refs, entries } = fx;
  const { plan, args } = await start(fx);
  for (const entry of [{ ...ref, date, line: 4 }, { ...entries[1], line: 5 }, { ...entries[1], line: 10 }, { ...entries[2], line: 4 }]) {
    write(mapping, { projects: refs, entries: [entry] });
    await assert.rejects(runMigration("plan", args), /明确提及|Pinned|日期|临时/);
  }
  write(mapping, { projects: refs, entries });
  git(primary.root, "update-index", "--assume-unchanged", source);
  fs.appendFileSync(path.join(primary.root, source), "- changed\n");
  await assert.rejects(runMigration("apply", args), /不一致/);
  fs.writeFileSync(path.join(primary.root, source), original);
  assert.equal((await runMigration("apply", args)).phase, "applied");
  const opaque = path.join(primary.root, "opaque.dat");
  git(primary.root, "config", "core.filemode", "false");
  fs.chmodSync(opaque, 0o600);
  await assert.rejects(runMigration("apply", args), /第三版本/);
  fs.chmodSync(opaque, 0o700);
  fs.writeFileSync(path.join(primary.root, avatar), Buffer.from([0, 1, 2]));
  await assert.rejects(runMigration("apply", args), /第三版本/);
  fs.writeFileSync(path.join(primary.root, avatar), avatarBytes);
  const target = path.join(primary.root, plan.handoff.ledger[0].file);
  const expected = fs.readFileSync(target, "utf8");
  fs.unlinkSync(target);
  assert.equal((await runMigration("apply", args)).phase, "applied");
  assert.equal(fs.readFileSync(target, "utf8"), expected);
  fs.appendFileSync(target, "third version\n");
  await assert.rejects(runMigration("apply", args), /第三版本/);
  assert.match(fs.readFileSync(target, "utf8"), /third version/);
  assert.equal(read(peer.state).memoryV1.ledger.length, 0);
});

test("split-host migration can register without imports and detects conflict markers", async (t) => {
  const fx = fixture(t);
  write(fx.mapping, { projects: fx.refs, entries: [] });
  const { plan, args } = await start(fx);
  assert.equal(plan.projects.length, 16);
  assert.deepEqual(plan.handoff.ledger, []);
  const file = path.join(fx.primary.root, source);
  fs.appendFileSync(file, "<<<<<<< HEAD\n=======\n>>>>>>> other\n");
  await assert.rejects(runMigration("apply", args), /冲突标记/);
  fs.writeFileSync(file, original);
  assert.equal((await runMigration("apply", args)).phase, "applied");
});

test("separate CLI prepares a receipt without accessing the other machine or exporting local state", (t) => {
  const { primary } = fixture(t);
  const result = spawnSync(process.execPath, ["scripts/migration-ops.mjs", "prepare", "--role", "primary",
    "--root", primary.root, "--local-state", primary.state, "--journal", primary.journal, "--exclusive"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).phase, "prepared");
  assert.doesNotMatch(result.stdout, /fixture-local-secret|yotile-ops-test/);
});

test("preflight handles no tracking branch and plan checks both devices' state capacity", async (t) => {
  const fx = fixture(t);
  const before = fs.readFileSync(fx.primary.state);
  assert.equal((await runMigration("preflight", fx.primary)).phase, "preflight");
  const untracked = path.join(fx.primary.root, bot, "memory", "2026-01-02.md");
  fs.writeFileSync(untracked, "- not yet tracked\n");
  await assert.rejects(runMigration("preflight", fx.primary), /未追踪的未知文件/);
  fs.unlinkSync(untracked);
  assert.deepEqual(fs.readFileSync(fx.primary.state), before);
  assert.deepEqual(fs.readdirSync(fx.primary.journal), []);
  git(fx.primary.root, "update-ref", "-d", "refs/remotes/origin/main");
  await assert.rejects(runMigration("preflight", fx.primary), /停机前/);
  git(fx.primary.root, "fetch", "origin");
  const { args } = await start(fx);
  const oversized = fx.transfer("oversized-preflight", { ...read(args.incoming), localStateBytes: 64 * 1024 * 1024 });
  await assert.rejects(runMigration("plan", { ...args, incoming: oversized }), /本机状态超出容量/);
  await assert.rejects(runMigration("apply", { ...args, incoming: oversized }), /本机状态超出容量/);
});
