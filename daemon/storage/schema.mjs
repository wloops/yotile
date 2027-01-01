export const SCHEMA_VERSION = 5;

const recordColumns =
  "key TEXT NOT NULL UNIQUE, version INTEGER NOT NULL CHECK(version > 0), " +
  "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL";
const columns = "id TEXT PRIMARY KEY, " + recordColumns;

// File bytes retain legacy formatting, including JSONL separators and Markdown layout.
// The domain tables are maintained in the same transaction as these documents.
export const TABLES = Object.freeze({
  meta: "value TEXT NOT NULL",
  documents: "content BLOB NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','binary','link')), digest TEXT NOT NULL",
  spaces: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL",
  bots: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL, space_id TEXT REFERENCES spaces(id), status TEXT NOT NULL CHECK(status IN ('active','archived'))",
  projects: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL, space_id TEXT REFERENCES spaces(id), owner_bot_id TEXT NOT NULL REFERENCES bots(id), status TEXT NOT NULL CHECK(status IN ('active','paused','archived'))",
  project_members: "project_id TEXT NOT NULL REFERENCES projects(id), bot_id TEXT NOT NULL REFERENCES bots(id), space_id TEXT REFERENCES spaces(id), permission TEXT NOT NULL CHECK(permission IN ('read','contribute')), UNIQUE(project_id, bot_id)",
  project_resources: "project_id TEXT NOT NULL REFERENCES projects(id), type TEXT NOT NULL, resource_key TEXT NOT NULL, purpose TEXT NOT NULL",
  playbooks: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL",
  skills: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id)",
  binary_assets: "document_id TEXT NOT NULL REFERENCES documents(id), bot_id TEXT REFERENCES bots(id), room_id TEXT REFERENCES rooms(id)",
  rooms: "document_id TEXT NOT NULL REFERENCES documents(id), content_hash TEXT NOT NULL, space_id TEXT REFERENCES spaces(id)",
  room_members: "room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT NOT NULL REFERENCES bots(id), UNIQUE(room_id, bot_id)",
  room_messages: "document_id TEXT NOT NULL REFERENCES documents(id), room_id TEXT NOT NULL REFERENCES rooms(id), seq INTEGER, dedupe_key TEXT, delivery_scope TEXT NOT NULL, line INTEGER NOT NULL, content TEXT NOT NULL, UNIQUE(room_id, seq), UNIQUE(room_id, delivery_scope, dedupe_key)",
  memory_entries: "document_id TEXT NOT NULL REFERENCES documents(id), scope TEXT NOT NULL CHECK(scope IN ('global','space','bot','project')), scope_id TEXT, kind TEXT NOT NULL, line INTEGER NOT NULL, source_id TEXT, content TEXT NOT NULL, raw TEXT NOT NULL",
  context_deliveries: "bot_id TEXT REFERENCES bots(id), data TEXT NOT NULL",
  jobs: "document_id TEXT REFERENCES documents(id), bot_id TEXT REFERENCES bots(id), data TEXT NOT NULL",
  job_runs: "job_id TEXT REFERENCES jobs(id), data TEXT NOT NULL",
  job_watermarks: "job_id TEXT REFERENCES jobs(id), data TEXT NOT NULL",
  leases_and_freezes: "job_id TEXT REFERENCES jobs(id), data TEXT NOT NULL",
  host_bindings: "host_id TEXT NOT NULL, data TEXT NOT NULL",
  // Retained for compatibility with existing databases and backups.
  project_sessions: "project_id TEXT NOT NULL, host_id TEXT NOT NULL, owner_bot_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation > 0), environment_id TEXT NOT NULL, t3_project_id TEXT NOT NULL, t3_thread_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('active','archived_generation')), handoff_summary TEXT, UNIQUE(project_id, host_id, generation)",
  bot_thread_focus: "host_id TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, " +
    "mode TEXT NOT NULL CHECK(mode IN ('auto','none','project')), project_id TEXT, updated_by TEXT NOT NULL, " +
    "PRIMARY KEY(host_id, environment_id, thread_id), CHECK((mode = 'project') = (project_id IS NOT NULL))",
  project_pins: "project_id TEXT NOT NULL UNIQUE, pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), last_opened_at INTEGER",
  delivery_runs: "project_id TEXT NOT NULL, owner_bot_id TEXT NOT NULL, tracker_adapter TEXT NOT NULL, " +
    "issue_ref TEXT NOT NULL, issue_url TEXT, issue_title TEXT NOT NULL, " +
    "source_kind TEXT NOT NULL CHECK(source_kind IN ('group','direct','manual')), " +
    "stage TEXT NOT NULL CHECK(stage IN ('draft','fix_approved','in_review','release_approved','completed','canceled','frozen')), " +
    "branch TEXT, worktree_path TEXT, head_commit_sha TEXT, high_risk INTEGER NOT NULL CHECK(high_risk IN (0,1)), " +
    "checks_json TEXT, review_json TEXT, fix_approval_json TEXT, release_approval_json TEXT, completion_json TEXT, " +
    "writebacks_json TEXT NOT NULL, scope_json TEXT NOT NULL, tracker_json TEXT NOT NULL, cancellation_json TEXT",
  hub_devices: "label TEXT NOT NULL, digest TEXT NOT NULL UNIQUE CHECK(length(digest) = 64), revoked_at INTEGER, can_write INTEGER NOT NULL CHECK(can_write IN (0,1))",
});

export function createSchema(db) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version === SCHEMA_VERSION) return;
  if (![0, 1, 2, 3, 4].includes(version)) throw new Error("Unsupported Yotile SQLite schema");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [table, definition] of Object.entries(TABLES)) {
      const metadata = table === "bot_thread_focus" ? "id TEXT NOT NULL UNIQUE, " + recordColumns : columns;
      db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${metadata}, ${definition}) STRICT`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS revisions (
        ${columns}, sequence INTEGER NOT NULL UNIQUE, transaction_id TEXT NOT NULL,
        actor TEXT NOT NULL, entity TEXT NOT NULL, operation TEXT NOT NULL,
        entity_id TEXT, record_key TEXT, before TEXT, after TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS revisions_transaction ON revisions(transaction_id, sequence);
      CREATE INDEX IF NOT EXISTS revisions_record ON revisions(entity, record_key, sequence);
      CREATE INDEX IF NOT EXISTS revisions_entity_sequence ON revisions(entity, sequence);
      CREATE INDEX IF NOT EXISTS memory_scope ON memory_entries(scope, scope_id, document_id, line);
      CREATE UNIQUE INDEX IF NOT EXISTS project_sessions_active ON project_sessions(project_id, host_id) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS bot_thread_focus_by_bot ON bot_thread_focus(host_id, bot_id, environment_id);
      CREATE INDEX IF NOT EXISTS delivery_runs_project ON delivery_runs(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS delivery_runs_owner ON delivery_runs(owner_bot_id, stage);
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_runs_active_issue ON delivery_runs(project_id, issue_ref)
        WHERE stage NOT IN ('completed', 'canceled');
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(entry_id UNINDEXED, tokens, bigrams, tokenize='unicode61');
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
