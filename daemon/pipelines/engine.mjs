import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createLocalT3Rpc } from '../kernel/t3-rpc.mjs';
import { T3ReceiptObserver } from '../kernel/t3-receipt-observer.mjs';
import { handoffText, parseInvestigation, receiptUnknown, reportKey, reportText } from './investigations.mjs';
import { hostname } from 'node:os';
import { storageError } from '../storage/errors.mjs';
import { join } from 'node:path';
import { assertAdapterCredentialOrigin, loadAdapter } from './adapters.mjs';
import { validateRunOptions } from './config.mjs';
import { expandPath, feedbackActions, fingerprint, makeRedactor, PipelineError, plainObject, resolveCredential, safeId } from './core.mjs';
import { assertLocalStateDir, assertStateOwner, atomicWrite,
  pipelineState, privateDirectory, readState, reservedStateKeys, saveState, withStateLock } from './state.mjs';
import { classify } from './triage.mjs';
import { assertThreadProject, buildThread, investigationBase, investigationWorktree, launchControlledThread, recoverThread, runCommand, startThread,
  verifyInvestigationCheckout } from './t3.mjs';

const batchWindow = 180_000;
const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp']]);

export function normalizeMessages(messages, state, floor) {
  if (!Array.isArray(messages) || messages.length > 10_000) throw new PipelineError('适配器消息列表无效或超出上限');
  const ids = new Set();
  let skipped = 0;
  const unseen = [];
  for (const message of messages) {
    const created = Date.parse(message?.createdAt);
    if (typeof message?.id !== 'string' || !safeId.test(message.id) || !Number.isFinite(created) ||
        typeof message.sender !== 'string' || typeof message.senderId !== 'string' || !message.senderId ||
        typeof message.text !== 'string' || !Array.isArray(message.images) || message.images.length > 20 ||
        message.images.some((image) => typeof image !== 'string' || !image)) {
      throw new PipelineError('适配器消息字段无效');
    }
    if (created < floor) continue;
    if (Object.hasOwn(state.seenIds, message.id) || ids.has(message.id)) { skipped++; continue; }
    ids.add(message.id);
    unseen.push({ ...message, createdAt: new Date(created).toISOString() });
  }
  return { messages: unseen.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), skipped };
}

const batchKey = (pipelineId, messageId) => 'fb_' + fingerprint(pipelineId + ':' + messageId).slice(0, 40);

function buildBatches(pipelineId, messages) {
  const bySender = new Map();
  const batches = [];
  for (const message of messages) {
    if (message.ignored || (!message.text.trim() && !message.images.length)) continue;
    let batch = bySender.get(message.senderId);
    if (!batch || Date.parse(message.createdAt) - Date.parse(batch.lastAt) > batchWindow) {
      batch = { id: batchKey(pipelineId, message.id), sender: message.sender,
        firstAt: message.createdAt, lastAt: message.createdAt, messages: [] };
      bySender.set(message.senderId, batch);
      batches.push(batch);
    }
    batch.lastAt = message.createdAt;
    batch.messages.push(message);
  }
  return batches;
}

function cutoffTime(batches, { now, dryRun }) {
  if (dryRun) return Infinity;
  let cutoff = now - batchWindow;
  // A batch may overlap a newer batch from another sender. Keep both until they are ready.
  for (const batch of [...batches].reverse()) {
    if (Date.parse(batch.lastAt) >= cutoff) cutoff = Math.min(cutoff, Date.parse(batch.firstAt));
  }
  return cutoff;
}

function markMessages(state, messages) {
  for (const { id, createdAt } of messages) {
    Object.defineProperty(state.seenIds, id, { value: createdAt, enumerable: true, configurable: true });
  }
}

async function attachmentsFor(batch, { adapter, pipeline, stateDir, state, dryRun }) {
  const attachments = [];
  for (const { id, images } of batch.messages) {
    for (const [index, ref] of images.entries()) {
      const result = await adapter.readAttachment?.(ref, { state: structuredClone(state) });
      const extension = extensions.get(result?.mime);
      if (!extension || !(result.bytes instanceof Uint8Array) || !result.bytes.length || result.bytes.length > 20 * 1024 * 1024) {
        throw new PipelineError('反馈图片类型或大小无效');
      }
      const folders = [join(stateDir, 'attachments'), join(stateDir, 'attachments', pipeline.id)];
      const dir = join(folders.at(-1), id);
      const name = 'image-' + (index + 1) + '.' + extension;
      const path = join(dir, name);
      if (!dryRun) {
        for (const folder of [...folders, dir]) {
          await privateDirectory(folder);
        }
        await atomicWrite(path, result.bytes);
      }
      attachments.push({ messageId: id, name, index, path, mime: result.mime, bytes: result.bytes.length, saved: !dryRun });
    }
  }
  return attachments;
}

