import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseCron, calendarSlot, validateSchedule } from '../daemon/kernel/cron.mjs';
import { ControlledExecutionKernel } from '../daemon/kernel/execution-kernel.mjs';
import { resolveScope } from '../daemon/kernel/scope.mjs';
import { SQLiteAdapter } from '../daemon/storage/sqlite-adapter.mjs';
import { Repository, jsonDocument } from '../daemon/storage/repository.mjs';

const shanghai = (expression) => ({ type: 'cron', expression, timeZone: 'Asia/Shanghai' });
const at = (value) => Date.parse(value);
const cron = (expression, value, last = 0) => calendarSlot(shanghai(expression), last, 0, at(value));

function repoFor(t, filename = ':memory:') {
  const repo = new Repository(new SQLiteAdapter(filename));
  t.after(() => repo.close());
  return repo;
}

test('Cron uses Shanghai calendar dates and standard lists, ranges, steps and day matching', () => {
  for (const [expression, stamp] of [['0 9 1 * *', '2027-01-01T01:00:00Z'], ['0 9 * * 1', '2027-01-04T01:00:00Z'],
    ['30 13 * * 5', '2027-01-08T05:30:00Z'], ['0,15-45/15 9 * 1-2 1-5', '2027-02-08T01:45:00Z'],
    ['0 9 1 * 1', '2027-01-04T01:00:00Z']]) {
    assert.equal(cron(expression, stamp), at(stamp));
    assert.equal(cron(expression, stamp, at(stamp)), null);
  }
  assert.equal(cron('0 9 1 * *', '2027-01-02T01:00:00Z'), null);
  assert.equal(cron('0 9 * * 7', '2027-01-03T01:00:00Z'), at('2027-01-03T01:00:00Z'));
  assert.throws(() => parseCron('* * * * 8'));
  assert.throws(() => validateSchedule({ ...shanghai('* * * * *'), timeZone: 'GMT+8' }));
  const once = validateSchedule({ type: 'once', at: '2027-01-01T09:00+08:00' });
  assert.equal(calendarSlot(once, 0, 0, at('2027-01-02T02:00:00Z')), at(once.at));
  assert.equal(calendarSlot(once, at(once.at), 0, at('2027-01-02T02:00:00Z')), null);
});

test('space_read intersects active projects and preserves evidence of underlying grants', () => {
  const bot = randomUUID(), space = randomUUID(), other = randomUUID();
  const visible = [{ id: randomUUID(), spaceId: space, status: 'active', permission: 'contribute' },
    { id: randomUUID(), spaceId: other, status: 'active', permission: 'owner' },
    { id: randomUUID(), spaceId: space, status: 'paused', permission: 'read' }];
  const store = { visible: () => visible };
  const allowed = resolveScope(store, bot, { type: 'space_read', spaceId: space }, { botSpace: space, spaceExists: () => true });
  assert.deepEqual(allowed, [{ ...visible[0], effectivePermission: 'read' }]);
  assert.throws(() => resolveScope(store, bot, { type: 'space_read', spaceId: space }, { botSpace: other, spaceExists: () => true }), { code: 'AUTH_REVOKED_OR_DRIFTED' });
});

