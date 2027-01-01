import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { document, digest, treePath, UUID } from "./repository.mjs";
import { storageError } from "./errors.mjs";

function canonical(file) {
  const base = path.resolve(file);
  let existing = base;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  return path.resolve(fs.realpathSync(existing), path.relative(existing, base));
}

export function assertDisjoint(a, b) {
  const left = canonical(a), right = canonical(b);
  if (left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep))
    throw storageError(409, "Storage, source and destination paths must be separate");
}

function ordinaryDirectory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) fs.mkdirSync(dir, { mode: 0o700 });
  else if (!stat.isDirectory()) throw storageError(409, "Projection requires an ordinary directory");
}

function writeFile(root, input, fileMode) {
  const { key, kind, content, digest: hash } = document(input, { protect: false });
  const parts = key.split("/");
  let parent = root;
  for (const name of parts.slice(0, -1)) {
    parent = path.join(parent, name);
    ordinaryDirectory(parent);
  }
  const file = path.join(parent, parts.at(-1));
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  if (kind === "link" && current?.isSymbolicLink() && fs.readlinkSync(file) === content.toString()) return false;
  if (kind !== "link" && current?.isFile() && current.nlink === 1 &&
      digest(fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) === hash) return false;
  const scratch = path.join(parent, ".yotile-" + randomUUID());
  try {
    if (kind === "link") fs.symlinkSync(content.toString(), scratch);
    else fs.writeFileSync(scratch, content, { flag: "wx", mode: fileMode });
    fs.renameSync(scratch, file);
  } finally { fs.rmSync(scratch, { force: true }); }
  return true;
}

export function writeTree(root, docs, { fileMode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
  ordinaryDirectory(root);
  let written = 0;
  for (const doc of docs) if (writeFile(root, doc, fileMode)) written++;
  return written;
}

function directoryReplacement(destination, owns) {
  destination = path.resolve(destination);
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const previous = path.join(parent, "." + path.basename(destination) + ".yotile-previous");
  const recoverable = fs.lstatSync(previous, { throwIfNoEntry: false });
  if (recoverable) {
    if (!recoverable.isDirectory() || !owns(previous)) throw storageError(409, "Snapshot recovery directory is not managed");
    if (!fs.existsSync(destination)) fs.renameSync(previous, destination);
    else if (!fs.lstatSync(destination).isDirectory() || !owns(destination))
      throw storageError(409, "Snapshot destination changed during recovery");
  }
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || !owns(destination))) throw storageError(409, "Destination is not a managed directory");
  const staging = fs.mkdtempSync(path.join(parent, ".yotile-stage-"));
  function commit() {
    const now = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (now?.ino !== stat?.ino || now?.dev !== stat?.dev || fs.lstatSync(previous, { throwIfNoEntry: false }))
      throw storageError(409, "Snapshot destination changed during export");
    if (stat) fs.renameSync(destination, previous);
    try { fs.renameSync(staging, destination); }
    catch (error) { if (stat) fs.renameSync(previous, destination); throw error; }
  }
  return { destination, previous, staging, removePrevious: Boolean(recoverable && fs.existsSync(previous)), commit };
}

export function replaceDirectory(destination, populate, { owns = () => false } = {}) {
  const stage = directoryReplacement(destination, owns);
  const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true });
  try {
    if (stage.removePrevious) remove(stage.previous);
    populate(stage.staging, stage.destination);
    stage.commit();
    remove(stage.previous);
  } finally { remove(stage.staging); }
}

export async function replaceDirectoryAsync(destination, populate, { owns, beforeCommit }) {
  const stage = directoryReplacement(destination, owns);
  const remove = (dir) => fs.promises.rm(dir, { recursive: true, force: true });
  try {
    if (stage.removePrevious) await remove(stage.previous);
    const result = await populate(stage.staging, stage.destination);
    beforeCommit();
    stage.commit();
    await remove(stage.previous);
    return result;
  } finally { await remove(stage.staging); }
}

const manifestName = ".yotile-projection.json";
function removeProjected(root, key) {
  if (!treePath(key)) throw storageError(409, "Invalid projection manifest");
  const parts = key.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
  }
  const file = path.join(current, parts.at(-1));
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) return;
  fs.rmSync(file, { force: true });
  while (current !== root) {
    try { fs.rmdirSync(current); } catch (error) {
      if (error.code === "ENOTEMPTY" || error.code === "ENOENT") break;
      throw error;
    }
    current = path.dirname(current);
  }
}

export function materializeDisk(repo, root, { includeCompatMirror = false, agentsFor, additional = [], adoptExisting = false, snapshot } = {}) {
  root = path.resolve(root);
  if (repo.filename !== ":memory:") assertDisjoint(repo.filename, root);
  const documents = snapshot?.documents ?? repo.documents();
  const active = new Set(documents.filter(({ key, kind }) => kind === "text" && /^([a-f0-9-]{36})\/bot\.json$/.test(key))
    .filter(({ content }) => JSON.parse(Buffer.from(content)).status !== "archived").map(({ key }) => key.split("/")[0]));
  const docs = documents.filter(({ key, kind }) => {
    const [id, ...rest] = key.split("/");
    if (UUID.test(id) && !active.has(id)) return false;
    if (includeCompatMirror) return true;
    return active.has(id) && (kind === "binary" || rest[0] === ".agents" || ["AGENTS.md", "CLAUDE.md", "avatar.svg", "t3.json"].includes(rest.join("/")));
  });
  const projection = new Map(docs.map((doc) => [doc.key, doc]));
  for (const doc of additional) projection.set(doc.key, doc);
  for (const id of active) {
    const agents = id + "/AGENTS.md";
    const content = agentsFor?.(id) ?? projection.get(agents)?.content ?? ("# " + id + "\n");
    projection.set(agents, { key: agents, kind: "text", content });
    projection.set(id + "/CLAUDE.md", { key: id + "/CLAUDE.md", kind: "link", content: "AGENTS.md" });
  }
  const manifest = path.join(root, manifestName);
  const info = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw storageError(409, "Invalid projection manifest");
  const previous = info ? JSON.parse(fs.readFileSync(manifest, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) : [];
  if (!Array.isArray(previous) || previous.some((key) => !treePath(key))) throw storageError(409, "Invalid projection manifest");
  if (!info && adoptExisting) {
    for (const { key } of documents) {
      if (fs.lstatSync(path.join(root, key), { throwIfNoEntry: false })) previous.push(key);
    }
  }
  const written = writeTree(root, projection.values());
  for (const key of previous) if (!projection.has(key)) removeProjected(root, key);
  const next = JSON.stringify([...projection.keys()].sort()) + "\n";
  const scratch = path.join(root, ".yotile-" + randomUUID());
  try {
    if (!info || fs.readFileSync(manifest, "utf8") !== next) {
      fs.writeFileSync(scratch, next, { mode: 0o600, flag: "wx" });
      fs.renameSync(scratch, manifest);
    }
  } finally { fs.rmSync(scratch, { force: true }); }
  return { written, files: projection.size };
}
