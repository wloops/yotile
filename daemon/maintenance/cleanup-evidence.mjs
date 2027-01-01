import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { t3DatabasePath } from "../kernel/t3-receipt-observer.mjs";
import { isInside } from "./disk-check.mjs";
import { canonical, entry, sqliteEvidence, sqliteRevision } from "./cleanup-sqlite.mjs";
import { directories, gitMetadata, gitState, inventory, projectMain, repositoryMarker, reverseDependencies } from "./cleanup-git.mjs";
import { hotBackups, inspectDatabase, processReferences, processUses, recoveryPoint } from "./cleanup-recovery.mjs";
import { summarizeCleanupAsset } from "./cleanup-report.mjs";

const DAY = 86_400_000;
const terminal = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
const waits = new Set(["settlement_window", "upgrade_window"]);
const ephemeral = new Set([".git", "node_modules", "dist"]);
const ownOrigin = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)wloops\/yotile(?:\.git)?\/?$/i;
const backupName = /^t3code\.backup-\d{10,13}$/;
const phaseBackupName = /^phase[23]-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
const migrationName = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:\.\d{3})?Z(?:[-.][\w.-]+)?$/;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const present = (file) => Boolean(entry(file));
const refs = (files, root) => files.some((file) => isInside(file, root) || isInside(root, file));
const time = (value) => typeof value === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const components = (file, root) => path.relative(root, file).split(path.sep);
const sorted = (items) => items.sort((a, b) => a.path.localeCompare(b.path));

function localProjection(file) {
  return sqliteEvidence(file, (db, _wal, revision) => {
    const projects = db.prepare("SELECT project_id AS projectId, workspace_root AS path, archived_at AS archivedAt, " +
      "deleted_at AS deletedAt FROM projection_projects ORDER BY project_id").all();
    const threads = db.prepare("SELECT thread_id AS threadId, project_id AS projectId, archived_at AS archivedAt, deleted_at AS deletedAt, " +
      "json_extract(payload_json, '$.worktreePath') AS worktreePath, json_extract(payload_json, '$.settledOverride') AS settledOverride, " +
      "json_extract(payload_json, '$.settledAt') AS settledAt, json_extract(payload_json, '$.unsettledAt') AS unsettledAt " +
      "FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL ORDER BY thread_id").all();
    const runs = db.prepare("SELECT thread_id AS threadId, run_id AS runId, status FROM orchestration_v2_projection_runs ORDER BY thread_id, ordinal, run_id").all();
    const byThread = new Map();
    for (const run of runs) {
      if (!byThread.has(run.threadId)) byThread.set(run.threadId, []);
      byThread.get(run.threadId).push({ runId: run.runId, status: run.status });
    }
    for (const thread of threads) {
      if (!path.isAbsolute(thread.worktreePath)) throw new Error("invalid projected worktree path");
      thread.runs = byThread.get(thread.threadId) ?? [];
    }
    return { projects, threads, revision };
  });
}

function matchingThreads(threads, original, actual) {
  return threads.filter(({ worktreePath }) => {
    if (!worktreePath) return false;
    if (isInside(worktreePath, original) || isInside(worktreePath, actual)) return true;
    try {
      const real = fs.realpathSync.native(worktreePath);
      return isInside(real, original) || isInside(real, actual);
    } catch { return false; }
  }).map((thread) => {
    const settledAt = time(thread.settledAt), reopenedAt = time(thread.unsettledAt);
    const settled = thread.settledOverride !== "active" && [null, "settled"].includes(thread.settledOverride) &&
      Number.isFinite(settledAt) && (thread.unsettledAt == null || reopenedAt < settledAt);
    return { ...thread, settled, activeRun: thread.runs.some(({ status }) => !terminal.has(status)) };
  });
}

