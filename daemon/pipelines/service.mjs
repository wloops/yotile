import { isDeepStrictEqual } from 'node:util';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { updateEngineConfig } from '../engine-config.mjs';
import { configRedactor, describeAdapter, loadAdapter, mayEditAdapterOption, prepareAdapterSettings, validOptionValue } from './adapters.mjs';
import { parsePipelineConfig, validPipelineInterval, validateRunOptions } from './config.mjs';
import { PipelineError, plainObject, resolveCredential, safeId } from './core.mjs';
import { launchControlledThread } from './t3.mjs';
import { runPipelines } from './engine.mjs';
import { assertLocalStateDir, assertStateOwner, pipelineState, readState } from './state.mjs';

const enabled = (pipeline) => pipeline.enabled !== false;
const failure = (status, message) => Object.assign(new PipelineError(message), { status });
const editableText = (value) => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const patchKeys = ['enabled', 'projectName', 't3', 'options', 'confirmIdentityChange', 'revision'];
const stale = () => failure(409, '本机流水线配置已变更，请刷新后重试');

function stateStats(state, redact) {
  const counts = (history) => ({ seenCount: Object.keys(history.seenIds).length, issueCount: Object.keys(history.issues).length,
    threadCount: Object.keys(history.threads).length, pendingCount: Number(Boolean(history.pending)) });
  const totals = state ? counts(state) : { seenCount: null, issueCount: null, threadCount: null, pendingCount: null };
  if (!state) return { ...totals, lastSeenAt: null, sourceStatuses: [] };
  totals.pendingCount += Object.values(state.pendingInvestigations ?? {}).filter(({ phase }) => phase !== 'notified').length;
  let lastSeenAt = state.lastSeenAt ?? null;
  const sourceStatuses = [];
  function record(history, time, seenCount = Object.keys(history.seenIds).length) {
    const count = { ...(history ? counts(history) : { issueCount: 0, threadCount: 0, pendingCount: 0 }), seenCount };
    for (const [key, value] of Object.entries(count)) totals[key] += value;
    if (time && (lastSeenAt === null || Date.parse(time) > Date.parse(lastSeenAt))) lastSeenAt = time;
    return count;
  }
  for (const [id, row] of Object.entries(state.sources ?? {})) {
    sourceStatuses.push({ sourceId: redact(id), name: redact(row.name), lastSeenAt: row.lastSeenAt ?? null,
      initialFrom: row.initialFrom ?? null, ...record(row, row.lastSeenAt) });
  }
  for (const row of Object.values(state.directSources ?? {})) record(row.business, row.lastSeenAt, row.seenCount);
  return { ...totals, lastSeenAt, sourceStatuses };
}

export function summarizeRun({ dryRun, results }) {
  return { dryRun, results: results.map((result) => {
    const { pipelineId, pages, truncated, skippedSeen, pendingMessages, observed, heldBatches, batches, recovered, error } = result;
    if (!batches) return { pipelineId, error };
    return { pipelineId, pages, truncated, skippedSeen, pendingMessages, observed, heldBatches,
      batches: batches.length, issueCreations: batches.filter((batch) => batch.issueAction === 'create').length,
      issueComments: batches.filter((batch) => batch.issueAction === 'append').length,
      threads: batches.filter((batch) => dryRun ? batch.thread?.wouldStart : batch.thread).length,
      recovered: Boolean(recovered), ...(error && { error }) };
  }) };
}

