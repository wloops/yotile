import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const base = path.resolve(import.meta.dirname, "..");
export const upstream = path.join(base, "t3code");
export const overlayPath = "apps/web/src/yotile-bots";
export const plushAssetsPath = "apps/web/public/yotile-plush";
export const botRoute = "apps/web/src/routes/_chat.yotile-bot.$botId.tsx";
export const roomRoute = "apps/web/src/routes/_chat.yotile-room.$roomId.tsx";
export const enginesRoute = "apps/web/src/routes/_chat.yotile-bots.engines.tsx";
export const overlayRoutes = [botRoute, roomRoute, enginesRoute];
export const routeTree = "apps/web/src/routeTree.gen.ts";
export const patchPath = path.join(base, "t3code.patch");
export const versions = JSON.parse(fs.readFileSync(path.join(base, "versions.json"), "utf8"));
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: upstream, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      command + " " + args.join(" ") + " failed (" + (result.signal ?? result.status) + ")",
    );
  return result.stdout;
}
export function git(...args) {
  return run("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trimEnd();
}
export function assertBaseline() {
  if (git("rev-parse", "HEAD") !== versions.commit)
    throw new Error("当前 checkout 与 versions.json 不一致");
}
export function sameTree(left, right) {
  if (!fs.existsSync(left) || !fs.existsSync(right)) return false;
  const a = fs.readdirSync(left, { recursive: true }).sort();
  const b = fs.readdirSync(right, { recursive: true }).sort();
  return (
    JSON.stringify(a) === JSON.stringify(b) &&
    a.every((file) => {
      const l = path.join(left, file),
        r = path.join(right, file);
      return fs.lstatSync(l).isDirectory()
        ? fs.lstatSync(r).isDirectory()
        : fs.lstatSync(l).isFile() &&
            fs.lstatSync(r).isFile() &&
            fs.readFileSync(l).equals(fs.readFileSync(r));
    })
  );
}