function config({ home = os.homedir(), host, now = Date.now, env = process.env } = {}) {
  home = fs.realpathSync.native(home);
  const t3File = t3DatabasePath(home, env);
  const t3Root = path.dirname(path.dirname(t3File));
  const yotile = path.join(home, ".yotile");
  const authority = path.resolve(env.YOTILE_BOTS_DB_PATH ?? path.join(yotile, "yotile.db"));
  const replica = path.resolve(env.YOTILE_BOTS_CACHE_PATH ?? path.join(yotile, "hub-cache.db"));
  const snapshot = env.YOTILE_BOTS_SNAPSHOT_DIR && path.resolve(env.YOTILE_BOTS_SNAPSHOT_DIR);
  const protectedPaths = new Map([[authority, "authoritative_database"], [replica, "readonly_snapshot"], [t3File, "authoritative_database"]]);
  if (snapshot) protectedPaths.set(snapshot, "readonly_snapshot");
  for (const [file, reason] of protectedPaths) {
    if (entry(file)) protectedPaths.set(fs.realpathSync.native(file), reason);
  }
  const environmentFile = path.join(path.dirname(t3File), "environment-id");
  const localHost = entry(environmentFile)?.isFile() ? fs.readFileSync(canonical(environmentFile), "utf8").trim() : null;
  return { host: localHost || null, requestedHost: host ?? localHost, t3File, root: path.join(t3Root, "worktrees"),
    backupRoot: path.join(home, ".yotile-v2-migration-backups"), quarantine: path.join(yotile, "cleanup/quarantine"),
    hotDir: path.resolve(env.YOTILE_BOTS_BACKUP_DIR ?? path.join(path.dirname(authority), "backups")),
    protectedPaths, authority, now: typeof now === "function" ? now() : now };
}

async function scanContext(options, request, readProcesses) {
  const settings = config(options);
  const { host, root, backupRoot, quarantine, t3File } = settings;
  const issues = [];
  let projection = { projects: [], threads: [] }, validProjection = false;
  try {
    if (!host || host !== settings.requestedHost) throw new Error("local T3 environment mismatch");
    projection = localProjection(t3File);
    validProjection = true;
  } catch (error) { issues.push("local T3 projection: " + error.message); }

  const trees = new Set(), bases = new Set(), repositories = new Map(), contents = new Map(), backupPaths = new Map();
  let graphComplete = validProjection;
  function readDirs(folder) {
    try { return directories(folder); }
    catch { graphComplete = false; issues.push("directory inventory unavailable: " + folder); return []; }
  }
  function addInventory(file, stopAt) {
    if (contents.has(file)) return;
    try {
      const data = inventory(file, { stopAt });
      contents.set(file, data);
      for (const repo of data.repositories) if (!repositories.has(repo)) repositories.set(repo, null);
    } catch { graphComplete = false; issues.push("asset inventory unavailable: " + file); }
  }
  for (const bucket of readDirs(root)) {
    if (entry(bucket)?.isSymbolicLink() || repositoryMarker(bucket)) trees.add(bucket);
    else for (const file of readDirs(bucket)) trees.add(file);
  }
  for (const workspace of projection.projects) {
    try {
      if (workspace.deletedAt != null && !entry(workspace.path)) continue;
      canonical(workspace.path);
      bases.add(workspace.path);
    } catch { graphComplete = false; issues.push("project path unavailable: " + workspace.projectId); }
  }
  for (const { worktreePath } of projection.threads) {
    if (worktreePath && entry(worktreePath)?.isDirectory() && !isInside(worktreePath, root) && !isInside(worktreePath, quarantine))
      bases.add(fs.realpathSync.native(worktreePath));
  }
  for (const file of readDirs(backupRoot)) backupPaths.set(file, "migration");
  // An upgrade can leave its backup inside the checkout or directly beside it.
  // Sibling discovery does not confer project ownership on the backup.
  const backupParents = new Set([...bases, ...trees, ...[...bases].map((base) => path.dirname(base))]);
  for (const folder of backupParents) {
    for (const file of readDirs(folder)) if (backupName.test(path.basename(file))) backupPaths.set(file, "upgrade");
  }
  for (const bucket of readDirs(quarantine)) for (const child of readDirs(bucket)) addInventory(child);
  if (request?.phase === "quarantined" && request.kind !== "artifact") addInventory(request.path);
  const separate = new Set([...trees, ...backupPaths.keys(), root, quarantine]);
  for (const base of bases) addInventory(base, separate);
  for (const file of [...trees, ...backupPaths.keys()]) addInventory(file, new Set([...backupPaths.keys()].filter((other) => other !== file)));
  // Registered worktrees may live outside the T3 managed root. They still contribute reverse references.
  for (const [repo] of repositories) {
    try {
      const info = await gitMetadata(repo);
      repositories.set(repo, info);
      for (const tree of info.worktrees) {
        if (!repositories.has(tree.path) && !tree.prunable && entry(tree.path)?.isDirectory()) addInventory(tree.path);
      }
    } catch { graphComplete = false; issues.push("Git metadata unavailable: " + repo); }
  }
  const projects = await Promise.all(projection.projects.filter(({ deletedAt }) => deletedAt == null).map(async (project) => {
    let main = null;
    try { if (repositories.get(project.path)) main = await projectMain(project.path); } catch { /* no verified origin */ }
    return { ...project, main, eligible: false };
  }));
  const eligible = projects.filter((project) => !project.archivedAt && ownOrigin.test(project.main?.origin ?? ""));
  if (eligible.length === 1) eligible[0].eligible = true;
  else if (validProjection) issues.push("expected exactly one registered yotile-bots project");
  let recovery = { keep: 14, count: 0, usableCount: 0, latest: null, hotBackups: [], points: [] };
  try { recovery = hotBackups(settings.hotDir); }
  catch { issues.push("rolling backup inventory unavailable"); }
  if (entry(settings.authority)?.isFile()) recovery.authority = inspectDatabase(settings.authority);
  for (const [file, type] of backupPaths) {
    if (type !== "migration") continue;
    try { recovery.points.push(recoveryPoint(file)); }
    catch { issues.push("migration recovery point unavailable: " + file); }
  }
  return { ...settings, trees, repositories, projects, threads: projection.threads, contents, backupPaths, issues, recovery, projection,
    gitStates: new Map(),
    graphComplete, validProjection, processes: await readProcesses() };
}

