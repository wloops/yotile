import { useEffect, useSyncExternalStore } from "react";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { UploadChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  appendContextChunks,
  authorizePreparedRoomMessage,
  prepareDelivery,
} from "./contextRuntime";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { decodeUnknownSync } from "effect/Schema";
import * as Option from "effect/Option";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readProjects, readThreadShell, waitForThreadShell } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { projectEnvironment } from "~/state/projects";
import { environmentServerConfigsAtom } from "~/state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "~/state/threads";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import {
  type BotSummary,
  BotRequestError,
  botRequest,
  identityIds,
  request,
  roomEventStream,
  subscribeIdentityChanges,
  botIdFromWorkspaceRoot,
  botProjectId,
  findBotById,
  messageOf,
  yotileBotsAtom,
  engineIdentitySnapshot,
} from "./client";
import { selectRoomReply } from "./roomReply";
import {
  type RoomAttachment,
  type RoomDetail,
  type RoomSummary,
  computeNextLaneSeenSeq,
  currentRoomThreadId,
  getCachedRooms,
  getRoom,
  parseRoomLaneThreadId,
  parseRoomMentions,
  planRoomHandoff,
  postRoomMessage,
  predictRoomWakeTargets,
  prepareRoomTurn,
  refreshRooms,
  saveRoomLane,
  shouldReconcileLane,
  shouldWatcherHandleLane,
  uploadRoomMedia,
} from "./rooms";
import {
  mentionsOwner,
  notifyRoomOwnerMention,
  notifyRoomRoundFinished,
} from "./roomNotifications";
import { pickLocale } from "./i18n";

const launchLaneRpc = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "yotile-rooms:launch-lane",
  tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
});

const getProjectionRpc = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "yotile-rooms:get-projection",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

export interface RoomMemberRunState {
  botId: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  userMessageId: MessageId;
  startedAt: number;
  status: "launching" | "thinking" | "approval" | "input";
  streamPreview: string;
}

export interface RoomRuntimeSnapshot {
  activeRuns: Record<string, RoomMemberRunState>;
  autoHandoffCount: number;
  paused: boolean;
  pauseReason: string | null;
  pendingHandoffBotIds: string[];
  lastError: string | null;
  version: number;
  lastSeq?: number;
}

interface PendingWake {
  botId: string;
  triggerReason: string;
  addressedBy: string;
  attachments: UploadChatImageAttachment[];
  audienceEpoch?: string | undefined;
  topicId?: string | undefined;
}

interface InternalRoomState {
  snapshot: RoomRuntimeSnapshot;
  cleanups: Map<string, () => void>;
  queuedWakes: Map<string, PendingWake>;
  wakingBotIds: Set<string>;
  manuallyPaused: boolean;
  roundRoomName: string;
  roundRepliers: string[];
  roundNotifiedOwnerAtReplyCount: number;
}

const EMPTY_SNAPSHOT: RoomRuntimeSnapshot = {
  activeRuns: {},
  autoHandoffCount: 0,
  paused: false,
  pauseReason: null,
  pendingHandoffBotIds: [],
  lastError: null,
  version: 0,
};

const roomStates = new Map<string, InternalRoomState>();
const runtimeListeners = new Set<() => void>();
const processedLaneRunKeys = new Set<string>();
const inFlightAsyncRunKeys = new Set<string>();
const pendingRoomReceipts = new Map<string, { replyReceipt: string; userMessageId: string }>();
const roomReceiptKey = (environmentId: string, threadId: string) =>
  JSON.stringify([environmentId, threadId]);
let globalVersion = 0;

function notifyRuntime() {
  globalVersion += 1;
  for (const listener of runtimeListeners) listener();
}

function getOrCreateState(roomId: string): InternalRoomState {
  let entry = roomStates.get(roomId);
  if (!entry) {
    entry = {
      snapshot: { ...EMPTY_SNAPSHOT, activeRuns: {}, pendingHandoffBotIds: [] },
      cleanups: new Map(),
      queuedWakes: new Map(),
      wakingBotIds: new Set(),
      manuallyPaused: false,
      roundRoomName: "",
      roundRepliers: [],
      roundNotifiedOwnerAtReplyCount: -1,
    };
    roomStates.set(roomId, entry);
  }
  return entry;
}

function patchSnapshot(roomId: string, update: (prev: RoomRuntimeSnapshot) => RoomRuntimeSnapshot) {
  const entry = getOrCreateState(roomId);
  const next = update(entry.snapshot);
  entry.snapshot = { ...next, version: entry.snapshot.version + 1 };
  notifyRuntime();
}