function safeBatch(batch, redact) {
  return { id: batch.id, sender: redact(batch.sender), firstAt: batch.firstAt, lastAt: batch.lastAt,
    messages: batch.messages.map(({ id, createdAt, text, truncated, replyTargetHash }) => ({
      id, createdAt, text: redact(text), truncated: truncated === true,
      replyTargetHash: /^[a-f0-9]{64}$/.test(replyTargetHash ?? '') ? replyTargetHash : null,
    })) };
}

function validatePending(pending, pipeline) {
  const { batch, triage, attachments, plan, messageRefs } = pending;
  const first = Array.isArray(messageRefs) ? messageRefs[0] : batch?.messages?.[0];
  if (!plainObject(batch) || !Array.isArray(batch.messages) || !batch.messages.length ||
      batch.sourceId !== undefined || batch.id !== batchKey(pipeline.id, first?.id) ||
      !batch.messages.every((message) => typeof message?.id === 'string' && safeId.test(message.id) &&
        Number.isFinite(Date.parse(message.createdAt)) && typeof message.text === 'string') ||
      (pending.messageRefs !== undefined && (!Array.isArray(pending.messageRefs) || !pending.messageRefs.length ||
        !pending.messageRefs.every((row) => typeof row?.id === 'string' && safeId.test(row.id) && Number.isFinite(Date.parse(row.createdAt))))) ||
      !feedbackActions.includes(triage?.action) || !['title', 'summary'].every((key) => typeof triage[key] === 'string') ||
      !Array.isArray(attachments) || !plainObject(plan) ||
      !['create', 'append', 'review'].includes(plan.action) ||
      (['create', 'append'].includes(plan.action) && plan.body?.id !== batch.id && !pending.binding)) {
    throw new PipelineError('待恢复批次无效，请核对 state.json');
  }
}

function knownThread(state, batch) {
  const id = state.threads[batch.id];
  if (typeof id === 'string' && id) return id;
}

function withAuthorizedTarget({ workspace, pipeline, assertAccess, control }, expectedTarget, operation, includeMemory = false) {
  return workspace(pipeline, { expectedTarget, includeMemory, verifyTarget: control?.verifyTarget, onAuthorized(current) {
    if (!control) assertAccess(pipeline);
    return operation(current);
  } });
}

async function uploadPending(attachments, batch, plan, context, authorize) {
  const { adapter, allowWrite, pipeline, stateDir, persist } = context;
  if (!adapter.tracker) return;
  for (const attachment of attachments) {
    if (attachment.fileId || attachment.index === undefined) continue;
    const { name, messageId, index, mime, bytes } = attachment;
    const uploadId = 'att_' + fingerprint(JSON.stringify([batch.id, messageId, index])).slice(0, 40);
    if (attachment.uploadId !== undefined && attachment.uploadId !== uploadId) throw new PipelineError('附件上传标识无效');
    if (attachment.uploadId === undefined || attachment.gap) {
      attachment.uploadId = uploadId;
      delete attachment.gap;
      await persist();
    }
    try {
      const extension = extensions.get(mime);
      if (!extension || !Number.isInteger(index) || index < 0 || !batch.messages.some(({ id }) => id === messageId) ||
          name !== 'image-' + (index + 1) + '.' + extension) throw new PipelineError('附件引用无效');
      const dirs = [join(stateDir, 'attachments'), join(stateDir, 'attachments', pipeline.id)];
      dirs.push(join(dirs.at(-1), messageId));
      for (const dir of dirs) await privateDirectory(dir);
      const file = await open(join(dirs.at(-1), name), constants.O_RDONLY | constants.O_NOFOLLOW);
      let content;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size !== bytes || bytes > 20 * 1024 * 1024) throw new PipelineError('本地截图无效');
        content = await file.readFile();
      } finally { await file.close(); }
      const uploaded = await allowWrite(authorize, () => adapter.tracker.uploadAttachment({ name, mimeType: mime, bytes: content }, {
        idempotencyKey: uploadId,
        ...(plan.action === 'append' && { purpose: 'comment', taskId: plan.issueId }),
      }));
      if (typeof uploaded?.fileId !== 'string' || !safeId.test(uploaded.fileId)) throw new PipelineError('缺少附件登记回执');
      attachment.fileId = uploaded.fileId;
    } catch (error) {
      if (mustStopRun(error) || error instanceof PipelineError) throw error;
      throw new PipelineError('Tracker 截图上传未完成，保留待重试');
    }
    await persist();
  }
}

