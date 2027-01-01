import { useSyncExternalStore } from "react";
import { ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TurnContext } from "./contextDelivery";
import {
  botRequest,
  type BotSummary,
  identityIds,
  subscribeIdentityChanges,
  messageOf,
  request,
} from "./client";
import { escapeRegex } from "./roomReply";
import { pickLocale } from "./i18n";

export { isDefaultRoomTopicTitle, roomSenderLabel } from "./roomLabels.ts";
export { isSilentRoomReply, stripLeadingBotPrefix } from "./roomReply";

export type RoomMode = "smart" | "mention" | "lead";

export interface RoomAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  mediaFile?: string;
}

export interface RoomSourceThread {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}

export interface RoomMessage {
  id: string;
  seq: number;
  kind?: "divider";
  senderType: "human" | "bot" | "system";
  botId: string | null;
  senderName: string;
  text: string;
  mentions: string[];
  attachments?: RoomAttachment[];
  sourceThread?: RoomSourceThread | null;
  dedupeKey?: string;
  createdAt: string;
}

export interface RoomLaneBinding {
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
  lastSeenSeq: number;
  updatedAt?: string;
}

export interface RoomSummary {
  audienceEpoch?: string;
  id: string;
  spaceId?: string | null;
  name: string;
  description: string;
  memberBotIds: string[];
  mode: RoomMode;
  leadBotId: string | null;
  maxAutoHandoffs: number;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  revision: string;
  messageCount: number;
  lastSeq: number;
  lastMessage: RoomMessage | null;
  topicDivider?: { id: string; seq: number };
  lanes: Record<string, RoomLaneBinding>;
}

export interface RoomDetail extends RoomSummary {
  messages: RoomMessage[];
}

export interface PreparedRoomTurn {
  replyReceipt: string;
  snapshotScope?: "room-public-v1";
  context?: TurnContext;
  room: RoomSummary;
  roomContext: string;
  userPrompt: string;
  queryForRecall: string;
  latestSeq: number;
  deltaCount: number;
  instructions: string;
  revision: string;
  recall: string | null;
}

export const ROOM_MODE_LABELS: Record<RoomMode, { label: string; hint: string }> = {
  smart: {
    get label() {
      return pickLocale("Smart quiet", "智能安静");
    },
    get hint() {
      return pickLocale(
        "Without an @mention, everyone sees the message. Only relevant members respond.",
        "无 @ 时全员可见，仅相关负责人发言，无关自动沉默",
      );
    },
  },
  mention: {
    get label() {
      return pickLocale("Mentions only", "仅点名触发");
    },
    get hint() {
      return pickLocale(
        "Replies require an explicit @mention of a member or @all.",
        "仅当消息显式 @某位负责人 或 @全员 时才触发回复",
      );
    },
  },
  lead: {
    get label() {
      return pickLocale("Coordinator", "统筹分派");
    },
    get hint() {
      return pickLocale(
        "Without an @mention, the coordinator breaks down the work and @mentions the relevant leads.",
        "无 @ 时先由统筹 Bot 拆解，再由它 @ 相关负责人跟进",
      );
    },
  },
};

export const ROOM_LANE_PREFIX = "yotile-room-lane-";
const CURRENT_ROOM_LANE_PREFIX = ROOM_LANE_PREFIX + "v2-";

export function roomLaneThreadId(roomId: string, botId: string, topicId?: string): ThreadId {
  const laneId = CURRENT_ROOM_LANE_PREFIX + roomId + "-" + botId;
  return ThreadId.make(topicId ? laneId + "-" + topicId : laneId);
}

export function isRoomLaneThread(threadId?: string | null): boolean {
  return Boolean(threadId && threadId.startsWith(ROOM_LANE_PREFIX));
}

const ROOM_LANE_PARSE_RE =
  /^yotile-room-lane-(?:v2-)?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}))?$/i;

export function parseRoomLaneThreadId(
  threadId?: string | null,
): { roomId: string; botId: string; topicId?: string } | null {
  if (!threadId) return null;
  const match = ROOM_LANE_PARSE_RE.exec(threadId);
  if (!match) return null;
  return {
    roomId: match[1]!.toLowerCase(),
    botId: match[2]!.toLowerCase(),
    ...(match[3] ? { topicId: match[3].toLowerCase() } : {}),
  };
}