test('claim, revoke and ambiguous receipt persist fail-closed and resolutions consume one retry', (t) => {
  const repo = repoFor(t);
  let clock = 100, receipt = null, role = 'contribute';
  const kernel = new ControlledExecutionKernel({ repo, observer: { readRun: () => receipt }, now: () => clock, receiptTimeoutMs: 10 });
  const job = { kind: 'routine', ownerId: randomUUID(), id: randomUUID() };
  const authorize = () => role;
  const first = kernel.claim(job, { slot: 10 });
  assert.throws(() => kernel.claim(job, { slot: 11 }), /已领取/);
  kernel.authorize(first.runId, authorize);
  role = 'read';
  repo.changeDocuments({ actor: 'test:policy', changes: [jsonDocument('SHARED.md', { content: 'modified' })] });
  assert.throws(() => kernel.authorize(first.runId, authorize), { code: 'AUTH_REVOKED_OR_DRIFTED' });
  assert.equal(kernel.state(first.runId).state, 'frozen');
  assert.throws(() => kernel.resolve(first.runId, { action: 'skip_slot', confirmed: false }, () => true, 'test:operator'), { status: 400 });
  assert.throws(() => kernel.resolve(first.runId, { action: 'skip_slot', confirmed: true }, () => false, 'test:operator'), { status: 404 });
  kernel.resolve(first.runId, { action: 'skip_slot', confirmed: true }, () => true, 'test:operator');
  assert.throws(() => kernel.claim(job, { slot: 10 }), /槽位已领取/);

  const second = kernel.claim(job, { slot: 20 });
  kernel.authorize(second.runId, authorize);
  kernel.dispatch(second.runId);
  kernel.receipt(second.runId, { threadId: 'fixture', runId: 'run%3Aopaque', projectId: 'p' });
  clock += 11;
  assert.equal(kernel.observe(second.runId), null);
  assert.equal(kernel.freezes(() => true)[0].code, 'RECEIPT_UNCONFIRMED');
  assert.throws(() => kernel.claim(job, { slot: 30 }), { code: 'RECEIPT_UNCONFIRMED' });
  const resolve = () => kernel.resolve(second.runId, { action: 'retry_once', confirmed: true }, () => true, 'test:operator');
  assert.throws(resolve, { code: 'T3_TERMINATION_UNCONFIRMED' });
  receipt = { status: 'interrupted', settled: true };
  kernel.pollFrozenRuns(() => { throw new Error('Terminal run needs no interrupt'); });
  resolve();
  const retry = kernel.claim(job, { slot: 30 });
  assert.equal(retry.slot, 20);
  assert.equal(retry.retry, true);
  kernel.authorize(retry.runId, authorize);
  kernel.dispatch(retry.runId);
  kernel.receipt(retry.runId, { threadId: 'fixture', runId: 'retry-run', projectId: 'p' });
  receipt = { status: 'completed', settled: true };
  assert.equal(kernel.observe(retry.runId).status, 'completed');
  kernel.complete(retry.runId, 'succeeded');
  assert.equal(kernel.retryPending(job), false);
  const audits = repo.revisions({ limit: 1000 }).filter(({ operation }) => operation.startsWith('kernel_freeze_'));
  assert.deepEqual(audits.map(({ actor, operation }) => [actor, operation]), [
    ['test:operator', 'kernel_freeze_skip_slot'], ['test:operator', 'kernel_freeze_retry_once'],
  ]);
});

test('a late native receipt survives a frozen dispatch and is interrupted after restart', async (t) => {
  const repo = repoFor(t);
  let status = 'running';
  const options = { repo, observer: { readRun: () => ({ status, settled: status === 'interrupted' }) } };
  const before = new ControlledExecutionKernel(options);
  const run = before.claim({ kind: 'routine', ownerId: randomUUID(), id: randomUUID() });
  before.authorize(run.runId, () => 'old grant');
  before.dispatch(run.runId);
  assert.throws(() => before.authorize(run.runId, () => null), { code: 'AUTH_REVOKED_OR_DRIFTED' });
  const receipt = { threadId: 'thread', runId: 'run%3Aopaque', projectId: 'fixture' };
  before.receipt(run.runId, receipt);
  const restarted = new ControlledExecutionKernel(options);
  let stopped;
  restarted.pollFrozenRuns((value) => { stopped = value; });
  await Promise.resolve();
  assert.deepEqual(stopped, receipt);
  const resolve = (action) => restarted.resolve(run.runId, { action, confirmed: true }, () => true, 'test:operator');
  assert.throws(() => resolve('skip_slot'), { code: 'T3_TERMINATION_UNCONFIRMED' });
  assert.throws(() => resolve('retry_once'), { code: 'T3_TERMINATION_UNCONFIRMED' });
  status = 'interrupted';
  restarted.pollFrozenRuns(() => assert.fail('Terminal run needs no interrupt'));
  resolve('retry_once');
});