export function createLocalPipelineHandoff({ observer, rpc, publicRoot, projectStore, botBinding, projectSessions }) {
  function resolve(pipeline) {
    const { botId, t3: { yotileProjectId } } = pipeline;
    const environmentId = rpc.environmentId();
    let threadId, projectId;
    if (yotileProjectId) {
      const project = projectStore.allowed(yotileProjectId, botId);
      if (project.status !== 'active' || project.ownerBotId !== botId) return null;
      const session = projectSessions(yotileProjectId)?.find((row) =>
        row.status === 'active' && row.owner_bot_id === botId && row.environment_id === environmentId);
      if (session) ({ t3_thread_id: threadId, t3_project_id: projectId } = session);
    }
    if (!threadId) {
      const binding = botBinding(botId);
      if (!binding?.threadId || binding.environmentId !== environmentId) return null;
      threadId = binding.threadId;
      const bound = observer.read((db) => db.prepare('SELECT project_id FROM orchestration_v2_projection_threads ' +
        'WHERE thread_id = ? AND deleted_at IS NULL AND archived_at IS NULL').get(threadId));
      projectId = bound?.project_id;
      if (!projectId || (binding.projectId && binding.projectId !== projectId)) return null;
      const nativeProject = observer.read((db) => db.prepare('SELECT workspace_root FROM projection_projects ' +
        'WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL').get(projectId));
      if (!nativeProject || realpathSync(nativeProject.workspace_root) !== realpathSync(join(publicRoot, botId))) return null;
    }
    const thread = observer.read((db) => db.prepare('SELECT title, interaction_mode, payload_json FROM orchestration_v2_projection_threads ' +
      'WHERE thread_id = ? AND project_id = ? AND deleted_at IS NULL AND archived_at IS NULL').get(threadId, projectId));
    if (!thread) return null;
    const payload = JSON.parse(thread.payload_json);
    if (payload.worktreePath || !payload.modelSelection) return null;
    return { threadId, projectId, title: thread.title, modelSelection: payload.modelSelection, runtimeMode: 'approval-required',
      interactionMode: thread.interaction_mode };
  }
  return createPipelineHandoff({ observer, rpc, resolve });
}

export function createPipelineHandoff({ resolve, rpc, observer }) {
  return async function notify({ pipeline, row, text, authorize, persist }) {
    const verify = () => {
      const recipient = resolve(pipeline);
      if (!recipient) throw new PipelineError('主责 Bot 尚无可用的本机交棒入口');
      return recipient;
    };
    const delivered = (delivery) => observer.messageDelivered(delivery) || observer.delivery(delivery);
    if (row.handoff && await authorize(() => delivered(row.handoff))) return;
    const recipient = await authorize(verify);
    const { threadId, projectId } = recipient;
    const messageId = 'feedback-handoff-' + row.investigationCommentClientId;
    const delivery = { threadId, projectId, messageId };
    if (row.handoff && !isDeepStrictEqual(delivery, row.handoff)) {
      throw new PipelineError('主责 Bot 交棒入口已变化，待核对原投递回执');
    }
    if (!row.handoff) {
      row.handoff = delivery;
      await persist();
    }
    const beforeSend = (send) => authorize(() => {
      if (!isDeepStrictEqual(verify(), recipient)) throw new PipelineError('主责 Bot 交棒入口在投递前变化');
      return send();
    });
    if (await beforeSend(() => delivered(delivery))) return;
    const target = await beforeSend(() => observer.handoffTarget(delivery));
    const sendToTarget = (send) => beforeSend(() => {
      const current = observer.handoffTarget(delivery);
      if (current !== target || current === 'unavailable') throw new PipelineError('主责 Bot 会话状态在投递前变化');
      return send();
    });
    if (target === 'unavailable') throw new PipelineError('主责 Bot 会话与授权项目不匹配或已关闭');
    const initialMessage = { messageId, text, attachments: [] };
    if (target === 'populated') {
      await rpc.call('orchestration.dispatchCommand', { type: 'message.dispatch', threadId, commandId: messageId,
        ...initialMessage, dispatchMode: { type: 'queue_after_active' } }, sendToTarget);
    } else {
      await launchControlledThread(rpc, { ...recipient, commandId: messageId, reuseExistingThread: target === 'empty',
        workspaceStrategy: { type: 'root' }, initialMessage }, sendToTarget);
    }
    if (!await authorize(() => delivered(delivery))) {
      throw new PipelineError('主责 Bot 投递等待回执');
    }
  };
}

