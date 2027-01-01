import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../memory-store.mjs";
import { isInside } from "./disk-check.mjs";
import { canonical, entry, operateOnAsset, privateDirectory } from "./cleanup-files.mjs";
import { artifactNames } from "./cleanup-git.mjs";
import { sqliteEvidence } from "./cleanup-sqlite.mjs";
import { runCleanupTask } from "./cleanup-worker.mjs";

const HOUR = 3_600_000;
const APPROVAL_TTL = 10 * 60_000;
const LEASE_TTL = 15 * 60_000;
export const cleanupDefaults = Object.freeze({ enabled: false });
const kinds = new Set(["worktree", "artifact", "backup"]);
const gitHead = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digestPattern = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const integerString = /^\d+$/;
const overlap = (a, b) => isInside(a, b) || isInside(b, a);
const publicItem = ({ pending, approval, repository, ...item }) => ({ ...item, pending: pending?.operation ?? null });

function liveProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) fail(409, "本机资产租约记录无效");
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

export function createAssetLifecycle({ home, host, inspect, authorizeOwner, authorizeAutomation = () => true,
  eligibleProject, worktreesRoot = path.join(home, ".t3/worktrees"), protectedRoots = [], now = Date.now }) {
  if (!canonical(home) || typeof host !== "string" || !host) throw new TypeError("本机清理配置无效");
  const ledgerRoot = path.join(home, ".yotile/cleanup");
  const quarantine = path.join(ledgerRoot, "quarantine");
  const ledgerFile = path.join(ledgerRoot, "lifecycle.sqlite");
  const trees = worktreesRoot;
  const backups = path.join(home, ".yotile-v2-migration-backups");
  const protectedPaths = [...protectedRoots, ledgerRoot, path.join(home, ".yotile/bots"), path.join(home, ".t3/userdata")];
  let db;

  function checkLedgerLocation() {
    if (protectedRoots.some((root) => isInside(ledgerRoot, root))) fail(409, "清理账本须位于同步和权威数据目录之外");
  }

  function checkLedgerFiles() {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const file = ledgerFile + suffix;
      const stat = entry(file);
      if (stat && (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n || (stat.mode & 0o077n)))
        fail(409, "清理账本须为本机用户的私有文件");
    }
  }

  function database(create) {
    if (db) return db;
    checkLedgerLocation();
    if (!entry(ledgerFile) && !create) return null;
    const yotile = path.dirname(ledgerRoot);
    if (!entry(yotile)) privateDirectory(yotile);
    privateDirectory(ledgerRoot);
    checkLedgerFiles();
    try { fs.closeSync(fs.openSync(ledgerFile, "wx", 0o600)); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const connection = new DatabaseSync(ledgerFile);
    try {
      connection.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;");
      connection.exec([
        "CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, id TEXT, event TEXT NOT NULL, detail TEXT)",
        "CREATE TABLE IF NOT EXISTS lease (singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL)",
      ].join(";"));
      connection.prepare("INSERT OR IGNORE INTO metadata VALUES ('host', ?)").run(host);
      if (connection.prepare("SELECT value FROM metadata WHERE key='host'").get().value !== host)
        fail(409, "清理账本属于另一台主机");
      db = connection;
    } catch (error) { connection.close(); throw error; }
    return db;
  }

  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  const storedSettings = (connection = db) => {
    const value = connection?.prepare("SELECT value FROM metadata WHERE key='settings'").get()?.value;
    return value ? JSON.parse(value) : cleanupDefaults;
  };
  const settings = (connection = db) => {
    const { actor, enabled } = storedSettings(connection);
    return { enabled: enabled === true && authorizeOwner?.(actor) === true };
  };
  const items = (connection = db) => connection?.prepare("SELECT data FROM items ORDER BY rowid DESC").all().map(({ data }) => JSON.parse(data)) ?? [];

  function statusFrom(connection, trustedHost = true) {
    const active = trustedHost && connection?.prepare("SELECT pid FROM lease WHERE singleton=1").get();
    const interrupted = !active || !liveProcess(active.pid);
    return { settings: trustedHost ? settings(connection) : cleanupDefaults,
      items: items(connection).filter((item) => item.asset?.identity?.host === host).map((item) => publicItem(interrupted &&
        (item.pending || ["approved", "auto_queued"].includes(item.state)) ?
        { ...item, state: "needs-review", reason: "上次操作中断，请核对资产与 Git 登记" } : item)) };
  }
  const audit = (id, event, detail = null) => db.prepare("INSERT INTO audit(at,id,event,detail) VALUES(?,?,?,?)").run(now(), id, event, detail);
  function save(item, event, detail) {
    db.prepare("INSERT INTO items VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(item.id, JSON.stringify(item));
    audit(item.id, event, detail);
  }

  // One host-wide lease also covers overlapping ancestor/descendant assets. An expired lease is never stolen from a live PID.
  async function leased(work) {
    database(true);
    const token = randomUUID();
    transaction(() => {
      const old = db.prepare("SELECT pid FROM lease WHERE singleton=1").get();
      if (old && liveProcess(old.pid)) fail(409, "本机回收操作正在运行");
      for (const item of items()) {
        if (!item.pending && !["auto_queued", "approved"].includes(item.state)) continue;
        save({ ...item, pending: null, state: "needs-review", reason: "上次操作中断，请核对资产与 Git 登记" }, "interrupted");
      }
      db.prepare("INSERT OR REPLACE INTO lease VALUES(1,?,?,?)").run(token, process.pid, now() + LEASE_TTL);
    });
    const renew = db.prepare("UPDATE lease SET expires=? WHERE singleton=1 AND token=? AND pid=? AND expires>?");
    let heartbeatError;
    const guard = () => {
      if (heartbeatError) throw heartbeatError;
      const at = now();
      if (renew.run(at + LEASE_TTL, token, process.pid, at).changes !== 1) fail(409, "本机资产租约已失效");
    };
    const heartbeat = setInterval(() => {
      try { guard(); }
      catch (error) { heartbeatError = error; clearInterval(heartbeat); }
    }, LEASE_TTL / 3);
    heartbeat.unref?.();
    try { return await work(guard); }
    finally {
      clearInterval(heartbeat);
      db.prepare("DELETE FROM lease WHERE token=? AND pid=?").run(token, process.pid);
    }
  }

  function owner(actor) {
    if (typeof actor !== "string" || authorizeOwner?.(actor) !== true) fail(403, "此操作需要本机 Owner");
  }

  function assertAvailable() {
    if (typeof inspect !== "function") fail(503, "本机资产复检证据未就绪");
  }

  function assetFrom(input) {
    const { identity, kind, projectId } = input ?? {};
    const file = identity?.path;
    const projectScoped = typeof projectId === "string" && projectId.length > 0;
    if (!kinds.has(kind) || (!projectScoped && !(kind === "backup" && projectId === null)) || identity?.host !== host || !canonical(file) ||
        typeof identity.dev !== "string" || !integerString.test(identity.dev) ||
        typeof identity.ino !== "string" || !integerString.test(identity.ino) ||
        typeof identity.digest !== "string" || !digestPattern.test(identity.digest) ||
        ((kind !== "backup" || identity.head !== null) && (typeof identity.head !== "string" || !gitHead.test(identity.head))))
      fail(409, "资产证据格式无效或属于另一台主机");
    if (protectedPaths.some((root) => overlap(file, root))) fail(409, "资产与受保护目录重叠");
    const relativeTree = path.relative(trees, file).split(path.sep);
    const relativeBackup = path.relative(backups, file).split(path.sep);
    const inWorktrees = file !== trees && isInside(file, trees);
    const artifact = inWorktrees && relativeTree.length >= 2 && artifactNames.has(path.basename(file));
    const backup = (file !== backups && isInside(file, backups) && relativeBackup.length === 1) ||
      (file !== home && isInside(file, home) && /^t3code\.backup-\d{10,13}$/.test(path.basename(file)));
    if (!(kind === "worktree" ? inWorktrees && [1, 2].includes(relativeTree.length) : kind === "artifact" ? artifact : backup))
      fail(409, "资产路径不在清理白名单");
    const { dev, ino, head, digest } = identity;
    return { kind, projectId, path: file, identity: { host, path: file, dev, ino, head, digest } };
  }

  function projectEligible({ kind, projectId }) {
    return (kind === "backup" && projectId === null) || eligibleProject?.(projectId) === true;
  }

  function assertProject(asset) {
    if (!projectEligible(asset)) fail(409, "资产不属于可清理的本机项目");
  }

  function automatic() {
    return authorizeAutomation() === true && settings().enabled;
  }

  const sameWorktree = (left, right) => left.kind === "worktree" && right.kind === "worktree" &&
    ["host", "path", "dev", "ino", "head"].every((key) => left.identity[key] === right.identity[key]);

  async function verify(item, location, phase, levels, restoring) {
    const { asset } = item;
    let evidence;
    try {
      evidence = await inspect({ path: location, originalPath: asset.path, kind: asset.kind,
        projectId: asset.projectId, host, phase });
    } catch {
      audit(item.id, "recheck", "unavailable");
      fail(409, "本机资产复检失败");
    }
    const expected = { host, projectId: asset.projectId, kind: asset.kind, path: location,
      dev: asset.identity.dev, ino: asset.identity.ino, head: asset.identity.head };
    const valid = evidence?.safe === true && levels.includes(evidence.level) &&
      Object.entries(expected).every(([key, value]) => evidence[key] === value) &&
      ((restoring && asset.kind === "worktree") || evidence.summary === asset.identity.digest) &&
      (asset.kind !== "worktree" || (canonical(evidence.repository) &&
        (!item.repository || item.repository === evidence.repository)));
    audit(item.id, "recheck", valid ? evidence.level : "blocked");
    if (!valid) fail(409, "实时复检未通过，资产身份、证据或安全条件已变化");
    return evidence;
  }

  function quarantinePath(item) {
    if (!uuid.test(item.id)) fail(409, "回收记录 ID 无效");
    return path.join(quarantine, item.id, path.basename(item.asset.path));
  }

  async function execute(item, operation, guard, actor) {
    assertAvailable();
    const asset = assetFrom(item.asset);
    assertProject(asset);
    const moving = operation === "quarantine";
    const restoring = operation === "restore";
    const location = moving ? asset.path : quarantinePath(item);
    const destination = moving ? quarantinePath(item) : restoring ? asset.path : null;
    let started = false;
    try {
      if (restoring && entry(destination)) fail(409, "原路径已占用，恢复已中止");
      const levels = actor ? ["green", "yellow"] : ["green"];
      guard();
      const evidence = await verify(item, location, moving ? "source" : "quarantined", levels, restoring);
      const repository = evidence.repository ?? null;
      const checkPermission = () => {
        guard();
        if (evidence.isCurrent && !evidence.isCurrent()) fail(409, "本机投影或工作区授权已变化");
        if (actor) owner(actor);
        else if (!automatic()) fail(409, "自动回收开关或项目授权已关闭");
        assertProject(asset);
        if (moving && actor && (item.approval?.actor !== actor || item.approval.expires <= now() ||
            !isDeepStrictEqual(item.approval.identity, asset.identity))) fail(409, "Owner 批复已过期或证据不匹配");
      };
      await evidence.refreshProjection?.();
      checkPermission();
      privateDirectory(quarantine);
      privateDirectory(path.dirname(moving ? destination : location));
      if (destination && entry(destination)) fail(409, "目的路径已占用");
      // Hold the host lease across asynchronous checks. Settings can change until the final guard.
      const checkMounts = (file, device) => runCleanupTask("mounts", { file, device }, { timeoutMs: 15_000 });
      await operateOnAsset(operation, asset, location, destination, repository, checkMounts, async (change) => {
        await evidence.refreshProjection?.();
        transaction(() => {
          checkPermission();
          item = { ...item, repository, pending: { operation, at: now() } };
          save(item, operation + "_started", actor ?? "automatic");
        });
        started = true;
        // The persisted intent fences settings changes until the child result is recorded.
        await change();
      });
      transaction(() => save({ ...item, pending: null, reason: null,
        state: moving ? "quarantined" : restoring ? "restored" : "purged",
        expiresAt: moving ? new Date(now() + 48 * HOUR).toISOString() : item.expiresAt,
        noticePending: moving,
      }, operation + "_completed", actor ?? "automatic"));
    } catch (error) {
      const reason = error.status ? error.message : "无法核验资产或完成操作";
      const state = !started && restoring ? item.state : "needs-review";
      transaction(() => save({ ...item, pending: null, state, reason }, operation + "_blocked", reason));
      fail(error.status ?? 409, reason);
    }
  }

  function queue(asset, actor) {
    const inUse = items().some((item) => !["purged", "restored"].includes(item.state) && overlap(item.asset.path, asset.path));
    if (inUse) fail(409, "资产与既有回收记录重叠");
    const item = { id: randomUUID(), asset, state: actor ? "approved" : "auto_queued", expiresAt: null,
      reason: null, noticePending: false, approval: actor ? { actor, identity: asset.identity, expires: now() + APPROVAL_TTL } : null };
    transaction(() => save(item, item.state, actor ?? "automatic"));
    return item;
  }

  function updateSettings(patch, actor) {
    owner(actor);
    const { enabled } = patch ?? {};
    if (typeof enabled !== "boolean") fail(400, "清理开关无效");
    if (enabled) assertAvailable();
    database(true);
    transaction(() => {
      const lease = db.prepare("SELECT pid FROM lease WHERE singleton=1").get();
      if (lease && liveProcess(lease.pid) && items().some((item) => item.pending)) fail(409, "本机回收操作正在运行");
      const next = JSON.stringify({ actor, enabled });
      db.prepare("INSERT OR REPLACE INTO metadata VALUES ('settings',?)").run(next);
      audit(null, "settings", next);
    });
  }

  return {
    close() { db?.close(); db = undefined; },
    status() {
      if (typeof inspect === "function") return statusFrom(database(false));
      checkLedgerLocation();
      if (!entry(ledgerFile)) return statusFrom(null);
      const directory = entry(ledgerRoot);
      if (!directory?.isDirectory() || directory.uid !== BigInt(process.getuid()) || (directory.mode & 0o077n))
        fail(409, "清理账本须位于本机用户的私有目录");
      checkLedgerFiles();
      return sqliteEvidence(ledgerFile, (snapshot) => {
        const owner = snapshot.prepare("SELECT value FROM metadata WHERE key='host'").get();
        if (owner && owner.value !== host) fail(409, "清理账本属于另一台主机");
        // Legacy ledgers may lack host metadata. Only show rows whose identities name this host.
        return statusFrom(snapshot, Boolean(owner));
      });
    },
    updateSettings,
    async approve(input, actor) {
      owner(actor);
      assertAvailable();
      const asset = assetFrom(input);
      assertProject(asset);
      await leased((guard) => execute(queue(asset, actor), "quarantine", guard, actor));
    },
    async restore(id, actor) {
      owner(actor);
      assertAvailable();
      await leased((guard) => {
        const item = items().find((row) => row.id === id && ["quarantined", "needs-review"].includes(row.state));
        if (!item) fail(409, "资产当前无法恢复");
        return execute(item, "restore", guard, actor);
      });
    },
    async release(id, actor, confirmed) {
      owner(actor);
      if (confirmed !== true) fail(400, "立即释放需要二次确认");
      assertAvailable();
      await leased((guard) => {
        const item = items().find((row) => row.id === id && row.state === "quarantined");
        if (!item) fail(409, "资产当前无法释放");
        return execute(item, "release", guard, actor);
      });
    },
    async run(candidates = []) {
      database(false);
      if (!automatic() || typeof inspect !== "function") return;
      return await leased(async (guard) => {
        if (!automatic()) return;
        const recorded = items();
        const due = recorded.filter((item) => item.state === "quarantined" && projectEligible(item.asset) &&
          Number.isFinite(Date.parse(item.expiresAt)) && Date.parse(item.expiresAt) <= now());
        const occupied = recorded.filter((item) => !["purged", "restored"].includes(item.state));
        const restored = recorded.filter((item) => item.state === "restored");
        const lastEvent = db.prepare("SELECT event FROM audit WHERE id=? ORDER BY seq DESC LIMIT 1");
        const queued = [];
        for (const candidate of candidates) {
          if (candidate?.grade !== "green" || !projectEligible(candidate)) continue;
          try {
            const asset = assetFrom(candidate);
            if (restored.some((item) => sameWorktree(item.asset, asset) || isDeepStrictEqual(item.asset.identity, asset.identity))) continue;
            const conflicts = occupied.filter((other) => overlap(other.asset.path, asset.path));
            if (conflicts.length === 0) queued.push({ asset });
            else if (conflicts.length === 1) {
              const [retry] = conflicts;
              if (asset.kind === "backup" || retry.state !== "needs-review" || retry.pending ||
                  !isDeepStrictEqual(retry.asset, asset) || lastEvent.get(retry.id)?.event !== "quarantine_blocked" ||
                  queued.some(({ retry: queuedRetry }) => queuedRetry?.id === retry.id)) continue;
              const source = entry(asset.path);
              if (!source?.isDirectory() || String(source.dev) !== asset.identity.dev || String(source.ino) !== asset.identity.ino ||
                  entry(quarantinePath(retry))) continue;
              queued.push({ asset, retry });
              continue;
            } else continue;
            occupied.push({ asset });
          } catch { audit(null, "candidate_skipped", "资产证据格式或路径无效"); }
        }
        for (const [entries, operation] of [[due, "release"], [queued, "quarantine"]]) {
          for (const value of entries) {
            if (!automatic()) return;
            if (!projectEligible(value.asset)) continue;
            guard();
            try {
              if (value.retry) audit(value.retry.id, "quarantine_retried", "automatic");
              const item = operation === "release" ? value : value.retry ?? queue(value.asset);
              await execute(item, operation, guard);
            }
            catch (error) { if (error.status !== 409) throw error; }
          }
        }
      });
    },
  };
}
