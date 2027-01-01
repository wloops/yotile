import { createRequire } from "node:module";
import path from "node:path";
import { upstream } from "./workspace.mjs";

// Use the generator shipped with the pinned web router before TypeScript checks its route types.
const web = path.join(upstream, "apps/web");
const requireWeb = createRequire(path.join(web, "package.json"));
const requirePlugin = createRequire(requireWeb.resolve("@tanstack/router-plugin/vite"));
const { Generator, getConfig } = requirePlugin("@tanstack/router-generator");
await new Generator({ root: web, config: getConfig({ autoCodeSplitting: true }, web) }).run();