function projectionStillValid({ t3File, projection }, verified) {
  try {
    if (sqliteRevision(t3File) === projection.revision) return true;
    if (verified) return false;
    const current = localProjection(t3File);
    return isDeepStrictEqual(current.projects, projection.projects) && isDeepStrictEqual(current.threads, projection.threads);
  } catch { return false; }
}

function makeAsset(kind, file, project) {
  return { kind, projectId: project?.projectId ?? null, path: file, bytes: null, grade: "green", approvable: false,
    reasons: [], evidence: { threads: [], git: null, nested: [], reverseDependencies: [], recovery: null }, identity: null };
}

function reason(asset, code, grade = "red") {
  if (!asset.reasons.some((item) => item.code === code)) asset.reasons.push({ code, grade });
  if (grade === "red" || asset.grade === "green") asset.grade = grade;
}

function finish(context, asset, original, proof, head = null) {
  try {
    const stat = entry(canonical(asset.path));
    if (!stat.isDirectory()) throw new Error("expected directory");
    if (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) !== 0n) reason(asset, "unsafe_path_owner");
    const dev = String(stat.dev), ino = String(stat.ino);
    asset.identity = { host: context.host, path: asset.path, dev, ino, head,
      digest: digest([context.host, asset.projectId, asset.kind, original, dev, ino, head, proof]) };
  } catch { reason(asset, "unsafe_path"); }
  asset.approvable = asset.grade === "yellow" && asset.reasons.every(({ code }) => waits.has(code));
  return asset;
}