export function getRoomRuntimeSnapshot(roomId: string): RoomRuntimeSnapshot {
  return roomStates.get(roomId)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function getAllRoomsActivitySummary(
  rooms: ReadonlyArray<RoomSummary>,
  shells?: ReadonlyArray<EnvironmentThreadShell>,
) {
  const resolvedShells = shells ?? appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  let running = 0;
  let approval = 0;
  for (const room of rooms) {
    if (room.archived) continue;
    const snap = roomStates.get(room.id)?.snapshot;
    const activeRuns = snap ? Object.values(snap.activeRuns) : [];
    const bgRuns = getRoomBackgroundLaneRuns(room, resolvedShells);
    if (getRoomLaneRequests(room, resolvedShells).length > 0) {
      approval += 1;
    } else if (activeRuns.length > 0 || bgRuns.length > 0) {
      running += 1;
    }
  }
  return { running, approval };
}

function subscribeRuntime(listener: () => void) {
  runtimeListeners.add(listener);
  return () => {
    runtimeListeners.delete(listener);
  };
}

const daemonRooms = new Set<string>();
const legacyRooms = new Set<string>();
const probes = new Map<string, Promise<boolean>>();
const roomPath = (roomId: string) => "/rooms/" + encodeURIComponent(roomId);

async function daemonControl(
  roomId: string,
  operation: "send" | "stop",
  body: unknown,
  members?: readonly string[],
) {
  const actor = identityIds().find((id) =>
    (members ?? getCachedRooms().find((room) => room.id === roomId)?.memberBotIds ?? []).includes(
      id,
    ),
  );
  const path = roomPath(roomId) + "/" + operation;
  try {
    if (actor) await botRequest(actor, path, "POST", body);
    else await request(path, "POST", body);
    daemonRooms.add(roomId);
    legacyRooms.delete(roomId);
    return true;
  } catch (error) {
    if (error instanceof BotRequestError && error.status === 404 && !daemonRooms.has(roomId))
      return false;
    throw error;
  }
}

function probeLegacyRoom(room: RoomSummary) {
  const pending = probes.get(room.id);
  if (pending) return pending;
  const actor = identityIds().find((id) => room.memberBotIds.includes(id));
  const route = roomPath(room.id) + "/events";
  const result = (actor ? botRequest(actor, route) : request(route))
    .then(
      () => {
        daemonRooms.add(room.id);
        return false;
      },
      (error: unknown) => {
        if (!(error instanceof BotRequestError) || error.status !== 404 || daemonRooms.has(room.id))
          return false;
        legacyRooms.add(room.id);
        notifyRuntime();
        return true;
      },
    )
    .finally(() => probes.delete(room.id));
  probes.set(room.id, result);
  return result;
}

export function observeDaemonRoom(roomId: string, members: readonly string[]) {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    clearTimeout(timeout);
  };

  async function connect() {
    try {
      const response = await roomEventStream(roomId, members, controller.signal);
      if (response.status === 404 && !daemonRooms.has(roomId)) {
        legacyRooms.add(roomId);
        notifyRuntime();
        return;
      }
      if (!response.ok || !response.body) return;
      daemonRooms.add(roomId);
      legacyRooms.delete(roomId);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          if (pending.length > 256_000) break;
          const parts = pending.split("\n\n");
          pending = parts.pop() ?? "";
          for (const event of parts) {
            if (!event.startsWith("event: snapshot\n")) continue;
            const data = event.split("\n").find((line) => line.startsWith("data: "));
            if (!data || controller.signal.aborted) continue;
            const next = JSON.parse(data.slice(6)) as RoomRuntimeSnapshot;
            getOrCreateState(roomId).snapshot = next;
            notifyRuntime();
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      /* Reconnect through a new signed request. */
    } finally {
      if (!controller.signal.aborted && !legacyRooms.has(roomId))
        timeout = setTimeout(() => void connect(), 1500);
    }
  }
  void connect();
  return stop;
}

export function useRoomEvents(roomId: string, members: readonly string[]) {
  const key = members.join(",");
  useSyncExternalStore(subscribeRuntime, () => globalVersion);
  const identity = useSyncExternalStore(subscribeIdentityChanges, engineIdentitySnapshot);
  useEffect(() => {
    if (!key) return;
    return observeDaemonRoom(roomId, key.split(","));
  }, [roomId, key, identity]);
  return legacyRooms.has(roomId);
}

export function useRoomRuntime(roomId: string): RoomRuntimeSnapshot {
  return useSyncExternalStore(
    subscribeRuntime,
    () => roomStates.get(roomId)?.snapshot ?? EMPTY_SNAPSHOT,
  );
}

export function useRoomsRuntimeVersion(): number {
  return useSyncExternalStore(subscribeRuntime, () => globalVersion);
}

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

function allLoadedBots(): ReadonlyArray<BotSummary> {
  return appAtomRegistry.get(yotileBotsAtom);
}

function resolveBotTargetEnvironmentAndProject(
  room: RoomSummary,
  bot: BotSummary,
): { environmentId: EnvironmentId; projectId: ProjectId; needCreateProject: boolean } | null {
  const connected = new Set(appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom));
  const localEnvId = appAtomRegistry.get(localEnvironmentIdAtom);
  const isReachable = (envId: EnvironmentId | null | undefined): envId is EnvironmentId =>
    Boolean(envId && (connected.size === 0 || connected.has(envId)));

  // 1. Existing lane binding if reachable
  const savedLane = room.lanes?.[bot.id];
  if (savedLane?.projectId && isReachable(savedLane.environmentId)) {
    return {
      environmentId: savedLane.environmentId,
      projectId: savedLane.projectId,
      needCreateProject: false,
    };
  }

  // 2. Bot's bound local environment & project if reachable
  if (bot.projectId && isReachable(bot.environmentId)) {
    const existing = readProject({ environmentId: bot.environmentId, projectId: bot.projectId });
    return {
      environmentId: bot.environmentId,
      projectId: bot.projectId,
      needCreateProject: !existing,
    };
  }

  // 3. Any connected environment that already hosts this bot's project (e.g. remote Fedora)
  const projects = readProjects();
  for (const p of projects) {
    if (!isReachable(p.environmentId) || p.archivedAt) continue;
    if (
      p.id === botProjectId(bot.id) ||
      botIdFromWorkspaceRoot(p.workspaceRoot) === bot.id.toLowerCase()
    ) {
      return { environmentId: p.environmentId, projectId: p.id, needCreateProject: false };
    }
  }

  // 4. Fall back to local environment and create the Bot's native project on demand
  if (isReachable(localEnvId)) {
    const defaultProjectId = ProjectId.make(botProjectId(bot.id));
    const existing = readProject({ environmentId: localEnvId, projectId: defaultProjectId });
    return {
      environmentId: localEnvId,
      projectId: existing?.id ?? defaultProjectId,
      needCreateProject: !existing,
    };
  }

  return null;
}

