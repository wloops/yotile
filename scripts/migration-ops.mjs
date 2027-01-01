#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runMigration } from "../daemon/migration-ops.mjs";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, "local-state": { type: "string" }, role: { type: "string" },
    mapping: { type: "string" }, journal: { type: "string" }, incoming: { type: "string" },
    confirm: { type: "string" }, exclusive: { type: "boolean" },
  } });
  if (positionals.length !== 1) throw Error("需要一个运维操作");
  const localPath = (key) => {
    const file = values[key];
    if (!file || !path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error("需要显式绝对路径");
    return file;
  };
  const result = await runMigration(positionals[0], {
    root: localPath("root"), state: localPath("local-state"), role: values.role,
    mapping: values.mapping && localPath("mapping"), journal: values.journal && localPath("journal"),
    incoming: values.incoming && localPath("incoming"), confirmation: values.confirm, exclusive: values.exclusive,
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.migrationMessage ?? "迁移操作失败，请检查参数、Git 状态、权限及恢复日志。现有日志应保留供重试。");
  process.exitCode = 1;
}
