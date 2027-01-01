import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../memory-store.mjs";
import { createRunStore, deviceId, editRoutine, readRoutines, writeRoutines } from "./store.mjs";
import { listModules, precheck } from "./precheck.mjs";
import { createRoutineContext } from "./context.mjs";
import { createScheduler, dueSlot, isSchedulerHost } from "./scheduler.mjs";
import { createT3Runner } from "./runner.mjs";

export function createRoutinesService({ root, home, stateFile, runStore, directory, workspaceFor, listBotIds, getDeviceId, projectStore, getLocal,
  getSyncStatus, migrationLedger, spaceStore, kernel, authorizeRun = () => {}, stable, onChanged, detach = (action) => action(), verifyConnectivity = async () => {}, disabled, now = () => new Date(), runner = createT3Runner({ home }),
  check = precheck, log = (message) => console.warn("[routines]", message) }) {
  const store = runStore ?? createRunStore(stateFile, root);
  const context = createRoutineContext({ root, directory, workspaceFor, projectStore, getLocal, getSyncStatus, migrationLedger, spaceStore });
  const owner = randomUUID();
  const closing = new AbortController();
  const jobs = new Set();
  const currentDeviceId = () => {
    const id = getDeviceId();
    return deviceId(id) ? id : null;
  };
  const automationJob = (botId, id) => ({ kind: "routine", ownerId: botId, id });
  const stored = (state, botId, id) => state.bots[botId]?.[id] ?? {};
  const read = (botId) => readRoutines(directory(botId));
  function find(rows, id) {
    const row = rows.find((entry) => entry.id === id);
    if (!row) fail(404, "未知 Bot 定时任务");
    return row;
  }
  function access(botId, routine) {
    try { return context.targetFor(botId, routine); }
    catch { return null; }
  }
  function resultView(record, fingerprint) {
    const visible = (run) => {
      const { scope, ...row } = run;
      if (!scope || scope !== fingerprint) return { ...row, summary: null, threadId: null, error: row.error && "当前无法查看运行详情" };
      return row;
    };
    const recentRuns = (record.recentRuns ?? []).map(visible);
    const uncertain = record.active?.phase === "uncertain";
    return { recentRuns, lastRun: recentRuns[0] ?? null, running: Boolean(record.active),
      activeThreadId: fingerprint && record.active?.scope === fingerprint ? record.active.receipt?.threadId ?? null : null,
      ...(uncertain && { stateError: "投递失败，T3 回执待核对" }) };
  }
  function list(botId, guard) {
    const state = store.read();
    const rows = read(botId);
    const projects = context.listProjects(botId);
    guard();
    return { deviceId: currentDeviceId(), projects, space: context.spaceFor(botId), precheckModules: listModules(home), routines: rows.map((routine) => {
      const target = access(botId, routine);
      return { ...routine, ...(routine.schedule.type === "once" && stored(state, botId, routine.id).onceFinished && { enabled: false }), projectName: target?.scoped?.project?.name ?? null,
        ...resultView(stored(state, botId, routine.id), target?.scopeFingerprint) };
    }) };
  }
  function overview(botIds, botNameFor) {
    let state;
    let error = null;
    try { state = store.read(); }
    catch (e) { error = e.status ? e.message : "无法读取定时任务运行态"; }
    const routines = [...botIds].flatMap((botId) => {
      try {
        return read(botId).map((routine) => {
          const { id, name, enabled, schedule, schedulerDeviceId, precheck: trigger } = routine;
          const target = access(botId, routine);
          const { lastRun, running, activeThreadId, stateError } = resultView(state ? stored(state, botId, id) : {}, target?.scopeFingerprint);
          return { botId, botName: botNameFor(botId), id, name, enabled: enabled && !(schedule.type === "once" && state && stored(state, botId, id).onceFinished), schedule, schedulerDeviceId,
            isSchedulerHost: isSchedulerHost(routine, currentDeviceId()), projectName: target?.scoped?.project?.name ?? null,
            hasPrecheck: Boolean(trigger), running, lastRun, activeThreadId, stateError };
        });
      } catch (e) {
        error ??= e.status ? e.message : "无法读取 Bot 定时任务";
        return [];
      }
    });
    return { routines, routinesError: error };
  }

  function change(botId, id, body, guard) {
    guard();
    const dir = directory(botId);
    const rows = readRoutines(dir);
    const previous = id ? find(rows, id) : null;
    const routine = body === null ? null : editRoutine(body, previous, now());
    if (routine && !(previous && Object.keys(body).length === 1 && body.enabled === false))
      context.projectFor(botId, routine.projectScope);
    if (!routine && stored(store.read(), botId, id).active) fail(409, "任务运行或投递待核对，暂时无法删除");
    const next = previous ? rows.flatMap((row) => row.id !== id ? [row] : routine ? [routine] : []) : [...rows, routine];
    writeRoutines(dir, next);
    onChanged?.();
    detach(scheduler.refresh);
    if (!routine) {
      try { store.update(botId, id, () => null); }
      catch { log("任务已删除，本机运行记录暂未清理"); }
    }
    return routine;
  }

  function updateActive(botId, id, runId, change) {
    store.update(botId, id, (record) => {
      if (record.active?.id !== runId) fail(409, "定时任务运行状态已改变");
      return change(record);
    });
  }
  function finish(botId, id, runId, outcome) {
    updateActive(botId, id, runId, ({ active, recentRuns = [], ...record }) => {
      const { startedAt, trigger, receipt, scope, once } = active;
      const run = { id: runId, startedAt, finishedAt: now().toISOString(), trigger, status: outcome.status,
        summary: outcome.summary?.slice(0, 2000) ?? null, threadId: receipt?.threadId ?? kernel?.state(runId)?.receipt?.threadId ?? null,
        error: outcome.error?.slice(0, 512) ?? null, scope };
      return { ...record, ...outcome.statePatch, ...(once && !outcome.uncertain && !outcome.frozen && { onceFinished: true }), lastRun: run, recentRuns: [run, ...recentRuns].slice(0, 20),
        ...(outcome.uncertain && { active: { ...active, phase: "uncertain" } }) };
    });
  }

  async function execute({ botId, routine, guard, previous, run, at, skipPrecheck, slot }) {
    const { id } = routine;
    const runId = run.id;
    const update = (change) => updateActive(botId, id, runId, change);
    const loadTarget = () => {
      closing.signal.throwIfAborted();
      guard();
      const current = find(read(botId), id);
      if (!isDeepStrictEqual(current, routine) || (slot !== null && (!current.enabled || !isSchedulerHost(current, currentDeviceId()))))
        fail(409, "任务已更新，执行已停止");
      return context.targetFor(botId, routine);
    };
    const controlled = Boolean(kernel);
    const snapshot = () => [routine.updatedAt, loadTarget().fingerprint];
    let submitting = false;
    const finishRun = (result) => {
      if (controlled && !["frozen", "completed"].includes(kernel.state(runId)?.state)) kernel.complete(runId, result.status);
      finish(botId, id, runId, result);
    };
    try {
      await verifyConnectivity();
      const target = await stable(() => {
        if (controlled) kernel.authorize(runId, snapshot);
        return loadTarget();
      });
      update((record) => ({ ...record, active: { ...record.active, scope: target.scopeFingerprint } }));
      const module = routine.precheck?.module;
      const precheckKey = module && target.scopeFingerprint + ":" + module;
      let checked;
      if (module && !skipPrecheck) {
        checked = await check(home, { routine, state: previous.precheckKey === precheckKey ? previous.precheckState : null, now: at }, closing.signal);
      }
      const authorize = async (action) => {
        await verifyConnectivity();
        return stable(() => {
        if (controlled) kernel.authorize(runId, snapshot);
        const current = loadTarget();
        if (current.fingerprint !== target.fingerprint) fail(409, "项目授权或工作目录在执行期间变化");
        return { result: action(current) };
        }).then(({ result }) => result);
      };
      const statePatch = checked && Object.hasOwn(checked, "state") ? { precheckKey, precheckState: checked.state } : {};
      if (checked?.trigger === false) {
        await authorize(() => finishRun({ status: "skipped", summary: "前置触发器未触发", statePatch }));
        return;
      }
      const prompt = await authorize((current) => context.buildPrompt(routine, current, checked?.context, botId));
      const receipt = await runner.deliver({ routine, target, prompt, reusable: routine.execution.freshSession ? null : previous.reusable, authorize,
        accept(delivery) {
          update((record) => ({ ...record, active: { ...record.active, phase: "submitting" } }));
          if (controlled) kernel.dispatch(runId, delivery);
          submitting = true;
        } });
      if (controlled && receipt.runId) kernel.receipt(runId, receipt);
      update((record) => ({ ...record, ...statePatch, reusable: receipt,
        active: { ...record.active, phase: "submitted", receipt } }));
    } catch (error) {
      if (controlled && kernel.state(runId)?.state === "frozen") {
        if (!kernel.terminationPending(runId)) finishRun({ status: "failed", frozen: true, error: "执行期间授权发生变化" });
      } else if (controlled && submitting && kernel.state(runId)?.state === "dispatched") {
        // A CLI failure after launch leaves a durable ambiguous dispatch for the observer.
      } else if (submitting) {
        finishRun({ status: "failed", uncertain: true, error: error.status ? error.message : "T3 投递回执待核对" });
      } else {
        finishRun({ status: "failed", error: error.status ? error.message : closing.signal.aborted ? "daemon 已关闭" :
          "执行失败，请检查本机前置触发器和 T3 配置" });
      }
      return;
    }
  }

  function requestRun(botId, routine, { guard = () => {}, authorization = null, skipPrecheck = false, slot = null, at = now() } = {}) {
    closing.signal.throwIfAborted();
    guard();
    let previous;
    const jobId = randomUUID();
    const run = { id: jobId, startedAt: at.toISOString(), trigger: slot === null ? "manual" : "scheduled",
      phase: "precheck", owner, pid: process.pid, authorization, silent: routine.execution.silentWhenNoChange, once: routine.schedule.type === "once" };
    const claim = () => store.update(botId, routine.id, (record) => {
      if (record.active) fail(409, "任务正在运行或投递待核对");
      if (routine.schedule.type === "once" && record.onceFinished && !kernel?.retryPending(automationJob(botId, routine.id))) fail(409, "一次性任务已结束");
      if (slot !== null && !kernel?.retryPending(automationJob(botId, routine.id)) && dueSlot(routine, record, at) !== slot) fail(409, "本次排程已领取");
      if (kernel) {
        const acquired = kernel.claim(automationJob(botId, routine.id), { slot, runId: jobId });
        slot = acquired.slot;
        if (slot !== null && routine.schedule.type === "once") run.once = true;
      }
      previous = record;
      return { ...record, active: run, ...(slot !== null && { scheduledAt: slot }) };
    });
    claim();
    const job = detach(() => Promise.resolve().then(() => execute({ botId, routine, previous, run, at, guard, skipPrecheck, slot }))
      .catch(() => log("无法保存定时任务的本机运行结果")));
    jobs.add(job);
    void job.finally(() => { jobs.delete(job); detach(scheduler.refresh); });
    return { runId: run.id };
  }

  function poll(botId, id, active) {
    const controlled = kernel?.state(active.id);
    if (controlled) {
      if (kernel.terminationPending(active.id)) return;
      if (controlled.state === "frozen" || controlled.state === "completed")
        return finish(botId, id, active.id, { status: controlled.outcome === "succeeded" ? "succeeded" : "failed",
          error: controlled.freeze?.detail ?? (controlled.outcome === "succeeded" ? null : "运行已结束"), frozen: controlled.state === "frozen" });
      if (!["dispatched", "receipt_confirmed"].includes(controlled.state)) return;
      try {
        kernel.authorize(active.id, () => {
          authorizeRun(botId, active.authorization);
          const current = find(read(botId), id);
          return [current.updatedAt, context.targetFor(botId, current).fingerprint];
        });
      } catch (error) {
        if (error.code === "AUTH_REVOKED_OR_DRIFTED") return;
        throw error;
      }
      const result = kernel.observe(active.id);
      if (result?.settled) {
        const status = result.status === "completed" ? "succeeded" : "failed";
        kernel.complete(active.id, status);
        finish(botId, id, active.id, { status, summary: active.silent && result.reply === "NO_CHANGE" ? null : result.reply });
      }
      return;
    }
    if (active.phase === "submitted") {
      const outcome = runner.outcome(active.receipt);
      if (outcome) {
        if (active.silent && outcome.summary === "NO_CHANGE") outcome.summary = null;
        finish(botId, id, active.id, outcome);
      }
    } else if (active.phase !== "uncertain" && active.owner !== owner && !processIsAlive(active.pid)) {
      if (active.phase === "submitting") {
        finish(botId, id, active.id, { status: "failed", uncertain: true, error: "daemon 在 T3 投递期间退出，回执待核对" });
      } else finish(botId, id, active.id, { status: "failed", error: "daemon 在投递前退出" });
    }
  }
  function processIsAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code !== "ESRCH"; }
  }
  function pollRuns() {
    for (const [botId, rows] of Object.entries(store.read().bots)) {
      for (const [id, record] of Object.entries(rows)) {
        try { if (record.active) poll(botId, id, record.active); }
        catch (error) { if (error.status !== 409) log(error.status ? error.message : "无法读取本机定时任务结果"); }
      }
    }
  }

  function scheduleRuns() {
    if (disabled || !currentDeviceId() || getSyncStatus().paused || getSyncStatus().conflict) return;
    return stable(() => {
      if (closing.signal.aborted) return;
      const state = store.read();
      const at = now();
      for (const botId of listBotIds()) {
        try {
          for (const routine of read(botId)) {
            const record = stored(state, botId, routine.id);
            const job = automationJob(botId, routine.id);
            if (!routine.enabled || !isSchedulerHost(routine, currentDeviceId()) || record.active || kernel?.blocked(job)) continue;
            const retry = kernel?.retryPending(job);
            const slot = retry ? record.scheduledAt ?? null : dueSlot(routine, record, at);
            if (slot === null && !retry) continue;
            try { requestRun(botId, routine, { slot, at }); }
            catch (error) { if (error.status !== 409) throw error; }
          }
        } catch (error) { log(error.status ? error.message : "无法读取 Bot 定时任务"); }
      }
    });
  }
  async function tick() {
    if (kernel) await stable(pollRuns);
    else pollRuns();
    return scheduleRuns();
  }
  const scheduler = createScheduler(tick, { log });
  return { list, overview, change, refresh: scheduler.refresh,
    run: (botId, id, options) => requestRun(botId, find(read(botId), id), options),
    async retry(botId, id) {
      if (!kernel?.retryPending(automationJob(botId, id))) return;
      return stable(() => {
        const routine = find(read(botId), id);
        if (!routine.enabled) return;
        const { active, scheduledAt } = stored(store.read(), botId, id);
        if (active && kernel.state(active.id)?.resolution?.action === "retry_once") poll(botId, id, active);
        if (stored(store.read(), botId, id).active) return;
        return requestRun(botId, routine, { slot: scheduledAt ?? null });
      });
    },
    close() { scheduler.close(); closing.abort(); return Promise.allSettled(jobs); } };
}
