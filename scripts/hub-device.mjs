import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { SQLiteAdapter, storageError } from "../daemon/storage/sqlite-adapter.mjs";
import { Repository, UUID } from "../daemon/storage/repository.mjs";
import { sqliteMode, sqlitePath } from "../daemon/storage/runtime.mjs";
import { assertDisjoint } from "../daemon/storage/materializer.mjs";

let repo, sink;
try {
  const { positionals: [command], values: args } = parseArgs({ allowPositionals: true, options: {
    "db-path": { type: "string" }, label: { type: "string" }, "token-file": { type: "string" }, "read-only": { type: "boolean" },
    id: { type: "string" }, version: { type: "string" }, confirm: { type: "boolean" },
  } });
  const mode = sqliteMode();
  if (!["list", "issue", "revoke"].includes(command)) throw storageError(400, "Use list, issue or revoke");
  if (command !== "list" && (!args.confirm || ["agent", "snapshot-follower"].includes(mode)))
    throw storageError(403, "Credential administration requires --confirm on the authoritative host");
  const filename = path.resolve(args["db-path"] ?? sqlitePath(mode));
  repo = new Repository(new SQLiteAdapter(filename, { readOnly: command === "list" }));
  const actor = "governance:owner-cli";
  let result;
  if (command === "list") result = { devices: repo.devices() };
  else if (command === "revoke") {
    const version = Number(args.version);
    if (!UUID.test(args.id ?? "") || !Number.isSafeInteger(version) || version < 1) throw storageError(400, "Provide --id and --version");
    result = { revoked: repo.revokeDevice(args.id, { actor, version }) };
  } else {
    if (!args["token-file"]) throw storageError(400, "Provide --token-file pointing to a private FIFO with a waiting reader");
    const file = path.resolve(args["token-file"]);
    assertDisjoint(file, filename);
    const flags = fs.constants;
    const target = fs.lstatSync(file, { throwIfNoEntry: false });
    // Stream the new credential through an operator-provided FIFO. The CLI never
    // prints or stores the plaintext in a regular file.
    if (!target?.isFIFO() || target.mode & 0o077 || (process.getuid && target.uid !== process.getuid()))
      throw storageError(400, "--token-file must be an existing owner-only FIFO with a waiting reader");
    sink = fs.openSync(file, flags.O_WRONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    const newCredentialFile = fs.fstatSync(sink);
    if (!newCredentialFile.isFIFO() || target.ino !== newCredentialFile.ino || target.dev !== newCredentialFile.dev)
      throw storageError(409, "Credential FIFO changed");
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    repo.issueDevice({ id, label: args.label, token, actor, canWrite: !args["read-only"] });
    try { fs.writeSync(sink, token + "\n"); }
    catch {
      repo.revokeDevice(id, { actor, version: 1 });
      throw storageError(503, "Credential delivery failed and the device was revoked");
    }
    result = { id, label: args.label, version: 1, readOnly: Boolean(args["read-only"]) };
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.status ? error.message : "Hub device administration failed");
  process.exitCode = 1;
} finally { if (sink !== undefined) fs.closeSync(sink); repo?.close(); }