function enqueueInvestigation(context, { batch, issue, triage, receipt, checkout }) {
  const { investigations, target, binding } = context;
  investigations[batch.id] ??= {
    batchId: batch.id, issueId: issue.id, sourceKind: 'custom', sourceName: context.redact(context.adapter.source || '自定义来源'),
    projectId: target.projectId, host: hostname(), binding, title: triage.title, summary: triage.summary, category: triage.action,
    investigationCommentClientId: reportKey(batch.id, issue.id), phase: receipt ? 'pending' : 'transitioned',
    ...(receipt && { threadId: receipt.threadId, runId: receipt.runId ?? null, messageId: receipt.messageId ?? null, observedAt: context.now }),
    ...(checkout && { checkout }),
  };
}

async function collectInvestigations(context) {
  const { investigations, adapter, target, options, observer, persist, allowWrite, redact, binding, now, notify, control } = context;
  if (options.dryRun || !adapter.tracker) return [];
  const errors = [];
  const authorize = (operation) => withAuthorizedTarget(context, target, operation);
  for (const row of Object.values(investigations)) {
    if (row.phase === 'notified') continue;
    try {
      if (row.host !== hostname() || row.binding !== binding || row.projectId !== target.projectId) throw new PipelineError('排查回执归属与当前流水线不一致');
      if (row.phase === 'pending' && !row.report) {
        const observed = await authorize(() => {
          if (!row.runId && row.messageId) row.runId = observer.delivery(row) ?? null;
          const observed = row.runId && observer.readRun(row);
          return observed && (!row.messageId || observed.messageId === row.messageId) ? observed : null;
        }).catch((error) => { if (mustStopRun(error)) throw error; return null; });
        if (!observed) {
          if (now - row.observedAt < 60_000) continue;
          control?.freezeReceipt();
          throw receiptUnknown();
        }
        row.observedAt = now;
        if (observed.settled) row.report = redact(parseInvestigation(observed));
        await persist();
        if (!row.report) continue;
      }
      const verifyCheckout = () => {
        if (!row.checkout || !verifyInvestigationCheckout(observer, row, target.workspaceRoot)) {
          throw new PipelineError('排查 worktree、提交基线或受跟踪文件无法通过核验，工单回写已暂停');
        }
      };
      if (row.phase === 'pending') {
        await allowWrite(authorize, () => adapter.tracker.appendComment(row.issueId, reportText(row.report),
          row.investigationCommentClientId), verifyCheckout);
        row.phase = 'commented';
        await persist();
      }
      if (row.phase === 'commented') {
        const stage = row.report.conclusion === 'needs_more_info' ? 'needs_info' : 'investigated';
        const result = await allowWrite(authorize, () => adapter.tracker.transitionStage(row.issueId, stage,
          { blockedReason: row.report.gaps }), verifyCheckout);
        if (!result.applied) row.transitionReason = redact(result.reason ?? '未推进');
        row.phase = 'transitioned';
        await persist();
      }
      context.attempted.add(row.batchId);
      if (!notify) throw new PipelineError('主责 Bot 投递入口不可用，保留待交棒');
      await notify({ pipeline: context.pipeline, target, row, text: redact(handoffText(row, adapter)), authorize, persist });
      row.phase = 'notified';
      delete row.report;
      await persist();
    } catch (error) {
      if (mustStopRun(error)) throw error;
      errors.push(error instanceof PipelineError ? redact(error.message) : '排查回写或交棒失败，保留待重试');
    }
  }
  return errors;
}

