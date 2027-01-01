import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { updateEngineConfig } from "../engine-config.mjs";
import { fail } from "../memory-store.mjs";
import { diskCheckSettings, normalizeDiskCheckConfig, readMaintenanceConfig, validateDiskCheckPatch } from "./config.mjs";
import { diskScanDetails, readDiskCheckReport, readDiskCheckState } from "./disk-check.mjs";

const HOUR_MS = 3_600_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const WORKER_TIMEOUT_MS = 15 * 60_000;

export function runDiskCheckWorker({ signal, recheck, ...options }, { timeoutMs = WORKER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = fork(new URL("./worker.mjs", import.meta.url), { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let reply;
    let failure;
    let killTimer;
    function stop(error) {
      if (failure) return;
      failure = error;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }
    const onAbort = () => stop(signal.reason);
    const deadline = setTimeout(() => stop(new Error("磁盘巡检子进程超时")), timeoutMs).unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("message", (message) => {
      if (message.authorize === true) {
        try { recheck(); child.send({ authorized: true }, (error) => { if (error) stop(error); }); }
        catch (error) { stop(error); }
      } else reply = message;
    });
    child.on("error", stop);
    child.once("close", (code, exitSignal) => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      if (failure || code !== 0 || !reply?.result) {
        reject(failure ?? new Error(reply?.error ?? "磁盘巡检子进程退出：" + (exitSignal ?? code)));
      } else resolve(reply.result);
    });
    child.send({ ...options, checkAuthorization: Boolean(recheck) }, (error) => { if (error) stop(error); });
  });
}

export function nextDiskCheckAt(schedule, now) {
  if (schedule.type === "interval") return new Date(now.getTime() + schedule.intervalHours * HOUR_MS);
  const next = new Date(now);
  next.setDate(next.getDate() + (schedule.weekday - next.getDay() + 7) % 7);
  next.setHours(schedule.hour, schedule.minute, 0, 0);
  if (next <= now) {
    next.setDate(next.getDate() + 7);
    next.setHours(schedule.hour, schedule.minute, 0, 0);
  }
  return next;
}

