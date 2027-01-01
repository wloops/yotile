import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const runs = 'orchestration_v2_projection_runs';
const threads = 'orchestration_v2_projection_threads';
const items = 'orchestration_v2_projection_turn_items';
const settled = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'rolled_back']);

export function t3DatabasePath(home, env = process.env) {
  if (env.YOTILE_BOTS_T3_DB_PATH) return path.resolve(env.YOTILE_BOTS_T3_DB_PATH);
  const base = env.YOTILE_ROUTINES_T3_BASE_DIR || env.T3CODE_HOME || path.join(home, '.t3');
  return path.resolve(base.replace(/^~(?=\/)/, home), 'userdata', ['statev2', 'sqlite'].join('.'));
}

export class T3ReceiptObserver {
  constructor(filename) { this.filename = filename; }

  read(work) {
    const db = new DatabaseSync(this.filename, { readOnly: true, allowExtension: false });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=250');
      return work(db);
    } finally { db.close(); }
  }

  readRun({ threadId, runId, projectId }) {
    if (typeof runId !== 'string' || typeof threadId !== 'string') return null;
    return this.read((db) => {
      const run = db.prepare(
        'SELECT run.status, run.run_id, json_extract(run.payload_json, \'$.userMessageId\') AS messageId ' +
        'FROM ' + runs + ' run JOIN ' + threads + ' thread USING (thread_id) ' +
        'WHERE run.thread_id = ? AND run.run_id = ? AND thread.deleted_at IS NULL AND (? IS NULL OR thread.project_id = ?)'
      ).get(threadId, runId, projectId ?? null, projectId ?? null);
      if (!run) return null;
      const item = run.status === 'completed' && db.prepare(
        'SELECT json_extract(payload_json, \'$.text\') AS text FROM ' + items +
        ' WHERE thread_id = ? AND run_id = ? AND type = \'assistant_message\' AND status = \'completed\' ' +
        'AND (json_extract(payload_json, \'$.phase\') IS NULL OR json_extract(payload_json, \'$.phase\') = \'final\') ' +
        'ORDER BY CASE WHEN json_extract(payload_json, \'$.phase\') = \'final\' THEN 0 ELSE 1 END, ordinal DESC LIMIT 1'
      ).get(threadId, runId);
      const pending = run.status === 'waiting' && db.prepare(
        'SELECT kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = ? ORDER BY created_at DESC LIMIT 1'
      ).get(threadId, 'pending');
      const waiting = pending && /input|question/i.test(pending.kind) ? 'input' : 'approval';
      return { runId, ...(run.status === 'waiting' && { waiting }), messageId: run.messageId, status: run.status, settled: settled.has(run.status), reply: item?.text?.trim() || null };
    });
  }

  delivery({ threadId, messageId, projectId, completedOnly = false }) {
    return this.read((db) => db.prepare(
      'SELECT run.run_id AS runId FROM ' + runs + ' run JOIN ' + threads + ' thread USING (thread_id) ' +
      'WHERE run.thread_id = ? AND thread.deleted_at IS NULL AND (? IS NULL OR thread.project_id = ?) ' +
      'AND json_extract(run.payload_json, \'$.userMessageId\') = ? AND (? = 0 OR run.status = \'completed\') ORDER BY run.ordinal DESC LIMIT 1'
    ).get(threadId, projectId ?? null, projectId ?? null, messageId, Number(completedOnly))?.runId ?? null);
  }

  messageDelivered({ threadId, projectId, messageId }) {
    return this.read((db) => Boolean(db.prepare(
      'SELECT 1 FROM orchestration_v2_projection_messages JOIN ' + threads + ' USING (thread_id) ' +
      'WHERE thread_id = ? AND project_id = ? AND deleted_at IS NULL AND message_id = ?'
    ).get(threadId, projectId, messageId)));
  }

  handoffTarget({ threadId, projectId }) {
    return this.read((db) => {
      const row = db.prepare('SELECT project_id, archived_at, deleted_at, ' +
        'EXISTS (SELECT 1 FROM ' + runs + ' run WHERE run.thread_id = thread.thread_id) OR ' +
        'EXISTS (SELECT 1 FROM orchestration_v2_projection_messages msg WHERE msg.thread_id = thread.thread_id) AS populated ' +
        'FROM ' + threads + ' thread WHERE thread_id = ?').get(threadId);
      if (!row) return 'missing';
      if (row.project_id !== projectId || row.archived_at !== null || row.deleted_at !== null)
        return 'unavailable';
      return row.populated ? 'populated' : 'empty';
    });
  }

  investigationPreparation({ threadId, projectId, runId, messageId }) {
    return this.read((db) => db.prepare(
      "SELECT run.status, json_extract(run.payload_json, '$.completedAt') AS completedAt, " +
      "json_extract(thread.payload_json, '$.worktreePath') AS path, " +
      'EXISTS (SELECT 1 FROM ' + items + ' item WHERE item.thread_id = thread.thread_id AND item.run_id = run.run_id ' +
      "AND item.type = 'command_execution' AND item.status = 'completed' " +
      "AND json_extract(item.payload_json, '$.input') = 'Preparing workspace') AS preparationReady, " +
      'EXISTS (SELECT 1 FROM ' + items + ' item WHERE item.thread_id = thread.thread_id AND item.run_id = run.run_id ' +
      "AND item.type = 'error' AND item.status = 'failed' " +
      "AND json_extract(item.payload_json, '$.failure.code') = 'workspace_preparation_failed') AS preparationFailed " +
      'FROM ' + runs + ' run JOIN ' + threads + ' thread USING (thread_id) ' +
      'WHERE run.thread_id = ? AND thread.project_id = ? AND thread.deleted_at IS NULL AND run.run_id = ? ' +
      "AND json_extract(run.payload_json, '$.userMessageId') = ?"
    ).get(threadId, projectId, runId, messageId));
  }
}

// The queue is scoped to a single T3 host. Only a matched SQLite row can be
// promoted to an outbound ACK. An outage leaves confirmed rows in the queue.
export function createDeliveryQueue({ observer, load, save, acknowledge, now = Date.now, ttlMs = 7 * 86_400_000 }) {
  let running;
  const update = (id, apply) => {
    const pending = { ...load() };
    if (!Object.hasOwn(pending, id)) return;
    const next = apply(pending[id]);
    if (next) pending[id] = next;
    else delete pending[id];
    save(pending);
  };
  function track(delivery) {
    const { deliveryId, threadId, messageId, projectId } = delivery;
    if (!deliveryId || !threadId || !messageId) return;
    const pending = Object.fromEntries(Object.entries(load()).filter(([, row]) => now() - row.at < ttlMs));
    if (!Object.hasOwn(pending, deliveryId)) save({ ...pending, [deliveryId]: { deliveryId, threadId, messageId, projectId, at: now() } });
  }
  async function flush() {
    for (const row of Object.values(load())) {
      if (now() - row.at >= ttlMs) { update(row.deliveryId, () => null); continue; }
      let runId = row.runId;
      if (!runId) {
        try { runId = observer.delivery({ ...row, completedOnly: true }); }
        catch { continue; }
        if (!runId) continue;
        update(row.deliveryId, (current) => ({ ...current, runId }));
      }
      try {
        await acknowledge({ deliveryId: row.deliveryId, threadId: row.threadId, messageId: row.messageId, runId });
        update(row.deliveryId, () => null);
      } catch (error) {
        if ([400, 403, 404, 409].includes(error.status)) update(row.deliveryId, () => null);
      }
    }
  }
  return { track, tick() {
    running ??= flush().finally(() => { running = undefined; });
    return running;
  } };
}
