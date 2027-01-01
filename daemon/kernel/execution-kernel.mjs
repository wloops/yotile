import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { storageError } from '../storage/errors.mjs';
import { authorizationSnapshot, recheckAuthorization } from './scope.mjs';

const jobs = 'jobs';
const runs = 'job_runs';
const watermarks = 'job_watermarks';
const leases = 'leases_and_freezes';
const authDrift = 'AUTH_REVOKED_OR_DRIFTED';
const receiptMissing = 'RECEIPT_UNCONFIRMED';
const detail = {
  [authDrift]: '执行期间授权被撤回或发生变化',
  [receiptMissing]: '无法核实 T3 投递或执行回执，请核对实际运行状态',
};
const conflict = (message, code) => storageError(409, message, code);
const terminal = new Set(['completed', 'frozen']);
const dispatchedStates = new Set(['dispatched', 'receipt_confirmed']);
const needsTermination = (run) => ['room', 'routine'].includes(run.job.kind) &&
  dispatchedStates.has(run.freeze?.lastState) && run.termination?.confirmedAt === undefined;

export class ControlledExecutionKernel {
  #owner = randomUUID();
  #interrupting = new Set();
  constructor({ repo, observer, now = Date.now, receiptTimeoutMs = 60_000 }) {
    this.repo = repo;
    this.observer = observer;
    this.now = now;
    this.receiptTimeoutMs = receiptTimeoutMs;
  }

  #tx(work, actor = 'daemon:kernel') { return this.repo.automationTransaction(actor, work); }
  #key(job) { return 'kernel:' + job.kind + ':' + job.ownerId + ':' + job.id; }

  claim(job, { slot = null, runId = randomUUID() } = {}) {
    const { kind, ownerId, id } = job;
    const key = this.#key(job);
    return this.#tx((tx) => {
      const lease = tx.read(leases, key);
      const watermark = tx.read(watermarks, key) ?? {};
      if (lease?.freeze) throw conflict('任务已冻结', lease.freeze.code);
      if (lease?.runId) throw conflict('任务已领取');
      const retry = watermark.retry === true;
      const actualSlot = retry ? watermark.slot ?? null : slot;
      if (!retry && slot !== null && watermark.slot !== undefined && slot <= watermark.slot) throw conflict('本槽位已领取');
      const jobId = tx.job(key, { kind, ownerId, id });
      if (tx.read(runs, runId)) throw conflict('任务运行 ID 已登记');
      const run = { runId, key, jobId, job: { kind, ownerId, id }, slot: actualSlot, retry, state: 'claimed', at: this.now() };
      tx.put(runs, runId, run, jobId);
      tx.put(leases, key, { runId, owner: this.#owner, pid: process.pid }, jobId);
      tx.put(watermarks, key, { ...watermark, ...(actualSlot !== null && { slot: actualSlot }), retry: false }, jobId);
      return run;
    });
  }

