import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createSchema, TABLES } from "./schema.mjs";

import { storageError } from "./errors.mjs";
export { storageError };

function same(a, b) {
  return ArrayBuffer.isView(a) && ArrayBuffer.isView(b) ? Buffer.from(a).equals(b) : a === b;
}

function serializable(row, table) {
  if (!row) return null;
  const entries = Object.entries(row).filter(([key]) => table !== "hub_devices" || key !== "digest");
  return JSON.stringify(Object.fromEntries(entries.map(([key, value]) => [key,
    ArrayBuffer.isView(value) ? { base64: Buffer.from(value).toString("base64") } : value,
  ])));
}

function indexTerms(text) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const bigrams = [];
  for (const token of tokens) {
    if (!/^[a-z0-9]+$/.test(token)) continue;
    for (let i = 1; i < token.length; i++) bigrams.push(token.slice(i - 1, i + 1));
  }
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = Array.from(run);
    bigrams.push(...chars);
    for (let i = 1; i < chars.length; i++) bigrams.push(chars[i - 1] + chars[i]);
  }
  return { tokens, bigrams };
}

export function assertPrivateDatabase(filename) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    throw storageError(409, "SQLite database must be a private regular file owned by the local user");
}

export class SQLiteAdapter {
  #db;
  #write;
  constructor(filename, { readOnly = false } = {}) {
    this.filename = filename;
    if (filename !== ":memory:") {
      if (!readOnly) {
        fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
        try { fs.closeSync(fs.openSync(filename, "wx", 0o600)); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      assertPrivateDatabase(filename);
    }
    const db = this.#db = new DatabaseSync(filename, { readOnly, enableForeignKeyConstraints: true, allowExtension: false });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
      if (readOnly) db.exec("PRAGMA query_only=ON");
      else {
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
        createSchema(db);
      }
      this.sqliteVersion = db.prepare("SELECT sqlite_version() AS version").get().version;
      this.fts5 = Boolean(db.prepare("SELECT 1 AS ok FROM pragma_module_list WHERE name='fts5'").get());
    } catch (error) { db.close(); throw error; }
  }

  #table(name) {
    if (!Object.hasOwn(TABLES, name)) throw new TypeError("Unknown repository table");
    return name;
  }

