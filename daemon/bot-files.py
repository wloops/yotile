"""Resolve each component relative to a held directory descriptor, without following links."""
import errno
import hashlib
import json
import os
import secrets
import stat
import sys
import fcntl
from contextlib import ExitStack

CORE = {"agents.md", "claude.md", "instructions.md", "memory.md", "bot.json", "routines.json"}
DIRECTORY = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
LIMIT = 512_000


class FileError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def parts(value):
    names = value.split("/")
    if any(name in ("", ".", "..") or "\\" in name or "\0" in name for name in names):
        raise FileError(400, "请选择 Bot 目录中的相对路径")
    return names


def contents(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise FileError(403, "只支持普通文件")
        data = f.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise FileError(413, "文件过大，无法在线编辑")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise FileError(415, "仅支持 UTF-8 文本文件")
    if "\0" in text:
        raise FileError(415, "仅支持 UTF-8 文本文件")
    return {"content": text, "revision": hashlib.sha256(data).hexdigest()}


def run(req, stack):
    def descend(name, parent=None):
        fd = os.open(name, DIRECTORY, dir_fd=parent)
        stack.callback(os.close, fd)
        return fd

    root = descend(req["id"], descend(req["root"]))
    parent = root
    listing = req["action"] == "list"
    path = req["path"]
    names = [] if listing and not path else parts(path)
    for folder in (names if listing else names[:-1]):
        parent = descend(folder, parent)
    if listing:
        entries = []
        with os.scandir(parent) as it:
            for entry in it:
                if entry.is_dir(follow_symlinks=False):
                    kind = "directory"
                elif entry.is_file(follow_symlinks=False):
                    kind = "file"
                else:
                    kind = "link"
                entries.append({"name": entry.name, "kind": kind, "managed": not names and entry.name.casefold() in CORE})
        return {"entries": sorted(entries, key=lambda e: (e["kind"] != "directory", e["name"].casefold()))}
    name = names[-1]
    fcntl.flock(parent, fcntl.LOCK_EX)
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        info = None
    if info and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
        raise FileError(403, "只支持普通文件")
    if parent == root and name.casefold() == "routines.json":
        raise FileError(403, "请使用 Bot 定时任务接口读取和修改任务")
    if req["action"] == "GET":
        return contents(parent, name)
    # A case- or normalization-insensitive volume can give one file multiple spellings.
    protected = parent == root and (name.casefold() in CORE or (info and any(
        os.path.samestat(info, os.stat(entry, dir_fd=root, follow_symlinks=False))
        for entry in os.listdir(root) if entry.casefold() in CORE
    )))
    if protected:
        raise FileError(403, "请在设置或记忆页修改受管文件")
    body = req["body"]
    if "revision" in body:
        current = contents(parent, name)["revision"] if info else None
        if body["revision"] != current:
            raise FileError(409, "文件已改变，请重新打开")
    if req["action"] == "DELETE":
        os.unlink(name, dir_fd=parent)
        return {}
    data = body.get("content")
    if not isinstance(data, str) or "\0" in data:
        raise FileError(400, "需要文本内容")
    raw = data.encode("utf-8")
    if len(raw) > LIMIT:
        raise FileError(413, "文件过大")
    tmp = ".yotile-" + secrets.token_hex(16)
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        os.replace(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
    finally:
        try:
            os.unlink(tmp, dir_fd=parent)
        except FileNotFoundError:
            pass
    return {"content": data, "revision": hashlib.sha256(raw).hexdigest()}


try:
    with ExitStack() as stack:
        result = run(json.load(sys.stdin), stack)
except FileError as e:
    result = {"status": e.status, "error": str(e)}
except OSError as e:
    status = {errno.ENOENT: 404, errno.ELOOP: 403, errno.ENOTDIR: 403, errno.ENAMETOOLONG: 400}.get(e.errno, 409)
    result = {"status": status, "error": "路径不存在或不可访问"}
print(json.dumps(result, ensure_ascii=False))
