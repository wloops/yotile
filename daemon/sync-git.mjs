import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { normalizeMemoryText, parseMemoryBullets, validMemory } from "./memory-store.mjs";
import { mergeRoomMessagesJsonl } from "./rooms-store.mjs";
import { readSpaceMembership } from "./spaces-store.mjs";
import { conflict, projectMerges, validateProjects } from "./sync-projects.mjs";

const exec = promisify(execFile);
const ignores = ["**/AGENTS.md", "**/CLAUDE.md", ".create-*", ".*.tmp", "*.swp", ".DS_Store"];

async function mergeMembership(git, file, stages) {
  const conflict = (reason) =>
    new Error("领域成员配置冲突，请协调两端修改后重试：" + file + "（" + reason + "）");
  if (!stages.has(2) || !stages.has(3) ||
      [...stages.values()].some((mode) => mode !== "100644" && mode !== "100755"))
    throw conflict("需要两侧的普通配置文件");

  // A merge (unlike rebase) puts the local tip in stage 2.
  const [base, local, upstream] = await Promise.all([1, 2, 3].map(async (stage) => {
    if (!stages.has(stage)) return null;
    try {
      const config = JSON.parse(await git("show", ":" + stage + ":" + file));
      readSpaceMembership(config);
      return config;
    } catch (error) {
      throw conflict("无法读取成员配置：" + error.message);
    }
  }));
  const keys = new Set([...Object.keys(local), ...Object.keys(upstream), ...Object.keys(base ?? {})]);
  const field = (config, key) => config && Object.hasOwn(config, key) ? config[key] : undefined;
  const entries = [];
  for (const key of keys) {
    const original = field(base, key);
    const incoming = field(upstream, key);
    const own = field(local, key);
    // For add/add, preserve the existing treatment of an unassigned member.
    const equal = !base && key === "spaceId"
      ? (a, b) => (a ?? null) === (b ?? null)
      : isDeepStrictEqual;
    let value = own;
    if (!equal(own, incoming)) {
      if (equal(own, original)) value = incoming;
      else if (key === "spaceId" && !equal(incoming, original))
        throw conflict("双方修改了领域归属");
    }
    if (value !== undefined) entries.push([key, value]);
  }
  const merged = Object.fromEntries(entries);

  await git("checkout", "--ours", "--", file);
  return isDeepStrictEqual(merged, local) ? null : JSON.stringify(merged, null, 2) + "\n";
}

function archiveTombstones(body, project) {
  if (!body) return null;
  const rawLines = new Set();
  const norms = new Set();
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || parsed.section === "Pinned") continue;
      // Sleep drops extra copies of a live fact. The three-way merge carries those line deletions.
      if (parsed.reason === "exact_duplicate") continue;
      if (typeof parsed.rawLine === "string" && parsed.rawLine.trim()) {
        rawLines.add(parsed.rawLine.trimEnd());
        if (project) continue;
      }
      if (typeof parsed.content === "string" && parsed.content.trim()) {
        rawLines.add("- " + parsed.content.trim());
        if (!project) {
          const norm = normalizeMemoryText(parsed.content);
          if (norm) norms.add(norm);
        }
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return rawLines.size || norms.size ? { rawLines, norms } : null;
}

// A zero-context Git diff gives exact line ranges in the common ancestor. A pure
// insertion sits between rows, so it can coexist with an edit to either neighbour.
function memoryEdits(diff, updated) {
  const lines = updated.replace(/\r?\n$/, "").split(/\r?\n/);
  return Array.from(diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), (hunk) => {
    const removed = Number(hunk[2] ?? 1);
    const added = Number(hunk[4] ?? 1);
    const start = Number(hunk[1]) - (removed ? 1 : 0);
    const from = Number(hunk[3]) - (added ? 1 : 0);
    return { start, end: start + removed, lines: lines.slice(from, from + added) };
  });
}

function sameLines(left, right) {
  return left.length === right.length && left.every((line, i) => line === right[i]);
}

