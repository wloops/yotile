import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { atomicWrite, sha256 } from "../daemon/memory-store.mjs";

const [rootArg, stateArg, option, ...extra] = process.argv.slice(2);
if (!rootArg || !stateArg || (option !== undefined && option !== "--host-admin") || extra.length ||
    !path.isAbsolute(rootArg) || !path.isAbsolute(stateArg) || !process.stdout.isTTY)
  throw Error("交互运行：node scripts/pair-device.mjs <absolute bots dir> <absolute local.json path>");
const root = fs.realpathSync(rootArg);
const parent = fs.realpathSync(path.dirname(stateArg));
if (parent === root || parent.startsWith(root + path.sep)) throw Error("配对状态须保存在同步树外");
const code = randomBytes(32).toString("hex");
atomicWrite(path.join(parent, path.basename(stateArg) + ".pair"), JSON.stringify({ hash: sha256(code), expires: Date.now() + 300_000 }));
process.stdout.write(code + "\n");
