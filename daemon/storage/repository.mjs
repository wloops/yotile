import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { legacySourceIds } from "../legacy-source-ids.mjs";
import { parseMemory } from "../memory-store.mjs";
import { storageError } from "./errors.mjs";

export const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const ID = /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[0-9A-HJKMNP-TV-Z]{26})$/;
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export function stableId(namespace, key) {
  const hex = digest(namespace + "\0" + key);
  return [hex.slice(0, 8), hex.slice(8, 12), "8" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

const groups = new Set(["_spaces", "_projects", "_playbooks", "_rooms"]);
const ignored = new Set([".git", ".DS_Store", ".yotile-snapshot.json", ".yotile-projection.json"]);
const secretFile = /^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.ssh$|id_(?:rsa|ed25519)|credentials?(?:\.|$)|.*\.(?:pem|key|identities|pair)$)/i;
export function ignoredTreeName(name) {
  return ignored.has(name) || /^(?:\.create-|\.yotile-)|^\.[a-f0-9-]{36}\.tmp$/.test(name);
}
export function treePath(key) {
  const parts = typeof key === "string" ? key.split("/") : [];
  const [top] = parts;
  return parts.length > 0 && !parts.some((name) => !name || name === "." || name === ".." || /[\\:\x00-\x1f]/.test(name) ||
    ignoredTreeName(name) || secretFile.test(name)) &&
    (key === "SHARED.md" || key === ".gitignore" || (parts.length >= 2 && (UUID.test(top) || groups.has(top))));
}

export const jsonDocument = (key, data) => ({ key, kind: "text", content: JSON.stringify(data, null, 2) + "\n" });
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const secretField = /^(?:authorization|(?:[\w-]*[-_])?(?:token|api[-_]?key|secret|password|credential)|(?:access|refresh|bearer|hub|device|bot|creation)Token|privateKey)$/i;
const registeredSecrets = new Set();
export function protectCredential(value) {
  if (typeof value === "string" && value.length >= 32 && value.length <= 256) {
    registeredSecrets.add(value);
    if (registeredSecrets.size > 1024) registeredSecrets.delete(registeredSecrets.keys().next().value);
  }
}
const plaintextCredential = /(?:-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bBearer [A-Za-z0-9._~-]{32,})/;
function noCredentials(value) {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (secretField.test(key) && item !== null && item !== "" && item !== undefined)
      throw storageError(400, "Credentials must remain outside synchronized storage");
    noCredentials(item);
  }
}

function checkCredentialBytes(bytes, additional) {
  const protectedValues = additional ? [additional, ...registeredSecrets] : registeredSecrets;
  if ([...protectedValues].some((secret) => bytes.includes(secret)) || plaintextCredential.test(bytes.toString()))
    throw storageError(400, "Credentials must remain outside synchronized storage");
}

