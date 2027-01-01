import { randomUUID } from 'node:crypto';
import { storageError } from './storage/errors.mjs';

const silent = (text) => !text || /^\(?no output\)?[.!。]?$/i.test(text.trim());
const word = (char) => Boolean(char && /[a-z\d_]/i.test(char));

function mentions(text, members) {
  const tags = [...members.map(({ id, name }) => ({ id, name })), ...['all', '全员', '所有人', '全体'].map((name) => ({ id: 'all', name }))]
    .filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const found = new Set();
  const lower = text.toLowerCase();
  for (let cursor = lower.indexOf('@'); cursor >= 0; cursor = lower.indexOf('@', cursor + 1)) {
    if (word(lower[cursor - 1])) continue;
    const tag = tags.find(({ name }) => lower.startsWith(name.toLowerCase(), cursor + 1) &&
      (!word(name.at(-1)) || !word(lower[cursor + name.length + 1])));
    if (tag) found.add(tag.id);
  }
  return found;
}

const baseState = () => ({ version: 0, autoHandoffCount: 0, pendingHandoffBotIds: [], paused: false, pauseReason: null, lastError: null,
  active: null, finished: null, queue: [], stopped: false });
const sameRound = (room, round) => (room.audienceEpoch ?? null) === round.epoch && (room.topicDivider?.id ?? null) === round.topic;
const drift = () => storageError(409, '群聊成员、话题或授权已变化', 'AUTH_REVOKED_OR_DRIFTED');