  count(table) { return this.#db.prepare(`SELECT count(*) AS total FROM ${this.#table(table)}`).get().total; }
  activeCounts() {
    return this.#db.prepare("SELECT (SELECT count(*) FROM bots WHERE status = 'active') AS active_bots, " +
      "(SELECT count(*) FROM hub_devices WHERE revoked_at IS NULL) AS active_hub_devices").get();
  }
  list(table) { return this.#db.prepare(`SELECT * FROM ${this.#table(table)} ORDER BY key`).all(); }
  get(table, key) { return this.#db.prepare(`SELECT * FROM ${this.#table(table)} WHERE key = ?`).get(key); }
  latestDocumentRevision() { return this.#db.prepare("SELECT max(sequence) AS sequence FROM revisions WHERE entity = 'documents'").get().sequence ?? 0; }
  latestAuthorizationRevision() {
    return this.#db.prepare("SELECT max(sequence) AS sequence FROM revisions WHERE entity IN ('documents', 'hub_devices')")
      .get().sequence ?? 0;
  }
  latestRevision() { return this.#db.prepare("SELECT max(sequence) AS sequence FROM revisions").get().sequence ?? 0; }

  read(work) {
    if (this.#write) return work();
    this.#db.exec("BEGIN");
    try { return work(); }
    finally { this.#db.exec("ROLLBACK"); }
  }

  get inTransaction() { return Boolean(this.#write); }

  transaction(actor, work) {
    if (this.#write) throw new Error("Nested storage transaction");
    if (typeof actor !== "string" || !/^[a-zA-Z0-9:_-]{1,160}$/.test(actor)) throw new TypeError("Invalid audit actor");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec("PRAGMA defer_foreign_keys=ON");
      this.#write = { actor, id: randomUUID(), at: Date.now(), sequence: this.latestRevision() };
      const result = work();
      if (result?.then) throw new TypeError("Storage transactions must be synchronous");
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      if (/constraint failed/i.test(error.message) && error.code?.startsWith("ERR_SQLITE"))
        throw storageError(409, "Storage constraint conflict");
      throw error;
    } finally { this.#write = null; }
  }

  put(table, key, fields, { id, version, createdAt } = {}) {
    this.#table(table);
    if (!this.#write) throw new Error("Storage write outside transaction");
    const before = this.get(table, key);
    if (version !== undefined && version !== (before?.version ?? null))
      throw storageError(409, "Storage version conflict", "VERSION_CONFLICT");
    const values = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? null]));
    if (Object.keys(values).some((name) => !/^[a-z_][a-z0-9_]*$/.test(name) || ["id", "key", "version", "created_at", "updated_at"].includes(name)))
      throw new TypeError("Invalid storage column");
    if (before && Object.entries(values).every(([name, value]) => same(before[name], value))) return before;
    const at = this.#write.at;
    const last = !before && this.#db.prepare("SELECT json_extract(COALESCE(after,before), '$.version') AS version " +
      "FROM revisions WHERE entity = ? AND record_key = ? ORDER BY sequence DESC LIMIT 1").get(table, key);
    const after = { ...before, id: before?.id ?? id ?? randomUUID(), key, ...values,
      version: (before?.version ?? last?.version ?? 0) + 1, created_at: before?.created_at ?? createdAt ?? at, updated_at: at };
    const keys = Object.keys(after);
    this.#db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})
      ON CONFLICT(key) DO UPDATE SET ${keys.filter((name) => name !== "id" && name !== "key").map((name) => name + "=excluded." + name).join(",")}`).run(...Object.values(after));
    this.#index(table, before, after);
    this.#audit(table, key, before, after);
    return after;
  }

  remove(table, key, { version } = {}) {
    if (!this.#write) throw new Error("Storage write outside transaction");
    const before = this.get(table, key);
    if (version !== undefined && version !== (before?.version ?? null))
      throw storageError(409, "Storage version conflict", "VERSION_CONFLICT");
    if (!before) return;
    this.#db.prepare(`DELETE FROM ${this.#table(table)} WHERE key = ?`).run(key);
    this.#index(table, before, null);
    this.#audit(table, key, before, null);
  }

  #index(table, before, after) {
    if (table !== "memory_entries" && table !== "room_messages") return;
    if (before) this.#db.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(before.id);
    if (after) {
      const { tokens, bigrams } = indexTerms(after.content);
      this.#db.prepare("INSERT INTO memory_fts(entry_id,tokens,bigrams) VALUES(?,?,?)")
        .run(after.id, tokens.join(" "), bigrams.join(" "));
    }
  }

  search(query, { scope, scopeIds, messages = false, limit = 100 } = {}) {
    if (scopeIds?.length === 0) return [];
    const { tokens, bigrams } = indexTerms(String(query).slice(0, 1024));
    const words = [...new Set(tokens)].slice(0, 64).map((term) => `tokens : "${term}"*`);
    const han = [...new Set(bigrams)].slice(0, 128).map((term) => `bigrams : "${term}"`);
    if (!words.length && !han.length) return [];
    const filters = ["memory_fts MATCH ?"];
    const params = [words.concat(han).join(" OR ")];
    if (!messages && scope) { filters.push("e.scope = ?"); params.push(scope); }
    if (scopeIds) {
      filters.push(`e.${messages ? "room_id" : "scope_id"} IN (${scopeIds.map(() => "?").join(",")})`);
      params.push(...scopeIds);
    }
    return this.#db.prepare(`SELECT e.*, d.key AS path, bm25(memory_fts, 0, 1, 1.4) AS rank
      FROM memory_fts JOIN ${messages ? "room_messages" : "memory_entries"} e ON e.id = memory_fts.entry_id
      JOIN documents d ON d.id = e.document_id WHERE ${filters.join(" AND ")}
      ORDER BY rank, d.key, e.line LIMIT ?`).all(...params, limit);
  }

  #audit(entity, key, before, after, operation = !before ? "create" : after ? "update" : "delete") {
    const { actor, id: transaction, at } = this.#write;
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO revisions
      (id,key,version,created_at,updated_at,sequence,transaction_id,actor,entity,operation,entity_id,record_key,before,after)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, id, at, at, ++this.#write.sequence, transaction, actor, entity,
      operation, (after ?? before)?.id ?? null, key, serializable(before, entity), serializable(after, entity));
  }

  audit(operation) {
    if (!this.#write) throw new Error("Storage write outside transaction");
    this.#audit("meta", null, null, null, operation);
  }

  revisions({ after = 0, limit = 100 } = {}) {
    return this.#db.prepare(`SELECT id, sequence, transaction_id, actor, entity, operation, entity_id, created_at
      FROM revisions WHERE sequence > ? ORDER BY sequence LIMIT ?`).all(after, limit);
  }

  transactionRevisions(id) {
    return this.#db.prepare(`SELECT * FROM revisions WHERE transaction_id =
      (SELECT transaction_id FROM revisions WHERE id = ? OR transaction_id = ? LIMIT 1) ORDER BY sequence`).all(id, id);
  }

  revisionPage({ before, limit, contentOnly }) {
    // Documents are the source of truth; changes to derived tables are logged separately.
    const content = contentOnly ? "AND r.entity = 'documents' AND r.record_key NOT IN ('.gitignore', '.gitkeep') " +
      "AND r.record_key NOT GLOB '*/AGENTS.md' AND r.record_key NOT GLOB '*/CLAUDE.md' " +
      "AND r.record_key NOT GLOB '*/t3.json' " : "";
    return this.#db.prepare(
      "SELECT id, sequence, transaction_id, actor, entity, operation, entity_id, record_key, created_at, " +
      "CASE WHEN r.entity = 'documents' THEN EXISTS (SELECT 1 FROM revisions AS marker " +
      "WHERE marker.transaction_id = r.transaction_id AND marker.entity = 'meta' AND marker.operation GLOB 'rollback:*') " +
      "ELSE 0 END AS rolled_back " +
      "FROM revisions AS r WHERE r.sequence < ? " + content + "ORDER BY r.sequence DESC LIMIT ?",
    ).all(before, limit);
  }

  latestRecordRevision(entity, key) {
    return this.#db.prepare("SELECT max(sequence) AS sequence FROM revisions WHERE entity = ? AND record_key = ?").get(entity, key).sequence;
  }

  threadFocuses(hostId, botId, environmentId) {
    const query = "SELECT * FROM bot_thread_focus WHERE host_id = ? AND bot_id = ?";
    const order = " ORDER BY environment_id, thread_id";
    if (environmentId === null) return this.#db.prepare(query + order).all(hostId, botId);
    return this.#db.prepare(query + " AND environment_id = ?" + order).all(hostId, botId, environmentId);
  }

  hostThreadFocuses(hostId) {
    return this.#db.prepare("SELECT * FROM bot_thread_focus WHERE host_id = ? ORDER BY bot_id, environment_id, thread_id").all(hostId);
  }

  deliveryRuns({ projectIds, botId, stage }) {
    if (!projectIds.length) return [];
    const filters = ["project_id IN (SELECT value FROM json_each(?))"];
    const values = [JSON.stringify(projectIds)];
    if (botId) { filters.push("owner_bot_id = ?"); values.push(botId); }
    if (stage) { filters.push("stage = ?"); values.push(stage); }
    return this.#db.prepare("SELECT * FROM delivery_runs WHERE " + filters.join(" AND ") + " ORDER BY updated_at DESC, id").all(...values);
  }

  activeDeliveryRun(projectId, issueRef, issueMatches) {
    if (issueMatches) return this.#db.prepare("SELECT tracker_adapter, tracker_json, issue_ref FROM delivery_runs " +
      "WHERE project_id = ? AND stage NOT IN ('completed', 'canceled')").all(projectId).find(issueMatches);
    return this.#db.prepare("SELECT * FROM delivery_runs WHERE project_id = ? AND issue_ref = ? " +
      "AND stage NOT IN ('completed', 'canceled')").get(projectId, issueRef);
  }

  hasNewerDeliveryRun({ id, project_id, issue_ref }, issueMatches) {
    if (issueMatches) return this.#db.prepare("SELECT tracker_adapter, tracker_json, issue_ref FROM delivery_runs " +
      "WHERE project_id = ? AND rowid > (SELECT rowid FROM delivery_runs WHERE key = ?)").all(project_id, id).some(issueMatches);
    return Boolean(this.#db.prepare("SELECT 1 FROM delivery_runs WHERE project_id = ? AND issue_ref = ? " +
      "AND rowid > (SELECT rowid FROM delivery_runs WHERE key = ?) LIMIT 1").get(project_id, issue_ref, id));
  }

  vacuumInto(file) {
    this.#db.prepare("VACUUM INTO ?").run(file);
    fs.chmodSync(file, 0o600);
  }

  close() { this.#db.close(); }
}