async function ensureLaneThread(
  room: RoomSummary,
  bot: BotSummary,
): Promise<{
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
  reusedExistingThread: boolean;
}> {
  const resolved = resolveBotTargetEnvironmentAndProject(room, bot);
  if (!resolved) {
    throw new Error(
      pickLocale(
        `No connected T3 environment for “${bot.name}”`,
        `无法为「${bot.name}」找到已连接的 T3 环境`,
      ),
    );
  }
  const { environmentId, projectId, needCreateProject } = resolved;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config) {
    throw new Error(
      pickLocale(
        `T3 environment ${environmentId} is not ready`,
        `T3 环境 ${environmentId} 尚未就绪`,
      ),
    );
  }

  if (needCreateProject) {
    const createResult = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.create,
      {
        environmentId,
        input: {
          projectId,
          commandId: CommandId.make(projectId),
          title: bot.name,
          workspaceRoot: bot.dir,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (createResult._tag === "Failure") {
      // If project already exists on server, keep going; otherwise throw.
      const existing = readProject({ environmentId, projectId });
      if (!existing) {
        throw new Error(
          pickLocale(
            `Could not create a native project for “${bot.name}”`,
            `为「${bot.name}」创建原生项目失败`,
          ),
        );
      }
    }
  }

  const threadId = currentRoomThreadId(room, bot.id);
  const existingShell = readThreadShell({ environmentId, threadId });
  if (!existingShell) {
    const modelSelection = bot.defaultModel
      ? decodeUnknownSync(ModelSelection)(bot.defaultModel)
      : (config.settings.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(config.providers, config.settings, projectId));
    if (!modelSelection) {
      throw new Error(
        pickLocale(
          `Select a default model for “${bot.name}” or a global default in T3 settings`,
          `请先在 T3 设置中为「${bot.name}」或全局选择默认模型`,
        ),
      );
    }
    const launched = await runAtomCommand(
      appAtomRegistry,
      launchLaneRpc,
      {
        environmentId,
        input: {
          commandId: CommandId.make(threadId),
          threadId,
          projectId,
          title: pickLocale(`[Room] ${room.name}`, `[群聊] ${room.name}`),
          generateTitle: false,
          modelSelection,
          runtimeMode: bot.defaultRuntimeMode ?? config.settings.defaultRuntimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          workspaceStrategy: { type: "root" },
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (launched._tag === "Success") {
      await waitForThreadShell({ environmentId, threadId: launched.value.threadId }).catch(
        () => undefined,
      );
      await saveRoomLane(room.id, bot.id, {
        environmentId,
        projectId,
        threadId: launched.value.threadId,
      });
      return {
        environmentId,
        projectId,
        threadId: launched.value.threadId,
        reusedExistingThread: false,
      };
    }
  }

  await saveRoomLane(room.id, bot.id, { environmentId, projectId, threadId });
  return {
    environmentId,
    projectId,
    threadId,
    reusedExistingThread: Boolean(existingShell),
  };
}

function getRoomMembers(room: RoomSummary): BotSummary[] {
  const bots = allLoadedBots();
  const byId = new Map(bots.map((b) => [b.id, b]));
  return room.memberBotIds
    .map((id) => byId.get(id) ?? findBotById(id))
    .filter((b): b is BotSummary => Boolean(b));
}

async function wakeMember(roomId: string, wake: PendingWake) {
  const entry = getOrCreateState(roomId);
  if (entry.snapshot.paused) return;

  // If this member is already running or launching, queue the wake so teammate @mentions are never dropped.
  if (entry.snapshot.activeRuns[wake.botId] || entry.wakingBotIds.has(wake.botId)) {
    entry.queuedWakes.set(wake.botId, wake);
    return;
  }

  const bot = findBotById(wake.botId) ?? allLoadedBots().find((b) => b.id === wake.botId);
  if (!bot) return;

  entry.wakingBotIds.add(bot.id);
  const userMessageId = MessageId.make(crypto.randomUUID());
  const localEnvId = appAtomRegistry.get(localEnvironmentIdAtom);
  let room: RoomDetail;
  try {
    room = await getRoom(roomId, { limit: 60, actor: bot.id });
  } catch (e) {
    entry.wakingBotIds.delete(bot.id);
    patchSnapshot(roomId, (prev) => ({ ...prev, lastError: messageOf(e) }));
    return;
  }

  if (
    room.archived ||
    !room.memberBotIds.includes(bot.id) ||
    room.audienceEpoch !== wake.audienceEpoch ||
    room.topicDivider?.id !== wake.topicId
  ) {
    entry.wakingBotIds.delete(bot.id);
    return;
  }
  const provisionalThreadId = currentRoomThreadId(room, bot.id);
  const provisionalEnvId = room.lanes?.[bot.id]?.environmentId ?? bot.environmentId ?? localEnvId;

  if (provisionalEnvId) {
    patchSnapshot(roomId, (prev) => ({
      ...prev,
      lastError: null,
      activeRuns: {
        ...prev.activeRuns,
        [bot.id]: {
          botId: bot.id,
          environmentId: provisionalEnvId,
          threadId: provisionalThreadId,
          userMessageId,
          startedAt: Date.now(),
          status: "launching",
          streamPreview: "",
        },
      },
    }));
  }

  let target: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    threadId: ThreadId;
    reusedExistingThread: boolean;
  };
  try {
    target = await ensureLaneThread(room, bot);
  } catch (e) {
    entry.wakingBotIds.delete(bot.id);
    patchSnapshot(roomId, (prev) => {
      const nextRuns = { ...prev.activeRuns };
      delete nextRuns[bot.id];
      return { ...prev, activeRuns: nextRuns, lastError: messageOf(e) };
    });
    return;
  }

  const { environmentId, projectId, threadId, reusedExistingThread } = target;
  const isRemote = environmentId !== localEnvId;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const modelSelection = bot.defaultModel
    ? decodeUnknownSync(ModelSelection)(bot.defaultModel)
    : (config?.settings.defaultModelSelection ??
      (config
        ? resolveProjectDefaultProviderModelSelection(config.providers, config.settings, projectId)
        : undefined));
  const runtimeMode = bot.defaultRuntimeMode ?? config?.settings.defaultRuntimeMode ?? "auto";

  const records: ComposerContextRecord[] = [];
  const links: string[] = [];
  const delivery = await prepareDelivery(
    { botId: bot.id, environmentId, threadId, remote: isRemote, roomId },
    modelSelection?.instanceId,
    !reusedExistingThread,
  );
  let prepared;
  let settle: ((runId?: string) => void) | undefined;
  try {
    prepared = await prepareRoomTurn(roomId, {
      expectedAudienceEpoch: wake.audienceEpoch ?? null,
      userMessageId,
      contextVersion: 1,
      environmentId,
      threadId,
      projectId,
      contextEpoch: delivery.contextEpoch,
      query: "",
      botId: bot.id,
      triggerReason: wake.triggerReason,
      addressedBy: wake.addressedBy,
      remote: isRemote,
      reuseExistingLane: reusedExistingThread,
      ...(!reusedExistingThread ? { signals: { newTopic: true } } : {}),
    });
    if (entry.manuallyPaused || entry.snapshot.activeRuns[bot.id]?.userMessageId !== userMessageId)
      return;
    if (
      prepared.room.topicDivider?.id !== room.topicDivider?.id ||
      prepared.room.audienceEpoch !== room.audienceEpoch
    ) {
      throw new Error(
        pickLocale(
          "The topic changed. Send again in the new topic.",
          "话题已切换，请在新话题中重新发送",
        ),
      );
    }
    if (typeof prepared.replyReceipt !== "string" || !prepared.replyReceipt)
      throw new Error(
        pickLocale(
          "Could not verify room reply scope. Upgrade the local Bot daemon.",
          "无法确认群聊回复范围，请升级本机 Bot 守护进程",
        ),
      );
    settle = delivery.assemble(prepared, records, links);
  } catch (e) {
    entry.wakingBotIds.delete(bot.id);
    patchSnapshot(roomId, (prev) => {
      const nextRuns = { ...prev.activeRuns };
      delete nextRuns[bot.id];
      return { ...prev, activeRuns: nextRuns, lastError: messageOf(e) };
    });
    return;
  }

  const proof = { replyReceipt: prepared.replyReceipt, userMessageId };
  const replyKey = roomReceiptKey(environmentId, threadId);
  pendingRoomReceipts.set(replyKey, proof);
  if (pendingRoomReceipts.size > 256)
    pendingRoomReceipts.delete(pendingRoomReceipts.keys().next().value!);
  entry.wakingBotIds.delete(bot.id);

  appendContextChunks(
    records,
    links,
    "yotile-room-context",
    pickLocale(`Room: ${room.name}`, `群聊 ${room.name}`),
    prepared.roomContext,
  );
  const fullText = prepared.userPrompt + "\n\n" + links.join(" ");

  patchSnapshot(roomId, (prev) => ({
    ...prev,
    activeRuns: {
      ...prev.activeRuns,
      [bot.id]: {
        botId: bot.id,
        environmentId,
        threadId,
        userMessageId,
        startedAt: Date.now(),
        status: "thinking",
        streamPreview: "",
      },
    },
  }));

  // Mount the detail atom BEFORE dispatching startTurn so no completion event can be missed.
  const stateAtom = environmentThreadDetails.stateAtom({ environmentId, threadId });
  const unmount = appAtomRegistry.mount(stateAtom);
  let settled = false;
  let unsubscribe = () => {};
  let safetyTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (safetyTimer) clearTimeout(safetyTimer);
    unsubscribe();
    unmount();
    entry.cleanups.delete(bot.id);
  };
  entry.cleanups.set(bot.id, () => {
    settled = true;
    pendingRoomReceipts.delete(replyKey);
    cleanup();
    settle?.();
  });

  const finishMember = async (
    outcome: "completed" | "interrupted" | "failed",
    runId?: string,
    replyText?: string | null,
    errorMessage?: string,
  ) => {
    if (settled) return;
    settled = true;
    cleanup();
    await settle?.(outcome === "completed" ? runId : undefined);
    if (outcome !== "completed") pendingRoomReceipts.delete(replyKey);

    patchSnapshot(roomId, (prev) => {
      const nextRuns = { ...prev.activeRuns };
      delete nextRuns[bot.id];
      return {
        ...prev,
        activeRuns: nextRuns,
        ...(errorMessage ? { lastError: errorMessage } : {}),
      };
    });

    try {
      if (outcome === "completed")
        await saveRoomLane(roomId, bot.id, {
          environmentId,
          projectId,
          threadId,
          lastSeenSeq: prepared.latestSeq,
        });
    } catch {
      /* Non-fatal lane cursor update. */
    }

    if (outcome === "completed" && runId && replyText !== undefined) {
      if (runId) processedLaneRunKeys.add(`lane-run:${runId}`);
      if (replyText !== null) {
        try {
          const latestRoom = await getRoom(roomId, { limit: 10 });
          const members = getRoomMembers(latestRoom);
          const parsed = parseRoomMentions(replyText, members);
          const posted = await postRoomMessage(roomId, {
            senderType: "bot",
            expectedTopicId: room.topicDivider?.id ?? null,
            expectedAudienceEpoch: room.audienceEpoch ?? null,
            botId: bot.id,
            senderName: bot.name,
            text: replyText,
            mentions: parsed.all ? ["all", ...parsed.botIds] : parsed.botIds,
            sourceThread: { environmentId, threadId },
            ...proof,
            ...(runId ? { dedupeKey: "lane-run:" + runId } : {}),
          });
          entry.roundRoomName = latestRoom.name;
          const nextSeenSeq = computeNextLaneSeenSeq({
            prevSeenSeq: Number(latestRoom.lanes?.[bot.id]?.lastSeenSeq ?? prepared.latestSeq),
            preparedLatestSeq: prepared.latestSeq,
            postedSeq: Number(posted.message.seq ?? prepared.latestSeq),
            botId: bot.id,
          });
          await saveRoomLane(roomId, bot.id, {
            environmentId,
            projectId,
            threadId,
            lastSeenSeq: nextSeenSeq,
          }).catch(() => undefined);
          patchSnapshot(roomId, (prev) => prev);

          entry.roundRepliers.push(bot.name);
          if (mentionsOwner(replyText)) {
            entry.roundNotifiedOwnerAtReplyCount = entry.roundRepliers.length;
            notifyRoomOwnerMention({
              roomId,
              roomName: latestRoom.name,
              botName: bot.name,
              text: replyText,
            });
          }

          // Auto-handoff when this bot explicitly @mentions teammate(s)
          const targets = parsed.all
            ? latestRoom.memberBotIds.filter((id) => id !== bot.id)
            : parsed.botIds.filter((id) => id !== bot.id);
          const handoff = planRoomHandoff({
            targets,
            manuallyPaused: entry.manuallyPaused,
            paused: entry.snapshot.paused,
            autoHandoffCount: entry.snapshot.autoHandoffCount,
            maxAutoHandoffs: latestRoom.maxAutoHandoffs,
            existingPendingBotIds: entry.snapshot.pendingHandoffBotIds,
          });
          if (handoff.action === "wake") {
            patchSnapshot(roomId, (prev) => ({
              ...prev,
              autoHandoffCount: handoff.nextAutoHandoffCount,
            }));
            for (const targetBotId of handoff.targets) {
              void wakeMember(roomId, {
                botId: targetBotId,
                triggerReason: pickLocale(
                  `“${bot.name}” mentioned you in the room for a handoff or help.`,
                  `队友「${bot.name}」在群里 @了你交接或请求配合`,
                ),
                addressedBy: bot.name,
                topicId: latestRoom.topicDivider?.id,
                audienceEpoch: latestRoom.audienceEpoch,
                attachments: [],
              });
            }
          } else if (handoff.action === "pause") {
            patchSnapshot(roomId, (prev) => ({
              ...prev,
              paused: true,
              pauseReason:
                prev.pauseReason ||
                pickLocale(
                  `The automatic handoff limit (${latestRoom.maxAutoHandoffs} rounds) was reached. Waiting for your confirmation.`,
                  `已达连续自动接力上限（${latestRoom.maxAutoHandoffs} 轮），等待你确认后继续`,
                ),
              pendingHandoffBotIds: handoff.pendingHandoffBotIds,
            }));
          }
        } catch (e) {
          const error = messageOf(e);
          if (error !== pickLocale("The room topic changed", "群聊话题已切换")) {
            processedLaneRunKeys.delete("lane-run:" + runId);
            patchSnapshot(roomId, (prev) => ({ ...prev, lastError: error }));
          }
        }
      }
    }

    // Drain any queued wake for this member (or preserve it in pendingHandoffBotIds if cap-paused)
    const queued = entry.queuedWakes.get(bot.id);
    if (queued) {
      entry.queuedWakes.delete(bot.id);
      if (!entry.snapshot.paused) {
        void wakeMember(roomId, queued);
        return;
      }
      if (!entry.manuallyPaused) {
        patchSnapshot(roomId, (prev) => ({
          ...prev,
          pendingHandoffBotIds: [...new Set([...prev.pendingHandoffBotIds, bot.id])],
        }));
      }
    }

    // Emit one unified room-level notification once the whole round (including auto-handoffs) settles
    if (
      Object.keys(entry.snapshot.activeRuns).length === 0 &&
      entry.wakingBotIds.size === 0 &&
      entry.queuedWakes.size === 0 &&
      entry.roundRepliers.length > 0
    ) {
      const awaitingConfirmation =
        entry.snapshot.paused && entry.snapshot.pendingHandoffBotIds.length > 0;
      const alreadyJustNotifiedOwner =
        !awaitingConfirmation &&
        entry.roundNotifiedOwnerAtReplyCount === entry.roundRepliers.length;
      if (!alreadyJustNotifiedOwner) {
        notifyRoomRoundFinished({
          roomId,
          roomName: entry.roundRoomName || room.name,
          repliers: entry.roundRepliers,
          awaitingConfirmation,
        });
      }
      entry.roundRepliers = [];
      entry.roundNotifiedOwnerAtReplyCount = -1;
    }
  };

  const inspectDetail = (detailState: EnvironmentThreadState) => {
    if (settled) return;
    if (detailState.status === "deleted") {
      void finishMember("interrupted");
      return;
    }
    if (detailState.status !== "live") return;
    const thread = Option.getOrNull(detailState.data);
    if (!thread) return;
    const run = thread.runs.find((r) => r.userMessageId === userMessageId);
    if (!run) return;

    const pendingReq = thread.runtimeRequests.find((r) => r.status === "pending");
    const nextStatus: RoomMemberRunState["status"] = pendingReq
      ? pendingReq.kind === "user_input"
        ? "input"
        : "approval"
      : "thinking";

    const assistantMsgs = thread.messages.filter(
      (m) => m.role === "assistant" && m.runId === run.id,
    );
    const combinedText = prepared.context
      ? ""
      : assistantMsgs
          .map((m) => m.text.trim())
          .filter(Boolean)
          .join("\n\n");

    const cur = entry.snapshot.activeRuns[bot.id];
    if (cur && (cur.status !== nextStatus || cur.streamPreview !== combinedText)) {
      patchSnapshot(roomId, (prev) => {
        const existing = prev.activeRuns[bot.id];
        if (!existing) return prev;
        return {
          ...prev,
          activeRuns: {
            ...prev.activeRuns,
            [bot.id]: {
              ...existing,
              status: nextStatus,
              streamPreview: combinedText,
            },
          },
        };
      });
    }

    if (TERMINAL_RUN_STATUSES.has(run.status) || run.completedAt !== null) {
      if (run.status === "completed") {
        void finishMember("completed", run.id, selectRoomReply(thread, run.id, bot.name));
      } else if (run.status === "failed") {
        void finishMember(
          "failed",
          run.id,
          undefined,
          pickLocale(`“${bot.name}” failed`, `「${bot.name}」执行失败`),
        );
      } else {
        void finishMember("interrupted", run.id);
      }
    }
  };

  unsubscribe = appAtomRegistry.subscribe(stateAtom, inspectDetail);
  // 15-minute hard cap so a stuck subscription never leaks forever.
  safetyTimer = setTimeout(() => {
    void finishMember(
      "interrupted",
      undefined,
      undefined,
      pickLocale(`“${bot.name}” timed out this turn`, `「${bot.name}」本轮响应超时`),
    );
  }, 15 * 60_000);

  const message = {
    messageId: userMessageId,
    role: "user" as const,
    text: fullText,
    attachments: wake.attachments,
    context: { version: 1 as const, records },
  };
  authorizePreparedRoomMessage(message);
  const sendResult = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        threadId,
        message,
        ...(modelSelection ? { modelSelection } : {}),
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
      },
    },
    { reportFailure: false, reportDefect: false },
  );

  if (sendResult._tag === "Failure") {
    await finishMember(
      "failed",
      undefined,
      undefined,
      pickLocale(
        `Could not send to “${bot.name}”. Check the model or connection.`,
        `发送给「${bot.name}」失败，请检查模型或连接`,
      ),
    );
    return;
  }

  // In case the turn completed synchronously before subscription fired:
  inspectDetail(appAtomRegistry.get(stateAtom));
}

