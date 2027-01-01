import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  base,
  upstream,
  overlayPath,
  plushAssetsPath,
  overlayRoutes,
  patchPath,
  versions,
  run,
  git,
  assertBaseline,
  sameTree,
} from "./scripts/workspace.mjs";

const sparse = [
  "/*",
  "!/.repos/",
  "!/apps/mobile/",
  "!/apps/mobile-nitro/",
  "!/apps/marketing/",
  "!/docs/",
  "!/evals/",
  "!/assets/",
  "/assets/*/*-web-*",
  "!/apps/web/src/components/device/models/",
  "/apps/web/src/components/device/models/*.glb",
];
fs.mkdirSync(upstream, { recursive: true });
if (!fs.existsSync(path.join(upstream, ".git"))) {
  if (fs.readdirSync(upstream).length) throw new Error("t3code 非空且不是检出目录");
  run("git", ["init", "-q"]);
  run("git", ["remote", "add", "origin", versions.repository]);
  run("git", ["config", "remote.origin.promisor", "true"]);
  run("git", ["config", "remote.origin.partialclonefilter", "blob:none"]);
}
if (git("remote", "get-url", "origin") !== versions.repository)
  throw new Error("请核对 t3code 的 origin");
const exists = spawnSync(
  "git",
  ["--no-lazy-fetch", "cat-file", "-e", versions.commit + "^{commit}"],
  { cwd: upstream },
);
if (exists.status !== 0)
  run("git", ["fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", versions.commit]);
run("git", ["sparse-checkout", "set", "--no-cone", "--stdin"], {
  input: sparse.join("\n") + "\n",
  stdio: ["pipe", "inherit", "inherit"],
});
run("git", ["checkout", "--detach", versions.commit]);
assertBaseline();
const check = (args, input) =>
  spawnSync("git", ["apply", "--check", ...args], { cwd: upstream, input }).status === 0;
if (check([patchPath])) {
  run("git", ["apply", patchPath]);
} else if (!check(["--reverse", patchPath])) {
  // Reverse whichever previously committed t3code.patch matches this checkout before applying the new one.
  const history = spawnSync("git", ["log", "-n", "12", "--format=%H", "--", "t3code.patch"], {
    cwd: base,
    encoding: "utf8",
  });
  const candidates = [
    ...(history.status === 0
      ? history.stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((sha) => sha + ":t3code.patch")
      : []),
    "88b67a4adf4ba3380ecd1195255a7d83a61d7783",
  ];
  let matchedPatch = null;
  for (const spec of candidates) {
    const blob = spawnSync("git", ["cat-file", "blob", spec], { cwd: base });
    if (blob.status === 0 && blob.stdout.length && check(["--reverse", "-"], blob.stdout)) {
      matchedPatch = blob.stdout;
      break;
    }
  }
  if (!matchedPatch) throw new Error("补丁冲突，请先导出工作副本更改并核对基线");
  const pipe = { input: matchedPatch, stdio: ["pipe", "inherit", "inherit"] };
  run("git", ["apply", "--reverse", "-"], pipe);
  try {
    run("git", ["apply", patchPath]);
  } catch (error) {
    run("git", ["apply", "-"], pipe);
    throw error;
  }
}
function syncOverlayDir(relativePath) {
  const source = path.join(base, "overlay", relativePath);
  const target = path.join(upstream, relativePath);
  if (!fs.existsSync(source) || sameTree(source, target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(target), ".yotile-install-"));
  try {
    fs.cpSync(source, path.join(staging, "new"), { recursive: true });
    if (fs.existsSync(target)) fs.renameSync(target, path.join(staging, "old"));
    try {
      fs.renameSync(path.join(staging, "new"), target);
    } catch (error) {
      if (fs.existsSync(path.join(staging, "old")))
        fs.renameSync(path.join(staging, "old"), target);
      throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
syncOverlayDir(overlayPath);
syncOverlayDir(plushAssetsPath);
for (const route of overlayRoutes) {
  fs.copyFileSync(path.join(base, "overlay", route), path.join(upstream, route));
}
// pnpm selects the upstream packageManager version from the root manifest.
const nodeVersion = JSON.parse(fs.readFileSync(path.join(upstream, "package.json"))).engines.node;
const viaFnm =
  process.versions.node !== nodeVersion && spawnSync("fnm", ["--version"]).status === 0;
if (viaFnm) run("fnm", ["install", nodeVersion]);
if (process.versions.node !== nodeVersion && !viaFnm)
  throw new Error("上游构建需要 Node " + nodeVersion + "（也可安装 fnm 自动切换）");
const pnpm = (args, options = {}) =>
  run(
    viaFnm ? "fnm" : "pnpm",
    viaFnm ? ["exec", "--using=" + nodeVersion, "pnpm", ...args] : args,
    options,
  );
const web = path.join(upstream, "apps/web");
pnpm(
  [
    "--config.allow-unused-patches=true",
    "--filter",
    "@t3tools/monorepo",
    "--filter",
    "@t3tools/web...",
    "install",
    "--frozen-lockfile",
  ],
  { env: { ...process.env, CI: "true" } },
);
run(
  viaFnm ? "fnm" : process.execPath,
  viaFnm
    ? ["exec", "--using=" + nodeVersion, "node", path.join(base, "scripts/generate-routes.mjs")]
    : [path.join(base, "scripts/generate-routes.mjs")],
  { cwd: web },
);
pnpm(["exec", "effect-tsgo", "tsc@7.1.1-rc", "--noEmit", "-p", "tsconfig.json"], { cwd: web });
pnpm(["exec", "vp", "build"], {
  cwd: web,
  env: {
    ...process.env,
    APP_VERSION: versions.tag.replace(/^v/, ""),
    VITE_RELEASE_CHANNEL: versions.tag.includes("nightly") ? "nightly" : "stable",
    VITE_YOTILE_BOTS_PORT: process.env.YOTILE_BOTS_PORT ?? "28426",
  },
});
if (!fs.statSync(path.join(web, "dist/index.html")).isFile())
  throw new Error("dist/index.html 缺失");
console.log(path.join(web, "dist"));
