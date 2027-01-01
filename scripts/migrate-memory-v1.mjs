#!/usr/bin/env node
// Explicit, fixture-only CLI. A mapping is supplied as JSON on stdin, never discovered.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { executeMigration, migrationPolicy, planMigration, previewMigration } from "../daemon/memory-migration.mjs";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, confirm: { type: "string" },
  } });
  const [action] = positionals;
  const { root, confirm } = values;
  if (!root || positionals.length !== 1 || !["preview", "plan", "apply", "cutover", "rollback", "policy"].includes(action))
    throw new Error("用法：preview|plan|apply|cutover|rollback|policy --root /绝对路径 [--confirm 摘要]；映射从 stdin 读取");
  let result;
  if (action === "preview") result = previewMigration(root);
  else if (action === "policy") result = migrationPolicy(root);
  else {
    if (action !== "plan" && !confirm) throw new Error("写操作必须传入 --confirm 确认摘要");
    if (process.stdin.isTTY) throw new Error("请从 stdin 输入已审核的 JSON 映射");
    const mapping = JSON.parse(fs.readFileSync(0, "utf8"));
    result = action === "plan" ? planMigration(root, mapping) : executeMigration(root, action, mapping, confirm);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