export interface SendRoomMessageInput {
  room: RoomDetail;
  text: string;
  attachments?: Array<{ name: string; mimeType: string; sizeBytes: number; dataUrl: string }>;
  forceMentionBotIds?: string[];
}

export async function sendHumanRoomMessage(input: SendRoomMessageInput): Promise<void> {
  const { room, text, attachments = [], forceMentionBotIds } = input;
  const trimmed = text.trim();
  if (!trimmed && attachments.length === 0) return;

  const entry = getOrCreateState(room.id);

  // Documents are referenced in the prepared transcript. Only images go to the provider.
  const storedAttachments: RoomAttachment[] = [];
  const uploadAttachments: UploadChatImageAttachment[] = [];
  for (const file of attachments) {
    const stored = await uploadRoomMedia(room.id, {
      name: file.name,
      mimeType: file.mimeType,
      dataUrl: file.dataUrl,
      expectedAudienceEpoch: room.audienceEpoch ?? null,
    });
    storedAttachments.push(stored);
    if (!stored.mimeType.startsWith("image/")) continue;
    uploadAttachments.push({
      type: "image",
      name: stored.name,
      mimeType: stored.mimeType,
      sizeBytes: stored.sizeBytes,
      dataUrl: file.dataUrl,
    });
  }

  if (
    await daemonControl(
      room.id,
      "send",
      {
        text: trimmed,
        attachments: storedAttachments,
        forceMentionBotIds,
        expectedTopicId: room.topicDivider?.id ?? null,
        expectedAudienceEpoch: room.audienceEpoch ?? null,
        dedupeKey: crypto.randomUUID(),
      },
      room.memberBotIds,
    )
  )
    return;
  legacyRooms.add(room.id);
  const members = getRoomMembers(room);
  const wakePrediction = predictRoomWakeTargets(room, trimmed, members, forceMentionBotIds);

  const { room: postedRoom } = await postRoomMessage(room.id, {
    senderType: "human",
    expectedTopicId: room.topicDivider?.id ?? null,
    expectedAudienceEpoch: room.audienceEpoch ?? null,
    senderName: pickLocale("Owner", "主人"),
    text: trimmed,
    mentions: wakePrediction.allMentioned
      ? ["all", ...(wakePrediction.kind === "explicit" ? wakePrediction.botIds : [])]
      : wakePrediction.kind === "explicit"
        ? wakePrediction.botIds
        : [],
    attachments: storedAttachments,
  });
  entry.queuedWakes.clear();
  entry.manuallyPaused = false;
  entry.roundRoomName = room.name;
  entry.roundRepliers = [];
  entry.roundNotifiedOwnerAtReplyCount = -1;
  patchSnapshot(room.id, (prev) => ({
    ...prev,
    autoHandoffCount: 0,
    paused: false,
    pauseReason: null,
    pendingHandoffBotIds: [],
    lastError: null,
  }));

  // Determine which members to wake
  const reasonByKind: Record<typeof wakePrediction.kind, string> = {
    explicit: pickLocale(
      "The owner mentioned you directly. Answer using your project and memory.",
      "主人直接 @了你，请基于你的项目与记忆作答",
    ),
    all: pickLocale(
      "The owner mentioned everyone. Reply based on your projects and responsibilities.",
      "主人 @了全员，请各自基于负责项目与职责作答",
    ),
    lead: pickLocale(
      "The owner posted in the room. As coordinator, break down the work and @mention the relevant leads as needed.",
      "主人在群里发了消息（你是本群统筹，请先拆解并在需要时 @ 具体负责人跟进）",
    ),
    smart: pickLocale(
      "The owner posted in the room. In smart quiet mode, reply only if this concerns your projects or responsibilities. Otherwise reply (no output).",
      "主人在群里发了消息（智能安静模式：仅当涉及你负责的项目或职责时发言，无关请直接回复 (no output)）",
    ),
    none: "",
  };
  const targets = wakePrediction.botIds.map((botId) => ({
    botId,
    reason: reasonByKind[wakePrediction.kind],
  }));

  for (const target of targets) {
    void wakeMember(room.id, {
      botId: target.botId,
      triggerReason: target.reason,
      addressedBy: pickLocale("Owner", "主人"),
      attachments: uploadAttachments,
      topicId: postedRoom.topicDivider?.id,
      audienceEpoch: room.audienceEpoch,
    });
  }
}

