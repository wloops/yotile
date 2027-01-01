import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { populateSnapshot } from "./migration.mjs";
import { Repository } from "./repository.mjs";
import { assertPrivateDatabase, SQLiteAdapter } from "./sqlite-adapter.mjs";

const [operation, filename, destination, source, preserveGit] = process.argv.slice(2);
try {
  let result;
  if (operation === "vacuum") {
    assertPrivateDatabase(filename);
    const db = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF");
      db.prepare("VACUUM INTO ?").run(destination);
      fs.chmodSync(destination, 0o600);
    } finally { db.close(); }
  } else if (operation === "export") {
    const repo = new Repository(new SQLiteAdapter(filename, { readOnly: true }));
    try { result = populateSnapshot(repo, destination, source, { preserveGit: preserveGit === "true" }); }
    finally { repo.close(); }
  } else throw new Error("Unknown snapshot operation");
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.status ? error.message : "Snapshot backup failed", status: error.status, code: error.status ? error.code : undefined }));
}
