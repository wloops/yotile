// State store compatible with the standalone feedback-pipeline state.json (version 1).
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { expandPath, fingerprint, PipelineError, plainObject } from './core.mjs';
import { validInvestigation } from './investigations.mjs';

// Keys owned by the engine; adapters may only add their own scalar fields.
export const reservedStateKeys = new Set(['seenIds', 'issues', 'threads', 'pending', 'lastSeenAt', 'initialFrom', 'binding', 'sources', 'directSources', 'pendingInvestigations', 'lastRun']);

// Resolve the existing ancestor of a new state path as well as an existing directory.
async function resolveExisting(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    const entry = await lstat(path).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    if (entry) throw error;
    return join(await resolveExisting(dirname(path)), basename(path));
  }
}

export async function assertLocalStateDir(dir, botsRoot) {
  try {
    if (botsRoot) {
      const delta = relative(await resolveExisting(botsRoot), await resolveExisting(dir));
      if (delta === '' || (delta !== '..' && !delta.startsWith('..' + sep))) throw Error();
    }
  } catch {
    throw new PipelineError('流水线状态目录必须在 Bot 同步树外');
  }
}

export async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new PipelineError('状态或附件目录无效');
  await chmod(path, 0o700);
}

export async function atomicWrite(path, data) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readState(dir) {
  let raw;
  try {
    const stateFile = join(dir, 'state.json');
    if (!(await lstat(stateFile)).isFile()) throw Error();
    const file = await open(stateFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { raw = await file.readFile('utf8'); }
    finally { await file.close(); }
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, pipelines: {} };
    throw new PipelineError('无法读取 state.json');
  }
  try {
    const state = JSON.parse(raw);
    if (state.version === 1 && plainObject(state.pipelines)) return state;
  } catch {
    // Preserve the original file for recovery.
  }
  throw new PipelineError('state.json 损坏或版本不兼容');
}

const validTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validHistory = (value) => plainObject(value) && ['seenIds', 'issues', 'threads'].every((key) => plainObject(value[key])) &&
  ['lastSeenAt', 'initialFrom'].every((key) => value[key] == null || validTime(value[key])) &&
  (value.pending == null || plainObject(value.pending));
const emptyHistory = () => ({ lastSeenAt: null, seenIds: {}, issues: {}, threads: {}, pending: null });

export function pipelineState(state, id) {
  if (Object.hasOwn(state.pipelines, id)) {
    const value = state.pipelines[id];
    if (!validHistory(value) ||
        (value.pendingInvestigations !== undefined && (!plainObject(value.pendingInvestigations) ||
          !Object.entries(value.pendingInvestigations).every(([key, row]) => validInvestigation(key, row)))) ||
        (value.lastRun !== undefined && (!plainObject(value.lastRun) || !validTime(value.lastRun.startedAt) ||
          !validTime(value.lastRun.finishedAt) || typeof value.lastRun.ok !== 'boolean' ||
          (value.lastRun.error !== null && typeof value.lastRun.error !== 'string')))) {
      throw new PipelineError('流水线状态无效，请核对 state.json');
    }
    return value;
  }
  const value = emptyHistory();
  Object.defineProperty(state.pipelines, id, { value, enumerable: true, writable: true, configurable: true });
  return value;
}

export function stateBinding(pipeline, identity, target, home) {
  const { adapter: kind, module, botId, t3 } = pipeline;
  return fingerprint(JSON.stringify([kind, module, identity, botId, t3.yotileProjectId, t3.resourceId,
    t3.projectKey, expandPath(t3.baseDir, home), target.projectId, target.workspaceRoot]));
}

export async function assertStateOwner(state, pipeline, adapter, target, home) {
  const binding = stateBinding(pipeline, adapter.identity, target, home);
  if (state.sources !== undefined || state.directSources !== undefined ||
      (state.binding !== undefined ? state.binding !== binding : hasHistory(state))) {
    throw new PipelineError('流水线历史状态归属与当前配置不匹配');
  }
  await adapter.validateState?.(structuredClone(state));
  return binding;
}

function hasHistory(state) {
  return Object.keys(state.pendingInvestigations ?? {}).length > 0 || state.lastSeenAt != null || state.initialFrom != null || state.pending != null ||
      ['seenIds', 'issues', 'threads'].some((key) => Object.keys(state[key]).length > 0);
}

export function saveState(dir, state) {
  return atomicWrite(join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n');
}

// The standalone CLI uses the same directory lock. A crash leaves it for operator review.
export async function withStateLock(dir, run) {
  await privateDirectory(dir);
  const lock = join(dir, 'run.lock');
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new PipelineError('状态目录已锁定，请核对是否有运行中的实例或中断留下的 run.lock');
    throw error;
  }
  try { return await run(); }
  finally { await rm(lock, { recursive: true, force: true }); }
}
