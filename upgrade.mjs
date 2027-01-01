import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { base, patchPath, run, upstream, versions } from "./scripts/workspace.mjs";

const output = (command, args, cwd = base) =>
  run(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

function installedTag() {
  const plist = "/Applications/T3 Code (Nightly).app/Contents/Info.plist";
  for (const [command, args] of [
    ["plutil", ["-extract", "CFBundleShortVersionString", "raw", plist]],
    [path.join(os.homedir(), ".local/bin/t3"), ["--version"]],
  ]) {
    const result = spawnSync(command, args, { encoding: "utf8" });
    const version = result.stdout?.trim().match(/^(?:t3\s+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/)?.[1];
    if (result.status === 0 && version) return "v" + version;
  }
  throw new Error("未检测到本机 T3 版本，可运行 node upgrade.mjs <tag-or-sha>");
}

function resolveTarget(ref) {
  const remote = versions.repository;
  const repo = remote.match(/^https:\/\/github\.com\/(.+)\.git$/)?.[1];
  if (/^[a-f\d]{7,40}$/i.test(ref)) {
    if (!repo) throw new Error("通过 SHA 升级需要 GitHub 仓库");
    const commit = output("gh", ["api", "repos/" + repo + "/commits/" + ref, "--jq", ".sha"]);
    if (commit === versions.commit) return { commit, tag: versions.tag };
    const tags = output("git", ["ls-remote", "--tags", remote, "refs/tags/v*"]);
    const release = tags.split("\n").find((line) => line.startsWith(commit + "\t"));
    return { commit, tag: release?.split("refs/tags/")[1].replace(/\^\{\}$/, "") ?? commit };
  }
  const tag = /^\d+\.\d+\.\d+/.test(ref) ? "v" + ref : ref;
  const tagRef = "refs/tags/" + tag;
  output("git", ["check-ref-format", tagRef]);
  if (repo) {
    const result = spawnSync(
      "gh",
      ["api", "repos/" + repo + "/commits/" + encodeURIComponent(tagRef), "--jq", ".sha"],
      { encoding: "utf8" },
    );
    if (result.status === 0) return { tag, commit: result.stdout.trim() };
  }
  // Annotated tags advertise the commit in the peeled (^{}), second line.
  const refs = output("git", ["ls-remote", "--exit-code", remote, tagRef, tagRef + "^{}"]);
  return { tag, commit: refs.split("\n").at(-1).split("\t")[0] };
}

function prepare(dir, target) {
  const git = (...args) => run("git", args, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", versions.repository);
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.partialclonefilter", "blob:none");
  // Copy-on-write when supported. The new checkout can outlive the old one.
  const objects = output(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    upstream,
  );
  fs.cpSync(objects, path.join(dir, ".git/objects"), {
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
  });
  const sparse = output("git", ["sparse-checkout", "list"], upstream);
  run("git", ["sparse-checkout", "set", "--no-cone", "--stdin"], {
    cwd: dir,
    input: sparse + "\n",
    stdio: ["pipe", "inherit", "inherit"],
  });
  git("fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", target.commit);
  git("checkout", "--detach", target.commit);
  // git apply reports the paths and hunks on stderr and leaves the tree intact on conflict.
  git("apply", patchPath);
  fs.cpSync(path.join(base, "overlay"), dir, { recursive: true });

  const nodeVersion = JSON.parse(fs.readFileSync(path.join(dir, "package.json"))).engines.node;
  const viaFnm = nodeVersion !== process.versions.node;
  if (viaFnm) run("fnm", ["install", nodeVersion], { cwd: dir });
  function buildTool(command, args, cwd, env) {
    run(
      viaFnm ? "fnm" : command,
      viaFnm ? ["exec", "--using=" + nodeVersion, command, ...args] : args,
      { cwd, env: { ...process.env, ...env } },
    );
  }
  buildTool(
    "pnpm",
    [
      "--config.allow-unused-patches=true",
      "--filter",
      "@t3tools/monorepo",
      "--filter",
      "@t3tools/web...",
      "install",
      "--frozen-lockfile",
    ],
    dir,
    { CI: "true" },
  );
  const web = path.join(dir, "apps/web");
  const release = target.tag !== target.commit;
  buildTool(path.join(dir, "node_modules/.bin/vp"), ["build"], web, {
    APP_VERSION: release ? target.tag.replace(/^v/, "") : "",
    VITE_RELEASE_CHANNEL: release ? (target.tag.includes("nightly") ? "nightly" : "stable") : "dev",
    VITE_YOTILE_BOTS_PORT: process.env.YOTILE_BOTS_PORT ?? "28426",
  });
  if (!fs.statSync(path.join(web, "dist/index.html")).isFile())
    throw new Error("缺少 dist/index.html");
}

// macOS renamex_np(RENAME_SWAP) keeps the live dist path available during the switch.
function swapCheckout(dir) {
  run(
    "python3",
    [
      "-c",
      [
        "import ctypes, os, sys",
        "libc = ctypes.CDLL(None, use_errno=True)",
        "if libc.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 2):",
        "    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))",
      ].join("\n"),
      upstream,
      dir,
    ],
    { cwd: base },
  );
}

function main() {
  const args = process.argv.slice(2);
  const refs = args.filter((arg) => arg !== "--check");
  if (refs.length > 1 || refs[0]?.startsWith("-"))
    throw new Error("用法：node upgrade.mjs [--check] [tag-or-sha]");
  const target = resolveTarget(refs[0] ?? installedTag());
  console.log("当前：", versions.tag, versions.commit, "\n目标：", target.tag, target.commit);
  if (target.commit === versions.commit) return console.log("已是最新版本。");
  if (args.includes("--check")) return console.log("可升级。");
  const dir = upstream + ".upgrade-tmp";
  fs.mkdirSync(dir); // One upgrade at a time, including the swap and manifest update.
  try {
    prepare(dir, target);
    fs.writeFileSync(
      path.join(dir, ".git/versions.next.json"),
      JSON.stringify({ ...versions, ...target }, null, 2) + "\n",
    );
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  swapCheckout(dir);
  try {
    fs.renameSync(path.join(upstream, ".git/versions.next.json"), path.join(base, "versions.json"));
  } catch (error) {
    swapCheckout(dir);
    throw error;
  }
  const backup = upstream + ".backup-" + Date.now();
  fs.renameSync(dir, backup);
  console.log("旧检出已备份到", backup, "\n请在 T3 Code Desktop 点 View → Reload。");
}
try {
  main();
} catch (error) {
  console.error("升级中止：" + error.message);
  process.exitCode = 1;
}
