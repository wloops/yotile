#!/usr/bin/env node
import { parseArgs } from "node:util";
import { previewLiveMemory } from "../daemon/memory-live-preview.mjs";

try {
  const { values } = parseArgs({ options: { root: { type: "string" }, "local-state": { type: "string" } } });
  if (!values.root || !values["local-state"]) throw Error();
  const report = previewLiveMemory({ root: values.root, localState: values["local-state"] });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} catch {
  // Input, OS and parser errors can contain paths or private file contents.
  console.error("预览失败。请检查显式绝对路径、文件链接、UTF-8 内容、注册记录及本机状态。\n" +
    "用法：node scripts/preview-memory-v1.mjs --root /绝对路径/bots --local-state /绝对路径/local.json");
  process.exitCode = 1;
}