async function finishPending(state, context, recovering) {
  const { adapter, pipeline, persist, workspace, allowWrite, redact, home, exec, childEnv, target, binding, control, rpc } = context;
  const pending = state.pending;
  validatePending(pending, pipeline);
  if (pending.binding && pending.binding !== binding) throw new PipelineError('待恢复批次的配置已变化');
  if (pending.host && pending.host !== hostname()) throw new PipelineError('待恢复批次属于其他主机，请回到原机处理');
  const { attachments, batch, plan } = pending;
  const triage = redact(pending.triage);
  const authorize = (operation, includeMemory) => withAuthorizedTarget(context, target, operation, includeMemory);
  let issue = pending.issue ?? state.issues[batch.id];
  if (!issue && (plan.action === 'create' || plan.action === 'append')) {
    if (!adapter.applyIssue) throw new PipelineError('适配器无法恢复待处理工单');
    await uploadPending(attachments, batch, plan, context, authorize);
    issue = await allowWrite(authorize, () => adapter.applyIssue(redact(plan), { recovering, batchId: batch.id,
      attachments: redact(attachments) }));
    if (typeof issue?.id !== 'string' || !issue.id.trim()) throw new PipelineError('适配器未返回工单 ID，保留待确认状态');
    issue = redact({ id: issue.id, key: typeof issue.key === 'string' ? issue.key : null });
    pending.issue = issue;
    await persist();
  }
  const investigate = !adapter.tracker || triage.action === 'bug';
  let threadId = knownThread(state, batch);
  let receipt = pending.receipt;
  if (!threadId && (investigate || pending.startedCommand)) {
    if (receipt) {
      threadId = receipt.threadId;
    } else if (pending.startedCommand && !pending.nativeLaunch) {
      receipt = await authorize((current) => recoverThread(pending.startedCommand, pipeline, batch, current,
        { home, env: childEnv(), exec }));
      threadId = receipt.threadId;
    } else {
      if (pending.nativeLaunch && !rpc) throw new PipelineError('本机 T3 控制接口不可用，保留待核对启动');
      const current = await workspace(pipeline, { expectedTarget: target, includeMemory: true, verifyTarget: control?.verifyTarget });
      const { command, prompt } = await buildThread(pipeline, batch, triage, attachments, issue ?? plan.relatedIssue,
        { home, target: current, redact, source: adapter.source });
      if (JSON.stringify(redact(command)) !== JSON.stringify(command)) throw new PipelineError('T3 启动参数包含敏感内容');
      const nativeLaunch = Boolean(rpc && adapter.tracker);
      if (nativeLaunch) {
        pending.checkout ??= { branch: command.args[7], baseSha: investigationBase(current.workspaceRoot, pipeline.t3.baseRef) };
        pending.nativeLaunch = true;
      }
      pending.startedCommand = command;
      await persist();
      let dispatched = false;
      try {
        const verify = (operation, delivery) => authorize((latest) => {
          if (JSON.stringify(latest) !== JSON.stringify(current)) throw new PipelineError('Bot 或项目记忆在执行期间变化，请重试');
          assertThreadProject(command);
          control?.dispatch(delivery);
          dispatched = true;
          return operation();
        }, true);
        if (nativeLaunch) {
          const nativeId = 'yotile-investigation-' + batch.id;
          const messageId = nativeId + '-input';
          const delivery = { threadId: nativeId, messageId, projectId: target.projectId };
          receipt = await launchControlledThread(rpc, { threadId: nativeId, projectId: target.projectId, commandId: nativeId, title: command.args[13],
            modelSelection: { instanceId: pipeline.t3.provider, model: pipeline.t3.model }, runtimeMode: 'auto',
            interactionMode: 'default', workspaceStrategy: { type: 'worktree', baseRef: pending.checkout.baseSha, branch: pending.checkout.branch },
            initialMessage: { messageId, text: redact(prompt), attachments: [] },
          }, (send) => verify(send, delivery));
          control?.receipt(receipt);
        } else {
          receipt = await verify(() => startThread({ ...command, prompt: redact(prompt) }, { env: childEnv(), exec, receipt: control?.receipt }));
        }
        threadId = receipt.threadId;
        if (adapter.tracker && rpc && !receipt.runId && !receipt.messageId) throw receiptUnknown();
        pending.receipt = receipt.runId || receipt.messageId ? redact({ threadId, runId: receipt.runId ?? null, messageId: receipt.messageId ?? null }) : undefined;
        await persist();
        await control?.observe(authorize, context.observer);
      } catch (error) {
        // An authorization or registry failure before dispatch leaves a safe retry.
        if (!dispatched) {
          delete pending.startedCommand;
          delete pending.nativeLaunch;
          delete pending.checkout;
          await persist();
        }
        throw error;
      }
    }
  }
  if (pending.nativeLaunch) {
    const { observer } = context;
    const delivery = { ...receipt, projectId: target.projectId };
    const inspect = () => {
      delivery.runId ??= observer.delivery(delivery);
      return delivery.runId && observer.investigationPreparation(delivery);
    };
    let preparation = await authorize(inspect);
    if (recovering && preparation?.preparationFailed && rpc) {
      const commandId = 'feedback-prepare-' + fingerprint(JSON.stringify([delivery.runId, preparation.completedAt])).slice(0, 40);
      const failedAt = preparation.completedAt;
      try {
        await rpc.call('orchestration.dispatchCommand', { type: 'prepared-run.retry', commandId,
          threadId: delivery.threadId, runId: delivery.runId }, (send) => authorize(() => {
          const current = inspect();
          if (current?.preparationFailed && current.completedAt === failedAt) return send();
          throw new PipelineError('排查 worktree 准备状态已变化，请重试核对');
        }));
      } catch (error) {
        if (mustStopRun(error)) throw error;
        throw new PipelineError('排查 worktree 准备重试未确认，保留工单与启动回执');
      }
      preparation = await authorize(inspect);
    }
    if (preparation?.preparationFailed) throw new PipelineError('排查 worktree 准备失败，保留工单与启动回执待重试');
    if (!preparation || (!preparation.preparationReady && !['starting', 'running', 'waiting', 'completed'].includes(preparation.status)) ||
        !investigationWorktree(preparation.path, target.workspaceRoot, pending.checkout.branch)) {
      throw new PipelineError('排查 worktree 尚未确认就绪，保留工单与启动回执待重试');
    }
    receipt = delivery;
  }
  if (issue) state.issues[batch.id] = redact({ ...issue, type: triage.action, title: triage.title });
  if (threadId) state.threads[batch.id] = redact(threadId);
  if (issue && adapter.tracker && (!investigate || receipt?.runId || receipt?.messageId)) {
    enqueueInvestigation(context, { batch, issue, triage, receipt: investigate ? receipt : null, checkout: pending.checkout });
  }
  markMessages(state, pending.messageRefs ?? batch.messages);
  state.pending = null;
  await persist();
  return { issue, threadId };
}