export function currentRoomThreadId(
  room: Pick<RoomSummary, "id" | "lanes" | "topicDivider" | "audienceEpoch">,
  botId: string,
): ThreadId {
  return roomLaneThreadId(room.id, botId, room.topicDivider?.id ?? room.audienceEpoch);
}

export const ROOM_DOCUMENT_EXTENSIONS = [
  "txt",
  "md",
  "log",
  "json",
  "csv",
  "pdf",
  "docx",
  "xlsx",
  "ts",
  "tsx",
  "js",
  "py",
  "sql",
  "yml",
  "yaml",
];

export function isRoomDocument(name: string): boolean {
  const index = name.lastIndexOf(".");
  return index > 0 && ROOM_DOCUMENT_EXTENSIONS.includes(name.slice(index + 1).toLowerCase());
}

export function roomThreadReference(thread: {
  title: string;
  environmentId: string;
  id: string;
}): string {
  const title =
    thread.title.replace(/\s+/g, " ").replaceAll("@", "＠").trim() ||
    pickLocale("Untitled thread", "未命名线程");
  const target = JSON.stringify({
    environmentId: thread.environmentId,
    threadId: thread.id,
  }).replaceAll("@", "\\u0040");
  return pickLocale(`[T3 thread “${title}” ${target}]`, `【T3 线程「${title}」 ${target}】`);
}

export function roomMediaUrl(roomId: string, mediaFile: string): string {
  const port = import.meta.env.VITE_YOTILE_BOTS_PORT || "28426";
  return (
    "http://127.0.0.1:" +
    Number(port) +
    "/bots/rooms/" +
    encodeURIComponent(roomId) +
    "/media/" +
    encodeURIComponent(mediaFile)
  );
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

/**
 * Parses @mentions against the room's member list.
 * Supports Chinese/Unicode names, ASCII names, longest-name-first matching, and @all/@全员/@所有人,
 * while ignoring email-like tokens such as foo@bar.com.
 */
export function parseRoomMentions(
  text: string,
  members: ReadonlyArray<Pick<BotSummary, "id" | "name">>,
): { all: boolean; botIds: string[] } {
  if (!text.includes("@")) return { all: false, botIds: [] };

  let all = false;
  const allRe = /@(?:all\b|全员|所有人|全体)/gi;
  for (const match of text.matchAll(allRe)) {
    const idx = match.index ?? 0;
    const prev = idx > 0 ? text[idx - 1] : undefined;
    if (isAsciiWordChar(prev)) continue;
    all = true;
    break;
  }

  const ordered = [...members]
    .filter((m) => m.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  const hits: Array<{ botId: string; start: number }> = [];
  const matchedRanges: Array<[number, number]> = [];

  for (const member of ordered) {
    const name = member.name.trim();
    const re = new RegExp("@" + escapeRegex(name), "gi");
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (matchedRanges.some(([s, e]) => start < e && end > s)) continue;
      const prev = start > 0 ? text[start - 1] : undefined;
      if (isAsciiWordChar(prev)) continue;
      const lastChar = name[name.length - 1];
      const next = text[end];
      if (isAsciiWordChar(lastChar) && isAsciiWordChar(next)) continue;
      matchedRanges.push([start, end]);
      hits.push({ botId: member.id, start });
    }
  }

  hits.sort((a, b) => a.start - b.start);
  const botIds: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (!seen.has(hit.botId)) {
      seen.add(hit.botId);
      botIds.push(hit.botId);
    }
  }

  return { all, botIds };
}

export interface RoomMentionToken {
  text: string;
  kind: "text" | "member" | "all" | "owner";
  botId?: string;
}

/**
 * Splits a message body into plain-text and @mention tokens (members, @all/@全员, @主人/@owner)
 * for crisp UI highlighting without false-matching emails or substrings.
 */