function checkScope(context, asset, original) {
  const file = asset.path;
  if (!context.validProjection) reason(asset, "local_projection_unavailable");
  if (!context.graphComplete) reason(asset, "git_reference_scan_incomplete");
  for (const [target, protection] of context.protectedPaths) {
    if (refs([target], file) || refs([target], original)) reason(asset, protection);
  }
  const reverse = reverseDependencies(file, [...context.repositories.values()].filter(Boolean));
  asset.evidence.reverseDependencies = reverse;
  if (reverse.length) reason(asset, "git_reverse_dependency");
  if (processUses(file, context.processes)) reason(asset, "asset_busy");
  if (!context.processes.verified) reason(asset, "process_visibility_unverified", "yellow");
}

function checkThreads(context, asset, original, actual) {
  const threads = matchingThreads(context.threads, original, actual);
  asset.evidence.threads = threads;
  if (!threads.length || threads.some((thread) => thread.projectId !== asset.projectId)) reason(asset, "thread_ownership_unknown");
  if (threads.some(({ settled, settledAt }) => !settled || time(settledAt) > context.now)) reason(asset, "thread_unsettled");
  if (threads.some(({ activeRun }) => activeRun)) reason(asset, "thread_has_active_run");
  if (threads.some(({ settled, settledAt }) => settled && context.now - time(settledAt) <= 7 * DAY))
    reason(asset, "settlement_window", "yellow");
}

function gradeGit(asset, state) {
  if (state.tracked.length || state.untracked.length || state.hiddenChanges) reason(asset, "uncommitted_changes");
  if (state.merge === "unmerged") reason(asset, "unmerged_head");
  if (state.merge === "possible_squash" || state.merge === "unverified") reason(asset, "merge_unverified", "yellow");
  if (state.locked || state.operation) reason(asset, "git_locked_or_busy");
  if (state.submodules.length) reason(asset, "contains_submodules", "yellow");
}

function readGitState(context, meta, target) {
  const key = JSON.stringify([meta.root, target ?? null]);
  if (!context.gitStates.has(key)) context.gitStates.set(key, gitState(meta, target));
  return context.gitStates.get(key);
}