async function runSource(state, context) {
  const { pipeline, options, now, workspace, assertAccess, persist, redact, gateway, fetchImpl, home, adapter,
    binding, target } = context;
  const { dryRun, lookbackHours } = options;
  if (state.pending) validatePending(state.pending, pipeline);
  const recovering = state.pending && !dryRun;
  // A recovered batch is already registered, but its messages can still advance the watermark.
  const seenIds = recovering ? { ...state.seenIds } : state.seenIds;
  const recovered = recovering ? await finishPending(state, context, true) : undefined;
  const replay = dryRun && lookbackHours !== undefined;
  const watermark = replay ? null : state.lastSeenAt ?? state.initialFrom;
  const floor = watermark == null ? now - (lookbackHours ?? 1) * 3_600_000 : Date.parse(watermark);
  const poll = await adapter.poll({ state: structuredClone(state), floor, now, lookbackHours });
  await withAuthorizedTarget(context, target, () => {});
  if (!plainObject(poll) || (poll.truncated && !dryRun)) throw new PipelineError('读取不完整，已暂停推进状态');
  const { messages, skipped } = normalizeMessages(poll.messages, { seenIds }, floor);
  if (messages.some(({ id }) => redact(id) !== id)) throw new PipelineError('反馈消息标识包含敏感内容');
  const stateFields = poll.state ?? {};
  if (!plainObject(stateFields)) throw new PipelineError('适配器状态字段无效');
  for (const [key, value] of Object.entries(stateFields)) {
    if (!safeId.test(key) || redact(key) !== key || reservedStateKeys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key) ||
        !(['string', 'boolean'].includes(typeof value) || Number.isFinite(value) || value === null) ||
        JSON.stringify(redact(value)) !== JSON.stringify(value)) throw new PipelineError('适配器状态字段无效或包含敏感内容');
  }
  Object.assign(state, stateFields);
  if (!state.lastSeenAt && !state.initialFrom) state.initialFrom = new Date(floor).toISOString();
  if (!dryRun) await persist();
  const pendingIds = new Set((state.pending?.messageRefs ?? state.pending?.batch?.messages ?? []).map(({ id }) => id));
  const batches = buildBatches(pipeline.id, messages.filter(({ id }) => !pendingIds.has(id) && !Object.hasOwn(state.seenIds, id)));
  const cutoff = cutoffTime(batches, { now, dryRun });
  const ready = batches.filter((batch) => Date.parse(batch.lastAt) < cutoff);
  const previews = [];
  for (const batch of ready) {
    if (context.control) await withAuthorizedTarget(context, target, () => {});
    else assertAccess(pipeline);
    if (knownThread(state, batch) || Object.hasOwn(state.issues, batch.id)) continue;
    let triage = await classify(gateway, pipeline, batch, { fetchImpl, redact, source: adapter.source });
    const selected = triage.businessMessageIds ? batch.messages.filter(({ id }) => triage.businessMessageIds.includes(id)) : batch.messages;
    const business = { ...batch, messages: selected };
    let source = safeBatch(business, redact);
    if (triage.cleanedBody !== undefined && triage.action !== 'ignore') {
      source.cleanedBody = triage.cleanedBody;
      source.messages = source.messages.map((message) => ({ ...message, text: '' }));
    }
    const attachments = triage.action === 'ignore' ? [] : await attachmentsFor(business, { ...context, state, dryRun });
    let plan = { action: triage.action === 'ignore' ? 'ignore' : 'review' }, thread;
    if (triage.action !== 'ignore') {
      if (!Object.hasOwn(state.issues, batch.id) && adapter.planIssue) {
        plan = redact(await adapter.planIssue({ batch: source, triage, attachments,
          issues: structuredClone(state.issues), pipelineId: pipeline.id }));
        if (!['create', 'append', 'review'].includes(plan?.action) || (plan.action !== 'review' && !adapter.applyIssue)) {
          throw new PipelineError('适配器工单计划无效');
        }
        // An adapter may resolve additional credentials while planning.
        source = redact(source);
        triage = redact(triage);
      }
      if (dryRun && (!adapter.tracker || triage.action === 'bug')) {
        const issue = state.issues[batch.id] ?? plan.relatedIssue ?? { id: plan.issueId, key: plan.issueKey };
        const { command, preview } = await buildThread(pipeline, source, triage, attachments, issue,
          { home, target: await workspace(pipeline, { expectedTarget: target, includeMemory: true }), redact, source: adapter.source });
        thread = { wouldStart: true, branch: command.args[7], ...preview };
      } else if (!dryRun) {
        state.pending = { batch: source, messageRefs: batch.messages.map(({ id, createdAt }) => ({ id, createdAt })),
          triage, attachments, plan, binding, host: hostname() };
        await persist();
        ({ threadId: thread } = await finishPending(state, context, false));
      }
    } else if (!dryRun) {
      await withAuthorizedTarget(context, target, () => {});
      markMessages(state, batch.messages);
      await persist();
    }
    previews.push({ batchId: batch.id, triage, issueAction: plan.action, thread, attachmentCount: attachments.length });
  }
  const observed = messages.filter((message) => Date.parse(message.createdAt) < cutoff);
  if (!dryRun && observed.length) {
    await withAuthorizedTarget(context, target, () => {});
    markMessages(state, observed);
    state.lastSeenAt = observed.at(-1).createdAt;
    delete state.initialFrom;
    await persist();
  }
  return { pipelineId: pipeline.id, pages: poll.pages, truncated: Boolean(poll.truncated), skippedSeen: skipped + (poll.skipped?.seen ?? 0),
    pendingMessages: pendingIds.size, observed: messages.length, heldBatches: batches.length - ready.length, batches: previews, recovered };
}

