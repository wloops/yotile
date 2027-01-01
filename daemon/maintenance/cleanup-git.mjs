import fs from "node:fs";
import path from "node:path";
import { commandEnv, isInside, runCommand } from "./disk-check.mjs";
import { canonical, entry } from "./cleanup-sqlite.mjs";

const env = { ...commandEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
const args = ["--no-pager", "--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects",
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.ignoreStat=false",
  "-c", "core.untrackedCache=false", "-c", "core.ignorecase=false", "-c", "core.filemode=true"];
const fields = (value) => value.split("\0").filter(Boolean);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const git = (root, ...command) => runCommand("git", [...args, "-C", root, ...command], { env });
async function output(root, ...command) {
  const result = await git(root, ...command);
  if (result.code !== 0 || result.stderr.trim()) throw new Error("git " + command[0] + " evidence unavailable");
  return result.stdout;
}

export function directories(root) {
  if (!entry(root)) return [];
  return fs.readdirSync(canonical(root), { withFileTypes: true })
    .filter((file) => file.isDirectory() || file.isSymbolicLink()).map(({ name }) => path.join(root, name)).sort();
}

export function repositoryMarker(root) {
  return Boolean(entry(path.join(root, ".git")) || (entry(path.join(root, "HEAD")) && entry(path.join(root, "objects"))));
}

// Include ignored and untracked subdirectories in the repository graph. Skip only Git
// metadata, which is followed through the worktree/alternates graph instead.
export function inventory(root, { stopAt = new Set() } = {}) {
  const folders = [canonical(root)], repositories = [], artifacts = [], protectedPaths = [];
  const seen = new Set();
  let unsafe = false, bytes = 0, count = 0;
  const dev = entry(root).dev;
  while (folders.length) {
    const dir = folders.pop();
    const dirStat = entry(dir);
    if (!dirStat?.isDirectory() || dirStat.dev !== dev) throw new Error("directory changed or crosses a filesystem");
    if (stopAt.has(dir)) continue;
    const repository = repositoryMarker(dir);
    const bare = repository && !entry(path.join(dir, ".git"));
    if (repository) repositories.push(dir);
    if (entry(path.join(dir, ".yotile-snapshot.json"))) protectedPaths.push(dir);
    for (const { name } of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++count > 1_000_000) throw new Error("asset inventory exceeds limit");
      const file = path.join(dir, name), stat = entry(file);
      if (!stat) throw new Error("asset changed during inventory");
      const id = stat.dev + ":" + stat.ino;
      if (!seen.has(id)) { seen.add(id); bytes += Number(stat.blocks) * 512; }
      if (stat.isDirectory()) {
        if (name !== ".git" && !(bare && name === "objects")) folders.push(file);
        if (["node_modules", "dist"].includes(name)) artifacts.push(file);
      } else if (!stat.isFile()) {
        unsafe = true;
        if (stat.isSymbolicLink() && name === ".git") throw new Error("symlinked Git metadata");
      }
      if (/(?:^yotile|^hub-cache|^statev2)\.(?:db|sqlite)(?:[-.]|$)/.test(name)) protectedPaths.push(file);
    }
  }
  return { repositories: repositories.sort(), artifacts: artifacts.sort(), protectedPaths, unsafe, bytes };
}

function alternates(objects) {
  const pending = [objects], seen = new Set([objects]);
  while (pending.length) {
    const dir = pending.pop(), file = path.join(dir, "info", "alternates");
    if (!entry(file)) continue;
    if (!entry(file).isFile()) throw new Error("unreadable Git alternates");
    for (const ref of fs.readFileSync(canonical(file), "utf8").split("\n").filter(Boolean)) {
      const linked = fs.realpathSync.native(path.resolve(dir, ref));
      if (seen.has(linked)) continue;
      if (seen.size >= 256 || !entry(linked)?.isDirectory()) throw new Error("invalid Git alternate");
      seen.add(linked);
      pending.push(linked);
    }
  }
  return [...seen].slice(1).sort();
}

export function parseWorktreeList(value) {
  if (value && !value.endsWith("\0\0")) throw new Error("truncated worktree list");
  return value.split("\0\0").filter(Boolean).map((record) => {
    const lines = fields(record);
    const root = lines.shift()?.slice(9);
    if (!path.isAbsolute(root ?? "")) throw new Error("invalid worktree path");
    return { path: root, locked: lines.some((line) => /^locked(?: |$)/.test(line)),
      prunable: lines.some((line) => /^prunable(?: |$)/.test(line)), bare: lines.includes("bare") };
  });
}

export async function gitMetadata(root) {
  canonical(root);
  if (!repositoryMarker(root)) throw new Error("Git repository marker missing");
  const [location, history] = await Promise.all([
    output(root, "rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--git-path", "objects",
      "--is-bare-repository", "--is-shallow-repository"),
    output(root, "worktree", "list", "--porcelain", "-z"),
  ]);
  const [gitDir, commonDir, objects, bare, shallow] = location.trimEnd().split("\n");
  if (![gitDir, commonDir, objects].every((item) => path.isAbsolute(item ?? "")) || ![bare, shallow].every((v) => /^(true|false)$/.test(v)))
    throw new Error("invalid Git metadata paths");
  const real = [gitDir, commonDir, objects].map((file) => fs.realpathSync.native(file));
  return { root, gitDir: real[0], commonDir: real[1], objects: real[2], bare: bare === "true", shallow: shallow === "true",
    worktrees: parseWorktreeList(history), alternates: alternates(real[2]) };
}