export async function createPipelineService({ path, home, getDeviceId, log = console.error,
  setTimer = setInterval, clearTimer = clearInterval, keepDisabled = false, passive = false, ...dependencies }) {
  const parse = (raw) => parsePipelineConfig(raw, home, { includeDisabled: keepDisabled });
  let raw;
  try { raw = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new PipelineError('流水线配置不存在或无法解析');
  }
  const config = parse(raw);
  if (!config) return null;
  await assertLocalStateDir(config.stateDir, dependencies.root);
  const isScheduler = () => !passive && Boolean(config.schedulerDeviceId && config.schedulerDeviceId === getDeviceId());
  let active, activePipelineId, timer, closed = false;
  let revision = randomUUID();
  const env = dependencies.env ?? process.env;
  const dryRuns = new Map();
  const globalStatus = () => ({ enabled: config.enabled, intervalSeconds: config.intervalSeconds,
    schedulerDeviceId: config.schedulerDeviceId ?? null, isSchedulerHost: isScheduler(), revision });
  function select(botId, pipelineId) {
    const pipeline = config.pipelines.find((item) => item.id === pipelineId && item.botId === botId);
    if (!pipeline) throw Object.assign(new PipelineError('此 Bot 未配置该流水线'), { status: 404 });
    return pipeline;
  }
  async function run(options, guard = () => {}) {
    if (active || closed) throw Object.assign(new PipelineError('流水线正运行或已关闭'), { status: 409 });
    const assertAccess = (pipeline) => {
      if (closed) throw new PipelineError('流水线已关闭');
      guard(pipeline);
    };
    try {
      activePipelineId = options.pipelineId;
      const runConfig = options.pipelineId === undefined ? { ...config, pipelines: config.pipelines.filter(enabled) } : config;
      active = runPipelines(runConfig, options, { ...dependencies, home, assertAccess,
        onPipeline: (id) => { activePipelineId = id; } });
      const summary = summarizeRun(await active);
      if (options.dryRun) {
        for (const result of summary.results) dryRuns.set(result.pipelineId, new Date().toISOString());
      }
      return summary;
    } finally { active = undefined; activePipelineId = undefined; }
  }
  async function tick() {
    if (closed || active || !isScheduler() || !config.pipelines.some(enabled)) return;
    try {
      const result = await run({ slot: Math.floor(Date.now() / (config.intervalSeconds * 1000)) * config.intervalSeconds * 1000 }, (pipeline) => {
        if (!isScheduler()) throw new PipelineError('本机已失去流水线调度资格');
        if (!enabled(pipeline)) throw new PipelineError('流水线已暂停');
      });
      if (result.results.some((item) => item.error)) log('[pipelines] 定时轮询失败，请查询对应 Bot 的流水线状态或运行 CLI 演练');
    } catch { log('[pipelines] 定时轮询失败，请核对状态目录与运行锁'); }
  }
  function updateTimer() {
    if (!closed && config.enabled && isScheduler() && config.pipelines.some(enabled)) {
      if (timer === undefined) {
        const handle = setTimer(() => timer === handle && tick(), config.intervalSeconds * 1000);
        timer = handle;
        handle?.unref?.();
      }
    } else stopTimer();
  }
  function stopTimer() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }
  async function stateFile() {
    await assertLocalStateDir(config.stateDir, dependencies.root);
    return dependencies.stateStore ? dependencies.stateStore.read(config.stateDir) : readState(config.stateDir);
  }
  async function stateFor(pipeline, file) {
    const pipelineId = pipeline.id;
    const exists = Object.hasOwn(file.pipelines, pipelineId);
    const state = pipelineState(file, pipelineId);
    if (exists) {
      try {
        const adapter = await loadAdapter(pipeline, { home, dryRun: true,
          credential: (spec) => resolveCredential(spec, { home, env: dependencies.env ?? process.env }),
          fetch() { throw new PipelineError('查询状态不访问外部服务'); },
        });
        const target = await dependencies.workspace(pipeline);
        await assertStateOwner(state, pipeline, adapter, target, home);
      } catch {
        throw failure(409, '无法核对流水线历史状态归属');
      }
    }
    return state;
  }
  updateTimer();
  return {
    enabled: config.enabled,
    globalStatus,
    updateGlobalSettings(patch) {
      const { intervalSeconds, schedulerToThisHost, revision: expectedRevision } = patch;
      if (Object.keys(patch).some((key) => !['intervalSeconds', 'schedulerToThisHost', 'revision'].includes(key)) ||
          (intervalSeconds === undefined && schedulerToThisHost === undefined) ||
          (intervalSeconds !== undefined && !validPipelineInterval(intervalSeconds)) ||
          (schedulerToThisHost !== undefined && typeof schedulerToThisHost !== 'boolean') ||
          (expectedRevision !== undefined && typeof expectedRevision !== 'string'))
        throw failure(400, '全局流水线排程设置无效');
      if (closed || (expectedRevision !== undefined && expectedRevision !== revision)) throw stale();
      const nextHost = schedulerToThisHost === true ? getDeviceId() :
        schedulerToThisHost === false ? undefined : config.schedulerDeviceId;
      if (schedulerToThisHost === true && (typeof nextHost !== 'string' || !safeId.test(nextHost)))
        throw failure(409, '本机尚无可用的调度设备 ID');
      updateEngineConfig(path, (raw) => {
        let diskConfig;
        try { diskConfig = parse(raw); }
        catch { throw stale(); }
        if (!isDeepStrictEqual(diskConfig, config)) throw stale();
        if (intervalSeconds !== undefined) raw.intervalSeconds = intervalSeconds;
        if (schedulerToThisHost !== undefined) {
          if (nextHost === undefined) delete raw.schedulerDeviceId;
          else raw.schedulerDeviceId = nextHost;
        }
      }, dependencies.root);
      stopTimer();
      config.intervalSeconds = intervalSeconds ?? config.intervalSeconds;
      config.schedulerDeviceId = nextHost;
      revision = randomUUID();
      updateTimer();
      const { enabled: _enabled, ...status } = globalStatus();
      return { ok: true, ...status };
    },
    async overview(botIds) {
      const pipelines = config.pipelines.filter(({ botId }) => botIds.has(botId));
      if (!pipelines.length) return [];
      const file = stateFile().then((state) => ({ state }), (error) => ({ error }));
      return Promise.all(pipelines.map(async (configured) => {
        const pipeline = structuredClone(configured);
        const { id, botId, projectName, adapter, t3 } = pipeline;
        const viewRevision = revision;
        const redact = configRedactor(pipeline, config.gateway, env);
        const { schedulerDeviceId, intervalSeconds } = config;
        const isSchedulerHost = isScheduler();
        const { adapterLabel, bindings, targets, optionSchema, optionValues } = await describeAdapter(pipeline, home, redact);
        let localTarget;
        if (!t3.projectKey) {
          try { localTarget = (await dependencies.workspace(pipeline)).workspaceRoot; }
          catch { /* The binding can be unavailable on this host. */ }
        }
        targets.push(...[
          ['绑定项目', t3.projectKey ?? localTarget ?? '本机项目绑定暂不可用'], ['执行模型', t3.model], ['基线分支', t3.baseRef],
        ].map(([label, value]) => ({ role: 'scope', label, value: redact(value) })));
        let state, stateOwnerMismatch = false, lastError = null;
        try {
          const loaded = await file;
          if (loaded.error) throw loaded.error;
          state = await stateFor(pipeline, loaded.state);
        }
        catch (error) {
          stateOwnerMismatch = error.status === 409;
          lastError = stateOwnerMismatch ? '无法核对流水线历史状态归属' : '无法读取流水线状态';
        }
        const currentState = viewRevision === revision ? state : undefined;
        const lastRun = currentState?.lastRun;
        return { botId, id, projectName: redact(projectName), adapter: redact(adapter), adapterLabel, bindings, targets,
          optionSchema, optionValues, revision: viewRevision, t3: { model: redact(t3.model), baseRef: redact(t3.baseRef) },
          enabled: enabled(pipeline), schedulerDeviceId: redact(schedulerDeviceId ?? null), isSchedulerHost,
          intervalSeconds, running: activePipelineId === id, stateOwnerMismatch,
          ...stateStats(currentState, redact),
          lastRunAt: lastRun?.startedAt ?? null, lastRunOk: lastRun?.ok ?? null,
          lastDryRunAt: currentState ? dryRuns.get(id) ?? null : null, lastError: lastError ?? redact(lastRun?.error ?? null) };
      }));
    },
    async updateSettings(botId, pipelineId, patch, { assertBot = () => {} } = {}) {
      const pipeline = select(botId, pipelineId);
      const invalid = () => failure(400, '流水线设置字段或格式无效');
      const startRevision = revision;
      assertBot();
      const settingKeys = Object.keys(patch).filter((key) => key !== 'revision' && key !== 'confirmIdentityChange');
      if (!settingKeys.length) throw invalid();
      if (Object.keys(patch).some((key) => !patchKeys.includes(key)) ||
          ['enabled', 'confirmIdentityChange'].some((key) =>
            Object.hasOwn(patch, key) && typeof patch[key] !== 'boolean') ||
          (patch.revision !== undefined && typeof patch.revision !== 'string') ||
          (patch.projectName !== undefined && !editableText(patch.projectName)) ||
          (patch.t3 !== undefined && (!plainObject(patch.t3) || Object.entries(patch.t3).some(([key, value]) =>
            !['model', 'baseRef'].includes(key) || !editableText(value)))) ||
          (patch.options !== undefined && !plainObject(patch.options))) throw invalid();
      if (Object.keys(patch).some((key) => !['enabled', 'revision'].includes(key)) && patch.revision === undefined)
        throw failure(400, '保存流水线扩展设置需要配置 revision');
      if (patch.revision !== undefined && patch.revision !== revision) throw stale();
      const activeEdit = () => {
        if (closed) throw failure(409, '流水线已关闭');
        if (active && Object.keys(patch).some((key) => !['enabled', 'revision'].includes(key)))
          throw failure(409, '流水线正在运行，请在完成后保存设置');
      };
      activeEdit();
      const next = structuredClone(pipeline);
      const redact = configRedactor(pipeline, config.gateway, env);
      const publicValue = (value) => isDeepStrictEqual(redact(value), value) && !JSON.stringify(value).includes('[已脱敏]');
      if ([patch.projectName, ...Object.values(patch.t3 ?? {})].some((value) => value !== undefined && !publicValue(value)))
        throw invalid();
      for (const key of ['enabled', 'projectName']) if (patch[key] !== undefined) next[key] = patch[key];
      Object.assign(next.t3, patch.t3);
      const optionChanges = Object.entries(patch.options ?? {});
      if (optionChanges.length) {
        const { optionSchema, destinationFields } = await describeAdapter(pipeline, home, redact);
        for (const [key, value] of optionChanges) {
          const field = optionSchema.find((field) => field.key === key);
          if (destinationFields.some((field) => field.key === key) || (field && !mayEditAdapterOption(pipeline, field, value)))
            throw failure(400, '自定义适配器的外部目的地须在本机配置文件中维护');
          if (!field || !validOptionValue(field, value) || !publicValue(value)) throw invalid();
          next.options[key] = value;
        }
        try { await prepareAdapterSettings(next, pipeline, home, destinationFields); }
        catch { throw failure(400, '适配器设置无效，请检查目标或字段格式'); }
      }
      if (startRevision !== revision) throw stale();
      activeEdit();
      assertBot();
      updateEngineConfig(path, (raw) => {
        let diskConfig;
        try { diskConfig = parse(raw); }
        catch { throw stale(); }
        const current = diskConfig?.pipelines.find(({ id }) => id === pipelineId);
        if (!current || !isDeepStrictEqual({ ...diskConfig, pipelines: undefined }, { ...config, pipelines: undefined }) ||
            !isDeepStrictEqual(current, pipeline)) throw stale();
        raw.pipelines[raw.pipelines.findIndex(({ id }) => id === pipelineId)] = next;
        try { parse(raw); }
        catch { throw invalid(); }
      }, dependencies.root);
      Object.assign(pipeline, next);
      revision = randomUUID();
      updateTimer();
      return { enabled: enabled(pipeline) };
    },
    async status(botId, pipelineId) {
      const pipeline = select(botId, pipelineId);
      const statusRevision = revision;
      const state = await stateFor(structuredClone(pipeline), await stateFile());
      if (statusRevision !== revision) throw failure(409, '流水线设置已变更，请刷新状态');
      const redact = configRedactor(pipeline, config.gateway, env);
      const { lastSeenAt, sourceStatuses, seenCount, issueCount, threadCount, pendingCount } = stateStats(state, redact);
      return { enabled: enabled(pipeline), pipelineId, scheduled: enabled(pipeline) && timer !== undefined && isScheduler(), running: activePipelineId === pipelineId,
        lastSeenAt, sourceStatuses, seen: seenCount, issues: issueCount, threads: threadCount, pending: pendingCount > 0,
        lastRun: redact(state.lastRun ?? null), lastRunAt: state.lastRun?.startedAt ?? null, lastRunOk: state.lastRun?.ok ?? null,
        lastDryRunAt: dryRuns.get(pipelineId) ?? null };
    },
    runOnce(botId, pipelineId, options, guard = () => {}) {
      select(botId, pipelineId);
      let validated;
      try { validated = validateRunOptions(options); }
      catch (error) { throw Object.assign(error, { status: 400 }); }
      return run({ ...validated, pipelineId }, (current) => {
        if (dependencies.kernel && !validated.dryRun && !enabled(current)) throw failure(409, "流水线已暂停");
        guard(current);
      });
    },
    retry(botId, id) {
      const pipeline = select(botId, id);
      if (!enabled(pipeline) || !dependencies.kernel?.retryPending({ kind: "pipeline", ownerId: botId, id })) return Promise.resolve();
      return run({ pipelineId: id });
    },
    close() {
      closed = true;
      stopTimer();
    },
  };
}