const mustStopRun = (error) => ['CONTEXT_OR_ACL_STALE', 'AUTH_REVOKED_OR_DRIFTED', 'RECEIPT_UNCONFIRMED'].includes(error?.code);

async function runPipeline(state, context, markOwned) {
  const { adapter, pipeline, workspace, home, options, loadGateway, control } = context;
  const target = await workspace(pipeline, { verifyTarget: control?.verifyTarget });
  const binding = await assertStateOwner(state, pipeline, adapter, target, home);
  const investigations = options.dryRun ? {} : state.pendingInvestigations ?? {};
  const shared = { ...context, binding, target, investigations, attempted: new Set() };
  if (!options.dryRun && adapter.tracker) state.pendingInvestigations = investigations;
  state.binding = binding;
  markOwned();
  const failures = await collectInvestigations(shared);
  const gateway = await loadGateway();
  const result = await runSource(state, { ...shared, gateway });
  // Newly registered requirements and questions can hand off in this round.
  failures.push(...await collectInvestigations({ ...shared, investigations: Object.fromEntries(
    Object.entries(investigations).filter(([, row]) => row.category !== 'bug' && row.phase === 'transitioned' && !shared.attempted.has(row.batchId))) }));
  return { ...result, ...(failures.length && { error: [...new Set(failures)].join('；') }) };
}