async function mergeMemory(git, file, hasBase, tombstones) {
  const version = (stage) => ":" + stage + ":" + file;
  const baseStage = hasBase ? 1 : 3;
  const changes = (stage) =>
    git(
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "--ignore-cr-at-eol",
      "--unified=0",
      "--inter-hunk-context=0",
      version(baseStage),
      version(stage),
    );
  const [ancestor, ours, theirs, ourDiff, theirDiff] = await Promise.all([
    hasBase ? git("show", version(1)) : null,
    git("show", version(3)),
    git("show", version(2)),
    hasBase ? changes(3) : "",
    changes(2),
  ]);
  const check = (text) => {
    try {
      return validMemory(text);
    } catch (error) {
      throw conflict(file, "无法合并：" + error.message);
    }
  };
  check(ours);
  check(theirs);
  const base = ancestor ?? ours;
  const baseLines = base.replace(/\r?\n$/, "").split(/\r?\n/);
  const edits = [...memoryEdits(ourDiff, ours), ...memoryEdits(theirDiff, theirs)]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const replacements = [];
  const insertions = new Map();
  for (const edit of edits) {
    // Independently created files have no deletions relative to each other.
    if (!hasBase) edit.start = edit.end;
    if (edit.start === edit.end) {
      const prior = insertions.get(edit.start) ?? [];
      if (!sameLines(prior, edit.lines)) insertions.set(edit.start, prior.concat(edit.lines));
      continue;
    }
    const previous = replacements.at(-1);
    if (previous && edit.start < previous.end) {
      if (previous.start === edit.start && previous.end === edit.end && sameLines(previous.lines, edit.lines))
        continue;
      if (previous.lines.length || edit.lines.length)
        throw conflict(file, "第 " + (edit.start + 1) + " 行有不同修改");
      previous.end = Math.max(previous.end, edit.end);
    } else replacements.push(edit);
  }
  const output = [];
  let range = 0;
  for (let i = 0; i <= baseLines.length; i++) {
    if (replacements[range]?.end === i) range++;
    for (const line of insertions.get(i) ?? []) output.push(line);
    const edit = replacements[range];
    if (edit?.start === i) {
      for (const line of edit.lines) output.push(line);
    } else if (i < baseLines.length && (!edit || i < edit.start)) output.push(baseLines[i]);
  }
  const useCRLF = hasBase && ours.includes("\r\n") === base.includes("\r\n")
    ? theirs.includes("\r\n") : ours.includes("\r\n");
  const endsWithNewline = hasBase && ours.endsWith("\n") === base.endsWith("\n")
    ? theirs.endsWith("\n") : ours.endsWith("\n");
  if (endsWithNewline) output.push("");
  const eol = useCRLF ? "\r\n" : "\n";
  return check(filterMemory(output.join(eol), tombstones, file.startsWith("_projects/")));
}

function filterMemory(text, tombstones, keepPinned) {
  const seen = { Pinned: new Set(), Learned: new Set() };
  const { lines, entries, eol } = parseMemoryBullets(text);
  for (const { section, rawLine, lineIndex, norm } of entries) {
    if (keepPinned && section === "Pinned") continue;
    const key = rawLine.trimEnd();
    const archived =
      section === "Learned" && (tombstones?.rawLines.has(key) || tombstones?.norms.has(norm));
    if (seen[section].has(key) || archived) lines[lineIndex] = null;
    seen[section].add(key);
  }
  return lines.includes(null) ? lines.filter((line) => line !== null).join(eol) : text;
}

function mergeDailyNote(ours, theirs) {
  const eol = ours.includes("\r\n") ? "\r\n" : "\n";
  const ourLines = ours.split(/\r?\n/);
  const seen = new Set(ourLines.map((line) => line.trimEnd()).filter(Boolean));
  const extra = [];
  for (const raw of theirs.split(/\r?\n/)) {
    const key = raw.trimEnd();
    if (!key) continue;
    if (!seen.has(key)) {
      seen.add(key);
      extra.push(raw);
    }
  }
  if (!extra.length) return ours;
  const base = ours.replace(/(?:\r?\n)+$/, "");
  return (base ? base + eol : "") + extra.join(eol) + eol;
}

function mergeArchiveJsonl(ours, theirs) {
  const byId = new Map();
  const fallback = [];
  const seenFallback = new Set();
  for (const text of [ours, theirs]) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.id === "string") {
          byId.set(parsed.id, parsed);
          continue;
        }
      } catch {
        // Keep unparseable lines verbatim without losing data.
      }
      if (!seenFallback.has(line)) {
        seenFallback.add(line);
        fallback.push(line);
      }
    }
  }
  const records = [...byId.values()].sort((a, b) => {
    const ta = typeof a.archivedAt === "string" ? a.archivedAt : "";
    const tb = typeof b.archivedAt === "string" ? b.archivedAt : "";
    return ta < tb ? 1 : ta > tb ? -1 : 0;
  });
  const lines = [...records.map((item) => JSON.stringify(item)), ...fallback];
  return lines.length ? lines.join("\n") + "\n" : "";
}