async function worktreeEvidence(context, file, original, artifact = null) {
  const meta = context.repositories.get(file);
  const owners = context.projects.filter((project) => context.repositories.get(project.path)?.commonDir === meta?.commonDir && meta);
  const project = owners.length === 1 ? owners[0] : null;
  const asset = makeAsset(artifact ? "artifact" : "worktree", artifact?.actual ?? file, project);
  const sourceTree = artifact ? file : original;
  if (artifact && reverseDependencies(original, [...context.repositories.values()].filter(Boolean)).length)
    reason(asset, "git_reverse_dependency");
  checkScope(context, asset, original);
  if (!project || !isInside(sourceTree, context.root) || ![1, 2].includes(components(sourceTree, context.root).length))
    reason(asset, "worktree_ownership_unknown");
  if (project && !project.eligible) reason(asset, "project_outside_cleanup_scope");
  checkThreads(context, asset, sourceTree, file);
  const data = context.contents.get(file);
  if (!meta || !data) {
    reason(asset, "git_evidence_unavailable");
    return finish(context, asset, original, null);
  }
  if (!artifact && data.protectedPaths.length) reason(asset, "protected_content");
  let state;
  try { state = await readGitState(context, meta, project?.main?.target); }
  catch (error) { asset.evidence.git = { error: error.message }; reason(asset, "git_evidence_unavailable"); return finish(context, asset, original, null); }
  gradeGit(asset, state);
  if (state.skipWorktree.length && !state.sparseCheckout) reason(asset, "sparse_index_unverified");
  const git = { head: state.head, commonDir: meta.commonDir, gitDir: meta.gitDir, target: project?.main?.target ?? null,
    targetRef: project?.main?.ref ?? null, merge: state.merge, locked: state.locked, linked: state.linked,
    sparseCheckout: state.sparseCheckout, skipWorktree: state.skipWorktree, submodules: state.submodules,
    ignored: state.ignored, untracked: state.untracked, tracked: state.tracked, busy: state.operation || processUses(asset.path, context.processes),
    alternates: meta.alternates, worktrees: meta.worktrees };
  asset.evidence.git = git;
  const projectPath = project?.path ?? null;
  asset.evidence.repository = projectPath;
  const nested = [];
  for (const repo of data.repositories.filter((repo) => repo !== file)) {
    const info = context.repositories.get(repo);
    const relative = path.relative(file, repo);
    const setup = project?.eligible && relative === "t3code";
    try {
      const nestedMain = await projectMain(repo).catch(() => null);
      const child = await readGitState(context, info, nestedMain?.target);
      let generatedSetup = false;
      const versionFile = path.join(file, "versions.json");
      if (setup && entry(versionFile)?.isFile()) {
        const version = JSON.parse(fs.readFileSync(canonical(versionFile), "utf8"));
        generatedSetup = child.head === version.commit && nestedMain?.origin === version.repository;
      }
      nested.push({ path: relative, head: child.head, merge: child.merge, tracked: child.tracked, ignored: child.ignored,
        untracked: child.untracked, submodules: child.submodules, skipWorktree: child.skipWorktree, generatedSetup });
      if (!artifact) {
        if (child.locked || child.operation) reason(asset, "git_locked_or_busy");
        if (child.hiddenChanges) reason(asset, "uncommitted_changes");
        if (child.merge === "unmerged" || child.untracked.length) reason(asset, "nested_uncommitted_or_unmerged");
        else if (child.tracked.length) {
          if (generatedSetup && child.tracked.every(({ code }) => code === " M")) reason(asset, "nested_setup_changes_unverified", "yellow");
          else reason(asset, "nested_uncommitted_or_unmerged");
        }
        if (child.merge !== "merged" || child.ignored.length || child.submodules.length || child.skipWorktree.length)
          reason(asset, "nested_worktree_unverified", "yellow");
      }
    } catch {
      nested.push({ path: relative, merge: "unverified" });
      if (!artifact) reason(asset, "nested_worktree_unverified", "yellow");
    }
  }
  asset.evidence.nested = nested;
  if (!artifact) {
    asset.bytes = data.bytes;
    if (!state.linked || state.sparseCheckout || state.skipWorktree.length || meta.alternates.length || data.repositories.length > 1 || data.unsafe)
      reason(asset, "git_move_unverified", "yellow");
    if (state.ignored.length) reason(asset, "ignored_files_present", "yellow");
  }
  return { asset, state, data, nested, proof: { threads: asset.evidence.threads,
    head: state.head, target: project?.main?.target ?? null, repository: projectPath, gitDir: meta.gitDir,
    sparseCheckout: state.sparseCheckout, skipWorktree: state.skipWorktree, submodules: state.submodules } };
}

function artifactFingerprint(dir) {
  const root = entry(canonical(dir));
  const files = [], queue = [dir], seen = new Set();
  let bytes = 0, unsafe = false;
  while (queue.length) {
    const folder = queue.pop();
    for (const { name } of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, name), stat = entry(file);
      if (!stat || files.length >= 1_000_000) throw new Error("artifact inventory incomplete");
      if (stat.dev !== root.dev || stat.uid !== root.uid || (stat.mode & 0o022n) ||
          (stat.isFile() ? stat.nlink > 1n : !stat.isDirectory())) unsafe = true;
      if (stat.isDirectory()) queue.push(file);
      if (!seen.has(stat.ino)) { seen.add(stat.ino); bytes += Number(stat.blocks) * 512; }
      files.push([path.relative(dir, file), String(stat.ino), String(stat.mode), String(stat.size), String(stat.mtimeNs)]);
    }
  }
  return { bytes, unsafe, fingerprint: digest(files.sort((a, b) => a[0].localeCompare(b[0]))) };
}