export async function runPipelines(config, options, dependencies) {
  const { home, root, workspace, stateStore, assertAccess = () => {}, onPipeline = () => {},
    env = process.env, fetchImpl = fetch, exec = runCommand, now = Date.now(), kernel, observerFor, notify, rpcFor } = dependencies;
  const { dryRun, lookbackHours } = validateRunOptions(options);
  await assertLocalStateDir(config.stateDir, root);
  const selected = options.pipelineId === undefined ? config.pipelines : config.pipelines.filter(({ id }) => id === options.pipelineId);
  if (!selected.length) throw new PipelineError('未找到指定的流水线');
  const secrets = new Set();
  const credential = async (spec) => {
    const value = await resolveCredential(spec, { env, home });
    if (value && !secrets.has(value)) {
      secrets.add(value);
      redactLatest = makeRedactor(secrets);
    }
    return value;
  };
  let redactLatest = makeRedactor([]);
  const redact = (value) => redactLatest(value);
  const childEnv = () => Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    !key.startsWith('T3CODE_') && !['YOTILE_BOTS_PROJECT_TOKENS', 'YOTILE_BOTS_HUB_TOKEN', 'FEEDBACK_GATEWAY_API_KEY'].includes(key) &&
    typeof value === 'string' &&
    ![...secrets].some((secret) => value.includes(secret))));
  async function run() {
    const state = await (stateStore ? stateStore.read(config.stateDir) : readState(config.stateDir));
    const results = [];
    for (const pipeline of selected) {
      onPipeline(pipeline.id);
      let authorizeWrite;
      const allowWrite = async (authorize, operation, beforeRequest) => {
        if (dryRun) throw new PipelineError('dry-run 禁止适配器写入');
        authorizeWrite = (send) => authorize(() => {
          beforeRequest?.();
          return send();
        });
        try { return await authorize(operation); }
        finally { authorizeWrite = undefined; }
      };
      const adapterFetch = (url, init = {}) => {
        const method = String(init.method ?? url?.method ?? 'GET').toUpperCase();
        const request = () => {
          assertAdapterCredentialOrigin(pipeline, url);
          return fetchImpl(url, { ...init, redirect: 'error' });
        };
        if (['GET', 'HEAD'].includes(method)) return request();
        if (!authorizeWrite) throw new PipelineError('读取或演练期间禁止适配器写入');
        const authorize = authorizeWrite;
        return authorize(() => {
          if (authorizeWrite !== authorize) throw new PipelineError('工单写入已结束');
          return request();
        });
      };
      const startedAt = new Date().toISOString();
      const persist = () => stateStore ? stateStore.save(config.stateDir, state) : saveState(config.stateDir, state);
      let result, owned, staleAuthorization, control, kernelRun;
      let lastTarget;
      const job = { kind: 'pipeline', ownerId: pipeline.botId, id: pipeline.id };
      if (kernel && !dryRun) {
        try { kernelRun = kernel.claim(job, { slot: options.slot ?? null }); }
        catch (error) {
          results.push({ pipelineId: pipeline.id, error: error.code ?? '流水线已领取' });
          continue;
        }
        const { runId } = kernelRun;
        control = {
          verifyTarget(resolveTarget) {
            let resolved;
            kernel.authorize(runId, () => {
              assertAccess(pipeline);
              resolved = resolveTarget();
              const { projectId, workspaceRoot, projectGrant } = resolved.target;
              return [projectId, workspaceRoot, projectGrant, pipeline.t3];
            });
            lastTarget = resolved.target;
            return resolved;
          },
          freezeReceipt() { kernel.freeze(runId, 'RECEIPT_UNCONFIRMED'); },
          dispatch(delivery) {
            if (kernel.state(runId).state === 'receipt_confirmed') kernel.nextDispatch(runId);
            kernel.dispatch(runId, delivery);
          },
          receipt(receipt) { if (typeof receipt.runId === 'string') kernel.receipt(runId, receipt); },
          async observe(authorize, observer) {
            await kernel.waitForReceipt(runId, () => authorize(() => {}), observer);
          },
        };
      }
      try {
        assertAccess(pipeline);
        const adapter = await loadAdapter(pipeline, { home, fetch: adapterFetch, dryRun, credential });
        const saved = pipelineState(state, pipeline.id);
        const loadGateway = async () => ({ ...config.gateway, key: await credential(config.gateway.credential) });
        const observer = observerFor?.(pipeline) ?? new T3ReceiptObserver(join(expandPath(pipeline.t3.baseDir, home), 'userdata/statev2.sqlite'));
        const rpc = dryRun || !adapter.tracker ? undefined : rpcFor?.(pipeline) ?? (exec === runCommand && createLocalT3Rpc({
          home, filename: observer.filename, env: { ...childEnv(), YOTILE_ROUTINES_T3_EXECUTABLE: expandPath(pipeline.t3.executable, home) },
        }));
        result = await runPipeline(saved, { pipeline, workspace, assertAccess, adapter, allowWrite, persist, control,
          options: { dryRun, lookbackHours }, stateDir: config.stateDir, now, home, redact, loadGateway, fetchImpl, exec, childEnv, observer, notify, rpc },
          () => { owned = saved; });
        if (control && lastTarget) await withAuthorizedTarget({ workspace, pipeline, assertAccess, control }, lastTarget, () => {});
      } catch (error) {
        const run = kernelRun && kernel.state(kernelRun.runId);
        if (lastTarget && run && !['completed', 'frozen'].includes(run.state) &&
            !['AUTH_REVOKED_OR_DRIFTED', 'CONTEXT_OR_ACL_STALE'].includes(error?.code)) {
          try { await withAuthorizedTarget({ workspace, pipeline, assertAccess, control }, lastTarget, () => {}); }
          catch (failure) {
            // A failed step must not release the lease if authorization cannot be verified.
            error = failure?.code === 'AUTH_REVOKED_OR_DRIFTED' ? failure : Object.assign(
              storageError(409, '无法复核流水线授权', 'AUTH_REVOKED_OR_DRIFTED'), { cause: failure });
          }
        }
        staleAuthorization = [error, error?.cause].find((failure) => failure?.code === 'CONTEXT_OR_ACL_STALE');
        if (kernelRun && !['completed', 'frozen'].includes(kernel.state(kernelRun.runId)?.state)) {
          if (staleAuthorization || error?.code === 'AUTH_REVOKED_OR_DRIFTED') kernel.freeze(kernelRun.runId, 'AUTH_REVOKED_OR_DRIFTED');
          else if (kernel.state(kernelRun.runId)?.state === 'dispatched') kernel.freeze(kernelRun.runId, 'RECEIPT_UNCONFIRMED');
        }
        result = { pipelineId: pipeline.id, error: staleAuthorization?.code ??
          (error?.code === 'AUTH_REVOKED_OR_DRIFTED' ? error.code : error instanceof PipelineError ? redact(error.message) : '流水线执行失败') };
      }
      try {
        if (kernelRun && !['frozen', 'completed'].includes(kernel.state(kernelRun.runId)?.state)) {
          if (kernel.state(kernelRun.runId)?.state === 'dispatched') kernel.freeze(kernelRun.runId, 'RECEIPT_UNCONFIRMED');
          else kernel.complete(kernelRun.runId, result.error ? 'failed' : 'succeeded');
        }
        if (!dryRun && owned) {
          owned.lastRun = { startedAt, finishedAt: new Date().toISOString(), ok: !result.error, error: result.error ?? null };
          await persist();
        }
      } catch {
        result.error = '无法保存流水线运行结果';
      } finally {
        results.push(result);
        onPipeline(undefined);
      }
      if (staleAuthorization) throw staleAuthorization;
    }
    return redact({ dryRun, results });
  }
  try {
    return await (dryRun ? run() : withStateLock(config.stateDir, run));
  } catch (error) {
    if (error instanceof PipelineError || error?.code === 'CONTEXT_OR_ACL_STALE') throw error;
    throw new PipelineError('流水线状态或运行锁无法访问');
  }
}
