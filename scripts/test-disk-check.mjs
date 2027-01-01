import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { canApproveCleanup, cleanupBytes, compareCleanupSize } from "../daemon/maintenance/cleanup-report.mjs";
import { normalizeDiskCheckConfig } from "../daemon/maintenance/config.mjs";
import { detectOpenFiles, parseDf, readDiskCheckReport, readLastDiskScan, runDiskCheck, scanWorktrees } from "../daemon/maintenance/disk-check.mjs";
import { nextDiskCheckAt, runDiskCheckWorker, startDiskCheckScheduler } from "../daemon/maintenance/scheduler.mjs";

const date = new Date(2026, 11, 20, 12);
const idle = () => ({ cwds: new Set(), warnings: [] });
const closed = async () => ({ verified: true, open: new Set() });
const result = (stdout, code = 0, stderr = "") => ({ code, stdout, stderr });
const df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 104857600 62914560 41943040 60% /fixture\n";
const cli = path.join(import.meta.dirname, "disk-check.mjs");

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-disk-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (rel, text = "fixture\n") => {
    const file = path.join(home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const log = (name, age = 8, dir = ".t3/userdata/logs") => {
    const file = write(path.join(dir, name));
    const mtime = new Date(date.getTime() - age * 86_400_000);
    fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const audit = (raw = {}, options = {}) => {
    const { deps, ...overrides } = options;
    return runDiskCheck({ config: normalizeDiskCheckConfig({ defaultCaches: false, ...raw }, { home }), home, now: date, hostname: "fixture-host",
      ...overrides, deps: { collectCwds: idle, detect: closed, ...deps, run: deps?.run ?? ((cmd) => {
        assert.equal(cmd, "df");
        return result(df);
      }) } });
  };
  return { home, write, log, audit };
}

test("df reads the selected mount, including paths with spaces and negative availability", () => {
  assert.deepEqual(parseDf(df), { filesystem: "/dev/test", totalKib: 104857600, usedKib: 62914560,
    availKib: 41943040, capacity: "60%", mount: "/fixture" });
  assert.equal(parseDf("header\nsource with spaces  20  21  -1  105%  /mnt/test disk\n").mount, "/mnt/test disk");
  assert.throws(() => parseDf("header\ninvalid row\n"), /df 行无法解析/);
});

test("report-only audit scans default and extra worktrees and caches without touching sources", async (t) => {
  const f = fixture(t);
  const gitDir = path.dirname(f.write("metadata/locked"));
  const source = f.write(".t3/worktrees/project/branch/src.mjs");
  const branch = path.dirname(source);
  f.write(".t3/worktrees/project/branch/.git", "gitdir: " + gitDir + "\n");
  const extra = path.dirname(f.write("extra/tree/.git/HEAD"));
  const cache = path.dirname(f.write("extra-cache/package"));
  const old = f.log("desktop.trace.ndjson.8");
  const commands = [];
  const audit = await f.audit({ extraWorktreeDirs: ["~/extra"], extraCachePaths: { fixture_cache: cache } }, {
    deps: { collectCwds: () => ({ cwds: new Set([branch]), warnings: [] }),
      run(cmd, args) {
        commands.push([cmd, args]);
        if (cmd === "df") return result(df);
        if (cmd === "du") return result("8192\t" + args[1]);
        assert.ok(args.includes("--no-optional-locks"));
        assert.ok(args.includes("core.fsmonitor=false"));
        if (args.includes("config")) return result("");
        if (args.includes("status")) return result("## branch...origin/branch [ahead 2]\n?? src.mjs\n");
        return result("abc1234 2026-12-10\n");
      } },
  });
  assert.equal(audit.summary.worktrees, 2);
  assert.equal(audit.summary.caches, 1);
  assert.equal(audit.summary.dirtyIdleWorktrees, 1);
  assert.equal(audit.summary.deletedLogs, 0);
  assert.equal(audit.summary.eligibleLogs, 1);
  assert.match(audit.report, /BUSY, LOCKED, dirty=1, 未推送 2/);
  assert.match(audit.report, /已核验可清理（尚未删除）：1 个/);
  assert.ok(commands.some(([cmd, args]) => cmd === "git" && args.includes(path.dirname(extra))));
  for (const file of [source, old, path.join(cache, "package")]) assert.equal(fs.readFileSync(file, "utf8"), "fixture\n");
  assert.equal(fs.readFileSync(audit.summary.reportPath, "utf8"), audit.report);
  assert.equal(fs.statSync(audit.summary.reportPath).mode & 0o777, 0o600);
});

test("real Git status leaves the index untouched and a failed status is never classified as clean", async (t) => {
  const f = fixture(t);
  const repo = path.dirname(f.write("repo/source.txt"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", "source.txt");
  const index = path.join(repo, ".git/index");
  fs.utimesSync(index, date, date);
  const before = fs.statSync(index, { bigint: true }).mtimeNs;
  assert.equal((await scanWorktrees([repo])).items[0].dirtyCount, 1);
  assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, before);
  const broken = await scanWorktrees([repo], { run: (cmd, args) => cmd === "du" ? result("4 repo") :
    args.includes("config") ? result("") : result("", 1, "fixture failure") });
  assert.equal(broken.items[0].dirtyCount, null);
  assert.match(broken.failures[0], /fixture failure/);
});

test("report and state are written, JSONL keeps the latest sampling for each month", async (t) => {
  const f = fixture(t);
  const paths = { reportPath: "~/output/report.txt", trendsPath: "~/output/trends.jsonl", statePath: "~/output/state.json" };
  await f.audit(paths, { now: new Date(2026, 10, 30, 12) });
  await f.audit(paths);
  const latest = await f.audit(paths, { now: new Date(2026, 11, 25, 12) });
  const records = fs.readFileSync(path.join(f.home, "output/trends.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(records.map(({ date }) => date), ["2026-11-30", "2026-12-25"]);
  assert.equal(records[1].availKib, 41943040);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, "output/state.json"))).lastSummary, latest.summary);
  assert.equal(fs.existsSync(path.join(f.home, "output/state.json.lock")), false);
});

test("published reports match their summary even when truncated at a UTF-8 boundary", async (t) => {
  const f = fixture(t);
  const options = { home: f.home };
  const config = normalizeDiskCheckConfig({ defaultCaches: false }, options);
  const deps = { collectCwds: async () => ({ cwds: new Set(), warnings: ["测".repeat(256 * 1024)] }) };
  const first = await f.audit({}, { deps });
  const report1 = readDiskCheckReport(config, options);
  assert.ok(first.report.startsWith(report1.report));
  assert.ok(Buffer.byteLength(report1.report) >= 256 * 1024 - 3);
  assert.ok(Buffer.byteLength(report1.report) <= 256 * 1024);
  assert.doesNotMatch(report1.report, /�/);
  await f.audit({}, { deps });
  const report2 = readDiskCheckReport(config, options);
  assert.notEqual(report2.reportVersion, report1.reportVersion);
  assert.equal(report2.reportScan.startedAt, report1.reportScan.startedAt);
});

test("cleanup only removes expired, closed trace rotations and preserves current, fresh, linked and unrelated files", async (t) => {
  const f = fixture(t);
  const expired = f.log("desktop.trace.ndjson.5");
  const open = f.log("server.trace.ndjson.3");
  const hardlink = f.log("desktop.trace.ndjson.7");
  const unrelated = f.write("unrelated.txt");
  fs.linkSync(hardlink, path.join(f.home, "hardlink-preserved"));
  fs.symlinkSync(unrelated, path.join(path.dirname(expired), "desktop.trace.ndjson.9"));
  const keep = [open, hardlink, unrelated, f.log("desktop.trace.ndjson"), f.log("server.trace.ndjson.4", 7),
    f.log("server.trace.ndjson.0"), f.log("server.trace.ndjson.2", 1), f.log("other.trace.ndjson.5")];
  const run = await f.audit({ cleanClosedRotatedLogs: true }, { deps: { detect: async (files) => {
    assert.deepEqual(files, files.length === 1 ? [expired] : [expired, open]);
    return { verified: true, open: new Set(files.filter((file) => file === open)) };
  } } });
  assert.equal(run.summary.deletedLogs, 1);
  assert.equal(fs.existsSync(expired), false);
  assert.match(run.report, /仍被进程打开/);
  assert.equal(fs.lstatSync(path.join(path.dirname(expired), "desktop.trace.ndjson.9")).isSymbolicLink(), true);
  assert.ok(keep.every((file) => fs.existsSync(file)));
});

test("missing or incomplete process verification preserves every candidate", async (t) => {
  const f = fixture(t);
  const expired = f.log("desktop.trace.ndjson.5");
  for (const detect of [async () => ({ verified: false, open: new Set(), reason: "无权限" }),
    async () => { throw new Error("检查失败"); }]) {
    const run = await f.audit({ cleanClosedRotatedLogs: true }, { deps: { detect } });
    assert.equal(run.summary.deletedLogs, 0);
    assert.match(run.report, /无权限|检查失败/);
    assert.equal(fs.existsSync(expired), true);
  }
});

test("files and directories replaced during process checks are skipped", async (t) => {
  const f = fixture(t);
  const old = f.log("desktop.trace.ndjson.5");
  const dir = path.dirname(old);
  const replace = async (action) => {
    let replaced = false;
    return f.audit({ cleanClosedRotatedLogs: true }, { deps: { detect: async () => {
      if (!replaced) action();
      replaced = true;
      return closed();
    } } });
  };
  const fileRace = await replace(() => {
    fs.renameSync(old, old + ".saved");
    f.log("desktop.trace.ndjson.5");
  });
  assert.equal(fileRace.summary.deletedLogs, 0);
  assert.match(fileRace.report, /在检查期间变更/);
  const dirRace = await replace(() => {
    fs.renameSync(dir, dir + ".saved");
    f.log("desktop.trace.ndjson.5");
  });
  assert.equal(dirRace.summary.deletedLogs, 0);
  assert.equal(fs.existsSync(old), true);
  assert.equal(fs.existsSync(path.join(dir + ".saved", path.basename(old))), true);
});

test("custom directories, traversal and a symlink redirected T3 directory cannot authorize cleanup", async (t) => {
  const f = fixture(t);
  const source = f.log("desktop.trace.ndjson.5", 8, "user-data");
  const raw = { cleanClosedRotatedLogs: true };
  const opts = { deps: { detect: assert.fail } };
  await assert.rejects(f.audit({ ...raw, t3LogsDir: "~/.t3/../user-data" }, opts), /不允许 \.\./);
  const custom = await f.audit({ ...raw, t3LogsDir: "~/user-data" }, opts);
  assert.match(custom.report, /该目录仅供巡检/);
  fs.mkdirSync(path.join(f.home, ".t3/userdata"), { recursive: true });
  fs.symlinkSync(path.dirname(source), path.join(f.home, ".t3/userdata/logs"));
  const redirected = await f.audit(raw, opts);
  assert.equal(redirected.summary.deletedLogs, 0);
  assert.equal(fs.existsSync(source), true);
});

test("a repository at the default T3 log path is ineligible for cleanup", async (t) => {
  const f = fixture(t);
  const source = f.log("desktop.trace.ndjson.5");
  f.write(".t3/userdata/logs/.git/HEAD");
  const result = await f.audit({ cleanClosedRotatedLogs: true }, { deps: { detect: assert.fail } });
  assert.match(result.report, /该目录仅供巡检/);
  assert.equal(fs.existsSync(source), true);
});

test("output paths reject Bot data, worktrees, caches, symlinks, and existing unrelated files", async (t) => {
  const f = fixture(t);
  const bot = f.write(".yotile/bots/fixture/bot.json");
  const userFile = f.write("user.txt");
  f.write("my-repo/.git/HEAD");
  fs.symlinkSync(path.dirname(bot), path.join(f.home, "bot-alias"));
  for (const reportPath of ["~/.yotile/bots/fixture/bot.json", "~/bot-alias/new.txt", "~/.t3/worktrees/new.txt",
    "~/.npm/_cacache/fixture", "~/my-repo/report.txt", "~/user.txt"]) {
    await assert.rejects(f.audit({ reportPath }), /受保护路径|Git 工作目录|其他文件占用/);
  }
  assert.equal(fs.readFileSync(bot, "utf8"), "fixture\n");
  assert.equal(fs.readFileSync(userFile, "utf8"), "fixture\n");
});

test("dry-run and a busy lock leave reports, trends, state and logs untouched", async (t) => {
  const f = fixture(t);
  const old = f.log("desktop.trace.ndjson.5");
  const raw = { cleanClosedRotatedLogs: true };
  const dry = await f.audit(raw, { dryRun: true });
  assert.equal(dry.summary.eligibleLogs, 1);
  assert.equal(dry.summary.deletedLogs, 0);
  assert.equal(fs.existsSync(path.join(f.home, ".local")), false);
  const lock = path.join(f.home, ".local/state/yotile-disk-state.json.lock");
  fs.mkdirSync(lock, { recursive: true });
  assert.equal((await f.audit(raw)).skipped, true);
  assert.equal(fs.existsSync(old), true);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [path.basename(lock)]);
});