function rebuildEvidence(file, original, repo, state) {
  const parent = path.dirname(original), manifest = path.join(parent, "package.json");
  const tracked = (target) => state.index.some(({ file: name, mode }) => name === path.relative(repo, target) && mode.startsWith("100"));
  const status = state.tracked.concat(state.untracked.map((name) => ({ file: name })));
  const unchanged = (target) => tracked(target) && !status.some(({ file: name }) => path.resolve(repo, name) === target);
  const name = path.basename(original);
  const manifestFile = entry(manifest)?.isFile() && JSON.parse(fs.readFileSync(canonical(manifest), "utf8"));
  const manifestOk = manifestFile && unchanged(manifest);
  const lock = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]
    .map((lock) => path.join(repo, lock)).find((lock) => entry(lock)?.isFile() && unchanged(lock));
  const covered = (item) => isInside(path.join(repo, item), original);
  const referenced = state.index.some(({ file: name }) => covered(name));
  const ignored = state.ignored.some((item) => isInside(original, path.join(repo, item)));
  const build = name === "dist" && typeof manifestFile?.scripts?.build === "string" && manifestFile.scripts.build.trim();
  const lockedInstall = name === "node_modules" && Boolean(lock) && (parent === repo ||
    (path.basename(lock) === "pnpm-lock.yaml" && unchanged(path.join(repo, "pnpm-workspace.yaml"))));
  return { manifest: manifestOk ? path.relative(file, manifest) : null, lock: lock ? path.relative(file, lock) : null,
    trackedContent: referenced, ignored, rebuildable: Boolean(manifestOk && (build || lockedInstall)) };
}

async function inspectWorktree(context, file, original, artifactActual = null) {
  if (!artifactActual) {
    const result = await worktreeEvidence(context, file, original);
    if (!result.asset) return result;
    return finish(context, result.asset, original, result.proof, result.state.head);
  }
  const result = await worktreeEvidence(context, file, original, { actual: artifactActual });
  if (!result.asset) return result;
  const { asset, state, data, nested, proof } = result;
  try {
    canonical(artifactActual);
    const repo = data.repositories.filter((root) => isInside(original, root)).sort((a, b) => b.length - a.length)[0];
    const info = context.repositories.get(repo);
    const child = repo === file ? state : await readGitState(context, info, null);
    const expected = nested.find(({ path: dir }) => path.join(file, dir) === repo);
    if (repo !== file && (child.untracked.length || expected?.merge === "unmerged" ||
        (child.tracked.length && !expected?.generatedSetup)))
      reason(asset, "nested_uncommitted_or_unmerged");
    if (child.locked || child.operation || child.hiddenChanges) reason(asset, "git_locked_or_busy");
    if (child.submodules.some((name) => refs([path.join(repo, name)], original))) reason(asset, "contains_submodules", "yellow");
    if (context.processes.paths.some((target) => isInside(target, file))) reason(asset, "asset_busy");
    const rebuild = rebuildEvidence(file, original, repo, child);
    const moved = artifactActual !== original;
    // After renaming the generated root Git has nothing left to report as ignored.
    if (moved) rebuild.ignored = true;
    const content = artifactFingerprint(artifactActual);
    const inventoryResult = moved ? inventory(artifactActual) : data;
    const insideAsset = (item) => isInside(item, artifactActual);
    if (inventoryResult.repositories.some(insideAsset) || inventoryResult.protectedPaths.some(insideAsset)) reason(asset, "protected_content");
    if (content.unsafe) reason(asset, "artifact_unsafe_content", "yellow");
    if (rebuild.trackedContent) reason(asset, "artifact_contains_tracked_content");
    if (!rebuild.rebuildable || !rebuild.ignored) reason(asset, "artifact_rebuild_unverified", "yellow");
    reason(asset, "artifact_provenance_unverified", "yellow");
    asset.bytes = content.bytes;
    asset.evidence.artifact = { ...rebuild, repository: path.relative(file, repo) || ".", head: child.head };
    return finish(context, asset, original, { ...proof, artifact: asset.evidence.artifact, fingerprint: content.fingerprint }, state.head);
  } catch {
    reason(asset, "artifact_evidence_unavailable");
    return finish(context, asset, original, proof, state.head);
  }
}