  #update(runId, update) {
    return this.#tx((tx) => {
      const run = tx.read(runs, runId);
      if (!run || terminal.has(run.state) || tx.read(leases, run.key)?.runId !== runId) throw conflict('任务运行状态已改变');
      const next = update(run, tx);
      tx.put(runs, runId, next, run.jobId);
      return next;
    });
  }

  state(runId) { return this.repo.readRuntime(runs, runId); }
  retryPending(job) { return this.repo.readRuntime(watermarks, this.#key(job))?.retry === true; }
  blocked(job) { return Boolean(this.repo.readRuntime(leases, this.#key(job))?.freeze); }

  authorize(runId, authorize) {
    let run;
    try {
      run = this.#update(runId, (current) => {
        const auth = current.auth ? recheckAuthorization(this.repo, current.auth, authorize) : authorizationSnapshot(this.repo, authorize);
        return { ...current, auth, state: current.state === 'claimed' ? 'auth_checked' : current.state };
      });
    } catch (error) {
      if (error.code === authDrift) this.freeze(runId, authDrift);
      throw error;
    }
    return run;
  }

  check(runId, authorize) {
    const run = this.state(runId);
    if (!run?.auth || terminal.has(run.state)) throw conflict('任务运行状态已改变');
    return recheckAuthorization(this.repo, run.auth, authorize);
  }

  dispatch(runId, delivery) {
    this.#update(runId, (run) => {
      if (run.state !== 'auth_checked') throw conflict('投递前须复核授权');
      return { ...run, state: 'dispatched', deadline: this.now() + this.receiptTimeoutMs, ...(delivery && { delivery }) };
    });
  }

  receipt(runId, { threadId, runId: t3RunId, projectId }) {
    const incoming = { threadId, runId: t3RunId, projectId };
    this.#tx((tx) => {
      const run = tx.read(runs, runId);
      if (run?.receipt?.runId === t3RunId && run.receipt.threadId === threadId && run.receipt.projectId === projectId) return;
      const lease = run && tx.read(leases, run.key);
      if (!run || run.receipt || (run.state === 'dispatched' ? lease?.runId !== runId :
        !(run.state === 'frozen' && lease?.freeze?.id === runId && needsTermination(run))))
        throw conflict('当前状态无法登记 T3 回执');
      tx.put(runs, runId, { ...run, receipt: incoming }, run.jobId);
    });
  }

  #nativeRun(run, observer) {
    const matched = !run.receipt && run.delivery && observer?.delivery(run.delivery);
    const receipt = run.receipt ?? (matched ? { threadId: run.delivery.threadId, projectId: run.delivery.projectId, runId: matched } : null);
    return { receipt, observed: receipt ? observer?.readRun(receipt) : null };
  }

  observe(runId, observer = this.observer) {
    let run = this.state(runId);
    if (!run || terminal.has(run.state)) return null;
    let observed;
    try {
      const native = this.#nativeRun(run, observer);
      if (native.receipt && !run.receipt) {
        this.receipt(runId, native.receipt);
        run = this.state(runId);
      }
      observed = native.observed;
    }
    catch { /* Keep watching until the persisted receipt deadline. */ }
    if (!observed) {
      if (['dispatched', 'receipt_confirmed'].includes(run.state) && this.now() >= run.deadline) this.freeze(runId, receiptMissing);
      return null;
    }
    if (run.state === 'dispatched') this.#update(runId, (current) => ({ ...current, state: 'receipt_confirmed', deadline: this.now() + this.receiptTimeoutMs }));
    else if (run.deadline <= this.now() && !observed.settled) this.#update(runId, (current) => ({ ...current, deadline: this.now() + this.receiptTimeoutMs }));
    return observed;
  }

  complete(runId, outcome) {
    return this.#update(runId, (run, tx) => {
      if (run.state === 'dispatched') throw conflict('T3 回执待核对', receiptMissing);
      tx.put(leases, run.key, {}, run.jobId);
      return { ...run, state: 'completed', outcome, finishedAt: this.now() };
    });
  }

  freeze(runId, code) {
    return this.#update(runId, (run, tx) => {
      const freeze = { id: runId, code, detail: detail[code], job: run.job, slot: run.slot, lastState: run.state, at: this.now() };
      tx.put(leases, run.key, { freeze }, run.jobId);
      return { ...run, state: 'frozen', freeze };
    });
  }

  terminationPending(runId) {
    const run = this.state(runId);
    return Boolean(run && needsTermination(run));
  }

  pollFrozenRuns(interrupt) {
    for (const { data } of this.repo.list(leases)) {
      const { freeze } = JSON.parse(data);
      if (!freeze) continue;
      const run = this.state(freeze.id);
      if (!run || !needsTermination(run)) continue;
      let native;
      try { native = this.#nativeRun(run, this.observer); }
      catch { native = { receipt: run.receipt }; }
      const { receipt, observed } = native;
      if (!receipt) continue;
      if (observed?.settled) {
        this.#tx((tx) => {
          const current = tx.read(runs, run.runId);
          if (!needsTermination(current)) return;
          tx.put(runs, run.runId, { ...current, receipt, termination: { confirmedAt: this.now(), status: observed.status } }, run.jobId);
        });
      } else if (!this.#interrupting.has(run.runId) && this.now() >= (run.termination?.nextInterruptAt ?? 0)) {
        this.#tx((tx) => {
          const current = tx.read(runs, run.runId);
          if (needsTermination(current)) tx.put(runs, run.runId, { ...current, receipt,
            termination: { nextInterruptAt: this.now() + 5000 } }, run.jobId);
        });
        this.#interrupting.add(run.runId);
        void Promise.resolve().then(() => interrupt(receipt)).catch(() => {}).finally(() => this.#interrupting.delete(run.runId));
      }
    }
  }

  async waitForReceipt(runId, authorize, observer) {
    for (;;) {
      await authorize();
      const run = this.state(runId);
      if (run?.state === 'frozen') throw conflict(run.freeze.detail, run.freeze.code);
      const result = this.observe(runId, observer);
      if (result) return result;
      await delay(500);
    }
  }

  nextDispatch(runId) {
    this.#update(runId, (run) => {
      if (run.state !== 'receipt_confirmed') throw conflict('T3 回执待核对', receiptMissing);
      const { receipt, deadline, delivery, ...rest } = run;
      return { ...rest, state: 'auth_checked', lastReceipt: receipt };
    });
  }

  async runLocal(job, { authorize, work, slot = null }) {
    const run = this.claim(job, { slot });
    const recheck = () => this.authorize(run.runId, authorize);
    try {
      recheck();
      const result = await work(() => this.check(run.runId, authorize));
      recheck();
      this.complete(run.runId, 'succeeded');
      return result;
    } catch (error) {
      if (!terminal.has(this.state(run.runId)?.state)) {
        if (error.code === authDrift) this.freeze(run.runId, authDrift);
        else this.complete(run.runId, 'failed');
      }
      throw error;
    }
  }

  freezes(visible) {
    return this.repo.list(leases).flatMap(({ data }) => {
      const { freeze } = JSON.parse(data);
      return freeze && visible(freeze.job) ? [{ ...freeze, terminationPending: this.terminationPending(freeze.id) }] : [];
    }).sort((a, b) => b.at - a.at);
  }

  resolve(id, { confirmed, action }, visible, actor) {
    if (confirmed !== true || !['skip_slot', 'retry_once'].includes(action)) throw storageError(400, '须确认已核查并选择解封动作');
    return this.#tx((tx) => {
      const run = tx.read(runs, id);
      if (!run?.freeze || !visible(run.job) || tx.read(leases, run.key)?.freeze?.id !== id) throw storageError(404, '未找到冻结任务');
      if (needsTermination(run)) throw conflict("旧 T3 运行终态尚未确认，任务仍处于隔离", "T3_TERMINATION_UNCONFIRMED");
      const resolution = { action, actor, at: this.now() };
      tx.put(watermarks, run.key, { ...tx.read(watermarks, run.key), retry: action === 'retry_once' }, run.jobId);
      tx.put(leases, run.key, {}, run.jobId);
      tx.put(runs, id, { ...run, resolution }, run.jobId);
      tx.audit('kernel_freeze_' + action);
      return { ...run.freeze, resolution };
    }, actor);
  }

  recover({ managed = () => false } = {}) {
    for (const { data } of this.repo.list(leases)) {
      const lease = JSON.parse(data);
      if (!lease.runId || lease.owner === this.#owner) continue;
      if (lease.pid !== process.pid && processAlive(lease.pid)) continue;
      const run = this.state(lease.runId);
      if (!run || managed(run)) continue;
      if (['dispatched', 'receipt_confirmed'].includes(run.state)) this.freeze(run.runId, receiptMissing);
      else this.complete(run.runId, 'interrupted');
    }
  }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}