test("CLI accepts explicit configuration and --once, while --dry-run writes no output files", (t) => {
  const f = fixture(t);
  const config = f.write("maintenance.json", JSON.stringify({ diskCheck: { defaultCaches: false, worktreeDirs: [], volume: f.home,
    reportPath: path.join(f.home, "out/report.txt"), trendsPath: path.join(f.home, "out/trends.jsonl"),
    statePath: path.join(f.home, "out/state.json") } }));
  const env = { ...process.env, HOME: f.home, YOTILE_BOTS_MAINTENANCE_CONFIG: config };
  const out = execFileSync(process.execPath, [cli, "--dry-run", "--config", config], { env, encoding: "utf8" });
  assert.match(out, /DRY-RUN/);
  assert.equal(fs.existsSync(path.join(f.home, "out")), false);
  execFileSync(process.execPath, [cli, "--once"], { env });
  assert.ok(fs.existsSync(path.join(f.home, "out/report.txt")));
});

test("Linux proc inspection matches by inode and fails closed on hidden or unreadable descriptors", async (t) => {
  const f = fixture(t);
  const file = f.log("server.trace.ndjson.2");
  const procRoot = path.join(f.home, "proc");
  const mount = "1 2 0:1 / /proc rw - proc proc rw";
  f.write("proc/self/mountinfo", mount + "\n");
  f.write("proc/" + process.pid + "/fd/placeholder");
  const folder = path.dirname(f.write("proc/123/fd/placeholder"));
  fs.symlinkSync(file, path.join(folder, "8"));
  const inspect = () => detectOpenFiles([file], { platform: "linux", procRoot });
  assert.deepEqual(await inspect(), { verified: true, open: new Set([file]) });
  fs.symlinkSync("9", path.join(folder, "9"));
  assert.equal((await inspect()).verified, false);
  f.write("proc/self/mountinfo", mount + ",hidepid=2\n");
  assert.match((await inspect()).reason, /可见性/);
});