export function createGitSync({
  root,
  getConfig,
  setConfig,
  onWorktreeChanged,
  canSync = () => true,
  disableTimers = false,
}) {
  let active, debounce, startup, interval;
  let checkout;
  const worktreeUsers = new Set();
  let state = "idle",
    lastError = null,
    lastSyncAt = null,
    lastConflict = null;
  let localTip, remoteTip;
  const status = () => ({
    ...getConfig(),
    enabled: !!getConfig().remote,
    state,
    lastSyncAt,
    lastError,
    conflict: lastConflict,
  });
  const automatic = () => canSync() && getConfig().remote && getConfig().autoSync;
  const git = async (...args) =>
    (
      await exec("git", args, {
        cwd: root,
        timeout: 90_000,
        maxBuffer: 8_000_000,
        env: {
          ...process.env,
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          GIT_LITERAL_PATHSPECS: "1",
          GIT_EDITOR: "true",
          GIT_ALLOW_PROTOCOL: "https:ssh:file",
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
        },
      })
    ).stdout;

  const inRebase = () =>
    ["rebase-merge", "rebase-apply"].some((d) => fs.existsSync(path.join(root, ".git", d)));
  const inMerge = () => fs.existsSync(path.join(root, ".git", "MERGE_HEAD"));
  const unfinished = () => inRebase() || inMerge();
  const worktreeBusy = () => Boolean(checkout) || unfinished();
  // A request may still be awaiting its body or a file write when the checkout starts.
  async function withStableWorktree(operation) {
    while (checkout) await checkout;
    if (unfinished()) {
      const error = new Error("Bot 数据仓库有未完成的合并，请先处理后再同步");
      throw Object.assign(error, { status: 409 });
    }
    const task = Promise.resolve().then(operation);
    worktreeUsers.add(task);
    try {
      return await task;
    } finally {
      worktreeUsers.delete(task);
    }
  }
  async function updateWorktree(operation) {
    const { promise, resolve } = Promise.withResolvers();
    checkout = promise;
    let succeeded = false;
    try {
      await Promise.allSettled(worktreeUsers);
      const result = await operation();
      succeeded = true;
      return result;
    } finally {
      try {
        if (!unfinished()) {
          await onWorktreeChanged?.(succeeded);
          // External edits and profile migrations still need a push. Git's own events do not.
          scheduleSync();
        }
      } finally {
        checkout = null;
        resolve();
      }
    }
  }
  // Resolve by object ID, never via a live file (which may have changed since git add).
  async function snapshot(ref, cache) {
    const listing = ref ? await git("ls-tree", "-r", "-z", ref) : "";
    const files = new Map();
    for (const entry of listing.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      files.set(entry.slice(tab + 1), entry.slice(0, tab));
    }
    async function read(file) {
      const entry = files.get(file);
      if (!entry) return null;
      const [mode, , hash] = entry.split(" ");
      if (!["100644", "100755"].includes(mode)) throw conflict(file, "需要普通文件");
      if (!cache.has(hash)) cache.set(hash, await git("cat-file", "blob", hash));
      const body = cache.get(hash);
      if (body.includes("\0") || body.includes("\uFFFD")) throw conflict(file, "需要 UTF-8 文本");
      return body;
    }
    return { files, read };
  }

  async function stage(file, body) {
    const target = path.join(root, file);
    if (!fs.lstatSync(target).isFile()) throw conflict(file, "需要普通文件");
    fs.writeFileSync(target, body);
    await git("add", "--", file);
  }

  async function resolveConflicts(plan) {
    const unmerged = new Map();
    for (const entry of (await git("ls-files", "-u", "-z")).split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      const [mode, , stage] = entry.slice(0, tab).split(" ");
      const file = entry.slice(tab + 1);
      if (!unmerged.has(file)) unmerged.set(file, new Map());
      unmerged.get(file).set(Number(stage), mode);
    }
    // Resolve archives before memory. A plan also replaces *clean* line merges of ID records.
    for (const [file, body] of plan) await stage(file, body);
    const files = [...unmerged.keys()].sort((a, b) => Number(a.endsWith("/MEMORY.md")) - Number(b.endsWith("/MEMORY.md")));
    for (const file of files) {
      if (plan.has(file)) continue;
      const stages = unmerged.get(file);
      const regular = stages.has(2) && stages.has(3) && [...stages.values()].every((mode) => ["100644", "100755"].includes(mode));
      const both = () => Promise.all([3, 2].map((s) => git("show", ":" + s + ":" + file)));
      if (file.startsWith("_spaces/")) throw conflict(file, "领域文件冲突");
      if (regular && /^(?:_projects\/[^/]+|[^/]+)\/MEMORY\.md$|^MEMORY\.md$/.test(file)) {
        const archive = path.posix.join(path.posix.dirname(file), "archive/memory-archive.jsonl");
        const tombstones = await git("ls-files", "--", archive)
          ? archiveTombstones(await git("show", ":" + archive), file.startsWith("_projects/")) : null;
        await stage(file, await mergeMemory(git, file, stages.has(1), tombstones));
      } else if (/^(_projects|_playbooks)(\/|$)|^SHARED\.md$|^(?:[^/]+\/)?people\/|^[^/]+\/INSTRUCTIONS\.md$/.test(file)) {
        throw conflict(file, "文本或删除冲突");
      } else if (/^[^/]+\/bot\.json$|^_rooms\/[^/]+\/room\.json$/.test(file)) {
        const membership = await mergeMembership(git, file, stages);
        if (membership !== null) await stage(file, membership);
        else await git("add", "--", file);
      } else if (regular && /^(?:[^/]+\/)?memory\/\d{4}-\d{2}-\d{2}\.md$/.test(file)) {
        await stage(file, mergeDailyNote(...await both()));
      } else if (regular && /^(?:[^/]+\/)?archive\/memory-archive\.jsonl$/.test(file)) {
        await stage(file, mergeArchiveJsonl(...await both()));
      } else if (regular && /^_rooms\/[a-f0-9-]+\/messages\.jsonl$/.test(file)) {
        await stage(file, mergeRoomMessagesJsonl(...await both()));
      } else {
        // Legacy non-project assets prefer the local version or the sole survivor.
        await git("checkout", stages.has(2) ? "--ours" : "--theirs", "--", file);
        await git("add", "--", file);
      }
    }
  }

  async function integrate(identity) {
    const cache = new Map();
    const local = await snapshot(localTip, cache);
    if (!remoteTip || remoteTip === localTip) {
      await validateProjects(local);
      return localTip;
    }
    const remote = await snapshot(remoteTip, cache);
    const ancestor = await git("merge-base", localTip, remoteTip).then((s) => s.trim(), (error) => {
      if (error.code !== 1) throw error;
      return null; // Fresh installations have their own initial .gitignore commit.
    });
    if (ancestor === remoteTip) {
      await validateProjects(local, [remote]);
      return localTip;
    }
    if (ancestor === localTip) {
      await validateProjects(remote, [local]);
      await git(...identity, "merge", "--ff-only", remoteTip);
      return remoteTip;
    }
    const base = await snapshot(ancestor, cache);
    const plan = await projectMerges(base, remote, local);
    // A network round trip might have allowed another edit. Never overwrite it on abort.
    if (await git("status", "--porcelain")) throw Error("同步期间有新增修改，请重新同步");
    try {
      try {
        await git(...identity, "-c", "merge.renames=false", "merge", "--no-commit", "--no-ff", "--no-autostash", "--allow-unrelated-histories", remoteTip);
      } catch (error) {
        if (!inMerge() || !(await git("ls-files", "-u"))) throw error;
      }
      await resolveConflicts(plan);
      let candidate = await snapshot((await git("write-tree")).trim(), cache);
      // Sleep and the offline append can touch different lines, with no Git conflict at all.
      let changed = false;
      for (const file of candidate.files.keys()) {
        if (!/^_projects\/[^/]+\/MEMORY\.md$/.test(file)) continue;
        const archive = path.posix.join(path.posix.dirname(file), "archive/memory-archive.jsonl");
        const touched = (tree) => [file, archive].some((f) => base.files.get(f) !== tree.files.get(f));
        if (!touched(local) || !touched(remote)) continue;
        const body = await candidate.read(file);
        const filtered = filterMemory(body, archiveTombstones(await candidate.read(archive), true), true);
        if (body !== filtered) {
          await stage(file, filtered);
          changed = true;
        }
      }
      if (changed) candidate = await snapshot((await git("write-tree")).trim(), cache);
      await validateProjects(candidate, [remote, local, base]);
      await git(...identity, "commit", "--no-edit");
      return (await git("rev-parse", "HEAD")).trim();
    } catch (error) {
      if (inMerge()) await git("merge", "--abort");
      throw error;
    }
  }
  async function run() {
    fs.mkdirSync(root, { recursive: true });
    if (!fs.existsSync(path.join(root, ".git"))) await git("init");
    if (inMerge()) throw Error("Bot 数据仓库有未完成的合并，请核对后完成或中止合并");
    if (inRebase()) await updateWorktree(() => git("rebase", "--abort"));
    const file = path.join(root, ".gitignore");
    const contents = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const missing = ignores.filter((rule) => !contents.split(/\r?\n/).includes(rule));
    if (missing.length)
      fs.appendFileSync(
        file,
        (contents && !contents.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n",
      );
    const { remote } = getConfig();
    if (!remote) return;
    const remotes = (await git("remote")).split("\n");
    if (!remotes.includes("origin")) await git("remote", "add", "origin", remote);
    else if ((await git("remote", "get-url", "origin")).trim() !== remote)
      await git("remote", "set-url", "origin", remote);
    const identity = [];
    for (const [key, value] of [
      ["user.name", "YotileBots"],
      ["user.email", "bots@yotile.local"],
    ]) {
      if (!(await git("config", "--get", key).catch(() => "")).trim())
        identity.push("-c", key + "=" + value);
    }
    if (await git("status", "--porcelain")) {
      await git("add", "-A");
      await git(
        ...identity,
        "commit",
        "-m",
        "sync: " + os.hostname() + " " + new Date().toISOString(),
      );
    }
    for (let attempt = 0; ; attempt++) {
      const refs = await git("ls-remote", "--symref", "origin", "HEAD", "refs/heads/*");
      const heads = [...refs.matchAll(/^[a-f0-9]+\trefs\/heads\/(.+)$/gm)].map((m) => m[1]);
      let branch = (await git("symbolic-ref", "--short", "HEAD")).trim();
      remoteTip = null;
      if (heads.length) {
        const local = branch;
        branch = heads.includes(local)
          ? local
          : (/^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1] ?? heads[0]);
        if (branch !== local) await git("branch", "-m", branch);
        const upstream = "refs/remotes/origin/" + branch;
        await git("fetch", "origin", "+refs/heads/" + branch + ":" + upstream);
        remoteTip = (await git("rev-parse", upstream)).trim();
      }
      localTip = (await git("rev-parse", "HEAD")).trim();
      const validated = remoteTip && remoteTip !== localTip
        ? await updateWorktree(() => integrate(identity))
        : await integrate(identity);
      try {
        // Never publish a later, unvalidated HEAD (e.g. an edit during the refresh hook).
        await git("push", "origin", validated + ":refs/heads/" + branch);
        break;
      } catch (error) {
        // Another machine can publish between our pull and push.
        if (attempt || !/fetch first|non-fast-forward|cannot lock ref/.test(error.stderr ?? ""))
          throw error;
      }
    }
    lastSyncAt = new Date().toISOString();
  }
  function sync() {
    if (active) return active;
    if (!canSync()) return Promise.resolve(status());
    state = "syncing";
    lastError = null;
    active = run()
      .then(
        () => {
          state = "idle";
          lastConflict = null;
        },
        (error) => {
          state = "error";
          if (error.conflict) lastConflict = { ...error.conflict, local: localTip, remote: remoteTip };
          lastError = error.stderr?.trim() || error.message;
        },
      )
      .finally(() => {
        active = null;
      })
      .then(status);
    return active;
  }
  function scheduleSync() {
    if (!automatic() || disableTimers) return;
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      await active;
      if (!automatic()) return;
      if (fs.existsSync(path.join(root, ".git"))) {
        const changes = await git("status", "--porcelain").catch(() => null);
        if (changes === "") return;
      }
      await sync();
    }, 3000).unref();
  }
  function close() {
    clearTimeout(startup);
    clearTimeout(debounce);
    clearInterval(interval);
  }
  function startTimers() {
    close();
    if (!automatic() || disableTimers) return;
    startup = setTimeout(sync, 2000).unref();
    interval = setInterval(sync, 120_000).unref();
  }
  startTimers();
  return {
    status,
    sync,
    scheduleSync,
    withStableWorktree,
    worktreeBusy,
    close,
    configure(config) {
      const previous = getConfig();
      if (config.remote !== undefined && config.remote !== previous.remote) {
        if (active) throw Object.assign(new Error("同步正在进行，请稍后更换远端"), { status: 409 });
        lastSyncAt = null;
      }
      setConfig({ ...previous, ...config });
      if (!active) {
        state = "idle";
        lastError = null;
      }
      startTimers();
      return status();
    },
  };
}
