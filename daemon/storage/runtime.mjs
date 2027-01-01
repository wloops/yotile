import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { SQLiteAdapter, storageError } from "./sqlite-adapter.mjs";
import { Repository, digest, protectCredential } from "./repository.mjs";
import { readTree } from "./migration.mjs";
import { assertDisjoint, materializeDisk } from "./materializer.mjs";
import { createSnapshotBackup, followSnapshot } from "./snapshot-backup.mjs";
import { HubClient, offline } from "../hub-client.mjs";
export { offline as replicaOffline };

export function sqliteMode(env = process.env) {
  const chosen = env.YOTILE_BOTS_MODE ?? "standalone";
  if (chosen === "snapshot-follower" && env.YOTILE_BOTS_HUB_URL) return "agent";
  if (!["standalone", "hub", "agent", "snapshot-follower"].includes(chosen)) throw new TypeError("Invalid YOTILE_BOTS_MODE");
  return chosen;
}

export function sqlitePath(mode, env = process.env, publicRoot = env.YOTILE_BOTS_DIR ?? path.join(os.homedir(), ".yotile/bots")) {
  const directory = path.dirname(path.resolve(publicRoot));
  const cache = mode === "agent" || mode === "snapshot-follower";
  const explicit = cache ? env.YOTILE_BOTS_CACHE_PATH ?? env.YOTILE_BOTS_DB_PATH : env.YOTILE_BOTS_DB_PATH;
  if (explicit != null) return path.resolve(explicit);
  const basename = cache ? "hub-cache.db" : "yotile.db";
  const filename = path.join(directory, basename);
  const standardDirectory = path.resolve(os.homedir(), ".yotile");
  if (directory !== standardDirectory && !fs.existsSync(filename) && fs.existsSync(path.join(standardDirectory, basename))) {
    const option = cache ? "YOTILE_BOTS_CACHE_PATH" : "YOTILE_BOTS_DB_PATH";
    throw storageError(409, "Custom YOTILE_BOTS_DIR would use a new SQLite database while the standard database exists. Set " + option + " explicitly.");
  }
  return filename;
}