export async function resumeRoomHandoff(
  roomId: string,
  topicId?: string,
  audienceEpoch?: string,
): Promise<void> {
  if (await daemonControl(roomId, "send", { resume: true })) return;
  const entry = getOrCreateState(roomId);
  const targets = [...entry.snapshot.pendingHandoffBotIds];
  entry.manuallyPaused = false;
  entry.roundRepliers = [];
  entry.roundNotifiedOwnerAtReplyCount = -1;
  patchSnapshot(roomId, (prev) => ({
    ...prev,
    autoHandoffCount: 0,
    paused: false,
    pauseReason: null,
    pendingHandoffBotIds: [],
    lastError: null,
  }));
  for (const botId of targets) {
    void wakeMember(roomId, {
      botId,
      triggerReason: pickLocale(
        "The owner approved further handoffs. Review the latest room messages and follow up.",
        "主人批准继续接力，请查看最新群消息并跟进",
      ),
      addressedBy: pickLocale("Owner", "主人"),
      topicId,
      audienceEpoch,
      attachments: [],
    });
  }
}

export function dismissRoomHandoffPause(roomId: string): void {
  if (daemonRooms.has(roomId)) {
    void daemonControl(roomId, "stop", {}).catch(() => {});
    return;
  }
  const entry = getOrCreateState(roomId);
  entry.manuallyPaused = false;
  entry.queuedWakes.clear();
  patchSnapshot(roomId, (prev) => ({
    ...prev,
    paused: false,
    pauseReason: null,
    pendingHandoffBotIds: [],
  }));
}

