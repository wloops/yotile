import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fail } from "../memory-store.mjs";
import { commandEnv, isInside } from "./disk-check.mjs";

export function canonical(file) {
  return typeof file === "string" && path.isAbsolute(file) && path.resolve(file) === file && !/[\x00-\x1f\x7f]/.test(file);
}

export function entry(file) {
  if (!canonical(file)) fail(409, "清理路径无效");
  let current = path.parse(file).root;
  let stat = fs.lstatSync(current, { bigint: true });
  for (const component of file.slice(current.length).split(path.sep).filter(Boolean)) {
    if (!stat.isDirectory()) fail(409, "清理路径父级必须是目录");
    current = path.join(current, component);
    stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isSymbolicLink()) fail(409, "清理路径包含符号链接");
  }
  return stat;
}

export function privateDirectory(file) {
  try { fs.mkdirSync(file, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = entry(file);
  if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n))
    fail(409, "清理账本和回收区须为本机用户的私有目录");
  return stat;
}

export function assertNoMounts(file, device) {
  if (process.platform === "linux") {
    const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n");
    for (const line of mounts) {
      const encoded = line.split(" ")[4];
      if (!encoded) fail(409, "无法核对挂载点");
      const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      if (isInside(mount, file)) fail(409, "资产包含挂载点");
    }
  } else if (process.platform !== "darwin") fail(409, "当前平台无法核对挂载点");

  const directories = [file];
  const deadline = Date.now() + 10_000;
  while (directories.length) {
    const dir = directories.pop();
    for (const child of fs.readdirSync(dir)) {
      if (Date.now() > deadline) fail(409, "资产目录检查超时");
      const nested = path.join(dir, child);
      const stat = fs.lstatSync(nested, { bigint: true });
      if (stat.dev !== device) fail(409, "资产包含其他文件系统");
      if (stat.isDirectory()) directories.push(nested);
    }
  }
}

const run = promisify(execFile);
async function checkedCommand(command, args, env) {
  try {
    const { stdout } = await run(command, args, { env, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 2 ** 20 });
    return stdout;
  } catch { fail(409, command === "git" ? "Git 安全操作失败" : "回收区文件操作失败"); }
}

async function worktreeCommand(operation, from, to, repository, identity, commit) {
  if (!entry(repository)?.isDirectory() || isInside(repository, from) || (to && isInside(repository, to)))
    fail(409, "主仓库位置无法核验");
  const env = { ...commandEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
  const args = ["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", "-c", "core.ignoreStat=false", "-c", "core.untrackedCache=false",
    "-c", "core.ignorecase=false", "-c", "core.filemode=true"];
  const git = (cwd, ...params) => checkedCommand("git", [...args, "-C", cwd, ...params], env);
  const settings = await git(from, "config", "--null", "--name-only", "--list", "--includes");
  if (settings.split("\0").some((key) => /^(?:filter\.[\s\S]*\.(?:clean|smudge|process)|diff\.external|diff\.[\s\S]*\.(?:command|textconv))$/i.test(key)))
    fail(409, "工作树配置含外部过滤器");
  const common = async (cwd) => (await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
  if (await common(from) !== await common(repository)) fail(409, "工作树的主仓库已变更");
  if ((await git(from, "rev-parse", "--verify", "HEAD")).trim() !== identity.head) fail(409, "工作树 HEAD 已变更");
  if (await git(from, "status", "--porcelain=v1", "-z", "--untracked-files=all",
    "--ignored=no", "--ignore-submodules=none")) fail(409, "工作树存在修改或未跟踪文件");
  const lockPaths = await git(from, "rev-parse", "--git-path", "index.lock", "--git-path", "MERGE_HEAD",
    "--git-path", "CHERRY_PICK_HEAD", "--git-path", "REVERT_HEAD", "--git-path", "rebase-merge",
    "--git-path", "rebase-apply", "--git-path", "sequencer", "--git-path", "BISECT_LOG");
  await commit(() => {
    const source = entry(from);
    if (!source?.isDirectory() || String(source.dev) !== identity.dev || String(source.ino) !== identity.ino ||
        (source.mode & 0o022n) || source.uid !== BigInt(process.getuid())) fail(409, "工作树路径已变更");
    if (lockPaths.trimEnd().split("\n").some((file) => entry(path.resolve(from, file)))) fail(409, "工作树正在执行 Git 操作");
    if (to && entry(to)) fail(409, "目的路径已占用");
    return operation === "release" ? git(repository, "worktree", "remove", "--", from) :
      git(repository, "worktree", "move", "--", from, to);
  });
}

// The exclusive rename cannot replace a newly created empty directory and never copies across devices.
const fileOperation = String.raw`
import ctypes, os, shutil, sys

def open_dir(directory):
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    for name in directory.split("/")[1:]:
        if name:
            next_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
    return fd

source, target, device, inode = sys.argv[1:]
source_parent, source_name = os.path.split(source)
source_fd = open_dir(source_parent)
asset = os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
if (str(asset.st_dev), str(asset.st_ino)) != (device, inode):
    sys.exit(1)
if not target:
    if not shutil.rmtree.avoids_symlink_attacks:
        sys.exit(1)
    shutil.rmtree(source_name, dir_fd=source_fd)
else:
    target_parent, target_name = os.path.split(target)
    target_fd = open_dir(target_parent)
    if os.fstat(target_fd).st_dev != asset.st_dev:
        sys.exit(1)
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "linux":
        rename, exclusive = libc.renameat2, 1
    elif sys.platform == "darwin":
        rename, exclusive = libc.renameatx_np, 4
    else:
        sys.exit(1)
    if rename(source_fd, os.fsencode(source_name), target_fd, os.fsencode(target_name), exclusive):
        sys.exit(1)
`;

export async function operateOnAsset(operation, asset, from, to, repository, checkMounts, commit) {
  const source = entry(from);
  if (!source?.isDirectory() || String(source.dev) !== asset.identity.dev || String(source.ino) !== asset.identity.ino ||
      source.uid !== BigInt(process.getuid()) || (source.mode & 0o022n)) fail(409, "资产文件身份已变更");
  if (to) {
    const parent = entry(path.dirname(to));
    if (!parent?.isDirectory() || parent.dev !== source.dev) fail(409, "恢复或回收目的地须位于同一文件系统");
    if (entry(to)) fail(409, "目的路径已占用");
  }
  await checkMounts(from, source.dev);
  if (asset.kind === "worktree") await worktreeCommand(operation, from, to, repository, asset.identity, commit);
  else await commit(() => checkedCommand("python3", ["-I", "-c", fileOperation, from, to ?? "", asset.identity.dev, asset.identity.ino], commandEnv()));
  const after = to && entry(to);
  if (entry(from) || (to && (!after?.isDirectory() || after.dev !== source.dev || after.ino !== source.ino)))
    fail(409, "操作结果无法核验");
}