// The compatibility tree is private to a daemon process, with a serialized request boundary.
// Existing validators edit this tree. Only a successful operation is committed and projected.
export function createStorageRuntime({ publicRoot, localStateFile, env = process.env, canPublish }) {
  const mode = sqliteMode(env);
  protectCredential(env.YOTILE_BOTS_HUB_TOKEN);
  const replica = mode === "agent" || mode === "snapshot-follower";
  const filename = sqlitePath(mode, env, publicRoot);
  assertDisjoint(filename, publicRoot);
  assertDisjoint(filename, localStateFile);
  const hasLegacy = fs.existsSync(publicRoot) && !fs.existsSync(path.join(publicRoot, ".yotile-projection.json")) && readTree(publicRoot).length > 0;
  if (hasLegacy && (replica || !fs.existsSync(filename))) throw storageError(409, replica ?
    "Replica projection requires a new Bot directory or an existing SQLite projection" :
    "Existing Bot data requires a verified migrate-v2-sqlite --execute before startup");
  const sqlite = new SQLiteAdapter(filename);
  const repo = new Repository(sqlite);
  if (replica && repo.get("meta", "initialized")) { repo.close(); throw storageError(409, "Replica cache cannot use an authoritative database"); }
  if (!replica && repo.get("meta", "upstreamRevision")) { repo.close(); throw storageError(409, "Authoritative mode requires a separate database"); }
  const work = fs.mkdtempSync(path.join(path.dirname(filename), ".yotile-runtime-"));
  const root = path.join(work, "bots");
  let projectedDocumentRevision = -1, publishedRevision = -1, workingDigest = null, projectedSnapshot = null, originRevision = repo.get("meta", "upstreamRevision")?.value;
  let queue = Promise.resolve(), lastFollowerSync = null, followerSnapshot = null, followerError = null, projectionError = null;
  let closed = false, followerTimer, following, notify, renderAgents, projections, reconcileTimer, afterProjection;
  const context = new AsyncLocalStorage();
  const compat = env.YOTILE_BOTS_COMPAT_MIRROR !== "0";
  let repoView = repo;
  if (replica) repoView = new Repository(new SQLiteAdapter(filename, { readOnly: true }));

  if (!replica && !repo.get("meta", "initialized") && hasLegacy) {
    repo.close(); fs.rmSync(work, { recursive: true, force: true });
    throw storageError(409, "Existing Bot data requires a verified migrate-v2-sqlite --execute before startup");
  }
  if (!replica && !repo.get("meta", "initialized")) repo.changeDocuments({ actor: "migration:bootstrap", initialize: true });

  function project(snapshot = repoView.snapshot()) {
    try {
      fs.mkdirSync(publicRoot, { recursive: true, mode: 0o700 });
      if (!replica || originRevision != null) {
        materializeDisk(repoView, publicRoot, { includeCompatMirror: compat, agentsFor: renderAgents,
          additional: projections?.(), adoptExisting: !replica, snapshot });
      }
      projectionError = null;
    } catch (error) {
      projectionError = "SQLite committed, but runtime projection could not be updated";
      throw storageError(503, projectionError, "PROJECTION_FAILED");
    }
  }

  function reconcile({ force = false } = {}) {
    const snapshot = repoView.snapshot({ knownDocumentRevision: force || projectionError ? undefined : projectedDocumentRevision });
    if (!snapshot.documents) snapshot.documents = projectedSnapshot.documents;
    const { revision: next, documentRevision } = snapshot;
    if (!force && documentRevision === projectedDocumentRevision && !projectionError) {
      if (!replica && publishedRevision !== next) backup?.schedule();
      publishedRevision = next;
      projectedSnapshot = snapshot;
      return snapshot;
    }
    materializeDisk(repoView, root, { includeCompatMirror: true, snapshot });
    const files = readTree(root, { protect: false });
    workingDigest = new Map(files.map((file) => [file.key, file.digest]));
    projectedDocumentRevision = documentRevision;
    projectedSnapshot = snapshot;
    project(snapshot);
    if (afterProjection) {
      try { afterProjection(); }
      catch { projectionError = "SQLite committed, but host state projection could not be updated"; throw storageError(503, projectionError, "PROJECTION_FAILED"); }
    }
    afterProjection = null;
    if (publishedRevision !== -1 && publishedRevision !== next && !replica) {
      backup?.schedule();
      notify?.();
    }
    publishedRevision = next;
    return snapshot;
  }

  function enqueue(action) {
    const result = context.exit(() => queue.then(() => {
      if (closed) throw storageError(503, "Storage is shutting down");
      return action();
    }));
    queue = result.catch(() => {});
    return result;
  }

  function rollbackWorktree() {
    fs.rmSync(root, { recursive: true, force: true });
    reconcile({ force: true });
  }

  function commitWorktree(base, actor, operation, runtime = [], expectedAuthorizationRevision, writeAutomation) {
    const files = readTree(root, { protect: false });
    const live = new Set(files.map(({ key }) => key));
    const changes = files.filter((doc) => workingDigest.get(doc.key) !== doc.digest);
    const remove = projectedSnapshot.documents.filter(({ key }) => workingDigest.has(key) && !live.has(key)).map(({ key }) => key);
    if (changes.length || remove.length || operation || runtime.length || writeAutomation)
      repo.changeDocuments({ changes, remove, expectedRevision: expectedAuthorizationRevision === undefined ? base : undefined, expectedAuthorizationRevision, actor, operation, runtime, automation: writeAutomation });
  }

  function assertFreshAuthorization() {
    const request = context.getStore();
    if (request?.active && repoView.latestAuthorizationRevision() !== request.authorizationRevision)
      throw storageError(409, "CONTEXT_OR_ACL_STALE", "CONTEXT_OR_ACL_STALE");
  }

  function transact(action, { actor = "daemon:local", writes = false, expectedRevision, automation = false, ok = () => true, onAbort, operation, afterCommit, runtime, writeAutomation } = {}) {
    if (context.getStore()?.active) {
      assertFreshAuthorization();
      return action();
    }
    return enqueue(async () => {
      const baseline = reconcile();
      const base = baseline.revision;
      if (expectedRevision !== undefined && baseline.documentRevision !== expectedRevision) throw storageError(409, "Hub snapshot changed", "VERSION_CONFLICT");
      let committed = false;
      const request = { active: true, writes, tasks: [], authorizationRevision: baseline.authorizationRevision };
      try {
        const result = await context.run(request, () => {
          assertFreshAuthorization();
          return action();
        });
        request.active = false;
        if (!ok(result)) {
          if (writes) { onAbort?.(); rollbackWorktree(); }
          return result;
        }
        if (writes) {
          if (replica) throw offline();
          commitWorktree(base, typeof actor === "function" ? actor() : actor, operation, runtime?.(), automation ? baseline.authorizationRevision : undefined, writeAutomation);
          committed = true;
          afterProjection = () => {
            afterCommit?.();
            for (const task of request.tasks) context.exit(task);
          };
          try { reconcile({ force: true }); }
          catch (error) {
            // The mutation is durable. Keep its receipt and retry projections on the next reconciliation.
            if (error.code !== "PROJECTION_FAILED") projectionError = "SQLite committed, but its compatibility projection requires repair";
          }
        }
        if (!writes) {
          afterCommit?.();
          for (const task of request.tasks) context.exit(task);
        }
        return result;
      } catch (error) {
        request.active = false;
        if (writes && !committed) { onAbort?.(); rollbackWorktree(); }
        throw error;
      }
    });
  }

  function applySnapshot(files, upstreamRevision) {
    return enqueue(() => {
      if (originRevision !== String(upstreamRevision) ||
          digest(JSON.stringify(files.map(({ key, digest }) => [key, digest]).sort())) !== repo.get("meta", "upstreamDigest")?.value) {
        repo.replaceSnapshot(files, { actor: mode === "agent" ? "snapshot:hub" : "snapshot:follower", upstreamRevision });
      }
      const first = originRevision == null;
      originRevision = String(upstreamRevision);
      reconcile({ force: first });
    });
  }

  const backupDir = path.resolve(env.YOTILE_BOTS_BACKUP_DIR ?? path.join(path.dirname(filename), "backups"));
  const snapshotDir = env.YOTILE_BOTS_SNAPSHOT_DIR ? path.resolve(env.YOTILE_BOTS_SNAPSHOT_DIR) : undefined;
  if (snapshotDir && !replica) assertDisjoint(snapshotDir, publicRoot);
  if (!replica) assertDisjoint(backupDir, publicRoot);
  const backup = mode === "hub" ? createSnapshotBackup({ repo, directory: backupDir, outDir: snapshotDir,
    remote: env.YOTILE_BOTS_SNAPSHOT_REMOTE, ref: env.YOTILE_BOTS_SNAPSHOT_REF,
    preserveGit: env.YOTILE_BOTS_SNAPSHOT_PRESERVE_GIT === "1" || Boolean(env.YOTILE_BOTS_SNAPSHOT_REMOTE), canPublish }) : null;
  const client = mode === "agent" ? new HubClient({ url: env.YOTILE_BOTS_HUB_URL, token: env.YOTILE_BOTS_HUB_TOKEN,
    onSnapshot: applySnapshot }) : null;
  const followerInterval = Number(env.YOTILE_BOTS_SNAPSHOT_POLL_MS ?? 60_000);
  if (mode === "snapshot-follower" && (!Number.isSafeInteger(followerInterval) || followerInterval < 100))
    throw new TypeError("Invalid snapshot polling interval");

  function follow() {
    if (!following) {
      following = followSnapshot(repo, { source: snapshotDir, remote: env.YOTILE_BOTS_SNAPSHOT_REMOTE,
        ref: env.YOTILE_BOTS_SNAPSHOT_REF, tempDirectory: work, apply: applySnapshot }).then((result) => {
        lastFollowerSync = Date.now(); followerSnapshot = result; followerError = null; return result;
      }).catch((error) => {
        followerError = "Snapshot follower could not verify or read its source";
        throw error;
      }).finally(() => { following = null; });
    }
    return following;
  }

  function status() {
    const remote = client?.status() ?? (replica ? { degraded: !lastFollowerSync || Boolean(followerError), readOnly: true } :
      { degraded: Boolean(projectionError), readOnly: false });
    return { storage: "sqlite", mode, ...repoView.status(), ...remote, ...(originRevision != null ? { latestRevision: Number(originRevision) } : {}),
      lastBackup: backup?.status().lastBackup ?? null, ...(projectionError ? { projectionError } : {}) };
  }

  function managementStatus() {
    const backupStatus = backup?.overview();
    const info = status();
    const active = repoView.activeCounts();
    const activeDevices = mode === "agent" ? info.upstream?.activeDeviceCount ?? null : active.active_hub_devices;
    return { ...info, counts: { ...info.counts, active_bots: active.active_bots, active_hub_devices: activeDevices },
      lastBackup: undefined, backups: backupStatus?.backups ?? null,
      snapshot: backupStatus?.snapshot ?? (mode === "snapshot-follower" ? {
        configured: Boolean(snapshotDir || env.YOTILE_BOTS_SNAPSHOT_REMOTE),
        remoteState: followerError ? "error" : lastFollowerSync ? "pulled" : "pending", ...followerSnapshot,
      } : null), lastSnapshotError: backupStatus?.lastError ?? followerError, lastFollowerSync };
  }

  function syncStatus() {
    const { lastBackup, lastError, running } = backup?.status() ?? {};
    const { hubUrl, upstream, lastBackup: _privateBackup, ...info } = status();
    return { enabled: mode !== "standalone", remote: "", autoSync: mode !== "standalone", conflict: null,
      state: (running || following) ? "syncing" : "idle", lastSyncAt: lastBackup?.at || lastFollowerSync ?
        new Date(lastBackup?.at ?? lastFollowerSync).toISOString() : null, lastError: lastError ?? followerError ?? projectionError,
      ...info };
  }

  reconcile();
  return {
    root, repo: repoView, filename, mode, replica, client, status, managementStatus, transact, assertFreshAuthorization,
    detach: (action) => context.exit(action),
    activeWrite: () => Boolean(context.getStore()?.active && context.getStore().writes),
    authorizationRevision: () => context.getStore()?.authorizationRevision ?? repoView.latestAuthorizationRevision(),
    refreshProjection: () => enqueue(reconcile),
    deferAfterCommit(action) { context.getStore().tasks.push(action); },
    async verifyConnectivity() {
      if (client) await client.refresh();
      if (replica && (status().degraded || status().readOnly)) throw offline();
    },
    commit(action, actor) {
      const run = context.getStore();
      if (replica) throw offline();
      if (run?.active && run.writes) {
        assertFreshAuthorization();
        return action();
      }
      if (run?.active) throw storageError(409, "Cannot commit inside a read-only operation");
      return transact(action, { writes: true, actor });
    },
    setProjection(renderer, files) { renderAgents = renderer; projections = files; project(); },
    onChange(callback) { notify = callback; },
    get upstreamRevision() { return originRevision == null ? null : Number(originRevision); },
    async start(options) {
      if (client) await client.start(options);
      if (mode === "snapshot-follower") {
        await follow().catch(() => {});
        followerTimer = setInterval(() => { void follow().catch(() => {}); }, followerInterval).unref();
      }
      if (mode === "hub") backup.schedule();
      if (!replica) reconcileTimer = setInterval(() => { void enqueue(reconcile).catch(() => {}); }, 1000).unref();
    },
    syncEngine: {
      status: syncStatus,
      withStableWorktree: (action) => Promise.resolve(transact(action)),
      async sync() {
        if (client) await client.refresh();
        else if (mode === "snapshot-follower") await follow();
        else if (backup) await backup.sync();
        return syncStatus();
      },
      close() {
        closed = true;
        client?.close(); backup?.close(); clearInterval(followerTimer); clearInterval(reconcileTimer);
        void queue.finally(() => {
          if (replica) repoView.close();
          repo.close(); fs.rmSync(work, { recursive: true, force: true });
        });
      },
    },
  };
}

