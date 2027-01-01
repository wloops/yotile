import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const maxSnapshotBytes = 256 * 1024 * 1024;
export const entry = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const stamp = (stat) => stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const revisionOf = (...stats) => stats.map(stamp).join("|");

export function sqliteRevision(file) {
  return revisionOf(entry(file), entry(file + "-wal"), entry(file + "-journal"));
}

export function canonical(file) {
  if (!entry(file) || fs.realpathSync.native(file) !== file) throw new Error("missing or non-canonical path");
  return file;
}

function withSource(file, stat, read) {
  if (!stat?.isFile()) throw new Error("unsupported SQLite file");
  const fd = fs.openSync(canonical(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(stat)) throw new Error("SQLite file changed");
    return read(fd);
  } finally { fs.closeSync(fd); }
}

// SQLite only opens the reconstructed snapshot. It never opens the source database or its sidecars.
function committedWal(length, read, pageSize) {
  const invalid = () => { throw new Error("SQLite WAL is incomplete or invalid"); };
  if (!length) return { end: 32, pages: 0 };
  const header = Buffer.alloc(32);
  if (length < header.length) invalid();
  read(header, 0);
  if (header.readUInt32BE(4) !== 3007000 || header.readUInt32BE(8) !== pageSize) invalid();
  const magic = header.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) invalid();
  const word = magic === 0x377f0682 ? (buf, i) => buf.readUInt32LE(i) : (buf, i) => buf.readUInt32BE(i);
  let a = 0, b = 0;
  function update(buf, start, end) {
    for (let i = start; i < end; i += 8) {
      a = (a + word(buf, i) + b) >>> 0;
      b = (b + word(buf, i + 4) + a) >>> 0;
    }
  }
  update(header, 0, 24);
  if (a !== header.readUInt32BE(24) || b !== header.readUInt32BE(28)) invalid();
  let end = 32, pages = 0;
  const frame = Buffer.alloc(pageSize + 24);
  for (let i = 32; i + frame.length <= length; i += frame.length) {
    read(frame, i);
    // SQLite reuses WAL files. A different salt marks the end of this generation.
    if (!frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
    update(frame, 0, 8);
    update(frame, 24, frame.length);
    if (a !== frame.readUInt32BE(16) || b !== frame.readUInt32BE(20) || !frame.readUInt32BE(0)) invalid();
    const size = frame.readUInt32BE(4);
    if (size) { pages = size; end = i + frame.length; }
  }
  return { end, pages };
}

function applyWal({ end, pages }, pageSize, read, write) {
  const frame = Buffer.alloc(pageSize + 24);
  for (let pos = 32; pos < end; pos += frame.length) {
    read(frame, pos);
    const page = frame.readUInt32BE(0);
    if (page <= pages) write(frame.subarray(24), (page - 1) * pageSize);
  }
}

function databasePageSize(header, length) {
  if (length < 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0") throw new Error("invalid SQLite header");
  const size = header.readUInt16BE(16);
  const pageSize = size === 1 ? 65536 : size;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) || length % pageSize)
    throw new Error("invalid SQLite page size");
  return pageSize;
}

function readExactly(fd, buffer, position) {
  for (let offset = 0; offset < buffer.length;) {
    const bytes = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (!bytes) throw new Error("SQLite file changed");
    offset += bytes;
  }
}

function writeExactly(fd, buffer, position) {
  for (let offset = 0; offset < buffer.length;) {
    const bytes = fs.writeSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (!bytes) throw new Error("SQLite snapshot write failed");
    offset += bytes;
  }
}

function copySource(file, stat, target) {
  withSource(file, stat, (source) => {
    const buffer = Buffer.alloc(1024 * 1024);
    const length = Number(stat.size);
    for (let pos = 0; pos < length; pos += buffer.length) {
      const chunk = buffer.subarray(0, Math.min(buffer.length, length - pos));
      readExactly(source, chunk, pos);
      writeExactly(target, chunk, pos);
    }
  });
}

// fclonefileat is the descriptor-based, clone-only equivalent of COPYFILE_FICLONE_FORCE.
// Pass both already-validated source descriptors to one process to minimize the DB/WAL capture window.
const cloneFiles = `
import ctypes, errno, sys

libc = ctypes.CDLL(None, use_errno=True)
clone = getattr(libc, "fclonefileat", None)
if clone is None:
    sys.exit(2)
clone.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32)
for fd, name in enumerate(sys.argv[1:], 4):
    if clone(fd, 3, name.encode(), 0) != 0:
        error = ctypes.get_errno()
        sys.exit(2 if error in (errno.ENOTSUP, errno.EXDEV, errno.ENOSYS) else 1)
`;