function migrationTime(name) {
  const phase = phaseBackupName.exec(name);
  if (phase) {
    const [, year, month, day, hour, minute, second] = phase;
    return Date.parse(year + "-" + month + "-" + day + "T" + hour + ":" + minute + ":" + second + "Z");
  }
  if (!migrationName.test(name)) return NaN;
  return Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3").split("Z")[0] + "Z");
}

function inspectBackup(context, file, original, type) {
  const project = context.projects.find((item) => item.eligible);
  const name = path.basename(original);
  const inferred = project && (type === "migration" ? path.dirname(original) === context.backupRoot && Number.isFinite(migrationTime(name)) :
    backupName.test(name) && (path.dirname(original) === project.path || [...context.trees].some((tree) =>
      tree === path.dirname(original) && context.repositories.get(tree)?.commonDir === context.repositories.get(project.path)?.commonDir)));
  const asset = makeAsset("backup", file, inferred ? project : null);
  checkScope(context, asset, original);
  if (!inferred) reason(asset, "backup_ownership_unknown");
  asset.evidence.threads = matchingThreads(context.threads, original, file);
  if (asset.evidence.threads.some((thread) => !thread.settled || thread.activeRun)) reason(asset, "thread_unsettled");
  const data = context.contents.get(file);
  if (!data) reason(asset, "backup_inventory_unavailable");
  if (data?.unsafe) reason(asset, "backup_unsafe_content", "yellow");
  if (data && data.protectedPaths.some((target) => path.basename(target) === "hub-cache.db" ||
      (entry(target)?.isDirectory() && entry(path.join(target, ".yotile-snapshot.json"))))) reason(asset, "readonly_snapshot");
  asset.bytes = data?.bytes ?? null;
  const timestamp = type === "migration" ? migrationTime(name) : Number(name.split("-").at(-1));
  const backupAt = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  if (!Number.isFinite(backupAt) || backupAt > context.now) reason(asset, "backup_timestamp_unverified", "yellow");
  else if (context.now - backupAt <= 14 * DAY) reason(asset, "upgrade_window", "yellow");
  let point = null;
  if (type === "migration") {
    try { point = recoveryPoint(file); } catch { /* fail closed below */ }
  }
  const newer = point && context.recovery.points.find((other) => other.path !== file && other.usable && other.at > point.at &&
    other.scope === point.scope && other.schema === point.schema);
  // Hot backups demonstrate continuity of current SQLite only. They cannot replace a legacy
  // tree or a T3 checkout, and the old formats do not record a verified upgrade cutover.
  if (!point?.usable || !newer) reason(asset, "newer_equivalent_recovery_unverified", "yellow");
  reason(asset, "upgrade_continuity_unverified", "yellow");
  asset.evidence.recovery = { type, backupAt: Number.isFinite(backupAt) ? backupAt : null, point, newer: newer ?? null,
    latestHotBackup: context.recovery.latest };
  return finish(context, asset, original, { type, backupAt, schema: point?.schema, newer: newer?.path }, null);
}

function protectedAssets(context) {
  return [...context.protectedPaths].filter(([file]) => present(file)).map(([file, protection]) => {
    const item = makeAsset("backup", file, null);
    reason(item, protection);
    return item;
  });
}