test("macOS lsof inspection matches device and inode, and rejects incomplete process visibility", async (t) => {
  const f = fixture(t);
  const file = f.log("server.trace.ndjson.3");
  const entry = fs.statSync(file, { bigint: true });
  const listing = "p" + process.pid + "\0\nf9\0D0x" + entry.dev.toString(16) + "\0i" + entry.ino + "\0\n";
  const inspect = (ps, lsof) => detectOpenFiles([file], { platform: "darwin", run: (cmd) => cmd.endsWith("/ps") ? result(ps) : lsof });
  assert.deepEqual(await inspect(process.pid + " S\n", result(listing)), { verified: true, open: new Set([file]) });
  assert.equal((await inspect(process.pid + " S\n", result("p123\0\n"))).verified, false);
  assert.equal((await inspect(process.pid + " S\n", result(listing + "fNOFD\0\n"))).verified, false);
  assert.equal((await inspect(process.pid + " S\n", result(listing, 0, "permission denied"))).verified, false);
  assert.equal((await inspect(process.pid + " S\n", result("", 127))).verified, false);
});

test("scheduler leaves missing, disabled and invalid configuration without timers or scans", (t) => {
  const f = fixture(t);
  const calls = [];
  const options = { setTimer: assert.fail, audit: assert.fail, log: (message) => calls.push(message) };
  assert.equal(startDiskCheckScheduler(path.join(f.home, "missing.json"), options), null);
  for (const enabled of [false, undefined, "true"]) {
    const file = f.write("maintenance.json", JSON.stringify({ diskCheck: { enabled } }));
    assert.equal(startDiskCheckScheduler(file, options), null);
  }
  assert.equal(startDiskCheckScheduler(f.write("bad.json", "{"), options), null);
  assert.equal(startDiskCheckScheduler(f.write("bad.json", '{"diskCheck":{"enabled":true,"schedule":{"type":"daily"}}}'), options), null);
  assert.equal(calls.length, 2);
});