export function tokenizeRoomMentions(
  text: string,
  members: ReadonlyArray<Pick<BotSummary, "id" | "name">>,
): RoomMentionToken[] {
  if (!text) return [];
  if (!text.includes("@")) return [{ text, kind: "text" }];

  interface Span {
    start: number;
    end: number;
    kind: "member" | "all" | "owner";
    botId?: string;
  }

  const spans: Span[] = [];
  const overlaps = (start: number, end: number) =>
    spans.some((s) => start < s.end && end > s.start);

  const ordered = [...members]
    .filter((m) => m.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  for (const member of ordered) {
    const name = member.name.trim();
    const re = new RegExp("@" + escapeRegex(name), "gi");
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (overlaps(start, end)) continue;
      if (isAsciiWordChar(start > 0 ? text[start - 1] : undefined)) continue;
      if (isAsciiWordChar(name[name.length - 1]) && isAsciiWordChar(text[end])) continue;
      spans.push({ start, end, kind: "member", botId: member.id });
    }
  }

  for (const match of text.matchAll(/@(?:all\b|全员|所有人|全体)/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    if (isAsciiWordChar(start > 0 ? text[start - 1] : undefined)) continue;
    spans.push({ start, end, kind: "all" });
  }

  for (const match of text.matchAll(/@(?:主人|老板|owner\b|user\b|human\b)/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    if (isAsciiWordChar(start > 0 ? text[start - 1] : undefined)) continue;
    spans.push({ start, end, kind: "owner" });
  }

  if (spans.length === 0) return [{ text, kind: "text" }];
  spans.sort((a, b) => a.start - b.start);

  const tokens: RoomMentionToken[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      tokens.push({ text: text.slice(cursor, span.start), kind: "text" });
    }
    tokens.push({
      text: text.slice(span.start, span.end),
      kind: span.kind,
      ...(span.botId ? { botId: span.botId } : {}),
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    tokens.push({ text: text.slice(cursor), kind: "text" });
  }
  return tokens;
}

export function splitHumanQuoteAndBody(text: string): { quoteLines: string[]; body: string } {
  const lines = text.split("\n");
  const quoteLines: string[] = [];
  let idx = 0;
  while (idx < lines.length && /^>\s?/.test(lines[idx]!)) {
    quoteLines.push(lines[idx]!.replace(/^>\s?/, ""));
    idx += 1;
  }
  if (quoteLines.length === 0 || idx >= lines.length) {
    return { quoteLines: [], body: text };
  }
  while (idx < lines.length && lines[idx]!.trim() === "") idx += 1;
  const body = lines.slice(idx).join("\n");
  if (!body.trim()) return { quoteLines: [], body: text };
  return { quoteLines, body };
}

export interface RoomWakePrediction {
  kind: "explicit" | "all" | "smart" | "lead" | "none";
  botIds: string[];
  allMentioned: boolean;
}

export function predictRoomWakeTargets(
  room: Pick<RoomSummary, "mode" | "leadBotId" | "memberBotIds">,
  text: string,
  members: ReadonlyArray<Pick<BotSummary, "id" | "name">>,
  forceMentionBotIds?: ReadonlyArray<string>,
): RoomWakePrediction {
  const parsed = parseRoomMentions(text, members);
  const explicitIds = forceMentionBotIds?.length
    ? [...new Set([...parsed.botIds, ...forceMentionBotIds])]
    : parsed.botIds;
  if (explicitIds.length > 0) {
    return { kind: "explicit", botIds: explicitIds, allMentioned: parsed.all };
  }
  if (parsed.all) {
    return { kind: "all", botIds: [...room.memberBotIds], allMentioned: true };
  }
  if (room.mode === "mention") {
    return { kind: "none", botIds: [], allMentioned: false };
  }
  if (room.mode === "lead") {
    const leadId =
      room.leadBotId && room.memberBotIds.includes(room.leadBotId)
        ? room.leadBotId
        : room.memberBotIds[0];
    return leadId
      ? { kind: "lead", botIds: [leadId], allMentioned: false }
      : { kind: "none", botIds: [], allMentioned: false };
  }
  return { kind: "smart", botIds: [...room.memberBotIds], allMentioned: false };
}

/**
 * Computes the safe next lastSeenSeq for a Bot lane after posting its reply so concurrent
 * messages from other members arriving between prepareRoomTurn and postRoomMessage are never skipped.
 */
export function computeNextLaneSeenSeq(input: {
  prevSeenSeq: number;
  preparedLatestSeq?: number;
  postedSeq: number;
  botId: string;
  messages?: ReadonlyArray<Pick<RoomMessage, "seq" | "senderType" | "botId">>;
}): number {
  const prev = Math.max(0, Number(input.prevSeenSeq) || 0);
  const posted = Math.max(0, Number(input.postedSeq) || 0);
  if (input.preparedLatestSeq !== undefined) {
    const prepared = Math.max(0, Number(input.preparedLatestSeq) || 0);
    if (posted === prepared + 1) return Math.max(prev, posted);
    return Math.max(prev, prepared);
  }
  // Background / recovery path without a preparedLatestSeq snapshot:
  // only advance to postedSeq if prev > 0 and no non-self messages lie in (prev, posted).
  if (prev > 0 && posted > prev && input.messages) {
    const hasInterleavedOther = input.messages.some(
      (m) => m.seq > prev && m.seq < posted && !(m.senderType === "bot" && m.botId === input.botId),
    );
    if (!hasInterleavedOther) return posted;
  }
  return prev;
}

export type RoomHandoffDecision =
  | { action: "none" }
  | { action: "wake"; targets: string[]; nextAutoHandoffCount: number }
  | { action: "pause"; pendingHandoffBotIds: string[] };

/**
 * Decides whether a Bot's @mentions should wake downstream teammates immediately or accumulate
 * into pendingHandoffBotIds when the auto-handoff cap is reached (including concurrent late finishers).
 */
export function planRoomHandoff(input: {
  targets: ReadonlyArray<string>;
  manuallyPaused: boolean;
  paused: boolean;
  autoHandoffCount: number;
  maxAutoHandoffs: number;
  existingPendingBotIds: ReadonlyArray<string>;
}): RoomHandoffDecision {
  if (input.targets.length === 0 || input.manuallyPaused) {
    return { action: "none" };
  }
  if (!input.paused && input.autoHandoffCount < input.maxAutoHandoffs) {
    return {
      action: "wake",
      targets: [...input.targets],
      nextAutoHandoffCount: input.autoHandoffCount + 1,
    };
  }
  return {
    action: "pause",
    pendingHandoffBotIds: [...new Set([...input.existingPendingBotIds, ...input.targets])],
  };
}

export const REMOTE_RECONCILE_GRACE_MS = 15_000;

/**
 * Only the host machine owning a Bot lane's environment may run live async callback watching
 * and downstream @handoff (prevents dual-machine open T3 windows from bypassing a pause cap).
 */
export function shouldWatcherHandleLane(input: {
  localEnvironmentId: string | null | undefined;
  laneEnvironmentId: string;
}): boolean {
  if (!input.localEnvironmentId) return true;
  return input.laneEnvironmentId === input.localEnvironmentId;
}

/**
 * On room-open reconciliation, local lanes can be recovered immediately while remote lanes
 * wait REMOTE_RECONCILE_GRACE_MS so the host machine can publish the reply first.
 */
export function shouldReconcileLane(input: {
  localEnvironmentId: string | null | undefined;
  laneEnvironmentId: string;
  completedAtIso: string;
  nowMs: number;
}): boolean {
  if (!input.localEnvironmentId || input.laneEnvironmentId === input.localEnvironmentId) {
    return true;
  }
  const completedMs = Date.parse(input.completedAtIso);
  if (!Number.isFinite(completedMs)) return false;
  return input.nowMs - completedMs >= REMOTE_RECONCILE_GRACE_MS;
}

function scopedRoomRequest<T>(
  roomId: string,
  suffix: string,
  method = "GET",
  body?: unknown,
  targetId?: string,
) {
  const members = getCachedRooms().find((room) => room.id === roomId)?.memberBotIds ?? [];
  const actor = targetId ?? identityIds().find((id) => members.includes(id));
  return actor ? botRequest<T>(actor, suffix, method, body) : request<T>(suffix, method, body);
}

export async function listRooms(): Promise<RoomSummary[]> {
  const ids = identityIds();
  if (!ids.length) return (await request<{ rooms: RoomSummary[] }>("/rooms"))?.rooms ?? [];
  const lists = await Promise.all(
    ids.map((id) => botRequest<{ rooms: RoomSummary[] }>(id, "/rooms")),
  );
  return [
    ...new Map(
      lists.flatMap((list) => list.rooms.map((room) => [room.id, room] as const)),
    ).values(),
  ];
}

export async function getRoom(
  roomId: string,
  options?: { afterSeq?: number; limit?: number; actor?: string },
): Promise<RoomDetail> {
  const params = new URLSearchParams();
  if (options?.afterSeq) params.set("afterSeq", String(options.afterSeq));
  if (options?.limit) params.set("limit", String(options.limit));
  const query = params.toString();
  return scopedRoomRequest<RoomDetail>(
    roomId,
    `/rooms/${encodeURIComponent(roomId)}${query ? "?" + query : ""}`,
    "GET",
    undefined,
    options?.actor,
  );
}

export async function createRoom(body: {
  name?: string;
  description?: string;
  spaceId?: string | null;
  memberBotIds: string[];
  mode?: RoomMode;
  leadBotId?: string | null;
  maxAutoHandoffs?: number;
  pinned?: boolean;
}): Promise<RoomDetail> {
  const created = await scopedRoomRequest<RoomDetail>(
    "",
    "/rooms",
    "POST",
    body,
    identityIds().find((id) => body.memberBotIds.includes(id)),
  );
  void refreshRooms();
  return created;
}

export async function updateRoom(
  roomId: string,
  body: {
    revision?: string;
    name?: string;
    description?: string;
    spaceId?: string | null;
    memberBotIds?: string[];
    mode?: RoomMode;
    leadBotId?: string | null;
    maxAutoHandoffs?: number;
    pinned?: boolean;
    archived?: boolean;
  },
): Promise<RoomDetail> {
  const updated = await scopedRoomRequest<RoomDetail>(
    roomId,
    `/rooms/${encodeURIComponent(roomId)}`,
    "PATCH",
    body,
  );
  void refreshRooms();
  return updated;
}

export async function deleteRoom(roomId: string): Promise<void> {
  await scopedRoomRequest<void>(roomId, `/rooms/${encodeURIComponent(roomId)}`, "DELETE");
  void refreshRooms();
}

export async function postRoomMessage(
  roomId: string,
  body: {
    senderType: "human" | "bot" | "system";
    botId?: string | null;
    senderName?: string;
    text: string;
    mentions?: string[];
    attachments?: RoomAttachment[];
    sourceThread?: RoomSourceThread | null;
    dedupeKey?: string;
    expectedTopicId?: string | null;
    expectedAudienceEpoch?: string | null;
    replyReceipt?: string;
    userMessageId?: string;
    kind?: "divider";
  },
): Promise<{ message: RoomMessage; duplicate: boolean; room: RoomSummary }> {
  type Result = { message: RoomMessage; duplicate: boolean; room: RoomSummary };
  const path = "/rooms/" + encodeURIComponent(roomId) + "/messages";
  const result =
    body.senderType === "bot" && body.botId
      ? await botRequest<Result>(body.botId, path, "POST", body)
      : await scopedRoomRequest<Result>(roomId, path, "POST", body);
  void refreshRooms();
  return result;
}

export async function saveRoomLane(
  roomId: string,
  botId: string,
  body: Partial<Pick<RoomLaneBinding, "environmentId" | "projectId" | "threadId" | "lastSeenSeq">>,
): Promise<RoomLaneBinding> {
  return botRequest<RoomLaneBinding>(
    botId,
    `/rooms/${encodeURIComponent(roomId)}/lanes/${encodeURIComponent(botId)}`,
    "PUT",
    body,
  );
}

export async function prepareRoomTurn(
  roomId: string,
  body: {
    botId: string;
    contextVersion: 1;
    projectId: ProjectId;
    environmentId: EnvironmentId;
    threadId: ThreadId;
    contextEpoch: string;
    userMessageId: string;
    expectedAudienceEpoch?: string | null;
    query: string;
    triggerReason?: string;
    addressedBy?: string;
    maxSeenSeq?: number;
    remote?: boolean;
    reuseExistingLane?: boolean;
    signals?: { newTopic: boolean };
  },
): Promise<PreparedRoomTurn> {
  return botRequest<PreparedRoomTurn>(
    body.botId,
    `/rooms/${encodeURIComponent(roomId)}/prepare-turn`,
    "POST",
    body,
  );
}

export async function uploadRoomMedia(
  roomId: string,
  body: { name: string; mimeType: string; dataUrl: string; expectedAudienceEpoch?: string | null },
): Promise<RoomAttachment> {
  return scopedRoomRequest<RoomAttachment>(
    roomId,
    "/rooms/" + encodeURIComponent(roomId) + "/media",
    "POST",
    body,
  );
}

// Reactive store mirroring useBots() in client.ts
interface RoomsCatalogState {
  rooms: RoomSummary[];
  loaded: boolean;
  error: string | null;
}

let roomsState: RoomsCatalogState = { rooms: [], loaded: false, error: null };
const roomListeners = new Set<() => void>();
let roomsGeneration = 0;
let roomsTimer: ReturnType<typeof setInterval> | undefined;

export async function refreshRooms() {
  const ticket = ++roomsGeneration;
  let next: RoomsCatalogState;
  try {
    const rooms = await listRooms();
    next = { rooms, loaded: true, error: null };
  } catch (e) {
    next = {
      ...roomsState,
      error: pickLocale("Could not load rooms · ", "无法读取群聊列表 · ") + messageOf(e),
    };
  }
  if (ticket !== roomsGeneration || JSON.stringify(next) === JSON.stringify(roomsState)) return;
  roomsState = next;
  for (const listener of roomListeners) listener();
}

function subscribeRooms(listener: () => void) {
  roomListeners.add(listener);
  if (roomListeners.size === 1) {
    void refreshRooms();
    window.addEventListener("focus", refreshRooms);
    roomsTimer = setInterval(() => {
      if (!document.hidden) void refreshRooms();
    }, 15_000);
  }
  return () => {
    roomListeners.delete(listener);
    if (!roomListeners.size) {
      clearInterval(roomsTimer);
      window.removeEventListener("focus", refreshRooms);
    }
  };
}

export const useRooms = () => useSyncExternalStore(subscribeRooms, () => roomsState);

export function getCachedRooms(): ReadonlyArray<RoomSummary> {
  return roomsState.rooms;
}

const READ_SEQ_KEY = "yotile-rooms.last-read-seq.v1";

function loadReadSeqMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(READ_SEQ_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

let readSeqMap: Record<string, number> = loadReadSeqMap();
const readSeqListeners = new Set<() => void>();

export function markRoomRead(roomId: string, seq: number) {
  if (!roomId || !Number.isFinite(seq) || seq <= (readSeqMap[roomId] ?? 0)) return;
  readSeqMap = { ...readSeqMap, [roomId]: seq };
  try {
    localStorage.setItem(READ_SEQ_KEY, JSON.stringify(readSeqMap));
  } catch {
    /* Storage may be unavailable. */
  }
  for (const listener of readSeqListeners) listener();
}

export function getRoomLastReadSeq(roomId: string): number {
  return readSeqMap[roomId] ?? 0;
}

export function useRoomReadSeqMap(): Readonly<Record<string, number>> {
  return useSyncExternalStore(
    (listener) => {
      readSeqListeners.add(listener);
      return () => {
        readSeqListeners.delete(listener);
      };
    },
    () => readSeqMap,
  );
}

export function hasRoomUnread(
  room: Pick<RoomSummary, "id" | "lastSeq" | "lastMessage" | "archived">,
  readMap: Readonly<Record<string, number>>,
): boolean {
  if (room.archived || room.lastSeq <= 0) return false;
  if (room.lastMessage?.senderType === "human") return false;
  return room.lastSeq > (readMap[room.id] ?? 0);
}

subscribeIdentityChanges(() => {
  roomsGeneration++;
  roomsState = { rooms: [], loaded: false, error: null };
  for (const listener of roomListeners) listener();
  if (roomListeners.size) void refreshRooms();
});