export function startDiskCheckScheduler(file, {
  home = os.homedir(),
  protectedRoots,
  keepDisabled = false,
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  audit = runDiskCheckWorker,
  control,
  passive = false,
  log = console.warn,
} = {}) {
  let config;
  try {
    const raw = readMaintenanceConfig(file);
    if (raw === undefined || (!keepDisabled && raw?.enabled !== true)) return null;
    config = normalizeDiskCheckConfig(raw, { home });
    if (config.errors.length) throw new Error(config.errors.join("，"));
  } catch (error) {
    log("[maintenance] 磁盘巡检保持关闭，" + error.message);
    return null;
  }

  const controller = new AbortController();
  let nextRun;
  let timer;
  let activeRunId = null;
  let lastRun = null;
  let lastScan = null;
  const outputOptions = { home, protectedRoots };
  const configuredMode = () => config.cleanClosedRotatedLogs ? "clean-logs" : "report";

  function queueRun(trigger, mode, guard = () => {}) {
    if (passive || controller.signal.aborted || (!config.enabled && mode !== "report") || activeRunId) return null;
    const dryRun = mode === true || mode === "dry-run";
    const runMode = dryRun ? "dry-run" : mode || configuredMode();
    const runId = randomUUID();
    activeRunId = runId;
    const start = now();
    const run = { runId, trigger, startedAt: start.toISOString(), dryRun, mode: runMode };
    const runConfig = { ...config };
    Promise.resolve().then(async () => {
      const work = (recheck) => {
        recheck?.();
        return audit({ config: runConfig, mode: runMode, dryRun, home, protectedRoots, runId, now: start, signal: controller.signal, recheck });
      };
      const authorize = () => {
        controller.signal.throwIfAborted();
        guard();
        const current = readMaintenanceConfig(file);
        if (!isDeepStrictEqual(normalizeDiskCheckConfig(current, { home }), runConfig)) fail(409, "磁盘巡检授权配置已变化");
        return runConfig;
      };
      const result = await (control ? control(trigger, start, authorize, work) : work());
      const summary = result.summary;
      lastRun = { ...run, finishedAt: now().toISOString(), error: result.skipped ? "巡检锁已存在" : null,
        outcome: result.skipped ? "locked" : "completed",
        ...(summary && { availKib: summary.availKib, capacity: summary.capacity, lowSpace: summary.lowSpace,
          worktrees: summary.worktrees, caches: summary.caches, deletedLogs: summary.deletedLogs,
          eligibleLogs: summary.eligibleLogs, skippedLogs: summary.skippedLogs, failures: summary.failures }) };
      if (summary && !result.skipped) {
        lastScan = { startedAt: lastRun.startedAt, dryRun, availKib: summary.availKib,
          capacity: summary.capacity, lowSpace: summary.lowSpace, ...diskScanDetails(summary, home) };
      }
    }).catch((error) => {
      lastRun = { ...run, finishedAt: now().toISOString(), error: "磁盘巡检失败，请查看本机日志", outcome: "failed" };
      if (!controller.signal.aborted) log("[maintenance] 磁盘巡检失败，" + error.message);
    }).finally(() => {
      activeRunId = null;
    });
    return { runId, mode: runMode };
  }

  function arm() {
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(0, nextRun - now()));
    const handle = setTimer(() => {
      if (timer !== handle || controller.signal.aborted) return;
      const current = now();
      if (current >= nextRun) {
        nextRun = nextDiskCheckAt(config.schedule, current);
        queueRun("scheduled", false);
      }
      arm();
    }, delay);
    timer = handle;
    timer.unref();
  }

  function startTimer() {
    nextRun = nextDiskCheckAt(config.schedule, now());
    arm();
  }

  function stopTimer() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    nextRun = undefined;
  }

  const status = () => ({ enabled: config.enabled, running: activeRunId !== null, activeRunId,
    nextRunAt: nextRun?.toISOString() ?? null, lastRun });
  function overview() {
    let persisted, stateError = null;
    try { persisted = readDiskCheckState(config, outputOptions); }
    catch { stateError = "无法读取磁盘巡检状态"; }
    const reportScan = persisted?.reportScan ?? null;
    return { ...status(), schedule: config.schedule, cleanClosedRotatedLogs: config.cleanClosedRotatedLogs,
      canCleanLogs: true, stateError, reportVersion: persisted?.reportVersion ?? null,
      settings: diskCheckSettings(config, home),
      lastReportAt: reportScan?.startedAt ?? null, reportScan,
      lastScan: reportScan && (!lastScan || reportScan.startedAt >= lastScan.startedAt) ? reportScan : lastScan };
  }

  if (config.enabled && !passive) startTimer();
  return {
    configuredMode,
    overview,
    status,
    report() {
      try { return readDiskCheckReport(config, outputOptions); }
      catch { fail(409, "无法安全读取最新磁盘巡检报告"); }
    },
    updateSettings(patch) {
      let next;
      updateEngineConfig(file, (raw) => {
        if (raw?.diskCheck === undefined) fail(404, "本机尚未配置磁盘巡检");
        const current = normalizeDiskCheckConfig(raw.diskCheck, { home });
        const withoutWarnings = ({ warnings: _warnings, ...rest }) => rest;
        if (!isDeepStrictEqual(withoutWarnings(config), withoutWarnings(current)))
          fail(409, "本机巡检配置已变更，请重新加载守护进程配置");
        next = validateDiskCheckPatch(patch, raw.diskCheck, home);
        Object.assign(raw.diskCheck, patch);
      }, protectedRoots?.[0] ?? path.join(home, ".yotile/bots"));
      const reschedule = next.enabled !== config.enabled || !isDeepStrictEqual(next.schedule, config.schedule);
      config = next;
      if (reschedule) {
        stopTimer();
        if (config.enabled && !passive) startTimer();
      }
      return { enabled: config.enabled };
    },
    trigger: (mode, guard) => queueRun("manual", mode, guard),
    close() {
      stopTimer();
      controller.abort();
    },
  };
}