export async function stopRoom(roomId: string): Promise<void> {
  if (await daemonControl(roomId, "stop", {})) return;
  const entry = getOrCreateState(roomId);
  entry.queuedWakes.clear();
  entry.wakingBotIds.clear();
  entry.manuallyPaused = true;
  entry.roundRepliers = [];
  entry.roundNotifiedOwnerAtReplyCount = -1;
  const active = Object.values(entry.snapshot.activeRuns);
  patchSnapshot(roomId, (prev) => ({
    ...prev,
    paused: true,
    pauseReason: pickLocale("Current turn stopped manually", "已手动停止当前轮次"),
    pendingHandoffBotIds: [],
  }));
  await Promise.allSettled(
    active.map((run) =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.interruptTurn,
        { environmentId: run.environmentId, input: { threadId: run.threadId } },
        { reportFailure: false, reportDefect: false },
      ),
    ),
  );
  for (const cleanup of [...entry.cleanups.values()]) cleanup();
  patchSnapshot(roomId, (prev) => ({ ...prev, activeRuns: {} }));
}

export async function startRoomTopic(room: RoomDetail): Promise<void> {
  const entry = getOrCreateState(room.id);
  if (
    room.archived ||
    entry.wakingBotIds.size ||
    Object.keys(entry.snapshot.activeRuns).length ||
    getRoomBackgroundLaneRuns(room, appAtomRegistry.get(environmentThreadShells.threadShellsAtom))
      .length
  ) {
    throw new Error(
      pickLocale(
        "Wait for the current members to finish before starting a new topic",
        "请等待当前成员完成后再开启新话题",
      ),
    );
  }
  await postRoomMessage(room.id, {
    senderType: "system",
    kind: "divider",
    text: pickLocale("New Topic", "新话题"),
    expectedTopicId: room.topicDivider?.id ?? null,
    expectedAudienceEpoch: room.audienceEpoch ?? null,
  });
  entry.queuedWakes.clear();
  entry.manuallyPaused = false;
  entry.roundRepliers = [];
  entry.roundNotifiedOwnerAtReplyCount = -1;
  patchSnapshot(room.id, (prev) => ({
    ...prev,
    autoHandoffCount: 0,
    paused: false,
    pauseReason: null,
    pendingHandoffBotIds: [],
    lastError: null,
  }));
}

export async function distillRoomMemories(room: RoomDetail): Promise<void> {
  const prompt = [
    pickLocale(
      "@all Draft project memory entries for human review using the material currently visible in this room.",
      "@全员 请从本群当前可见的资料草拟待人工确认的项目记忆。",
    ),
    pickLocale(
      "For each entry, suggest a primary project, document type, and source room message. Distinguish decisions, open tasks, and progress.",
      "每条列出建议的主项目、文档类型和群消息出处。区分决定、未完任务和过程进展。",
    ),
    pickLocale(
      "Submit candidate summaries only. An authorized operator will check ownership, version, and audience in project settings before saving. Do not write memory this turn.",
      "只提交候选摘要，由有权操作者在项目设置核对归属、版本和接收范围后保存。此轮不得写入记忆。",
    ),
    pickLocale(
      "Identify missing evidence or unclear scope. If unrelated to your work, reply (no output).",
      "缺少证据或范围不明时说明缺口；与你无关请回复 (no output)。",
    ),
  ].join("\n");
  await sendHumanRoomMessage({ room, text: prompt });
}

/**
 * Recovers any completed lane replies that finished while the desktop window was closed.
 */
