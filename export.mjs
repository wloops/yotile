import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  base,
  upstream,
  overlayPath,
  plushAssetsPath,
  overlayRoutes,
  routeTree,
  patchPath,
  assertBaseline,
  run,
  git,
} from "./scripts/workspace.mjs";

assertBaseline();
const newFiles = git(
  "ls-files",
  "--others",
  "--exclude-standard",
  "--",
  ".",
  ":(exclude)" + overlayPath,
  ":(exclude)" + plushAssetsPath,
  ...overlayRoutes.map((route) => ":(exclude)" + route),
);
if (newFiles) throw new Error("有未追踪的非 overlay 文件，请先核对：\n" + newFiles);
const source = path.join(upstream, overlayPath);
if (!fs.statSync(source).isDirectory()) throw new Error("缺少前端 overlay");
const diff = run(
  "git",
  [
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--binary",
    "--full-index",
    "HEAD",
    "--",
    ".",
    ":(exclude)" + overlayPath,
    ":(exclude)" + plushAssetsPath,
    ...overlayRoutes.map((route) => ":(exclude)" + route),
    ":(exclude)" + routeTree,
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);
if (!diff.length) throw new Error("当前没有上游挂载补丁");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "yotile-export-"));
try {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, "index") };
  run("git", ["-c", "core.sparseCheckout=false", "read-tree", "HEAD"], { env });
  run("git", ["apply", "--cached", "--check", "-"], {
    env,
    input: diff,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const dest = path.join(base, "overlay", overlayPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(dest), ".export-"));
  try {
    fs.cpSync(source, path.join(staging, "new"), { recursive: true });
    if (fs.existsSync(dest)) fs.renameSync(dest, path.join(staging, "old"));
    try {
      fs.renameSync(path.join(staging, "new"), dest);
    } catch (error) {
      if (fs.existsSync(path.join(staging, "old"))) fs.renameSync(path.join(staging, "old"), dest);
      throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  for (const route of overlayRoutes) {
    const routeDest = path.join(base, "overlay", route);
    fs.mkdirSync(path.dirname(routeDest), { recursive: true });
    fs.copyFileSync(path.join(upstream, route), routeDest);
  }
  const plushSrc = path.join(upstream, plushAssetsPath);
  if (fs.existsSync(plushSrc)) {
    const plushDest = path.join(base, "overlay", plushAssetsPath);
    fs.rmSync(plushDest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(plushDest), { recursive: true });
    fs.cpSync(plushSrc, plushDest, { recursive: true });
  }
  // Git versions and diff.suppressBlankEmpty can format empty context lines differently.
  const previous = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
  const normalizeContext = (patch) => patch.replace(/^ $/gm, "");
  if (normalizeContext(previous) !== normalizeContext(diff.toString("utf8"))) {
    fs.writeFileSync(patchPath + ".tmp", diff);
    fs.renameSync(patchPath + ".tmp", patchPath);
  }
  console.log(
    git("diff", "--stat", "HEAD"),
    "\npatch lines:",
    diff.toString().trimEnd().split("\n").length,
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