export function createRoomOrchestrator({ kernel, rooms, botFor, load, save, allRounds, read, commit, prepare, proof, transport, confirm, authorizeActor,
  now = Date.now }) {
  let ticking;
  let closed = false;
  const state = (roomId) => load(roomId) ?? baseState();
  const members = (room) => room.memberBotIds.map(botFor).filter(Boolean);
  const saveNext = (id, next) => save(id, { ...next, version: next.version + 1 });
  const roomFor = (id, round) => {
    const room = rooms.getRoom(id, { limit: 1 });
    if (room.archived || !sameRound(room, round) || !room.memberBotIds.includes(round.actor)) throw drift();
    authorizeActor?.(id, round);
    return room;
  };

  // Called inside the same authoritative transaction as the user message.
  function send(roomId, actor, body, identity) {
    const room = rooms.getRoom(roomId, { limit: 1 });
    const current = state(roomId);
    if (room.archived || !room.memberBotIds.includes(actor)) throw drift();
    if (body.resume === true) {
      if (!current.paused || current.stopped || !sameRound(room, current)) throw storageError(409, '没有待继续的群聊接力');
      saveNext(roomId, { ...current, actor, identity, queue: current.pendingHandoffBotIds, pendingHandoffBotIds: [], paused: false, pauseReason: null, autoHandoffCount: 0 });
      return { accepted: true };
    }
    if (typeof body.dedupeKey === 'string' && current.dedupeKey === body.dedupeKey && current.actor === actor && sameRound(room, current))
      return { accepted: true, duplicate: true, room };
    if (current.active || current.finished || (!current.paused && current.queue.length)) throw storageError(409, '群聊正在处理当前轮次');
    const text = typeof body.text === 'string' ? body.text : '';
    const tagged = mentions(text, members(room));
    for (const id of Array.isArray(body.forceMentionBotIds) ? body.forceMentionBotIds : []) {
      if (room.memberBotIds.includes(id)) tagged.add(id);
    }
    const explicit = [...tagged].filter((id) => id !== 'all');
    const targets = tagged.has('all') ? room.memberBotIds : explicit.length ? explicit :
      room.mode === 'mention' ? [] : room.mode === 'lead' ? [room.leadBotId ?? room.memberBotIds[0]].filter(Boolean) : room.memberBotIds;
    const posted = rooms.appendMessage(roomId, { senderType: 'human', text, mentions: [...tagged], attachments: body.attachments,
      expectedTopicId: body.expectedTopicId, expectedAudienceEpoch: body.expectedAudienceEpoch, dedupeKey: body.dedupeKey });
    if (!posted.duplicate) saveNext(roomId, { ...baseState(), id: posted.message.id, dedupeKey: posted.message.dedupeKey, version: current.version, actor, identity,
      epoch: room.audienceEpoch ?? null, topic: room.topicDivider?.id ?? null, queue: targets, seq: posted.message.seq });
    return posted;
  }

  function stop(roomId) {
    const current = state(roomId);
    saveNext(roomId, { ...current, stopped: true, paused: true, pauseReason: '已手动停止当前轮次', queue: [], pendingHandoffBotIds: [] });
    return current.active?.receipt;
  }
  const interrupt = (receipt) => Promise.resolve().then(() => transport.stop(receipt));


  async function start(roomId, round) {
    const botId = round.queue[0];
    const job = { kind: 'room', ownerId: roomId, id: botId };
    const authorize = ({ receiver, authProof, scope }) => {
      roomFor(roomId, round);
      const current = proof(receiver);
      const prepared = authProof ?? scope;
      if (prepared !== undefined && current !== prepared) throw drift();
      return current;
    };
    if (kernel.blocked(job)) return;
    let run, staged;
    try {
      staged = await commit(async () => {
        const current = state(roomId);
        if (current.version !== round.version) return null;
        roomFor(roomId, round);
        const prepared = await prepare(roomId, botId, round);
        const runId = randomUUID();
        const active = { runId, botId, startedAt: now(), status: 'launching', ...prepared.metadata };
        saveNext(roomId, { ...current, queue: current.queue.slice(1), active });
        return { runId, active, payload: prepared.payload, target: prepared.target };
      }, (prepared) => {
        if (prepared) run = kernel.claim(job, { runId: prepared.runId });
      });
      if (!staged) return;
      await read(() => kernel.authorize(run.runId, () => authorize(staged.active)));
      const guardedSend = (startsRun) => (send) => read(() => {
        if (state(roomId).stopped) throw storageError(409, '群聊已停止');
        kernel.authorize(run.runId, () => authorize(staged.active));
        if (startsRun) kernel.dispatch(run.runId, { threadId: staged.active.receiver.threadId,
          projectId: staged.active.receiver.projectId, messageId: staged.active.messageId });
        send();
      });
      const receipt = await transport.dispatch(staged, guardedSend(true), guardedSend(false));
      if (receipt) kernel.receipt(run.runId, receipt);
      await commit(() => {
        const current = state(roomId);
        if (current.active?.runId === run.runId) {
          saveNext(roomId, { ...current, active: { ...current.active, receipt, status: 'thinking' } });
        }
      });
    } catch (error) {
      const persisted = run && kernel.state(run.runId);
      if (['dispatched', 'receipt_confirmed'].includes(persisted?.state)) return;
      if (!staged && error.code === 'VERSION_CONFLICT') return;
      if (persisted?.state === 'auth_checked' && error.code === 'AUTH_REVOKED_OR_DRIFTED') kernel.freeze(run.runId, error.code);
      if (persisted && !['frozen', 'completed'].includes(kernel.state(run.runId).state)) kernel.complete(run.runId, 'failed');
      await commit(() => {
        const current = state(roomId);
        if (current.id === round.id) saveNext(roomId, { ...current, active: null, queue: current.queue.filter((id) => id !== botId),
          lastError: error.status ? error.message : '群聊投递失败' });
      });
    }
  }

  async function check(roomId, round) {
    const { active } = round;
    const { runId, receiver } = active;
    let run = kernel.state(runId);
    if (!run || ['claimed', 'auth_checked'].includes(run.state)) {
      // A durable dispatch marker is written before sending the native command.
      // Earlier states can be requeued with a fresh authorization snapshot.
      return commit(() => {
        const current = state(roomId);
        if (current.active?.runId !== runId) return false;
        saveNext(roomId, { ...current, active: null, queue: current.stopped ? [] : [active.botId, ...current.queue] });
        return true;
      }, (requeued) => { if (requeued && run) kernel.complete(runId, 'interrupted'); });
    }
    let result;
    try {
      if (run && ['dispatched', 'receipt_confirmed'].includes(run.state)) {
        await read(() => kernel.authorize(runId, () => { roomFor(roomId, round); return proof(receiver); }));
        result = kernel.observe(runId);
        run = kernel.state(runId);
      }
    } catch (error) {
      run = kernel.state(runId);
      if (run && ['AUTH_REVOKED_OR_DRIFTED', 'CONTEXT_OR_ACL_STALE'].includes(error.code) && run.state !== 'frozen')
        kernel.freeze(runId, 'AUTH_REVOKED_OR_DRIFTED');
      if (kernel.state(runId)?.state === 'dispatched' && error.code !== 'AUTH_REVOKED_OR_DRIFTED') kernel.observe(runId);
      run = kernel.state(runId);
    }
    if (run?.state === 'frozen' && kernel.terminationPending(runId)) return;
    if (result && !result.settled && result.status === 'waiting' && active.status !== (result.waiting ?? 'approval')) {
      return commit(() => {
        const current = state(roomId);
        if (current.active?.runId === runId) saveNext(roomId, { ...current, active: { ...current.active, status: result.waiting ?? 'approval' } });
      });
    }
    if (round.stopped && run?.receipt && !active.stopIssued && !result?.settled) {
      await commit(() => {
        const current = state(roomId);
        if (current.active?.runId === runId) saveNext(roomId, { ...current, active: { ...current.active, stopIssued: true } });
      });
      void interrupt(run.receipt).catch(() => {});
    }
    if (!result?.settled && run && ['dispatched', 'receipt_confirmed'].includes(run.state)) {
      if (result?.status !== 'waiting' && ['approval', 'input'].includes(active.status)) await commit(() => {
        const current = state(roomId);
        if (current.active?.runId === runId) saveNext(roomId, { ...current, active: { ...current.active, status: 'thinking' } });
      });
      return;
    }
    if (result?.settled && run?.state === 'receipt_confirmed') {
      try {
        await commit(() => {
          const current = state(roomId);
          if (current.active?.runId !== runId) return;
          const finished = { runId, outcome: result.status === 'completed' ? 'succeeded' : 'failed' };
          if (current.stopped) return saveNext(roomId, { ...current, active: null, finished });
          const room = roomFor(roomId, current);
          if (proof(receiver) !== (active.authProof ?? active.scope)) throw drift();
          confirm?.(active);
          const name = botFor(active.botId)?.name ?? 'Bot';
          const raw = result.reply?.trim();
          const prefix = [name + '：', name + ':', '[' + name + ']:', '[' + name + ']：'].find((value) => raw?.startsWith(value));
          const text = (prefix ? raw.slice(prefix.length).trim() : raw)?.slice(0, 128_000);
          const addressed = silent(text) ? new Set() : mentions(text, members(room));
          const targets = (addressed.has('all') ? room.memberBotIds : [...addressed]).filter((id) => id !== active.botId);
          if (!silent(text)) rooms.appendMessage(roomId, { senderType: 'bot', botId: active.botId, senderName: name, text,
            mentions: [...addressed], dedupeKey: 'lane-run:' + result.runId, expectedAudienceEpoch: current.epoch,
            expectedTopicId: current.topic, sourceThread: receiver }, () => ({ contextScope: active.historyScope,
              sourceProjectId: receiver.projectId, sourceRemote: false, sourceAuthenticated: true }));
          rooms.updateLane(roomId, active.botId, { lastSeenSeq: active.latestSeq });
          const atLimit = targets.length > 0 && current.autoHandoffCount >= room.maxAutoHandoffs;
          saveNext(roomId, { ...current, active: null, finished, paused: atLimit || current.paused,
            pauseReason: atLimit ? '已达到自动接力上限' : current.pauseReason,
            autoHandoffCount: current.autoHandoffCount + Number(targets.length > 0 && !atLimit),
            pendingHandoffBotIds: atLimit ? [...new Set([...current.pendingHandoffBotIds, ...targets])] : current.pendingHandoffBotIds,
            queue: atLimit ? current.queue : [...new Set([...current.queue, ...targets])] });
        });
        await settle(roomId, { runId, outcome: result.status === 'completed' ? 'succeeded' : 'failed' });
        return;
      } catch (error) {
        if (!['AUTH_REVOKED_OR_DRIFTED', 'CONTEXT_OR_ACL_STALE'].includes(error.code) && ![403, 404].includes(error.status)) throw error;
        run = kernel.freeze(runId, 'AUTH_REVOKED_OR_DRIFTED');
        if (kernel.terminationPending(runId)) return;
      }
    }
    if (run && !['frozen', 'completed'].includes(run.state)) kernel.complete(runId, 'interrupted');
    await commit(() => {
      const current = state(roomId);
      if (current.active?.runId === runId) saveNext(roomId, { ...current, active: null, lastError: run?.freeze?.detail ?? '群聊运行未完成' });
    });
  }

  async function retry(roomId, botId) {
    await commit(() => {
      const current = state(roomId);
      const room = roomFor(roomId, current);
      if (current.stopped || !room.memberBotIds.includes(botId)) throw drift();
      saveNext(roomId, { ...current, queue: [...new Set([botId, ...current.queue])], lastError: null });
    });
  }
  async function settle(roomId, { runId, outcome }) {
    const run = kernel.state(runId);
    if (run?.state === 'receipt_confirmed') kernel.complete(runId, outcome);
    await commit(() => {
      const current = state(roomId);
      if (current.finished?.runId === runId) saveNext(roomId, { ...current, finished: null });
    });
  }

  async function cycle() {
    const eligible = [...allRounds()].filter(([, round]) => round.active || round.finished || (!round.paused && round.queue.length));
    const results = await Promise.allSettled(eligible.map(([id, round]) =>
      round.finished ? settle(id, round.finished) : round.active ? check(id, round) : start(id, round)));
    if (results.some((result) => result.status === 'rejected')) throw storageError(503, '群聊轮询暂不可用');
  }
  return { send, stop, retry, interrupt, snapshot(roomId) {
    const round = state(roomId);
    const { active, version, paused, pauseReason, pendingHandoffBotIds, autoHandoffCount, lastError } = round;
    const room = rooms.getRoom(roomId, { limit: 1 });
    if (round.id && !sameRound(room, round)) return { version, activeRuns: {}, autoHandoffCount: 0, paused: false,
      pauseReason: null, pendingHandoffBotIds: [], lastError: null };
    const lastMessage = room.lastMessage && { ...room.lastMessage, text: room.lastMessage.text.slice(0, 8192) };
    return { version, lastSeq: room.lastSeq, lastMessage, paused, pauseReason, pendingHandoffBotIds, autoHandoffCount, lastError, activeRuns: active ? {
      [active.botId]: { botId: active.botId, threadId: active.receiver.threadId, environmentId: active.receiver.environmentId,
        userMessageId: active.messageId, startedAt: active.startedAt,
        status: kernel.terminationPending(active.runId) ? 'thinking' : active.status, streamPreview: '' },
    } : {} };
  }, close() { closed = true; return ticking; }, tick() {
    if (closed) return Promise.resolve();
    ticking ??= cycle().finally(() => { ticking = undefined; });
    return ticking;
  } };
}
