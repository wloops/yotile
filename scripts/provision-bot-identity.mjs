import fs from "node:fs";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { atomicWrite } from "../daemon/memory-store.mjs";

const [rootArg, stateArg, id] = process.argv.slice(2);
if (!rootArg || !stateArg || !id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || process.argv.length !== 5)
  throw Error("Usage: node scripts/provision-bot-identity.mjs <absolute bots dir> <absolute local.json path> <bot UUID>");
if (!path.isAbsolute(rootArg) || !path.isAbsolute(stateArg)) throw Error("Absolute paths are required");
if (!process.stdout.isTTY) throw Error("Run interactively so the one-time credential stays off redirected output");
const root = fs.realpathSync(rootArg);
const parent = fs.realpathSync(path.dirname(stateArg));
if (parent === root || parent.startsWith(root + path.sep)) throw Error("Store identities outside the sync tree");
const botPath = path.join(root, id);
if (!fs.lstatSync(botPath).isDirectory() || !fs.lstatSync(path.join(botPath, "bot.json")).isFile()) throw Error("Unknown Bot");
const file = path.join(parent, path.basename(stateArg) + ".identities");
const lock = fs.openSync(file + ".lock", "wx", 0o600);
try {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || (stat.mode & 0o077))) throw Error("Identity file must be private");
  const records = stat ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const token = randomBytes(32).toString("hex");
  records[id] = createHash("sha256").update(token).digest("hex");
  atomicWrite(file, JSON.stringify(records) + "\n");
  process.stdout.write(token + "\n");
} finally {
  fs.closeSync(lock);
  fs.unlinkSync(file + ".lock");
}