function cloneSources(directory, file, mainStat, walStat) {
  if (process.platform !== "darwin" || fs.statSync(directory, { bigint: true }).dev !== mainStat.dev) return false;
  const dest = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const clone = (main, wal) => {
      const names = wal == null ? ["snapshot.sqlite"] : ["snapshot.sqlite", "frames"];
      const descriptors = ["ignore", "ignore", "ignore", dest, main, ...(wal == null ? [] : [wal])];
      const result = spawnSync("/usr/bin/python3", ["-I", "-c", cloneFiles, ...names], { stdio: descriptors, timeout: 5000 });
      if (result.status === 0) return true;
      // A missing Python runtime or unavailable clone API must not disable ordinary read-only copying.
      for (const name of names) fs.rmSync(path.join(directory, name), { force: true });
      return false;
    };
    return withSource(file, mainStat, (main) => walStat?.size
      ? withSource(file + "-wal", walStat, (wal) => clone(main, wal)) : clone(main));
  } finally { fs.closeSync(dest); }
}

function snapshotDirectory(device) {
  // TMPDIR may be set to a different volume. Prefer a private temp directory on the source volume.
  const configured = fs.realpathSync.native(os.tmpdir());
  const system = "/private/tmp";
  const sameVolume = process.platform === "darwin" && fs.statSync(configured, { bigint: true }).dev !== device &&
    entry(system)?.isDirectory() && entry(system).dev === device;
  return fs.mkdtempSync(path.join(sameVolume ? system : configured, "yotile-cleanup-sqlite-"));
}

function query(db, read, state, check = false) {
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    if (check && db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") throw new Error("SQLite snapshot failed quick_check");
    return read(db, state);
  } finally { db.close(); }
}

function diskEvidence(file, mainStat, walStat, state, assertStable, read) {
  const directory = snapshotDirectory(mainStat.dev);
  const filename = path.join(directory, "snapshot.sqlite");
  const header = Buffer.alloc(100);
  try {
    const cloned = cloneSources(directory, file, mainStat, walStat);
    if (cloned) {
      assertStable();
      fs.chmodSync(filename, 0o600);
    }
    const target = fs.openSync(filename, cloned ? "r+" : "wx+", 0o600);
    try {
      if (!cloned) copySource(file, mainStat, target);
      const length = Number(mainStat.size);
      readExactly(target, header, 0);
      const pageSize = databasePageSize(header, length);
      if (walStat?.size) {
        const wal = fs.openSync(path.join(directory, "frames"), cloned ? "r" : "wx+", 0o600);
        try {
          if (!cloned) {
            copySource(file + "-wal", walStat, wal);
            assertStable();
          }
          const readFrame = (buffer, pos) => readExactly(wal, buffer, pos);
          const commit = committedWal(state.bytes, readFrame, pageSize);
          if (commit.pages) {
            fs.ftruncateSync(target, commit.pages * pageSize);
            applyWal(commit, pageSize, readFrame, (buffer, pos) => writeExactly(target, buffer, pos));
          }
        } finally { fs.closeSync(wal); }
      } else assertStable();
      readExactly(target, header, 0);
      state.mode = header[18] === 2 ? "wal" : "rollback";
      writeExactly(target, Buffer.from([1, 1]), 18);
    } finally { fs.closeSync(target); }
    return query(new DatabaseSync(filename, { readOnly: true, allowExtension: false }), read, state, true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function snapshotEvidence(file, read) {
  const walFile = file + "-wal";
  const journal = file + "-journal";
  const mainStat = entry(file), walStat = entry(walFile);
  if (!mainStat?.isFile()) throw new Error("unsupported SQLite file");
  if (entry(journal)) throw new Error("SQLite rollback journal present");
  const revision = revisionOf(mainStat, walStat, undefined);
  const assertStable = () => {
    if (sqliteRevision(file) !== revision)
      throw new Error("SQLite snapshot changed");
  };
  const state = { mode: null, bytes: Number(walStat?.size ?? 0n), shmPresent: Boolean(entry(file + "-shm")) };
  const readSnapshot = (db, wal) => read(db, wal, revision);
  if (mainStat.size > maxSnapshotBytes || state.bytes > maxSnapshotBytes)
    return diskEvidence(file, mainStat, walStat, state, assertStable, readSnapshot);
  const main = withSource(file, mainStat, fs.readFileSync);
  const wal = walStat && withSource(walFile, walStat, fs.readFileSync);
  assertStable();
  const pageSize = databasePageSize(main, main.length);
  const readFrame = (buffer, pos) => wal.copy(buffer, 0, pos, pos + buffer.length);
  const commit = committedWal(state.bytes, readFrame, pageSize);
  if (commit.pages * pageSize > maxSnapshotBytes) return diskEvidence(file, mainStat, walStat, state, assertStable, readSnapshot);
  const snapshot = commit.pages ? Buffer.alloc(commit.pages * pageSize) : main;
  if (commit.pages) main.copy(snapshot);
  applyWal(commit, pageSize, readFrame, (buffer, pos) => buffer.copy(snapshot, pos));
  state.mode = snapshot[18] === 2 ? "wal" : "rollback";
  snapshot[18] = snapshot[19] = 1;
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  try { db.deserialize(snapshot); }
  catch (error) { db.close(); throw error; }
  return query(db, readSnapshot, state);
}

export function sqliteEvidence(file, read) {
  for (let attempt = 0; ; attempt++) {
    try { return snapshotEvidence(file, read); }
    catch (error) {
      if (attempt === 2 || !["SQLite snapshot changed", "SQLite file changed"].includes(error.message)) throw error;
    }
  }
}