export function reverseDependencies(asset, repositories) {
  const result = [];
  for (const repo of repositories) {
    const references = [repo.gitDir, repo.commonDir, repo.objects, ...repo.alternates].filter((p) => isInside(p, asset));
    for (const reference of references) {
      if (!isInside(repo.root, asset)) result.push({ from: repo.root, reference });
      for (const worktree of repo.worktrees) {
        if (!isInside(worktree.path, asset)) result.push({ from: worktree.path, reference });
      }
    }
  }
  return [...new Map(result.map((ref) => [JSON.stringify(ref), ref])).values()];
}

export async function projectMain(root) {
  const origin = (await output(root, "config", "--get", "remote.origin.url")).trim();
  const fetch = (await output(root, "config", "--get-all", "remote.origin.fetch")).trim().split("\n");
  const verified = fetch.some((ref) => /^\+?refs\/heads\/(?:\*:refs\/remotes\/origin\/\*|main:refs\/remotes\/origin\/main)$/.test(ref)) &&
    !fetch.some((ref) => ref.startsWith("^"));
  const target = (await git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}"));
  return { origin, ref: "refs/remotes/origin/main", target: verified && target.code === 0 && oid.test(target.stdout.trim()) ? target.stdout.trim() : null };
}

async function mergeState(root, head, target, shallow) {
  if (!target) return "unverified";
  const ancestor = await git(root, "merge-base", "--is-ancestor", head, target);
  if (ancestor.code === 0 && !ancestor.stderr.trim()) return "merged";
  if (ancestor.code !== 1 || shallow) return "unverified";
  const base = await git(root, "merge-base", head, target);
  if (![0, 1].includes(base.code)) return "unverified";
  if (base.code === 1) return "unmerged";
  const [changed, overlap] = await Promise.all([
    output(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base.stdout.trim(), head, "--"),
    output(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", head, target, "--"),
  ]);
  // Equal end-state on any changed path can indicate a squash or cherry-pick. It never proves ancestry.
  const differences = new Set(fields(overlap));
  return fields(changed).some((file) => !differences.has(file)) ? "possible_squash" : "unmerged";
}

export async function gitState(meta, target) {
  const root = meta.root;
  const config = fields(await output(root, "config", "--null", "--name-only", "--list", "--includes"));
  if (config.some((key) => /^(?:filter\..*\.(?:clean|smudge|process)|diff\.external|diff\..*\.(?:command|textconv))$/is.test(key)))
    throw new Error("custom Git filter or diff driver");
  if (meta.bare || (await output(root, "rev-parse", "--show-toplevel")).trimEnd() !== root) throw new Error("unverified Git worktree root");
  const [headText, indexText, status, sparse, checkLocks] = await Promise.all([
    output(root, "rev-parse", "--verify", "HEAD^{commit}"),
    output(root, "ls-files", "-v", "--stage", "-z"),
    output(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=all"),
    git(root, "config", "--type=bool", "--default=false", "--get", "core.sparseCheckout"),
    output(root, "rev-parse", "--git-path", "index.lock", "--git-path", "MERGE_HEAD", "--git-path", "CHERRY_PICK_HEAD",
      "--git-path", "REVERT_HEAD", "--git-path", "rebase-merge", "--git-path", "rebase-apply", "--git-path", "sequencer", "--git-path", "BISECT_LOG"),
  ]);
  const head = headText.trim();
  if (!oid.test(head)) throw new Error("invalid Git HEAD");
  const index = fields(indexText).map((line) => {
    const match = /^([A-Za-z?]) (\d{6}) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(line);
    if (!match || match[4] !== "0") throw new Error("unmerged Git index");
    return { flag: match[1], mode: match[2], file: match[5] };
  });
  const tracked = [], untracked = [], ignored = [];
  const records = fields(status);
  for (let i = 0; i < records.length; i++) {
    const record = records[i], code = record.slice(0, 2), file = record.slice(3).replace(/\/$/, "");
    if (!file || record[2] !== " ") throw new Error("invalid Git status record");
    if (code === "??") untracked.push(file);
    else if (code === "!!") ignored.push(file);
    else {
      tracked.push({ code, file });
      if (/[RC]/.test(code)) tracked.push({ code, file: records[++i] });
    }
  }
  const registered = meta.worktrees.find((tree) => tree.path === root);
  const linked = Boolean(entry(path.join(root, ".git"))?.isFile() && meta.commonDir !== meta.gitDir && registered && !registered.prunable &&
    isInside(meta.gitDir, path.join(meta.commonDir, "worktrees")));
  const sparseCheckout = sparse.code === 0 && sparse.stdout.trim() === "true";
  if (![0, 1].includes(sparse.code) || sparse.stderr.trim()) throw new Error("sparse checkout evidence unavailable");
  const skipWorktree = index.filter(({ flag }) => flag.toUpperCase() === "S").map(({ file }) => file);
  const hiddenChanges = index.some(({ flag }) => /[a-z]/.test(flag)) || skipWorktree.some((file) => entry(path.join(root, file)));
  return { head, tracked, untracked, ignored, index, linked, skipWorktree, sparseCheckout, hiddenChanges,
    locked: Boolean(registered?.locked || entry(path.join(meta.gitDir, "locked"))),
    operation: checkLocks.trimEnd().split("\n").some((file) => entry(path.resolve(root, file))),
    submodules: index.filter(({ mode }) => mode === "160000").map(({ file }) => file),
    merge: entry(path.join(meta.commonDir, "info/grafts")) || entry(path.join(meta.gitDir, "info/grafts")) ?
      "unverified" : await mergeState(root, head, target, meta.shallow) };
}