export async function reconcileRoomLanes(room: RoomDetail): Promise<boolean> {
  if (!legacyRooms.has(room.id)) return false;
  const existingKeys = new Set(
    room.messages.map((m) => m.dedupeKey).filter((k): k is string => Boolean(k)),
  );
  const connected = new Set(appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom));
  const localEnvId = appAtomRegistry.get(localEnvironmentIdAtom);
  const nowMs = Date.now();
  const members = getRoomMembers(room);
  const byId = new Map(members.map((b) => [b.id, b]));
  let recovered = false;

  for (const [botId, lane] of Object.entries(room.lanes ?? {})) {
    if (!lane.environmentId || !lane.threadId || lane.threadId !== currentRoomThreadId(room, botId))
      continue;
    if (connected.size > 0 && !connected.has(lane.environmentId)) continue;
    if (roomStates.get(room.id)?.snapshot.activeRuns[botId]) continue;
    const bot = byId.get(botId);
    if (!bot) continue;

    const shell = readThreadShell({
      environmentId: lane.environmentId,
      threadId: lane.threadId,
    });
    if (shell?.latestRun?.status !== "completed" || !shell.latestRun.completedAt) continue;
    if (
      !shouldReconcileLane({
        localEnvironmentId: localEnvId,
        laneEnvironmentId: lane.environmentId,
        completedAtIso: shell.latestRun.completedAt,
        nowMs,
      })
    ) {
      continue;
    }
    const runId = shell.latestRun.runId;
    const dedupeKey = `lane-run:${runId}`;
    processedLaneRunKeys.add(dedupeKey);
    if (existingKeys.has(dedupeKey)) continue;

    const proj = await runAtomCommand(
      appAtomRegistry,
      getProjectionRpc,
      {
        environmentId: lane.environmentId,
        input: {
          threadId: lane.threadId,
          fields: ["messages", "turnItems"],
          acceptPrunedOffWindowMessages: true,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (proj._tag !== "Success") continue;
    const proof = pendingRoomReceipts.get(roomReceiptKey(lane.environmentId, lane.threadId));
    if (
      !proof ||
      !proj.value.messages.some(
        (message) =>
          message.role === "user" && message.runId === runId && message.id === proof.userMessageId,
      )
    )
      continue;
    const cleaned = selectRoomReply(proj.value, runId, bot.name);
    if (cleaned === null) continue;

    const parsed = parseRoomMentions(cleaned, members);
    const posted = await postRoomMessage(room.id, {
      senderType: "bot",
      expectedTopicId: room.topicDivider?.id ?? null,
      expectedAudienceEpoch: room.audienceEpoch ?? null,
      botId: bot.id,
      senderName: bot.name,
      text: cleaned,
      mentions: parsed.all ? ["all", ...parsed.botIds] : parsed.botIds,
      sourceThread: { environmentId: lane.environmentId, threadId: lane.threadId },
      ...proof,
      dedupeKey,
    }).catch((e: unknown) => {
      if (messageOf(e) !== pickLocale("The room topic changed", "群聊话题已切换")) {
        processedLaneRunKeys.delete(dedupeKey);
        patchSnapshot(room.id, (prev) => ({ ...prev, lastError: messageOf(e) }));
      }
      return null;
    });
    if (posted && !posted.duplicate) {
      recovered = true;
      const nextSeenSeq = computeNextLaneSeenSeq({
        prevSeenSeq: Number(lane.lastSeenSeq ?? 0),
        postedSeq: Number(posted.message.seq ?? room.lastSeq),
        botId: bot.id,
        messages: room.messages,
      });
      await saveRoomLane(room.id, bot.id, {
        environmentId: lane.environmentId,
        projectId: shell.projectId,
        threadId: lane.threadId,
        lastSeenSeq: nextSeenSeq,
      }).catch(() => undefined);
    }
  }

  if (recovered) {
    void refreshRooms();
    patchSnapshot(room.id, (prev) => prev);
  }
  return recovered;
}

function findRoomLaneShell(
  room: RoomSummary,
  botId: string,
  shells: ReadonlyArray<EnvironmentThreadShell>,
): EnvironmentThreadShell | undefined {
  const threadId = currentRoomThreadId(room, botId);
  const active = roomStates.get(room.id)?.snapshot.activeRuns[botId];
  const lane = room.lanes?.[botId];
  const environmentId =
    active?.threadId === threadId
      ? active.environmentId
      : lane?.threadId === threadId
        ? lane.environmentId
        : null;
  return shells.find(
    (shell) =>
      shell.id === threadId &&
      !shell.archivedAt &&
      !shell.deletedAt &&
      (!environmentId || shell.environmentId === environmentId),
  );
}

function roomLaneRequest(shell?: EnvironmentThreadShell): "approval" | "input" | undefined {
  if (shell?.hasPendingApprovals || shell?.pendingSubagentRequest === "approval") return "approval";
  if (shell?.hasPendingUserInput || shell?.pendingSubagentRequest === "user_input") return "input";
  return undefined;
}

export function getRoomLaneShellStatus(
  room: RoomSummary,
  botId: string,
  shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
): "approval" | "input" | "running" | "idle" {
  const shell = findRoomLaneShell(room, botId, shells);
  const request = roomLaneRequest(shell);
  if (request) return request;
  const live = roomStates.get(room.id)?.snapshot.activeRuns[botId];
  if (live?.threadId === currentRoomThreadId(room, botId)) {
    if (live.status === "approval" || live.status === "input") return live.status;
    return "running";
  }
  return shell && isThreadWorking(shell) ? "running" : "idle";
}

export interface RoomBackgroundLaneRun {
  botId: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  status: "approval" | "input" | "running";
}

export function getRoomLaneRequests(
  room: RoomSummary,
  shells: ReadonlyArray<EnvironmentThreadShell>,
) {
  return room.memberBotIds.flatMap((botId) => {
    const shell = findRoomLaneShell(room, botId, shells);
    const request = roomLaneRequest(shell);
    if (shell && request) {
      return [{ botId, environmentId: shell.environmentId, threadId: shell.id, status: request }];
    }
    const live = roomStates.get(room.id)?.snapshot.activeRuns[botId];
    if (
      !live ||
      live.threadId !== currentRoomThreadId(room, botId) ||
      (live.status !== "approval" && live.status !== "input")
    )
      return [];
    return [
      { botId, environmentId: live.environmentId, threadId: live.threadId, status: live.status },
    ];
  });
}

/** Finds room member lanes which are working outside the foreground runtime. */
export function getRoomBackgroundLaneRuns(
  room: RoomSummary,
  shells: ReadonlyArray<EnvironmentThreadShell>,
): RoomBackgroundLaneRun[] {
  const activeRuns = roomStates.get(room.id)?.snapshot.activeRuns ?? {};
  const result: RoomBackgroundLaneRun[] = [];
  for (const botId of room.memberBotIds) {
    const shell = findRoomLaneShell(room, botId, shells);
    const active = activeRuns[botId];
    if (!shell || (active?.threadId === shell.id && active.environmentId === shell.environmentId))
      continue;
    const status = roomLaneRequest(shell) ?? (isThreadWorking(shell) ? "running" : null);
    if (status)
      result.push({ botId, environmentId: shell.environmentId, threadId: shell.id, status });
  }
  return result;
}

let laneWatcherStarted = false;
let laneWatcherStartedAtMs = 0;

async function handleAsyncLaneCompletion(input: {
  roomId: string;
  botId: string;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
  runId: string;
  isLiveCallback: boolean;
}) {
  const dedupeKey = `lane-run:${input.runId}`;
  if (processedLaneRunKeys.has(dedupeKey) || inFlightAsyncRunKeys.has(dedupeKey)) return;
  inFlightAsyncRunKeys.add(dedupeKey);
  try {
    const bot = findBotById(input.botId) ?? allLoadedBots().find((b) => b.id === input.botId);
    if (!bot) return;
    const room = await getRoom(input.roomId, { limit: 40 }).catch(() => null);
    if (!room || room.archived || !room.memberBotIds.includes(input.botId)) return;
    if (input.threadId !== currentRoomThreadId(room, input.botId)) return;
    if (room.messages.some((m) => m.dedupeKey === dedupeKey)) {
      processedLaneRunKeys.add(dedupeKey);
      return;
    }

    const proj = await runAtomCommand(
      appAtomRegistry,
      getProjectionRpc,
      {
        environmentId: input.environmentId,
        input: {
          threadId: input.threadId,
          fields: ["messages", "turnItems"],
          acceptPrunedOffWindowMessages: true,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (proj._tag !== "Success") return;

    const proof = pendingRoomReceipts.get(roomReceiptKey(input.environmentId, input.threadId));
    if (
      !proof ||
      !proj.value.messages.some(
        (message) =>
          message.role === "user" &&
          message.runId === input.runId &&
          message.id === proof.userMessageId,
      )
    )
      return;
    const cleaned = selectRoomReply(proj.value, input.runId, bot.name);
    processedLaneRunKeys.add(dedupeKey);
    if (cleaned === null) return;

    const members = getRoomMembers(room);
    const parsed = parseRoomMentions(cleaned, members);
    const posted = await postRoomMessage(room.id, {
      senderType: "bot",
      expectedTopicId: room.topicDivider?.id ?? null,
      expectedAudienceEpoch: room.audienceEpoch ?? null,
      botId: bot.id,
      senderName: bot.name,
      text: cleaned,
      mentions: parsed.all ? ["all", ...parsed.botIds] : parsed.botIds,
      sourceThread: { environmentId: input.environmentId, threadId: input.threadId },
      ...proof,
      dedupeKey,
    });
    const nextSeenSeq = computeNextLaneSeenSeq({
      prevSeenSeq: Number(room.lanes?.[bot.id]?.lastSeenSeq ?? 0),
      postedSeq: Number(posted.message.seq ?? room.lastSeq),
      botId: bot.id,
      messages: room.messages,
    });
    await saveRoomLane(room.id, bot.id, {
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId: input.threadId,
      lastSeenSeq: nextSeenSeq,
    }).catch(() => undefined);
    if (posted.duplicate) return;

    void refreshRooms();
    const entry = getOrCreateState(room.id);
    patchSnapshot(room.id, (prev) => prev);

    // Only trigger live notifications and downstream @handoff for callbacks that completed
    // after the watcher started (prevents cold-reload history replay from waking bots).
    if (!input.isLiveCallback) return;

    const wasIdle =
      Object.keys(entry.snapshot.activeRuns).length === 0 &&
      entry.wakingBotIds.size === 0 &&
      entry.queuedWakes.size === 0;
    if (wasIdle && !entry.snapshot.paused) {
      entry.roundRepliers = [];
      entry.roundNotifiedOwnerAtReplyCount = -1;
      patchSnapshot(room.id, (prev) => ({ ...prev, autoHandoffCount: 0 }));
    }

    entry.roundRoomName = room.name;
    entry.roundRepliers.push(bot.name);
    if (mentionsOwner(cleaned)) {
      entry.roundNotifiedOwnerAtReplyCount = entry.roundRepliers.length;
      notifyRoomOwnerMention({
        roomId: room.id,
        roomName: room.name,
        botName: bot.name,
        text: cleaned,
      });
    }

    const targets = parsed.all
      ? room.memberBotIds.filter((id) => id !== bot.id)
      : parsed.botIds.filter((id) => id !== bot.id);
    const handoff = planRoomHandoff({
      targets,
      manuallyPaused: entry.manuallyPaused,
      paused: entry.snapshot.paused,
      autoHandoffCount: entry.snapshot.autoHandoffCount,
      maxAutoHandoffs: room.maxAutoHandoffs,
      existingPendingBotIds: entry.snapshot.pendingHandoffBotIds,
    });
    if (handoff.action === "wake") {
      patchSnapshot(room.id, (prev) => ({
        ...prev,
        autoHandoffCount: handoff.nextAutoHandoffCount,
      }));
      for (const targetBotId of handoff.targets) {
        void wakeMember(room.id, {
          botId: targetBotId,
          triggerReason: pickLocale(
            `“${bot.name}” finished a background task and mentioned you in the room for a handoff.`,
            `队友「${bot.name}」完成了后台任务并在群里 @了你交接`,
          ),
          addressedBy: bot.name,
          topicId: room.topicDivider?.id,
          audienceEpoch: room.audienceEpoch,
          attachments: [],
        });
      }
      return;
    }
    if (handoff.action === "pause") {
      patchSnapshot(room.id, (prev) => ({
        ...prev,
        paused: true,
        pauseReason:
          prev.pauseReason ||
          pickLocale(
            `The automatic handoff limit (${room.maxAutoHandoffs} rounds) was reached. Waiting for your confirmation.`,
            `已达连续自动接力上限（${room.maxAutoHandoffs} 轮），等待你确认后继续`,
          ),
        pendingHandoffBotIds: handoff.pendingHandoffBotIds,
      }));
    }

    if (
      Object.keys(entry.snapshot.activeRuns).length === 0 &&
      entry.wakingBotIds.size === 0 &&
      entry.queuedWakes.size === 0 &&
      entry.roundRepliers.length > 0
    ) {
      const awaitingConfirmation =
        entry.snapshot.paused && entry.snapshot.pendingHandoffBotIds.length > 0;
      const alreadyJustNotifiedOwner =
        !awaitingConfirmation &&
        entry.roundNotifiedOwnerAtReplyCount === entry.roundRepliers.length;
      if (!alreadyJustNotifiedOwner) {
        notifyRoomRoundFinished({
          roomId: room.id,
          roomName: room.name,
          repliers: entry.roundRepliers,
          awaitingConfirmation,
        });
      }
      entry.roundRepliers = [];
      entry.roundNotifiedOwnerAtReplyCount = -1;
    }
  } catch (e) {
    if (messageOf(e) !== pickLocale("The room topic changed", "群聊话题已切换")) {
      processedLaneRunKeys.delete(dedupeKey);
      patchSnapshot(input.roomId, (prev) => ({ ...prev, lastError: messageOf(e) }));
    }
  } finally {
    inFlightAsyncRunKeys.delete(dedupeKey);
  }
}

/**
 * Starts a single global watcher over T3 thread shells so async delegate_task callbacks
 * finishing on any room member's lane automatically post back to the room and hand off downstream.
 */
export function startRoomLaneWatcher(): () => void {
  if (laneWatcherStarted) return () => {};
  laneWatcherStarted = true;
  laneWatcherStartedAtMs = Date.now();

  let active = true;
  const inspect = (shells: ReadonlyArray<EnvironmentThreadShell>) => {
    const localEnvId = appAtomRegistry.get(localEnvironmentIdAtom);
    const roomsById = new Map(getCachedRooms().map((r) => [r.id, r]));
    for (const shell of shells) {
      if (shell.archivedAt || shell.deletedAt) continue;
      if (
        !shouldWatcherHandleLane({
          localEnvironmentId: localEnvId,
          laneEnvironmentId: shell.environmentId,
        })
      ) {
        continue;
      }
      const parsed = parseRoomLaneThreadId(shell.id);
      if (!parsed) continue;
      const room = roomsById.get(parsed.roomId);
      if (
        !room ||
        room.archived ||
        !room.memberBotIds.includes(parsed.botId) ||
        daemonRooms.has(room.id)
      )
        continue;
      if (!legacyRooms.has(room.id)) {
        if (!probes.has(room.id))
          void probeLegacyRoom(room).then((legacy) => {
            if (active && legacy)
              inspect(appAtomRegistry.get(environmentThreadShells.threadShellsAtom));
          });
        continue;
      }
      if (shell.id !== currentRoomThreadId(room, parsed.botId)) continue;
      const entry = roomStates.get(parsed.roomId);
      if (entry?.snapshot.activeRuns[parsed.botId] || entry?.wakingBotIds.has(parsed.botId)) {
        continue;
      }
      const run = shell.latestRun;
      if (!run?.completedAt || run.status !== "completed") continue;
      const dedupeKey = `lane-run:${run.runId}`;
      if (processedLaneRunKeys.has(dedupeKey) || inFlightAsyncRunKeys.has(dedupeKey)) continue;
      const completedMs = Date.parse(run.completedAt);
      const isLiveCallback =
        Number.isFinite(completedMs) && completedMs >= laneWatcherStartedAtMs - 10_000;
      void handleAsyncLaneCompletion({
        roomId: parsed.roomId,
        botId: parsed.botId,
        environmentId: shell.environmentId,
        projectId: shell.projectId,
        threadId: shell.id,
        runId: run.runId,
        isLiveCallback,
      });
    }
  };

  const unsubscribe = appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, inspect);
  return () => {
    active = false;
    unsubscribe();
    laneWatcherStarted = false;
  };
}
