import fs from "node:fs";
import path from "node:path";
import { digest, document, treePath, ignoredTreeName, UUID } from "./repository.mjs";
import { storageError } from "./errors.mjs";
import { writeTree, replaceDirectory, assertDisjoint } from "./materializer.mjs";

const namespaces = new Set(["_spaces", "_projects", "_rooms", "_playbooks"]);
const binary = /\.(?:png|jpe?g|gif|webp|pdf|zip|woff2?)$/i;

export function readTree(root, { strict = true, protect = true } = {}) {
  root = path.resolve(root);
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw storageError(409, "Expected a regular data directory");
  const files = [];
  function walk(dir, prefix = "") {
    for (const name of fs.readdirSync(dir).sort()) {
      if (ignoredTreeName(name)) continue;
      const key = prefix + name;
      if (!prefix && !(namespaces.has(name) || UUID.test(name) || treePath(key))) continue;
      const file = path.join(dir, name);
      const info = fs.lstatSync(file);
      if (!treePath(key) && (prefix || !info.isDirectory())) {
        if (!strict) continue;
        throw storageError(409, "Unsupported entry in the storage tree");
      }
      if (info.isDirectory()) { walk(file, key + "/"); continue; }
      if (info.isSymbolicLink()) {
        if (name !== "CLAUDE.md" || fs.readlinkSync(file) !== "AGENTS.md") {
          if (!strict) continue;
          throw storageError(409, "Unsupported symbolic link in the storage tree");
        }
        files.push(document({ key, kind: "link", content: "AGENTS.md" }, { protect }));
        continue;
      }
      if (!info.isFile() || info.nlink !== 1) throw storageError(409, "Expected an ordinary storage file");
      const content = fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
      files.push(document({ key, kind: (binary.test(name) || /^_rooms\/[^/]+\/media\//.test(key)) ? "binary" : "text", content }, { protect }));
    }
  }
  walk(root);
  return files;
}

export function legacyMediaDocuments(botsDir, mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  if (!fs.lstatSync(mediaDir).isDirectory()) throw storageError(409, "Expected an ordinary Room media directory");
  const docs = [];
  for (const room of fs.readdirSync(mediaDir, { withFileTypes: true })) {
    if (!UUID.test(room.name)) continue;
    if (!room.isDirectory()) throw storageError(409, "Expected an ordinary Room media subdirectory");
    const roomConfig = path.join(botsDir, "_rooms", room.name, "room.json");
    if (!fs.lstatSync(roomConfig, { throwIfNoEntry: false })?.isFile()) continue;
    const dir = path.join(mediaDir, room.name);
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      const filename = path.join(dir, file.name);
      if (!file.isFile() || fs.lstatSync(filename).nlink !== 1) throw storageError(409, "Expected an ordinary Room media file");
      docs.push(document({ key: "_rooms/" + room.name + "/media/" + file.name, kind: "binary",
        content: fs.readFileSync(filename, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK }) }));
    }
  }
  return docs;
}

function sourceDocuments(botsDir, mediaDir) {
  const files = new Map(readTree(botsDir).map((file) => [file.key, file]));
  for (const file of legacyMediaDocuments(botsDir, mediaDir)) {
    if (files.has(file.key) && files.get(file.key).digest !== file.digest) throw storageError(409, "Room media copies differ");
    files.set(file.key, file);
  }
  return [...files.values()];
}

export function importFromTree(repo, botsDir, { actor = "migration:tree", mediaDir } = {}) {
  const files = sourceDocuments(botsDir, mediaDir);
  repo.changeDocuments({ changes: files, actor, initialize: true });
  return inventory(files).counts;
}

function inventory(files) {
  const counts = { files: 0, text: 0, binary: 0, png: 0, links: 0, bots: 0, projects: 0, spaces: 0, rooms: 0,
    roomMessages: 0, playbooks: 0, skillFiles: 0, dailyNotes: 0, projectDailyNotes: 0, archiveLines: 0, jsonlLines: 0 };
  const hashes = new Map();
  for (const { key, kind, content } of files) {
    counts.files++;
    counts[kind === "link" ? "links" : kind]++;
    hashes.set(key, kind + ":" + digest(content));
    if (/\.png$/i.test(key)) counts.png++;
    if (/^[^_/]+\/bot\.json$/.test(key)) counts.bots++;
    if (/^_projects\/[^/]+\/project\.json$/.test(key)) counts.projects++;
    if (/^_spaces\/[^/]+\/space\.json$/.test(key)) counts.spaces++;
    if (/^_rooms\/[^/]+\/room\.json$/.test(key)) counts.rooms++;
    if (/^_playbooks\/[^/]+\.md$/.test(key)) counts.playbooks++;
    if (key.includes("/.agents/skills/")) counts.skillFiles++;
    if (/^[^_/]+\/memory\/[^/]+\.md$/.test(key)) counts.dailyNotes++;
    if (/^_projects\/[^/]+\/memory\/[^/]+\.md$/.test(key)) counts.projectDailyNotes++;
    if (kind !== "text" || !key.endsWith(".jsonl")) continue;
    for (const [index, line] of Buffer.from(content).toString("utf8").split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      counts.jsonlLines++;
      if (key.includes("/archive/")) counts.archiveLines++;
      if (/^_rooms\/[^/]+\/messages\.jsonl$/.test(key)) counts.roomMessages++;
      hashes.set(key + "#" + (index + 1), "line:" + digest(line));
    }
  }
  return { counts, hashes };
}

export function verifyParity(repo, botsDir, { mediaDir } = {}) {
  const source = inventory(sourceDocuments(botsDir, mediaDir));
  const target = inventory(repo.snapshot().documents);
  const mismatches = [];
  for (const key of new Set([...source.hashes.keys(), ...target.hashes.keys()])) {
    const expected = source.hashes.get(key), actual = target.hashes.get(key);
    if (expected !== actual) mismatches.push({ path: key, expected: expected ?? null, actual: actual ?? null });
  }
  for (const [count, table] of [["bots", "bots"], ["spaces", "spaces"], ["projects", "projects"], ["rooms", "rooms"], ["playbooks", "playbooks"]]) {
    const indexed = repo.list(table).length;
    if (target.counts[count] !== indexed) mismatches.push({ table, expected: target.counts[count], actual: indexed });
  }
  return { ok: mismatches.length === 0, counts: source.counts, mismatches };
}

export function snapshotManifest(revision, files) {
  const sorted = [...files].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { format: 1, revision, files: sorted.map(({ key, kind, content }) => ({ key, kind, sha256: digest(content) })) };
}

export function validateSnapshot(manifest, files) {
  if (manifest?.format !== 1 || !Number.isSafeInteger(manifest.revision) || manifest.revision < 0 || !Array.isArray(manifest.files))
    throw storageError(409, "Invalid snapshot manifest");
  const expected = snapshotManifest(manifest.revision, files);
  if (new Set(files.map(({ key }) => key)).size !== files.length || expected.files.length !== manifest.files.length ||
      expected.files.some(({ key, kind, sha256 }, i) => {
        const item = manifest.files[i];
        return key !== item?.key || kind !== item.kind || sha256 !== item.sha256;
      })) throw storageError(409, "Snapshot content failed verification");
  return manifest.revision;
}

export function assertSnapshotDestination(outDir, { preserveGit } = {}) {
  const dir = fs.lstatSync(outDir, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw storageError(409, "Snapshot destination must be a dedicated directory");
  const git = path.join(outDir, ".git");
  const info = fs.lstatSync(git, { throwIfNoEntry: false });
  if (info && preserveGit !== true)
    throw storageError(409, "Snapshot destination contains .git. Explicit preservation is required.");
  if (info && !info.isDirectory()) throw storageError(409, "Snapshot Git metadata must be a dedicated directory");
  return Boolean(info);
}

export function snapshotDestination(outDir, { preserveGit }) {
  assertSnapshotDestination(outDir, { preserveGit });
  return { owns(dir) {
    assertSnapshotDestination(dir, { preserveGit });
    return fs.existsSync(path.join(dir, ".yotile-snapshot.json")) ||
      fs.readdirSync(dir).every((name) => preserveGit === true && name === ".git");
  } };
}

export function populateSnapshot(repo, staging, previous, options) {
  const { revision, documents } = repo.snapshot();
  const manifest = snapshotManifest(revision, documents);
  if (assertSnapshotDestination(previous, options)) {
    const git = path.join(previous, ".git");
    fs.cpSync(git, path.join(staging, ".git"), { recursive: true, verbatimSymlinks: true });
  }
  writeTree(staging, documents, { fileMode: 0o400 });
  fs.writeFileSync(path.join(staging, ".yotile-snapshot.json"), JSON.stringify(manifest) + "\n", { mode: 0o400, flag: "wx" });
  return manifest;
}

export function exportSnapshot(repo, outDir, { preserveGit = false } = {}) {
  if (repo.filename !== ":memory:") assertDisjoint(repo.filename, outDir);
  const options = { preserveGit };
  let manifest;
  replaceDirectory(outDir, (staging, previous) => {
    manifest = populateSnapshot(repo, staging, previous, options);
  }, snapshotDestination(outDir, options));
  return manifest;
}