const roomRoute = /^\/bots\/rooms\/[a-f0-9-]{36}\/(?:lanes\/[a-f0-9-]{36}|prepare-turn)$/;
export const threadFocusRoute = /^\/bots\/([a-f0-9-]{36})\/thread-focus$/;
export const textRevisionRoute = /^\/bots\/revisions\/([a-f0-9-]{36})\/(preview|rollback)$/;
export const deliveryRoute = /^\/bots\/(?:projects\/([a-f0-9-]{36})\/delivery-runs|delivery-runs(?:\/([a-f0-9-]{36})(?:\/(approve-fix|record-progress|approve-release|complete|cancel|sync-tracker))?)?)$/;
export function requestStorageEffect(method, url) {
  const p = new URL(url, "http://localhost").pathname;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return "read";
  if (p === "/bots/sync") return "sync";
  if (p === "/bots/storage/snapshot") return "snapshot";
  if (threadFocusRoute.test(p) || textRevisionRoute.test(p) || deliveryRoute.test(p) ||
      /^\/bots\/storage\/devices\/[a-f0-9-]{36}\/revoke$/.test(p)) return "control";
  if (p.startsWith("/bots/device/")) return "device";
  if (roomRoute.test(p) || p.startsWith("/bots/kernel/freezes/") || p === "/bots/context/ack" || /^\/bots\/[a-f0-9-]{36}\/(?:turn|memory\/sleep\/preview)$/.test(p)) return "context";
  if (p === "/bots/match-projects" || /^\/bots\/(?:engines|maintenance)\//.test(p) ||
      /^\/bots\/[a-f0-9-]{36}\/(?:memory\/sleep\/config$|pipelines\/|routines\/[a-f0-9-]{36}\/run$)/.test(p) ||
      /^\/bots\/projects\/[a-f0-9-]{36}\/bindings\//.test(p)) return "host";
  return "data";
}

export function safeRelayRequest(request) {
  if (!request || !["GET", "POST", "PATCH", "PUT", "DELETE"].includes(request.method) ||
      typeof request.url !== "string" || request.url.length > 8192 || !/^\/bots(?:\/|\?|$)/.test(request.url) ||
      /[\\\x00-\x20]/.test(request.url) || typeof request.body !== "string" || request.body.length > 22_000_000 ||
      typeof request.authorization !== "string" || request.authorization.length > 500 ||
      (request.authorization && !/^(?:YotileDevice [a-zA-Z0-9+/= -]+|Bearer [A-Za-z0-9._~-]+)$/.test(request.authorization)))
    throw storageError(400, "Invalid delegated Bot request");
  const raw = Buffer.from(request.body, "base64");
  if (raw.toString("base64") !== request.body) throw storageError(400, "Invalid delegated request body");
  let pathname;
  try { pathname = new URL(request.url, "http://localhost").pathname; }
  catch { throw storageError(400, "Invalid delegated Bot path"); }
  const effect = requestStorageEffect(request.method, pathname);
  const readable = request.method === "GET" && (pathname === "/bots/device/challenge" || pathname === "/bots/search" || pathname === "/bots/kernel/freezes" ||
    pathname === "/bots/revisions" || threadFocusRoute.test(pathname) || textRevisionRoute.test(pathname) || deliveryRoute.test(pathname) ||
    /^\/bots\/rooms(?:\/[a-f0-9-]{36}(?:\/(?:media\/[^/]+|events))?)?$/.test(pathname));
  const control = effect === "control" && (threadFocusRoute.test(pathname) || textRevisionRoute.test(pathname) || deliveryRoute.test(pathname));
  if ((effect !== "data" && effect !== "context" && !control && !readable) ||
      typeof request.contentType !== "string" || !["", "application/json"].includes(request.contentType.split(";")[0])) throw storageError(403, "This route is local to the host");
  return { raw, effect, pathname };
}