test("scheduler handles local weekly time, long intervals, overlap and shutdown", async (t) => {
  const f = fixture(t);
  const weekly = { type: "weekly", weekday: 0, hour: 4, minute: 0 };
  assert.deepEqual(nextDiskCheckAt(weekly, new Date(2026, 11, 26, 23)), new Date(2026, 11, 27, 4));
  assert.deepEqual(nextDiskCheckAt(weekly, new Date(2026, 11, 27, 4)), new Date(2027, 0, 3, 4));
  const config = f.write("maintenance.json", '{"diskCheck":{"enabled":true,"schedule":{"type":"interval","intervalHours":744}}}');
  const now = new Date(2026, 11, 20, 12);
  const calls = [];
  let timer;
  const pending = Promise.withResolvers();
  const scheduler = startDiskCheckScheduler(config, {
    home: f.home,
    now: () => now,
    setTimer(callback, delay) { timer = { callback, delay, unref() {} }; return timer; },
    clearTimer(handle) { assert.equal(timer, handle); calls.push("cleared"); },
    audit(options) { calls.push(options); return pending.promise; },
  });
  assert.equal(timer.delay, 2 ** 31 - 1);
  assert.equal(scheduler.status().lastRun, null);
  now.setTime(now.getTime() + timer.delay);
  timer.callback();
  assert.equal(calls.length, 0);
  now.setTime(now.getTime() + timer.delay);
  timer.callback();
  await setImmediate();
  assert.equal(calls[0].dryRun, false);
  assert.equal(scheduler.trigger(true), null);
  pending.resolve({ summary: { worktrees: 2, deletedLogs: 0 } });
  await setImmediate();
  assert.equal(scheduler.status().lastRun.trigger, "scheduled");
  const run = scheduler.trigger(true);
  assert.equal(run.mode, "dry-run");
  assert.equal(scheduler.status().activeRunId, run.runId);
  await setImmediate();
  assert.equal(scheduler.status().lastRun.dryRun, true);
  assert.equal(scheduler.status().lastRun.runId, run.runId);
  assert.equal(scheduler.status().activeRunId, null);
  scheduler.close();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.at(-1), "cleared");
  assert.equal(scheduler.trigger(true), null);
});