export function validateWritePayload(value, presentedCredential) {
  noCredentials(value);
  function walk(input, key = "") {
    if (typeof input === "string") {
      checkCredentialBytes(Buffer.from(input), presentedCredential);
      const encoded = key === "dataUrl" ? input.match(/;base64,([A-Za-z0-9+/=\r\n]+)$/)?.[1] :
        key === "data" && /^[A-Za-z0-9+/]+={0,2}$/.test(input) ? input : null;
      if (encoded) checkCredentialBytes(Buffer.from(encoded, "base64"), presentedCredential);
      if (key === "content" && /^[\s]*[\[{]/.test(input)) {
        let json;
        try { json = JSON.parse(input); } catch { /* Markdown or an unfinished JSON file. */ }
        noCredentials(json);
      }
      return;
    }
    if (!input || typeof input !== "object") return;
    for (const [name, child] of Object.entries(input)) { walk(name); walk(child, name); }
  }
  walk(value);
}

export function document(input, { protect = true } = {}) {
  const { key, kind } = input;
  if (!treePath(key) || !["text", "binary", "link"].includes(kind)) throw storageError(400, "Unsupported storage path or document type");
  const bytes = Buffer.from(input.content);
  if (protect) checkCredentialBytes(Buffer.from(key));
  if (kind === "link" && (!UUID.test(key.split("/")[0]) || key.split("/").slice(1).join("/") !== "CLAUDE.md" || bytes.toString() !== "AGENTS.md"))
    throw storageError(400, "Unsupported symbolic link in storage tree");
  if (protect && kind !== "link") checkCredentialBytes(bytes);
  if (kind === "text") {
    if (bytes.includes(0)) throw storageError(400, "Stored text must be UTF-8");
    let value;
    try { value = utf8.decode(bytes); } catch { throw storageError(400, "Stored text must be UTF-8"); }
    if (key.endsWith(".json")) {
      let parsed;
      try { parsed = JSON.parse(value); } catch { /* Generic /file content can be incomplete JSON. */ }
      if (protect) noCredentials(parsed);
    }
  }
  return { key, kind, content: bytes, digest: digest(bytes) };
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    noCredentials(value);
    return value;
  } catch (error) { throw error.status ? error : storageError(409, "Invalid JSON in a managed document"); }
}

function parseLegacyLine(value) {
  try { return parseJson(value); }
  catch (error) { if (error.status === 400) throw error; return null; }
}

function configuredId(key, data, id) {
  if (!UUID.test(id) || data.id !== id) throw storageError(409, "Managed document ID differs from its directory");
  return { key: id, id, document_id: stableId("documents", key) };
}

function indexDocument(rows, doc) {
  const { key, kind, content } = doc;
  const [head, second, ...rest] = key.split("/");
  const docId = doc.id ?? stableId("documents", key);
  const bot = UUID.test(head);
  const rel = bot ? [second, ...rest].join("/") : rest.join("/");
  const add = (table, key, fields, id) => rows[table].set(key, { ...fields, id: id ?? stableId(table, key) });
  if (kind === "binary" || (kind === "text" && /\/avatar\.svg$/i.test(key))) {
    add("binary_assets", key, { document_id: docId, bot_id: bot ? head : null, room_id: head === "_rooms" ? second : null });
    return;
  }
  if (kind !== "text") return;
  const raw = Buffer.from(content).toString("utf8");
  if (bot && rel === "bot.json") {
    const data = parseJson(raw);
    const { id, document_id } = configuredId(key, data, head);
    add("bots", id, { document_id, content_hash: doc.digest, status: data.status ?? "active", space_id: data.spaceId ?? null }, id);
  } else if (head === "_spaces" && rel === "space.json") {
    const { id, document_id } = configuredId(key, parseJson(raw), second);
    add("spaces", id, { document_id, content_hash: doc.digest }, id);
  } else if (head === "_projects" && rel === "project.json") {
    const data = parseJson(raw);
    const { id, document_id } = configuredId(key, data, second);
    add("projects", id, { document_id, content_hash: doc.digest, owner_bot_id: data.ownerBotId, space_id: data.spaceId ?? null, status: data.status }, id);
    if (!Array.isArray(data.collaborators) || !Array.isArray(data.resources)) throw storageError(409, "Invalid project relationships");
    const members = new Set([data.ownerBotId]);
    for (const member of data.collaborators) {
      if (members.has(member.botId)) throw storageError(409, "Duplicate project member");
      members.add(member.botId);
      add("project_members", id + "/" + member.botId, { project_id: id, bot_id: member.botId,
        space_id: Object.hasOwn(member, "spaceId") ? member.spaceId : data.spaceId, permission: member.permission });
    }
    for (const resource of data.resources) {
      if (!ID.test(resource.id) || rows.project_resources.has(resource.id)) throw storageError(409, "Invalid or duplicate project resource ID");
      add("project_resources", resource.id, { project_id: id, type: resource.type, resource_key: resource.key, purpose: resource.purpose }, resource.id);
    }
  } else if (head === "_rooms" && rel === "room.json") {
    const data = parseJson(raw);
    const { id, document_id } = configuredId(key, data, second);
    add("rooms", id, { document_id, content_hash: doc.digest, space_id: data.spaceId ?? null }, id);
    if (!Array.isArray(data.memberBotIds) || new Set(data.memberBotIds).size !== data.memberBotIds.length)
      throw storageError(409, "Invalid room membership");
    for (const botId of data.memberBotIds) add("room_members", id + "/" + botId, { room_id: id, bot_id: botId });
  } else if (head === "_rooms" && rel === "messages.jsonl") {
    const ids = new Set(), seqs = new Set(), dedupes = new Set();
    for (const [line, value] of raw.split(/\r?\n/).entries()) {
      if (!value.trim()) continue;
      const msg = parseLegacyLine(value);
      if (typeof msg?.id !== "string" || ids.has(msg.id)) continue;
      const seq = Number.isSafeInteger(msg.seq) ? msg.seq : null;
      const scope = JSON.stringify([msg.audience ?? null, msg.senderType, msg.botId ?? null]);
      const dedupe = typeof msg.dedupeKey === "string" && msg.dedupeKey ? msg.dedupeKey : null;
      if ((seq !== null && seqs.has(seq)) || (dedupe && dedupes.has(scope + "\0" + dedupe))) continue;
      ids.add(msg.id); if (seq !== null) seqs.add(seq); if (dedupe) dedupes.add(scope + "\0" + dedupe);
      add("room_messages", key + ":" + msg.id, { room_id: second, document_id: docId, line: line + 1,
        seq, dedupe_key: dedupe, delivery_scope: scope,
        content: [msg.senderName, msg.text].filter(Boolean).join("\n") });
    }
  } else if (head === "_playbooks" && key.endsWith(".md")) {
    add("playbooks", key, { document_id: docId, content_hash: doc.digest });
  } else if (bot && rel.startsWith(".agents/skills/")) {
    add("skills", key, { document_id: docId, bot_id: head, content_hash: doc.digest });
  } else if (bot && rel === "routines.json") {
    const { routines } = parseJson(raw);
    if (!Array.isArray(routines)) throw storageError(409, "Invalid routine definitions");
    for (const job of routines) add("jobs", head + "/" + job.id, { document_id: docId, bot_id: head, data: JSON.stringify(job) });
  }

  const scope = key === "SHARED.md" ? "global" : bot ? "bot" : head === "_spaces" ? "space" : head === "_projects" ? "project" : null;
  if (!scope) return;
  const entryKind = scope === "global" || (scope === "space" && rel === "SHARED.md") ? "shared" :
    rel === "MEMORY.md" ? "memory" : rel === "STATE.md" ? "state" : rel === "DECISIONS.md" ? "decision" :
      rel.startsWith("archive/") && rel.endsWith(".jsonl") ? "archive" :
        /^(?:memory|notes)\/.+\.md$/.test(rel) ? "daily" : /^people\/.+\.md$/.test(rel) ? "people" : null;
  if (!entryKind) return;
  const lines = raw.split(/\r?\n/);
  const sourceIds = legacySourceIds(key, lines);
  const headings = entryKind === "memory" ? new Map(parseMemory(raw).headings.map((h) => [raw.slice(0, h.start).split("\n").length, h.title])) : new Map();
  let current = entryKind;
  for (const [idx, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (headings.get(idx + 1) === "## Pinned") current = "pinned";
    if (headings.get(idx + 1) === "## Learned") current = "learned";
    const text = entryKind === "archive" ? parseLegacyLine(line)?.content : entryKind === "people" ? path.basename(rel, ".md") + " " + line : line;
    if (typeof text !== "string") continue;
    add("memory_entries", key + ":" + (sourceIds[idx] ?? idx), { document_id: docId, scope,
      scope_id: bot ? head : second ?? null, kind: current, line: idx + 1, source_id: sourceIds[idx], content: text, raw: line });
  }
}

const indexed = ["spaces", "bots", "projects", "project_members", "project_resources", "rooms", "room_members",
  "room_messages", "playbooks", "skills", "binary_assets", "memory_entries", "jobs"];

function buildIndex(docs) {
  const rows = Object.fromEntries(indexed.map((table) => [table, new Map()]));
  const byKey = new Map(docs.map((doc) => [doc.key, doc]));
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  for (const doc of docs) indexDocument(rows, doc);
  for (const bot of rows.bots.values()) {
    const instructions = byKey.get(bot.id + "/INSTRUCTIONS.md");
    bot.content_hash = digest(JSON.stringify([bot.content_hash, instructions?.digest]));
  }
  for (const space of rows.spaces.values()) {
    const shared = byKey.get("_spaces/" + space.id + "/SHARED.md");
    space.content_hash = digest(JSON.stringify([space.content_hash, shared?.digest]));
  }
  const active = (id) => rows.bots.get(id)?.status === "active";
  const botSpace = (id) => rows.bots.get(id)?.space_id ?? null;
  for (const project of rows.projects.values()) {
    const raw = byId.get(project.document_id);
    const p = parseJson(Buffer.from(raw.content).toString("utf8"));
    if (!active(project.owner_bot_id) || (Object.hasOwn(p, "ownerSpaceId") ? p.ownerSpaceId : p.spaceId) !== botSpace(p.ownerBotId))
      throw storageError(409, "Project owner is inactive or no longer has the recorded space");
  }
  for (const member of rows.project_members.values()) {
    if (!active(member.bot_id) || (member.space_id ?? null) !== botSpace(member.bot_id))
      throw storageError(409, "Project collaborator is inactive or no longer has the recorded space");
  }
  for (const member of rows.room_members.values()) {
    if (!active(member.bot_id)) throw storageError(409, "Room member is inactive");
  }
  return rows;
}

/** Domain repository. The adapter owns transactions, SQL, versions, search and audit storage. */
const runtimeTables = new Set(["host_bindings", "context_deliveries", "job_runs", "job_watermarks", "leases_and_freezes"]);

export class Repository {
  constructor(adapter) { this.adapter = adapter; }
  get filename() { return this.adapter.filename; }
  documents() { return this.adapter.list("documents"); }
  getDocument(key) { return this.adapter.get("documents", key); }
  get(table, key) {
    if (table === "hub_devices") return this.devices().find((device) => device.key === key);
    return this.adapter.get(table, key);
  }
  list(table) { return table === "hub_devices" ? this.devices() : this.adapter.list(table); }
  search(query, options) { return this.adapter.search(query, options); }
  revisions(options) { return this.adapter.revisions(options); }
  latestDocumentRevision() { return this.adapter.latestDocumentRevision(); }
  latestAuthorizationRevision() { return this.adapter.latestAuthorizationRevision(); }
  latestRevision() { return this.adapter.latestRevision(); }
  close() { this.adapter.close(); }
  vacuumInto(file) { this.adapter.vacuumInto(file); }
  scheduleDefinitions() {
    return this.adapter.read(() => ({ bots: this.list("bots"), jobs: this.list("jobs").filter(({ document_id }) => document_id) }));
  }
  activeCounts() { return this.adapter.activeCounts(); }
  status() {
    return { sqliteVersion: this.adapter.sqliteVersion, fts5: this.adapter.fts5, latestRevision: this.latestRevision(),
      counts: Object.fromEntries(["documents", ...indexed, "bot_thread_focus", "context_deliveries", "job_runs", "job_watermarks", "leases_and_freezes", "host_bindings", "hub_devices"].map((table) => [table, this.adapter.count(table)])) };
  }
  snapshot({ knownDocumentRevision } = {}) {
    return this.adapter.read(() => {
      const revision = this.latestRevision(), documentRevision = this.latestDocumentRevision();
      return { revision, documentRevision, authorizationRevision: this.latestAuthorizationRevision(), documents: knownDocumentRevision === documentRevision ? undefined : this.documents() };
    });
  }

  changeDocuments({ changes = [], remove = [], actor, expectedRevision, expectedAuthorizationRevision, operation, initialize = false, metadata = {}, runtime = [], automation }) {
    return this.adapter.transaction(actor, () => {
      if (expectedRevision !== undefined && this.latestRevision() !== expectedRevision)
        throw storageError(409, "Storage changed during the operation", "VERSION_CONFLICT");
      if (expectedAuthorizationRevision !== undefined && this.latestAuthorizationRevision() !== expectedAuthorizationRevision)
        throw storageError(409, "Authorization changed during the operation", "VERSION_CONFLICT");
      for (const key of remove) {
        if (!treePath(key)) throw storageError(400, "Invalid storage path");
        this.adapter.remove("documents", key);
      }
      const keys = new Set();
      for (const input of changes) {
        const { key, kind, content, digest } = document(input);
        if (keys.has(key)) throw storageError(409, "Duplicate storage path");
        keys.add(key);
        const before = this.getDocument(key);
        if (initialize && before && (before.digest !== digest || before.kind !== kind))
          throw storageError(409, "Import differs from an existing authoritative document");
        this.adapter.put("documents", key, { kind, content, digest }, { id: stableId("documents", key), version: input.version });
      }
      this.#reindex();
      if (initialize) this.adapter.put("meta", "initialized", { value: "1" });
      for (const [key, value] of Object.entries(metadata)) this.adapter.put("meta", key, { value });
      for (const input of runtime) this.#putRuntime(input);
      automation?.();
      if (operation) this.adapter.audit(operation);
      return this.latestRevision();
    });
  }

  readRuntime(table, key) {
    if (!runtimeTables.has(table)) throw new TypeError("Invalid runtime table");
    const row = this.adapter.get(table, key);
    return row && JSON.parse(row.data);
  }

  #putRuntime({ table, key, data, hostId, jobId }) {
    const fields = { data: JSON.stringify(data) };
    if (table === "host_bindings") fields.host_id = hostId;
    else if (!runtimeTables.has(table)) throw new TypeError("Invalid runtime table");
    if (jobId !== undefined) fields.job_id = jobId;
    checkCredentialBytes(Buffer.from(fields.data));
    this.adapter.put(table, key, fields, { id: stableId(table, key) });
  }

  updateRuntime(table, key, actor, update, { hostId, related } = {}) {
    return this.adapter.transaction(actor, () => {
      const next = update(this.readRuntime(table, key));
      this.#putRuntime({ table, key, data: next, hostId });
      for (const entry of related?.(next) ?? []) this.#putRuntime(entry);
      return next;
    });
  }

  automationTransaction(actor, update) {
    const work = () => update({
      read: (table, key) => this.readRuntime(table, key),
      job: (key, data) => {
        const payload = JSON.stringify(data);
        checkCredentialBytes(Buffer.from(payload));
        return this.adapter.put("jobs", key, { data: payload }, { id: stableId("jobs", key) }).id;
      },
      put: (table, key, data, jobId) => this.#putRuntime({ table, key, data, jobId }),
      audit: (operation) => this.adapter.audit(operation),
    });
    return this.adapter.inTransaction ? work() : this.adapter.transaction(actor, work);
  }

  #reindex() {
    const rows = buildIndex(this.documents());
    for (const table of indexed) {
      const desired = rows[table];
      for (const row of this.adapter.list(table)) if (!desired.has(row.key) && (table !== "jobs" || row.document_id)) this.adapter.remove(table, row.key);
      for (const [key, { id, ...fields }] of desired) this.adapter.put(table, key, fields, { id });
    }
  }

  deliveryRun(id) { return this.adapter.get("delivery_runs", id); }

  deliveryRuns(filters) { return this.adapter.deliveryRuns(filters); }

  hasNewerDeliveryRun(row, issueMatches) { return this.adapter.hasNewerDeliveryRun(row, issueMatches); }

  createDeliveryRun(id, fields, { actor, authorize, issueMatches }) {
    return this.adapter.transaction(actor, () => {
      authorize();
      if (this.adapter.activeDeliveryRun(fields.project_id, fields.issue_ref, issueMatches))
        throw storageError(409, "该工单已有活跃交付单", "DELIVERY_ISSUE_ACTIVE");
      return this.adapter.put("delivery_runs", id, { issue_url: null, branch: null, worktree_path: null, head_commit_sha: null,
        checks_json: null, review_json: null, fix_approval_json: null, release_approval_json: null,
        completion_json: null, cancellation_json: null, ...fields }, { id, version: null });
    });
  }

  updateDeliveryRun(id, { actor, expectedVersion, authorize }, update) {
    return this.adapter.transaction(actor, () => {
      const row = this.deliveryRun(id);
      if (!row) throw storageError(404, "未知交付单");
      const project = authorize(row);
      if (row.version !== expectedVersion) throw storageError(409, "交付单已更新，请重新读取", "VERSION_CONFLICT");
      const fields = update(row, project);
      return this.adapter.put("delivery_runs", id, fields, { version: expectedVersion });
    });
  }

  threadFocus(hostId, environmentId, threadId) {
    return this.get("bot_thread_focus", JSON.stringify([hostId, environmentId, threadId]));
  }

  threadFocuses(hostId, botId, environmentId = null) { return this.adapter.threadFocuses(hostId, botId, environmentId); }
  hostThreadFocuses(hostId) { return this.adapter.hostThreadFocuses(hostId); }

  setThreadFocus({ hostId, environmentId, threadId, botId, mode, projectId, expectedVersion, actor, authorizationRevision, verifyBinding }) {
    return this.adapter.transaction(actor, () => {
      if (authorizationRevision !== this.latestAuthorizationRevision())
        throw storageError(409, "Project authorization changed", "VERSION_CONFLICT");
      verifyBinding?.();
      const previous = this.threadFocus(hostId, environmentId, threadId);
      if (previous && previous.bot_id !== botId) throw storageError(409, "Bot thread binding changed");
      if (expectedVersion !== undefined && expectedVersion !== (previous?.version ?? 0))
        throw storageError(409, "会话焦点已变化，请刷新后重试", "VERSION_CONFLICT");
      if (previous?.mode === mode && previous.project_id === projectId) return previous;
      const key = JSON.stringify([hostId, environmentId, threadId]);
      return this.adapter.put("bot_thread_focus", key, { host_id: hostId, environment_id: environmentId,
        thread_id: threadId, bot_id: botId, mode, project_id: projectId, updated_by: actor });
    });
  }

  recordOperation(actor, operation) {
    return this.adapter.transaction(actor, () => this.adapter.audit(operation));
  }

  revisionPage({ before = Number.MAX_SAFE_INTEGER, limit = 50, contentOnly = false }) {
    const rows = this.adapter.revisionPage({ before, limit: limit + 1, contentOnly });
    const names = new Map();
    const revisions = rows.slice(0, limit).map(({ record_key, rolled_back, ...row }) => ({ ...row,
      summary: row.entity === "documents" ? record_key : row.entity_id,
      ...(row.entity === "documents" && { targetName: this.#revisionTargetName(record_key, names), rolledBack: Boolean(rolled_back) }),
      previewable: row.entity === "documents" && this.#restorableText(record_key),
    }));
    return { revisions, nextBefore: rows.length > limit ? revisions.at(-1).sequence : null };
  }

  #revisionTargetName(key, names) {
    const [scope, id] = key.split("/");
    const config = UUID.test(scope) ? scope + "/bot.json" :
      scope === "_projects" ? scope + "/" + id + "/project.json" :
      scope === "_spaces" ? scope + "/" + id + "/space.json" :
      scope === "_rooms" ? scope + "/" + id + "/room.json" : null;
    if (!config) return null;
    if (!names.has(config)) {
      const doc = this.getDocument(config);
      const name = doc && parseLegacyLine(Buffer.from(doc.content).toString("utf8"))?.name;
      names.set(config, typeof name === "string" ? name : null);
    }
    return names.get(config);
  }

  #restorableText(key) {
    const parts = key?.split("/") ?? [];
    if (key === "SHARED.md") return true;
    const [scope, id, ...tail] = parts;
    const isNotes = (segments) => segments.length === 2 && ["memory", "people"].includes(segments[0]) && segments[1].endsWith(".md");
    if (scope === "_projects") return this.get("projects", id)?.status === "active" &&
      (["PROJECT.md", "MEMORY.md", "DECISIONS.md", "STATE.md"].includes(tail.join("/")) || isNotes(tail));
    if (scope === "_spaces") return tail.join("/") === "SHARED.md" && Boolean(this.get("spaces", id));
    return UUID.test(scope ?? "") && this.get("bots", scope)?.status === "active" &&
      (["INSTRUCTIONS.md", "MEMORY.md", "STATE.md"].includes(id) && !tail.length || isNotes(parts.slice(1)) ||
        parts.length === 5 && id === ".agents" && tail[0] === "skills" && tail[2] === "SKILL.md");
  }

  #textRollbackPlan(id) {
    const row = this.adapter.transactionRevisions(id).find((item) => item.id === id);
    if (!row) throw storageError(404, "Revision not found");
    if (row.entity !== "documents" || !this.#restorableText(row.record_key))
      throw storageError(409, "This revision is not a restorable text document");
    const before = JSON.parse(row.before), after = JSON.parse(row.after);
    if ([before, after].some((doc) => doc && doc.kind !== "text")) throw storageError(409, "This revision is not a text document");
    const current = this.getDocument(row.record_key);
    const latest = this.adapter.latestRecordRevision("documents", row.record_key);
    const matches = latest === row.sequence && (after ? current?.version === after.version && current.digest === after.digest : !current);
    if (current && current.kind !== "text") throw storageError(409, "The current document is not text");
    const text = (doc) => doc ? Buffer.from(doc.content.base64, "base64").toString("utf8") : null;
    const currentText = current ? Buffer.from(current.content).toString("utf8") : null;
    const previousText = text(before);
    validateWritePayload([currentText, previousText]);
    return { path: row.record_key, current: currentText, previous: previousText, canRollback: matches, expectedRevision: latest };
  }

  previewTextRollback(id) { return this.adapter.read(() => this.#textRollbackPlan(id)); }

  rollbackText(id, { actor, expectedRevision, authorizationRevision, validate }) {
    return this.adapter.transaction(actor, () => {
      if (this.latestAuthorizationRevision() !== authorizationRevision)
        throw storageError(409, "Document authorization changed", "VERSION_CONFLICT");
      const plan = this.#textRollbackPlan(id);
      if (!plan.canRollback || plan.expectedRevision !== expectedRevision)
        throw storageError(409, "Document has changed since the selected revision", "VERSION_CONFLICT");
      validate?.(plan);
      if (plan.previous === null) this.adapter.remove("documents", plan.path);
      else {
        const { content, kind, digest } = document({ key: plan.path, kind: "text", content: plan.previous });
        this.adapter.put("documents", plan.path, { content, kind, digest }, { id: stableId("documents", plan.path) });
      }
      this.#reindex();
      this.adapter.audit("rollback:" + id);
      return { revision: this.latestRevision() };
    });
  }

  replaceSnapshot(documents, { actor, upstreamRevision } = {}) {
    const changes = documents.map(document);
    const target = new Set(changes.map(({ key }) => key));
    const current = this.snapshot();
    const metadata = upstreamRevision === undefined ? {} : { upstreamRevision: String(upstreamRevision),
      upstreamDigest: digest(JSON.stringify(changes.map(({ key, digest }) => [key, digest]).sort())) };
    return this.changeDocuments({ changes, remove: current.documents.filter(({ key }) => !target.has(key)).map(({ key }) => key),
      actor, expectedRevision: current.revision, metadata });
  }

  rollback(id, { actor, expectedRevision }) {
    const snapshot = this.snapshot();
    if (expectedRevision !== snapshot.revision) throw storageError(409, "Storage version conflict");
    const group = this.adapter.transactionRevisions(id);
    if (!group.length) throw storageError(404, "Revision not found");
    const changes = [], remove = [];
    const byKey = new Map(snapshot.documents.map((doc) => [doc.key, doc]));
    const documents = group.filter((row) => row.entity === "documents");
    if (!documents.length) throw storageError(409, "This revision has no restorable documents");
    for (const row of documents) {
      const before = JSON.parse(row.before);
      const after = JSON.parse(row.after);
      const current = byKey.get(row.record_key);
      if (after ? current?.version !== after.version || current.digest !== after.digest || current.kind !== after.kind : current)
        throw storageError(409, "Document has changed since the selected revision");
      if (before) changes.push({ key: before.key, kind: before.kind, content: Buffer.from(before.content.base64, "base64") });
      else remove.push(row.record_key);
    }
    return this.changeDocuments({ changes, remove, actor, expectedRevision, operation: "rollback:" + group[0].transaction_id });
  }

  issueDevice({ id, label, token, actor, canWrite = true }) {
    if (!UUID.test(id) || typeof label !== "string" || !/^[\p{L}\p{N} ._-]{1,80}$/u.test(label) ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(token) || label.includes(token) || typeof canWrite !== "boolean") throw storageError(400, "Invalid device registration");
    this.adapter.transaction(actor, () => this.adapter.put("hub_devices", id,
      { label, digest: digest(token), revoked_at: null, can_write: Number(canWrite) }, { id, version: null }));
    protectCredential(token);
    return id;
  }
  devices() {
    return this.adapter.list("hub_devices").map(({ digest: _hash, ...device }) => device);
  }
  revokeDevice(id, { actor, version }) {
    return this.adapter.transaction(actor, () => {
      const row = this.adapter.get("hub_devices", id);
      if (!row) throw storageError(404, "Unknown Hub device");
      this.adapter.put("hub_devices", id, { revoked_at: row.revoked_at ?? Date.now() }, { version });
      return id;
    });
  }
  authenticateDevice(authorization) {
    const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(authorization ?? "")?.[1];
    if (!token) return null;
    const hash = Buffer.from(digest(token), "hex");
    let device;
    for (const row of this.adapter.list("hub_devices")) {
      if (timingSafeEqual(hash, Buffer.from(row.digest, "hex")) && row.revoked_at === null) device = row;
    }
    return device ? { id: device.id, canWrite: Boolean(device.can_write) } : null;
  }
}
