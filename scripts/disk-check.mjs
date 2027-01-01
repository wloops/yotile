#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { maintenanceConfigPath, normalizeDiskCheckConfig, readMaintenanceConfig } from "../daemon/maintenance/config.mjs";
import { runDiskCheck } from "../daemon/maintenance/disk-check.mjs";

try {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, once: { type: "boolean" }, config: { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("用法：node scripts/disk-check.mjs [--once] [--dry-run] [--config FILE]");
    console.log("直接调用执行一次巡检，--dry-run 仅输出报告到标准输出。");
  } else {
    const file = path.resolve(values.config ?? maintenanceConfigPath());
    const raw = readMaintenanceConfig(file, { required: values.config !== undefined || Boolean(process.env.YOTILE_BOTS_MAINTENANCE_CONFIG) });
    const protectedRoots = [path.resolve(process.env.YOTILE_BOTS_DIR ?? path.join(os.homedir(), ".yotile/bots"))];
    const result = await runDiskCheck({ config: normalizeDiskCheckConfig(raw), dryRun: values["dry-run"], protectedRoots });
    if (result.ok) process.stdout.write(result.report);
    else {
      console.error(result.reason);
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error("[maintenance] " + error.message);
  process.exitCode = 1;
}