test("worktree scans skip executable Git config inherited from conditional includes and worktree config", async (t) => {
  const f = fixture(t);
  const repo = path.dirname(f.write("repo/source.txt", "original\n"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", "source.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  f.write("repo/source.txt", "changed\n");
  f.write("repo/.gitattributes", "source.txt filter=fixture\n");
  const marker = path.join(f.home, "unexpected-command");
  const command = 'touch "' + marker + '" && cat';
  const include = f.write("included-config", '[filter "fixture"]\n clean = ' + command + "\n");
  git("config", "includeIf.gitdir:" + repo + "/.git.path", include);
  let scanned = await scanWorktrees([repo]);
  assert.equal(scanned.items[0].statusSkipped, "skipped_custom_filter");
  assert.equal(scanned.items[0].dirtyCount, null);
  git("config", "--remove-section", "includeIf.gitdir:" + repo + "/.git");
  git("config", "extensions.worktreeConfig", "true");
  const linked = path.join(f.home, "linked");
  git("worktree", "add", "-qb", "linked", linked);
  execFileSync("git", ["-C", linked, "config", "--worktree", "diff.external", command]);
  scanned = await scanWorktrees([linked]);
  assert.equal(scanned.items[0].statusSkipped, "skipped_custom_filter");
  assert.equal(fs.existsSync(marker), false);
});

test("output revalidation preserves late files, replaced inodes, and unsafe parent changes", async (t) => {
  const f = fixture(t);
  const raw = { reportPath: "~/report/report.txt", trendsPath: "~/report/trends.jsonl", statePath: "~/state/state.json" };
  const duringScan = (change) => ({ deps: { run(cmd) { assert.equal(cmd, "df"); change(); return result(df); } } });
  fs.mkdirSync(path.join(f.home, "report"));
  let changed;
  await assert.rejects(f.audit(raw, duringScan(() => { changed = f.write("report/report.txt", "late\n"); })), /在扫描期间变更/);
  assert.equal(fs.readFileSync(changed, "utf8"), "late\n");
  assert.equal(fs.existsSync(path.join(f.home, "state/state.json")), false);
  fs.unlinkSync(changed);
  await f.audit(raw);
  const trend = path.join(f.home, "report/trends.jsonl");
  await assert.rejects(f.audit(raw, duringScan(() => {
    fs.renameSync(trend, trend + ".original");
    f.write("report/trends.jsonl", "unrelated\n");
  })), /在扫描期间变更/);
  assert.equal(fs.readFileSync(trend, "utf8"), "unrelated\n");
  fs.renameSync(trend + ".original", trend);
  const report = fs.readFileSync(changed, "utf8");
  await assert.rejects(f.audit(raw, duringScan(() => fs.chmodSync(path.dirname(changed), 0o777))), /父目录/);
  assert.equal(fs.readFileSync(changed, "utf8"), report);
  fs.chmodSync(path.dirname(changed), 0o755);
  fs.renameSync(path.dirname(changed), path.join(f.home, "moved"));
  fs.symlinkSync(path.join(f.home, "moved"), path.dirname(changed));
  await assert.rejects(f.audit(raw), /父目录/);
});

test("cleanup rechecks each rotation and rejects group-writable log ancestors", async (t) => {
  const f = fixture(t);
  const first = f.log("desktop.trace.ndjson.2");
  const second = f.log("desktop.trace.ndjson.3");
  const third = f.log("desktop.trace.ndjson.4");
  const config = { cleanClosedRotatedLogs: true };
  let initial = true;
  const check = await f.audit(config, { deps: { detect: async (files) => {
    if (initial) {
      initial = false;
      assert.deepEqual(files, [first, second, third]);
      return closed();
    }
    assert.equal(files.length, 1);
    if (files[0] === first) return { verified: true, open: new Set([first]) };
    if (files[0] === second) return { verified: false, open: new Set(), reason: "进程检查失去权限" };
    fs.chmodSync(path.dirname(path.dirname(third)), 0o775);
    return closed();
  } } });
  assert.equal(check.summary.deletedLogs, 0);
  assert.match(check.report, /删除前检测到文件仍被进程打开/);
  assert.match(check.report, /删除前无法确认进程占用/);
  assert.match(check.report, /日志文件或目录在检查期间变更/);
  assert.ok([first, second, third].every((file) => fs.existsSync(file)));
  const unsafe = await f.audit(config, { deps: { detect: assert.fail } });
  assert.match(unsafe.report, /该目录仅供巡检/);
  assert.equal(unsafe.summary.deletedLogs, 0);
});

test("isolated audit worker returns a summary and terminates on timeout or abort", async (t) => {
  const f = fixture(t);
  const config = normalizeDiskCheckConfig({ defaultCaches: false, worktreeDirs: [] }, { home: f.home });
  const options = { config, home: f.home, now: date, dryRun: true };
  const response = await runDiskCheckWorker(options);
  assert.equal(response.ok, true);
  assert.equal(response.summary.worktrees, 0);
  assert.equal(response.report, undefined);
  await assert.rejects(runDiskCheckWorker(options, { timeoutMs: 1 }), /子进程超时/);
  const controller = new AbortController();
  const pending = runDiskCheckWorker({ ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(fs.existsSync(path.join(f.home, ".local")), false);
});

test("explicit scan modes separate verified reporting from log cleanup", async (t) => {
  const f = fixture(t);
  const expired = f.log("desktop.trace.ndjson.1");
  const open = f.log("server.trace.ndjson.9");
  const active = f.log("desktop.trace.ndjson");
  const root = path.dirname(f.write(".t3/worktrees/project/main/.git/HEAD"));
  const cache = path.dirname(f.write("cache/payload"));
  const raw = { cleanClosedRotatedLogs: true, thresholdGiB: 42, extraCachePaths: { demo: cache } };
  const checks = [];
  const deps = { detect: async (files) => {
    checks.push(files);
    return { verified: true, open: new Set(files.filter((file) => file === open)) };
  }, run(cmd, args) {
    if (cmd === "df") return result(df);
    if (cmd === "du") return result("8192 " + args[1]);
    if (args.includes("config")) return result("");
    if (args.includes("status")) return result("## fixture...origin/fixture [ahead 1]\n?? example.txt\n");
    return result("abc1234 2026-12-10\n");
  } };
  const dry = await f.audit(raw, { mode: "dry-run", deps });
  assert.deepEqual(dry.summary.cleanableLogs, { count: 1, bytes: 8 });
  assert.equal(fs.existsSync(path.join(f.home, ".local")), false);
  const report = await f.audit(raw, { mode: "report", deps });
  assert.equal(report.summary.mode, "report");
  assert.equal(report.summary.deletedLogs, 0);
  assert.deepEqual(report.summary.cleanableLogs, { count: 1, bytes: 8 });
  assert.deepEqual(checks, [[expired, open], [expired, open]]);
  assert.ok(fs.existsSync(expired));
  const normalized = normalizeDiskCheckConfig(raw, { home: f.home });
  const saved = readLastDiskScan(normalized, { home: f.home });
  assert.deepEqual(saved.advisory, report.summary.advisory);
  assert.equal(saved.thresholdGiB, 42);
  assert.equal(saved.advisory.worktrees[0].path, "~/.t3/worktrees/project/main");
  assert.equal(saved.reportReference, "default");
  assert.equal(saved.advisory.worktrees[0].number, 1);
  assert.equal(saved.advisory.caches[0].number, 1);
  assert.match(report.report, /worktree #1.*project\/main/);
  assert.match(report.report, /cache #1.*\/cache/);
  assert.equal(saved.advisory.worktrees[0].branch, "fixture");
  assert.equal(saved.advisory.worktrees[0].dirtyCount, 1);
  assert.equal(saved.advisory.worktrees[0].ahead, 1);
  assert.equal(saved.advisory.caches[0].path, "~/cache");
  assert.doesNotMatch(JSON.stringify(saved.advisory), new RegExp(f.home));
  const cleaned = await f.audit({ ...raw, cleanClosedRotatedLogs: false }, { mode: "clean-logs", deps });
  assert.deepEqual(checks.slice(2), [[expired, open], [expired]]);
  assert.equal(cleaned.summary.deletedLogs, 1);
  assert.equal(fs.existsSync(expired), false);
  assert.ok([open, active, root, cache].every((item) => fs.existsSync(item)));
});

test("disk settings persist editable fields atomically and replace the scheduled timer", (t) => {
  const f = fixture(t);
  const file = f.write("maintenance.json", JSON.stringify({ diskCheck: { enabled: true, allowHttpApply: true }, preserve: true }));
  const timers = [], cleared = [];
  const scheduler = startDiskCheckScheduler(file, { home: f.home, now: () => date,
    setTimer(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimer: (timer) => cleared.push(timer) });
  t.after(() => scheduler.close());
  const before = fs.statSync(file);
  for (const key of ["reportPath", "trendsPath", "statePath", "t3LogsDir", "volume", "allowHttpApply", "worktreeDirs"]) {
    assert.throws(() => scheduler.updateSettings({ [key]: "~/escape" }), { status: 400 });
  }
  for (const patch of [{ enabled: 1 }, { schedule: { type: "weekly", weekday: 6, hour: 0 } },
    { schedule: { type: "interval", intervalHours: 0 } }, { extraWorktreeDirs: ["~/../escape"] },
    { logRetentionDays: 1.5 }]) assert.throws(() => scheduler.updateSettings(patch), { status: 400 });
  assert.equal(fs.statSync(file).ino, before.ino);
  const patch = { schedule: { type: "interval", intervalHours: 6 }, thresholdGiB: 22, hysteresisGiB: 3,
    logRetentionDays: 14, cleanClosedRotatedLogs: true, defaultCaches: false,
    duTimeoutSec: 10, extraWorktreeDirs: ["~/project"], extraCachePaths: { demo: "~/cache" } };
  assert.deepEqual(scheduler.updateSettings(patch), { enabled: true });
  assert.deepEqual(cleared, [timers[0]]);
  assert.equal(timers[1].delay, 6 * 3600_000);
  assert.equal(scheduler.overview().settings.extraWorktreeDirs.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { diskCheck: { enabled: true, allowHttpApply: true, ...patch }, preserve: true });
  const after = fs.statSync(file);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
});

test("legacy allowHttpApply is ignored when resuming or changing scheduled cleanup", (t) => {
  const f = fixture(t);
  const file = f.write("maintenance.json", JSON.stringify({ diskCheck: { enabled: false, allowHttpApply: false } }));
  const scheduler = startDiskCheckScheduler(file, { home: f.home, keepDisabled: true });
  t.after(() => scheduler.close());
  const patch = { enabled: true, cleanClosedRotatedLogs: true, logRetentionDays: 1,
    schedule: { type: "interval", intervalHours: 6 } };
  assert.deepEqual(scheduler.updateSettings(patch), { enabled: true });
  assert.equal(scheduler.overview().canCleanLogs, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).diskCheck, { allowHttpApply: false, ...patch });
  assert.deepEqual(normalizeDiskCheckConfig({ ...patch, allowHttpApply: false }, { home: f.home }).warnings, []);
});

test("extra scan paths reject direct, intermediate and late symlinks", async (t) => {
  const f = fixture(t);
  const repo = path.dirname(path.dirname(f.write("outside/repo/.git/HEAD")));
  const link = path.join(f.home, "linked");
  fs.symlinkSync(repo, link);
  const file = f.write("maintenance.json", JSON.stringify({ diskCheck: { enabled: false } }));
  const scheduler = startDiskCheckScheduler(file, { home: f.home, keepDisabled: true });
  t.after(() => scheduler.close());
  for (const dirs of [["~/linked"], ["~/linked/repo"], ["~/linked/missing"]]) {
    assert.throws(() => scheduler.updateSettings({ extraWorktreeDirs: dirs }), { status: 400, message: /符号链接/ });
    assert.throws(() => scheduler.updateSettings({ extraCachePaths: { sample: dirs[0] } }), { status: 400, message: /符号链接/ });
  }
  const configured = { extraWorktreeDirs: ["~/late/repo"], extraCachePaths: { sample: "~/late/repo" } };
  scheduler.updateSettings(configured);
  fs.symlinkSync(repo, path.join(f.home, "late"));
  const { summary, report } = await f.audit(configured, { mode: "report" });
  assert.equal(summary.worktrees, 0);
  assert.equal(summary.caches, 0);
  assert.match(report, /符号链接/);
});


test("cleanup space totals count selectable directories once and sort unknown sizes last", () => {
  const row = (name, bytes, grade = "green", approvable = false) => ({ path: "/fixture/" + name, bytes, grade, approvable, reasons: [] });
  const assets = [row("unknown", null, "yellow", true), row("tree/dist", 6, "yellow", true), row("tree", 10),
    row("backup", 30, "yellow", true), row("blocked", 100, "yellow"), row("dirty", 200, "red")];
  const selectable = assets.filter(canApproveCleanup).sort(compareCleanupSize);
  assert.deepEqual(selectable.map(({ bytes }) => bytes), [30, 10, 6, null]);
  assert.equal(cleanupBytes(selectable), 40);
});