export async function collectCleanupEvidence(options = {}, { readProcesses = processReferences, verifyScope = () => false } = {}) {
  const context = await scanContext(options, null, readProcesses);
  const assets = protectedAssets(context);
  for (const tree of [...context.trees].sort()) {
    assets.push(summarizeCleanupAsset(await inspectWorktree(context, tree, tree)));
    const artifacts = context.contents.get(tree)?.artifacts ?? [];
    for (const file of artifacts) {
      if (components(file, tree).slice(0, -1).some((part) => ephemeral.has(part))) continue;
      assets.push(summarizeCleanupAsset(await inspectWorktree(context, tree, file, file)));
    }
  }
  for (const [file, type] of context.backupPaths) assets.push(summarizeCleanupAsset(inspectBackup(context, file, file, type)));
  const verified = verifyScope();
  if (!verified) {
    context.issues.push("cleanup requires verified Git origin and reference inventory and a shared T3 workspace lease");
    for (const asset of assets) {
      if (asset.grade !== "red") reason(asset, "cleanup_scope_unverified", "yellow");
      asset.approvable = false;
    }
  }
  if (context.validProjection && !projectionStillValid(context, verified)) {
    context.issues.push("local T3 projection changed during cleanup scan");
    for (const asset of assets) { reason(asset, "local_projection_unavailable"); asset.approvable = false; }
  }
  const candidates = sorted(assets.filter(({ grade }) => grade !== "red"));
  const green = candidates.filter(({ grade }) => grade === "green");
  const estimatedBytes = green.filter((asset) => !green.some((parent) => parent !== asset && isInside(asset.path, parent.path)))
    .reduce((total, asset) => total + (asset.bytes ?? 0), 0);
  return { host: context.host, scannedAt: new Date(context.now).toISOString(), assets: sorted(assets), candidates,
    projects: context.projects.map(({ projectId, path, eligible }) => ({ projectId, path, eligible })),
    estimatedBytes, recovery: context.recovery, issues: context.issues };
}

export function createCleanupInspector(options = {}, { readProcesses = processReferences, verifyScope = () => false } = {}) {
  return async function inspect({ path: file, originalPath = file, kind, projectId, host, phase = "source" }) {
    const blocked = { host, projectId, kind, path: file, level: "red", safe: false, repository: null,
      dev: null, ino: null, head: null, summary: null };
    try {
      const settings = config(options);
      if (!host || host !== settings.host || !path.isAbsolute(file) || !path.isAbsolute(originalPath) ||
          path.normalize(file) !== file || path.normalize(originalPath) !== originalPath || !["source", "quarantined"].includes(phase)) return blocked;
      if (phase === "source" && file !== originalPath) return blocked;
      if (phase === "quarantined") {
        const [id, basename, ...rest] = components(file, settings.quarantine);
        if (!isInside(file, settings.quarantine) || !uuid.test(id) || basename !== path.basename(originalPath) || rest.length || present(originalPath)) return blocked;
      }
      canonical(file);
      const context = await scanContext(options, { path: file, kind, phase }, readProcesses);
      let asset;
      if (kind === "worktree" && (context.trees.has(originalPath) || phase === "quarantined")) {
        asset = await inspectWorktree(context, file, originalPath);
      } else if (kind === "artifact" && ["node_modules", "dist"].includes(path.basename(originalPath))) {
        const tree = [...context.trees].find((root) => isInside(originalPath, root) && root !== originalPath);
        if (!tree || components(originalPath, tree).slice(0, -1).some((part) => ephemeral.has(part))) return blocked;
        asset = await inspectWorktree(context, tree, originalPath, file);
      } else if (kind === "backup") {
        const type = context.backupPaths.get(originalPath) ?? (phase === "quarantined" &&
          (path.dirname(originalPath) === context.backupRoot ? "migration" : "upgrade"));
        if (type) asset = inspectBackup(context, file, originalPath, type);
      }
      const isCurrent = () => verifyScope() && sqliteRevision(context.t3File) === context.projection.revision;
      if (!asset?.identity || asset.projectId !== projectId || !context.projects.some((project) => project.projectId === projectId && project.eligible) || !isCurrent()) return blocked;
      const { dev, ino, head, digest: summary } = asset.identity;
      return { ...blocked, dev, ino, head, summary, level: asset.grade, safe: asset.grade === "green" || asset.approvable,
        repository: kind === "worktree" ? asset.evidence.repository : null, reasons: asset.reasons, isCurrent };
    } catch { return blocked; }
  };
}
