import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  AtSign,
  Check,
  ChevronDown,
  Copy,
  FileText,
  ImageOff,
  MessagesSquare,
  Paperclip,
  Play,
  Reply,
  SlidersHorizontal,
  Square,
  Users,
  X,
} from "lucide-react";
import ChatMarkdown from "~/components/ChatMarkdown";
import {
  ComposerDictationLevel,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "~/components/chat/ComposerSpeechButton";
import { ComposerSurface, composerMainSurfaceClassName } from "~/components/chat/ComposerSurface";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { useDictationShortcut } from "~/speech/useDictationShortcut";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { Avatar, type BotStatusKind } from "./BotIdentity";
import {
  BotRequestError,
  type BotSummary,
  memberMedia,
  messageOf,
  subscribeIdentityChanges,
  useBots,
} from "./client";
import { TopicActions, TopicDivider } from "./TopicControls";
import { RoomHistory } from "./RoomHistory";
import { isRoomDivider } from "./topics";
import { RoomAvatar } from "./RoomAvatar";
import { RoomDialog } from "./RoomDialog";
import {
  ROOM_DOCUMENT_EXTENSIONS,
  ROOM_MODE_LABELS,
  type RoomDetail,
  type RoomMessage,
  type RoomMode,
  getRoom,
  isRoomDocument,
  isRoomLaneThread,
  markRoomRead,
  predictRoomWakeTargets,
  getCachedRooms,
  roomThreadReference,
  roomSenderLabel,
  splitHumanQuoteAndBody,
  tokenizeRoomMentions,
  updateRoom,
  useRooms,
} from "./rooms";
import { mentionsOwner } from "./roomNotifications";
import {
  dismissRoomHandoffPause,
  distillRoomMemories,
  getRoomBackgroundLaneRuns,
  getRoomLaneRequests,
  getRoomLaneShellStatus,
  reconcileRoomLanes,
  resumeRoomHandoff,
  sendHumanRoomMessage,
  startRoomTopic,
  stopRoom,
  useRoomRuntime,
  useRoomEvents,
} from "./roomRuntime";
import { pickLocale, useYotileText } from "./i18n";

interface PendingAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
}

const SUPPORTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 8;
const ROOM_ATTACHMENT_ACCEPT = [
  ...SUPPORTED_IMAGE_MIME,
  ...ROOM_DOCUMENT_EXTENSIONS.map((ext) => "." + ext),
].join(",");
const NO_ROOM_ENVIRONMENT = EnvironmentId.make("yotile-room");

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () =>
      reject(new Error(pickLocale("Could not read attachment", "读取附件失败")));
    reader.readAsDataURL(file);
  });
}

function formatMessageTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function localDayKey(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayDivider(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const msgStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - msgStart) / 86_400_000);
  if (diffDays === 0) return pickLocale("Today", "今天");
  if (diffDays === 1) return pickLocale("Yesterday", "昨天");
  if (d.getFullYear() === now.getFullYear()) {
    return pickLocale(
      d.toLocaleDateString("en", { month: "short", day: "numeric" }),
      `${d.getMonth() + 1} 月 ${d.getDate()} 日`,
    );
  }
  return pickLocale(
    d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" }),
    `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`,
  );
}

function formatElapsed(startedAt: number, nowMs: number): string {
  const secs = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function activeMentionQuery(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = /(?:^|[\s,，。；;：:（(【\[])@([^\s@]{0,64})$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  return { start: cursor - query.length - 1, query };
}

export function RoomPage({ roomId }: { roomId: string }) {
  const { text, locale } = useYotileText();
  const navigate = useNavigate();
  const { bots } = useBots();
  const roomsCatalog = useRooms();
  const threadShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const runtime = useRoomRuntime(roomId);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  const [room, setRoom] = useState<RoomDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionDismissedStart, setMentionDismissedStart] = useState<number | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [startingTopic, setStartingTopic] = useState(false);
  const [composing, setComposing] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const shouldStickBottomRef = useRef(true);
  const lastSeqRef = useRef(0);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const members = useMemo(
    () =>
      (room?.memberBotIds ?? [])
        .map((id) => botsById.get(id))
        .filter((b): b is BotSummary => Boolean(b)),
    [room?.memberBotIds, botsById],
  );

  const legacyRoom = useRoomEvents(roomId, room?.memberBotIds ?? []);
  const historyLimit = useRef(300);
  const fetchTicket = useRef(0);
  const draftScope = useRef(0);
  useEffect(
    () =>
      subscribeIdentityChanges(() => {
        fetchTicket.current++;
        draftScope.current++;
        setRoom(null);
        setLightboxUrl(null);
        setAttachments([]);
        setDraft("");
      }),
    [roomId],
  );
  const fetchRoom = useCallback(async () => {
    const ticket = ++fetchTicket.current;
    try {
      const next = await getRoom(roomId, { limit: historyLimit.current });
      if (ticket !== fetchTicket.current) return;
      if (room && room.audienceEpoch !== next.audienceEpoch) {
        draftScope.current++;
        setLightboxUrl(null);
        setAttachments([]);
        setDraft("");
      }
      setRoom(next);
      setLoadError("");
      return next;
    } catch (e) {
      if (ticket !== fetchTicket.current) return;
      if (e instanceof BotRequestError && [401, 403, 404].includes(e.status)) {
        draftScope.current++;
        setRoom(null);
        setLightboxUrl(null);
        setDraft("");
        setAttachments([]);
      }
      setLoadError(messageOf(e));
      return null;
    }
  }, [roomId, room?.audienceEpoch]);

  useEffect(() => {
    void fetchRoom();
  }, [runtime.version, runtime.lastSeq, fetchRoom]);

  // Reconcile the first committed snapshot, even if focus, paging or a runtime
  // update superseded the request that started on mount.
  const reconciledRoom = useRef<string | null>(null);
  useEffect(() => {
    if (!legacyRoom || !room || room.id !== roomId || reconciledRoom.current === roomId) return;
    if (room.memberBotIds.length && !members.length) return;
    reconciledRoom.current = roomId;
    void reconcileRoomLanes(room).then((recovered) => {
      if (recovered) void fetchRoom();
    });
  }, [room, roomId, members.length, fetchRoom, legacyRoom]);

  // Cross-machine live sync refresh: whenever sidebar catalog sees newer seq/revision, or on focus/interval
  const catalogRoom = useMemo(
    () => roomsCatalog.rooms.find((r) => r.id === roomId),
    [roomsCatalog.rooms, roomId],
  );
  useEffect(() => {
    if (!catalogRoom || !room) return;
    if (
      catalogRoom.lastSeq > room.lastSeq ||
      catalogRoom.revision !== room.revision ||
      catalogRoom.topicDivider?.id !== room.topicDivider?.id
    ) {
      void fetchRoom();
    }
  }, [
    catalogRoom?.lastSeq,
    catalogRoom?.revision,
    catalogRoom?.topicDivider?.id,
    room?.lastSeq,
    room?.revision,
    room?.topicDivider?.id,
    fetchRoom,
  ]);

  useEffect(() => {
    const onFocus = () => void fetchRoom();
    window.addEventListener("focus", onFocus);
    const interval = window.setInterval(() => {
      if (!document.hidden) void fetchRoom();
    }, 8_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(interval);
    };
  }, [fetchRoom]);

  // Mark room read whenever viewed with messages
  useEffect(() => {
    if (room && room.lastSeq > 0) {
      markRoomRead(room.id, room.lastSeq);
    }
  }, [room?.id, room?.lastSeq]);

  const activeRunList = useMemo(() => Object.values(runtime.activeRuns), [runtime.activeRuns]);
  const backgroundLaneRuns = room ? getRoomBackgroundLaneRuns(room, threadShells) : [];
  const laneRequests = room ? getRoomLaneRequests(room, threadShells) : [];
  useEffect(() => {
    if (activeRunList.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeRunList.length]);

  useEffect(() => {
    const el = scrollRef.current;
    const latestSeq = room?.lastSeq ?? 0;
    const grew = latestSeq > lastSeqRef.current && lastSeqRef.current > 0;
    lastSeqRef.current = latestSeq;
    if (!el) return;
    if (shouldStickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasUnseenBelow(false);
    } else if (grew) {
      setHasUnseenBelow(true);
    }
  }, [
    room?.messages.length,
    room?.lastSeq,
    activeRunList.length,
    backgroundLaneRuns.length,
    runtime.version,
  ]);

  useEffect(() => {
    lastSeqRef.current = 0;
    shouldStickBottomRef.current = true;
    setShowScrollBottom(false);
    setHasUnseenBelow(false);
  }, [roomId]);

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    shouldStickBottomRef.current = true;
    setShowScrollBottom(false);
    setHasUnseenBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  // Smooth auto-resize for native borderless textarea (works even if field-sizing isn't supported)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  const voiceOwner = "yotile-room:" + roomId;
  const voiceDisabled = !room || room.archived || sending;
  const speech = useEnvironmentSpeechInput({
    environmentId: localEnvironmentId ?? NO_ROOM_ENVIRONMENT,
    ownerKey: voiceOwner,
    label: room?.name,
    acceptsAudio: false,
    disabled: voiceDisabled,
    offerSetup: false,
    inlineSetup: true,
    allowDraftEdits: true,
    readsActivity: false,
    waitForDraft: (signal) => {
      const field = textareaRef.current;
      if (!field || !composingRef.current || signal.aborted) return;
      return new Promise<void>((resolve) => {
        const finish = () => {
          field.removeEventListener("compositionend", finish);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        field.addEventListener("compositionend", finish);
        signal.addEventListener("abort", finish);
      });
    },
    readDraft: () => {
      const field = textareaRef.current;
      const start = field?.selectionStart ?? draft.length;
      return {
        text: field?.value ?? draft,
        selection: { start, end: field?.selectionEnd ?? start },
      };
    },
    commitDraft: (text, selection) => {
      setDraft(text);
      setCursorPos(selection.start);
      requestAnimationFrame(() => {
        const field = textareaRef.current;
        if (field?.isConnected && field.value === text) {
          field.setSelectionRange(selection.start, selection.end);
        }
      });
    },
  });
  const speechDownload = speech.state.phase === "idle" ? (speech.download ?? null) : null;
  const showMic =
    speech.available || speech.busyElsewhere || speechDownload !== null || speech.blocksSubmission;
  const showWaveform = speech.state.phase === "recording" || speech.state.phase === "transcribing";

  const rawMentionMatch = useMemo(() => activeMentionQuery(draft, cursorPos), [draft, cursorPos]);
  const mentionMatch =
    !composing &&
    !sending &&
    !speech.blocksSubmission &&
    rawMentionMatch &&
    rawMentionMatch.start !== mentionDismissedStart
      ? rawMentionMatch
      : null;
  useEffect(() => {
    if (!rawMentionMatch || rawMentionMatch.start !== mentionDismissedStart) {
      setMentionDismissedStart(null);
    }
  }, [rawMentionMatch?.start, mentionDismissedStart]);
  const mentionCandidates = useMemo(() => {
    const text = (en: string, zh: string) => pickLocale(en, zh, locale);
    if (!mentionMatch) return [];
    const q = mentionMatch.query.trim().toLowerCase();
    const list: Array<{
      key: string;
      label: string;
      insert: string;
      bot?: BotSummary;
      thread?: true;
      hint: string;
    }> = [];
    // Match both sets of aliases so existing mention syntax works in either locale.
    if (!q || ["all", "everyone", "全员", "所有人"].some((name) => name.includes(q))) {
      list.push({
        key: "all",
        label: text("Everyone", "所有人"),
        insert: text("@all ", "@所有人 "),
        hint: text(`Notify all ${members.length} members`, `同时通知本群 ${members.length} 位成员`),
      });
    }
    for (const m of members) {
      if (
        !q ||
        m.name.toLowerCase().includes(q) ||
        m.projects.some((p) => p.name.toLowerCase().includes(q))
      ) {
        list.push({
          key: m.id,
          label: m.name,
          insert: `@${m.name} `,
          bot: m,
          hint: m.projects.length
            ? m.projects.map((p) => p.name).join(" · ")
            : text("General Bot", "通用 Bot"),
        });
      }
    }
    const threads = threadShells
      .filter(
        (thread) =>
          !thread.archivedAt &&
          !thread.deletedAt &&
          !isRoomLaneThread(thread.id) &&
          (!q || thread.title.toLowerCase().includes(q) || thread.id.toLowerCase().includes(q)),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 8);
    for (const thread of threads) {
      list.push({
        key: JSON.stringify([thread.environmentId, thread.id]),
        label: thread.title || text("Untitled thread", "未命名线程"),
        insert: roomThreadReference(thread) + " ",
        thread: true,
        hint: text("T3 thread", "T3 线程"),
      });
    }
    return list;
  }, [mentionMatch, members, threadShells, locale]);

  const dictationShortcutLabel = useDictationShortcut({
    keybindings,
    speech,
    disabled: voiceDisabled || composing,
    terminalOpen: false,
    modelPickerOpen: false,
    menuOpen: mentionCandidates.length > 0,
    targetRef: textareaRef,
  });

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionMatch?.query]);

  useEffect(() => {
    const menu = mentionListRef.current;
    const selected = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !selected) return;
    const start = selected.offsetTop;
    const end = start + selected.offsetHeight;
    if (start < menu.scrollTop) menu.scrollTop = start;
    if (end > menu.scrollTop + menu.clientHeight) menu.scrollTop = end - menu.clientHeight;
  }, [mentionIdx, mentionCandidates]);

  function applyMention(insert: string) {
    if (!mentionMatch || sending || room?.archived) return;
    const before = draft.slice(0, mentionMatch.start);
    const after = draft.slice(textareaRef.current?.selectionEnd ?? cursorPos);
    const next = before + insert + after;
    const nextCursor = before.length + insert.length;
    setDraft(next);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function insertQuickMention(tag: string, trailingSpace = true) {
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? draft.length;
    const prefix = pos > 0 && !/\s$/.test(draft.slice(0, pos)) ? " " : "";
    const insertion = prefix + tag + (trailingSpace ? " " : "");
    const next = draft.slice(0, pos) + insertion + draft.slice(el?.selectionEnd ?? pos);
    const nextPos = pos + insertion.length;
    setDraft(next);
    setCursorPos(nextPos);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextPos, nextPos);
    });
  }

  async function addAttachmentFiles(files: FileList | File[]) {
    const ticket = draftScope.current;
    const available = MAX_ATTACHMENTS - attachments.length;
    const nextAttachments: PendingAttachment[] = [];
    if (files.length > available) {
      toastManager.add({
        type: "warning",
        title:
          text("Each message supports up to ", "每条消息最多添加 ") +
          MAX_ATTACHMENTS +
          text(" attachments", " 个附件"),
      });
    }
    for (const file of Array.from(files)) {
      if (nextAttachments.length >= available) break;
      if (!SUPPORTED_IMAGE_MIME.has(file.type.toLowerCase()) && !isRoomDocument(file.name)) {
        toastManager.add({
          type: "error",
          title: text(
            `Unsupported attachment type: ${file.name}`,
            `不支持的附件格式：${file.name}`,
          ),
        });
        continue;
      }
      if (file.size === 0) {
        toastManager.add({
          type: "error",
          title: text("Empty attachment: ", "附件为空：") + file.name,
        });
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toastManager.add({
          type: "error",
          title: text(`Attachment exceeds 10 MB: ${file.name}`, `附件超过 10 MB：${file.name}`),
        });
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const mimeType = dataUrl.slice(5, dataUrl.indexOf(";")).toLowerCase();
        nextAttachments.push({
          id: crypto.randomUUID(),
          name: file.name || "screenshot.png",
          mimeType,
          sizeBytes: file.size,
          dataUrl,
        });
      } catch (e) {
        toastManager.add({ type: "error", title: messageOf(e) });
      }
    }
    if (ticket === draftScope.current && nextAttachments.length) {
      setAttachments((prev) => [...prev, ...nextAttachments].slice(0, MAX_ATTACHMENTS));
    }
  }

  async function handleSend() {
    if (
      !room ||
      room.archived ||
      sending ||
      startingTopic ||
      speech.blocksSubmission ||
      composingRef.current
    )
      return;
    if (!draft.trim() && attachments.length === 0) return;
    const textToSend = draft;
    const attachmentsToSend = attachments;
    setDraft("");
    setAttachments([]);
    setSending(true);
    shouldStickBottomRef.current = true;
    try {
      await sendHumanRoomMessage({
        room,
        text: textToSend,
        attachments: attachmentsToSend,
      });
      await fetchRoom();
    } catch (e) {
      const latest = await fetchRoom();
      if (
        latest &&
        latest.audienceEpoch === room.audienceEpoch &&
        latest.topicDivider?.id === room.topicDivider?.id
      ) {
        setDraft(textToSend);
        setAttachments((prev) => [...attachmentsToSend, ...prev].slice(0, MAX_ATTACHMENTS));
      }
      toastManager.add({
        type: "error",
        title: text("Could not send message", "发送失败"),
        description: messageOf(e),
      });
    } finally {
      setSending(false);
    }
  }

  function applyRoomUpdate(updated: RoomDetail) {
    if (room?.audienceEpoch !== updated.audienceEpoch) {
      draftScope.current++;
      setLightboxUrl(null);
      setDraft("");
      setAttachments([]);
    }
    // PATCH returns only the most recent 200 messages. Keep our loaded window.
    setRoom((current) =>
      current && current.audienceEpoch === updated.audienceEpoch
        ? { ...updated, messages: current.messages }
        : updated,
    );
    void fetchRoom();
  }

  async function handleModeChange(nextMode: RoomMode) {
    if (!room || nextMode === room.mode) return;
    try {
      const updated = await updateRoom(room.id, {
        revision: room.revision,
        mode: nextMode,
        ...(nextMode === "lead" && !room.leadBotId && room.memberBotIds[0]
          ? { leadBotId: room.memberBotIds[0] }
          : {}),
      });
      applyRoomUpdate(updated);
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    }
  }

  const topicDisabled =
    !room ||
    room.archived ||
    startingTopic ||
    sending ||
    activeRunList.length > 0 ||
    backgroundLaneRuns.length > 0 ||
    !room.lastMessage ||
    isRoomDivider(room.lastMessage);

  async function handleDistill() {
    if (!room || topicDisabled) return;
    setSending(true);
    shouldStickBottomRef.current = true;
    try {
      await distillRoomMemories(room);
      await fetchRoom();
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setSending(false);
    }
  }

  async function handleStartTopic() {
    if (!room || topicDisabled) return;
    setStartingTopic(true);
    shouldStickBottomRef.current = true;
    try {
      await startRoomTopic(room);
      await fetchRoom();
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setStartingTopic(false);
    }
  }

  function jumpToThread(environmentId: string, threadId: string) {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  }

  if (!room) {
    return (
      <SidebarInset className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden overscroll-y-none">
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
          <div data-chat-column className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
            <div
              data-chat-canvas
              className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
            >
              <div
                data-workspace-area="conversation"
                className="relative flex min-h-0 flex-1 flex-col bg-background"
              >
                <div className="messages-timeline-scroll flex min-h-0 flex-1 items-center justify-center p-6">
                  <p role="status" className="text-sm text-muted-foreground">
                    {loadError || text("Loading room…", "正在加载协作群聊…")}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </SidebarInset>
    );
  }

  const leadBot = room.leadBotId ? botsById.get(room.leadBotId) : null;
  const currentlyRunningBotIds = new Set([
    ...Object.keys(runtime.activeRuns),
    ...backgroundLaneRuns.map((bg) => bg.botId),
  ]);
  const pendingHandoffNames = runtime.pendingHandoffBotIds
    .filter((id) => !currentlyRunningBotIds.has(id))
    .map((id) => botsById.get(id)?.name)
    .filter((n): n is string => Boolean(n));
  const hasSendableContent = Boolean(draft.trim() || attachments.length > 0);
  const showStopPrimary = activeRunList.length > 0 && !hasSendableContent;
  const isEmpty =
    room.messages.length === 0 && activeRunList.length === 0 && backgroundLaneRuns.length === 0;
  const wakePrediction = hasSendableContent ? predictRoomWakeTargets(room, draft, members) : null;
  const explicitDraftTargetIds = new Set(
    wakePrediction && (wakePrediction.kind === "explicit" || wakePrediction.kind === "all")
      ? wakePrediction.botIds
      : [],
  );
  const wakeHintText = (() => {
    if (!wakePrediction) {
      return room.maxAutoHandoffs === 0
        ? text("Automatic handoffs off", "自动接力关")
        : text(
            `Automatic handoffs ≤ ${room.maxAutoHandoffs} rounds`,
            `自动接力 ≤ ${room.maxAutoHandoffs} 轮`,
          );
    }
    if (wakePrediction.kind === "explicit") {
      return text(
        `Will wake ${wakePrediction.botIds.length} members`,
        `将唤醒 ${wakePrediction.botIds.length} 位`,
      );
    }
    if (wakePrediction.kind === "all") {
      return text(
        `Will wake everyone (${wakePrediction.botIds.length})`,
        `将唤醒全员 (${wakePrediction.botIds.length})`,
      );
    }
    if (wakePrediction.kind === "lead") {
      const targetName = botsById.get(wakePrediction.botIds[0] ?? "")?.name;
      return targetName
        ? text(`${targetName} will coordinate`, `由 ${targetName} 统筹拆解`)
        : text("The coordinator will respond", "由统筹拆解");
    }
    if (wakePrediction.kind === "smart") {
      return text(
        `${wakePrediction.botIds.length} members will decide whether to respond`,
        `${wakePrediction.botIds.length} 位成员将判断是否回复`,
      );
    }
    return text("No members mentioned · Message will be recorded", "未 @ 成员 · 仅记录消息");
  })();

  function quoteReply(msg: RoomMessage) {
    const snippet = msg.text.replace(/\s+/g, " ").trim().slice(0, 80);
    const mention = msg.senderType === "bot" ? `@${msg.senderName} ` : "";
    const quoteLine = snippet
      ? `> ${roomSenderLabel(msg.senderName, msg.senderType)}: ${snippet}${msg.text.trim().length > 80 ? "…" : ""}\n`
      : "";
    const prefix = `${quoteLine}${mention}`;
    setDraft((prev) => (prev.trim() ? `${prev}\n${prefix}` : prefix));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
      setCursorPos(end);
    });
  }

  return (
    <SidebarInset className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden overscroll-y-none">
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
        <div data-chat-column className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
          {/* Native T3-aligned top bar (borderless, exact workspace-topbar-height) */}
          <header
            data-chat-header
            className={cn(
              "relative flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center bg-background",
              isElectron
                ? "drag-region px-3 sm:px-5"
                : "pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            <div className="@container/chatbar flex min-w-0 flex-1 items-center gap-1.5 text-sm [-webkit-app-region:no-drag]">
              <span className="hidden shrink-0 text-muted-foreground @min-[26rem]/chatbar:inline">
                {text("Room", "群聊")}{" "}
                <span aria-hidden className="ms-1 opacity-45">
                  /
                </span>
              </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/60"
              >
                <RoomAvatar members={members} size={20} />
                <h1 className="min-w-0 truncate font-medium text-foreground">{room.name}</h1>
              </button>

              {room.archived ? (
                <Badge variant="secondary" className="ms-1 shrink-0 gap-1 text-[11px]">
                  <Archive className="size-3" />
                  {text("Archived", "已归档")}
                </Badge>
              ) : null}

              <div className="ms-auto flex shrink-0 items-center gap-0.5">
                {activeRunList.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => void stopRoom(room.id)}
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Square className="size-3 fill-current" />
                    {text("Stop (", "停止 (")}
                    {activeRunList.length})
                  </button>
                ) : backgroundLaneRuns.length > 0 ? (
                  <span className="inline-flex h-7 shrink-0 items-center gap-1.5 px-2 text-xs text-muted-foreground">
                    <span className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse" />
                    {text("Background tasks (", "后台运行中 (")}
                    {backgroundLaneRuns.length})
                  </span>
                ) : null}
                <TopicActions
                  disabled={topicDisabled}
                  start={room.archived ? undefined : () => void handleStartTopic()}
                  distill={topicDisabled ? undefined : () => void handleDistill()}
                >
                  <MenuItem onClick={() => setSettingsOpen(true)}>
                    <SlidersHorizontal className="size-3.5" />
                    {text("Manage", "管理")}
                  </MenuItem>
                </TopicActions>
              </div>
            </div>
          </header>

          {/* Native T3 chat canvas + conversation area so wallpaper/dark themes apply their exact readability scrim */}
          <div
            data-chat-canvas
            className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
          >
            <div
              data-workspace-area="conversation"
              className="relative flex min-h-0 flex-1 flex-col bg-background"
            >
              {/* Main timeline */}
              <div
                ref={scrollRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                  const stuck = distanceFromBottom < 80;
                  shouldStickBottomRef.current = stuck;
                  setShowScrollBottom(distanceFromBottom > 240);
                  if (stuck) setHasUnseenBelow(false);
                }}
                className="messages-timeline-scroll scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain"
              >
                <div
                  className={cn(
                    "mx-auto flex w-full max-w-(--chat-content-max-width) flex-1 flex-col gap-5 py-4",
                    isEmpty && "justify-center",
                  )}
                >
                  {room.description && !isEmpty ? (
                    <div className="rounded-xl bg-muted/35 px-3.5 py-2 text-xs leading-relaxed text-muted-foreground">
                      <span className="font-medium text-foreground/85">
                        {text("Room goal: ", "群目标：")}
                      </span>
                      {room.description}
                    </div>
                  ) : null}

                  {isEmpty ? (
                    <div className="mx-auto flex max-w-lg flex-col items-center gap-3.5 py-6 text-center">
                      <RoomAvatar members={members} size={56} />
                      <div className="space-y-1">
                        <h2 className="text-lg font-medium tracking-tight text-foreground">
                          {room.name}
                        </h2>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {room.description
                            ? room.description
                            : members.length > 0
                              ? text(
                                  `${members.map((m) => m.name).join(" · ")} — Members work with their linked repositories and long-term memory. Use @mentions for parallel investigations and handoffs.`,
                                  `${members.map((m) => m.name).join(" · ")} —— 各自在关联仓库与长期记忆中工作，支持 @ 并发查代码与上下游接力`,
                                )
                              : text(
                                  "This room has no members. Add Bots under Manage.",
                                  "当前群聊暂无成员，请在右上角「管理」中添加负责人 Bot。",
                                )}
                        </p>
                      </div>
                      {members.length > 0 && !room.archived ? (
                        <div className="flex flex-wrap justify-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => {
                              setDraft(
                                text(
                                  "@all Check the interfaces and fields relevant to this request in your repository. Include file paths, data structures, and changes that need coordination:",
                                  "@全员 各自查一下自己负责仓库中与本需求相关的接口/字段现状，列明文件路径、数据结构和需要配合的改动点：",
                                ),
                              );
                              textareaRef.current?.focus();
                            }}
                            className="cursor-pointer rounded-full border border-border/70 bg-transparent px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent/50 hover:text-foreground"
                          >
                            {text("Align interfaces", "上下游接口对齐")}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDraft(
                                text(
                                  "@all Help investigate the cross-project issue below. Check the relevant logs and code in your project and share your evidence:",
                                  "@全员 帮忙联合排查下面这个跨项目问题，各自查自己负责项目的日志/代码链路并贴出证据：",
                                ),
                              );
                              textareaRef.current?.focus();
                            }}
                            className="cursor-pointer rounded-full border border-border/70 bg-transparent px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent/50 hover:text-foreground"
                          >
                            {text("Investigate across projects", "跨项目联合查 Bug")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <RoomHistory
                    room={room}
                    leaveBottom={() => {
                      shouldStickBottomRef.current = false;
                    }}
                    loadEarlier={async () => {
                      historyLimit.current = room.messages.length + 300;
                      const loaded = await fetchRoom();
                      if (
                        loaded === null ||
                        (loaded && loaded.messages.length <= room.messages.length)
                      ) {
                        throw new Error(text("Loading failed", "加载失败"));
                      }
                    }}
                    renderMessage={(msg, prevMsg) => {
                      const curDay = localDayKey(msg.createdAt);
                      const showDayDivider = Boolean(
                        !isRoomDivider(msg) &&
                        curDay &&
                        (!prevMsg || localDayKey(prevMsg.createdAt) !== curDay),
                      );
                      return (
                        <>
                          {showDayDivider ? (
                            <div className="flex items-center gap-3 py-0.5">
                              <span className="h-px flex-1 bg-border/50" />
                              <span className="text-[11px] text-muted-foreground/70">
                                {formatDayDivider(msg.createdAt)}
                              </span>
                              <span className="h-px flex-1 bg-border/50" />
                            </div>
                          ) : null}
                          <RoomMessageRow
                            roomId={room.id}
                            message={msg}
                            bot={msg.botId ? botsById.get(msg.botId) : undefined}
                            members={members}
                            botsById={botsById}
                            onInspectThread={jumpToThread}
                            onPreviewImage={setLightboxUrl}
                            onQuoteReply={room.archived ? undefined : quoteReply}
                            onMentionBot={
                              room.archived ? undefined : (name) => insertQuickMention(`@${name}`)
                            }
                          />
                        </>
                      );
                    }}
                  />

                  {/* Live background delegate_task callback rows */}
                  {backgroundLaneRuns.map((bg) => {
                    const bot = botsById.get(bg.botId);
                    const needsAction = bg.status === "approval" || bg.status === "input";
                    const avatarStatus: BotStatusKind =
                      bg.status === "approval"
                        ? "approval"
                        : bg.status === "input"
                          ? "input"
                          : "running";
                    return (
                      <div
                        key={`bg-${bg.botId}`}
                        className={cn(
                          "flex items-start gap-3",
                          needsAction &&
                            "rounded-2xl border border-warning/50 bg-warning/8 px-3.5 py-3",
                        )}
                      >
                        <Avatar
                          appearance={bot?.avatarAppearance}
                          icon={bot?.icon}
                          color={bot?.color ?? "#6366f1"}
                          seed={bg.botId}
                          size={28}
                          status={avatarStatus}
                          animate="always"
                          showStatusBadge
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-medium text-foreground">
                              {bot?.name ?? "Bot"}
                            </span>
                            <span
                              className={cn(
                                "text-xs",
                                needsAction
                                  ? "font-medium text-warning-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {bg.status === "approval"
                                ? text("Background task awaiting approval", "后台任务等待权限审批")
                                : bg.status === "input"
                                  ? text(
                                      "Background task awaiting your answer",
                                      "后台任务等待你回答",
                                    )
                                  : text(
                                      "Running background tasks and collecting results…",
                                      "后台任务执行 / 回调汇总中…",
                                    )}
                            </span>
                            <div className="ms-auto flex items-center gap-1.5">
                              {needsAction ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="default"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  onClick={() => jumpToThread(bg.environmentId, bg.threadId)}
                                >
                                  {bg.status === "approval"
                                    ? text("Open approval", "前往审批")
                                    : text("Open reply", "前往回复")}
                                  <ArrowUpRight className="size-3" />
                                </Button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => jumpToThread(bg.environmentId, bg.threadId)}
                                  className="inline-flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                                >
                                  {text("View progress", "查看进度")}
                                  <ArrowUpRight className="size-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {/* Live thinking / approval rows */}
                  {activeRunList.map((run) => {
                    const bot = botsById.get(run.botId);
                    const needsAction = run.status === "approval" || run.status === "input";
                    const avatarStatus: BotStatusKind =
                      run.status === "approval"
                        ? "approval"
                        : run.status === "input"
                          ? "input"
                          : "running";
                    return (
                      <div
                        key={run.botId}
                        className={cn(
                          "flex items-start gap-3",
                          needsAction &&
                            "rounded-2xl border border-warning/50 bg-warning/8 px-3.5 py-3",
                        )}
                      >
                        <Avatar
                          appearance={bot?.avatarAppearance}
                          icon={bot?.icon}
                          color={bot?.color ?? "#6366f1"}
                          seed={run.botId}
                          size={28}
                          status={avatarStatus}
                          animate="always"
                          showStatusBadge
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-medium text-foreground">
                              {bot?.name ?? "Bot"}
                            </span>
                            <span
                              className={cn(
                                "text-xs",
                                needsAction
                                  ? "font-medium text-warning-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {run.status === "approval"
                                ? text("Awaiting tool approval", "等待工具权限审批")
                                : run.status === "input"
                                  ? text("Awaiting your answer", "等待你回答问题")
                                  : run.status === "launching"
                                    ? text("Connecting to work thread…", "正在连接工作线程…")
                                    : run.streamPreview
                                      ? text("Replying…", "正在回复…")
                                      : text(
                                          "Reviewing linked repositories and memory…",
                                          "正在查阅关联仓库与记忆…",
                                        )}
                            </span>
                            <span className="text-[11px] tabular-nums text-muted-foreground/65">
                              {formatElapsed(run.startedAt, nowMs)}
                            </span>
                            <div className="ms-auto flex items-center gap-1.5">
                              {needsAction ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="default"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  onClick={() => jumpToThread(run.environmentId, run.threadId)}
                                >
                                  {run.status === "approval"
                                    ? text("Open approval", "前往审批")
                                    : text("Open reply", "前往回复")}
                                  <ArrowUpRight className="size-3" />
                                </Button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => jumpToThread(run.environmentId, run.threadId)}
                                  className="inline-flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                                >
                                  {text("View progress", "查看进度")}
                                  <ArrowUpRight className="size-3" />
                                </button>
                              )}
                            </div>
                          </div>
                          {run.streamPreview ? (
                            <ChatMarkdown
                              text={run.streamPreview}
                              cwd={bot?.dir}
                              environmentId={run.environmentId}
                              isStreaming
                              streamingId={run.userMessageId}
                            />
                          ) : null}
                        </div>
                      </div>
                    );
                  })}

                  {/* Handoff pause banner */}
                  {runtime.paused && pendingHandoffNames.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-warning/50 bg-warning/8 px-3.5 py-2.5 text-xs">
                      <div className="flex items-center gap-2 text-foreground">
                        <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
                        <span>
                          {runtime.pauseReason ||
                            text("Automatic handoffs paused", "自动接力已暂停")}
                          {text(" (waiting on: ", "（待接棒：")}
                          {pendingHandoffNames.join(text(", ", "、"))}
                          {text(")", "）")}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-7 px-2 text-xs text-muted-foreground"
                          onClick={() => dismissRoomHandoffPause(room.id)}
                        >
                          {text("Stop handoffs", "不用继续")}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="h-7 gap-1 px-2.5 text-xs"
                          onClick={() =>
                            void resumeRoomHandoff(
                              room.id,
                              room.topicDivider?.id,
                              room.audienceEpoch,
                            )
                          }
                        >
                          <Play className="size-3" />
                          {text("Resume handoffs", "继续接力")}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {runtime.lastError ? (
                    <div
                      role="alert"
                      className="rounded-2xl border border-destructive/40 bg-destructive/8 px-3.5 py-2 text-xs text-destructive-foreground"
                    >
                      {runtime.lastError}
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Native T3 Floating ComposerSurface (no full-bleed border-t, no nested textarea box) */}
              <div
                data-chat-composer-form="true"
                className="chat-composer-lane relative z-10 shrink-0 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-1 sm:pb-[calc(env(safe-area-inset-bottom)+1.25rem)]"
              >
                {showScrollBottom ? (
                  <div className="pointer-events-none absolute -top-11 right-0 left-0 z-20 flex justify-center">
                    <button
                      type="button"
                      onClick={scrollToBottom}
                      aria-label={text("Scroll to bottom", "滚动到底部")}
                      className="dropdown-glass pointer-events-auto inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 px-2.5 text-xs text-foreground shadow-sm transition-transform hover:scale-105"
                    >
                      {hasUnseenBelow ? (
                        <>
                          <span className="size-1.5 rounded-full bg-primary" />
                          <span>{text("New messages", "新消息")}</span>
                        </>
                      ) : null}
                      <ArrowDown className="size-3.5" />
                    </button>
                  </div>
                ) : null}
                {laneRequests.length > 0 ? (
                  <div
                    className="mx-auto mb-2 grid max-h-32 w-full max-w-(--chat-content-max-width) gap-1 overflow-y-auto rounded-xl border border-warning/30 bg-warning/8 px-3 py-2"
                    role="region"
                    aria-label={text("Room members awaiting your input", "等待你处理的群聊成员")}
                  >
                    {laneRequests.map((request) => (
                      <div
                        key={request.botId}
                        className="flex min-w-0 items-center gap-2 text-xs text-warning-foreground"
                      >
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">
                          {botsById.get(request.botId)?.name ?? text("Room members", "群成员")} ·{" "}
                          {request.status === "approval"
                            ? text("Awaiting approval", "等待审批")
                            : text("Awaiting reply", "等待回复")}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => jumpToThread(request.environmentId, request.threadId)}
                        >
                          {request.status === "approval"
                            ? text("Open approval", "前往审批")
                            : text("Open reply", "前往回复")}
                          <ArrowUpRight className="size-3" />
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <ComposerSurface.Shell contextRow={members.length > 0}>
                  {/* @ Autocomplete floating menu anchored directly above the composer card */}
                  {mentionCandidates.length > 0 && !room.archived ? (
                    <div
                      ref={mentionListRef}
                      role="listbox"
                      aria-label={text("Select a member or T3 thread", "选择成员或 T3 线程")}
                      className="dropdown-glass absolute right-0 bottom-full left-0 z-30 mb-2 max-h-60 overflow-y-auto rounded-2xl border border-border/80 p-1 shadow-lg"
                    >
                      {mentionCandidates.map((item, idx) => (
                        <button
                          key={item.key}
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => applyMention(item.insert)}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors",
                            idx === mentionIdx
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/50",
                          )}
                        >
                          {item.bot ? (
                            <Avatar
                              appearance={item.bot.avatarAppearance}
                              icon={item.bot.icon}
                              color={item.bot.color}
                              seed={item.bot.id}
                              size={18}
                            />
                          ) : (
                            <span className="flex size-[18px] items-center justify-center rounded-full bg-foreground/8 text-foreground/80">
                              {item.thread ? (
                                <MessagesSquare className="size-3" />
                              ) : (
                                <Users className="size-3" />
                              )}
                            </span>
                          )}
                          <span className="min-w-0 truncate font-medium">
                            {item.thread ? item.label : "@" + item.label}
                          </span>
                          <span className="shrink-0 truncate text-[11px] text-muted-foreground">
                            {item.hint}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <ComposerSurface.Host>
                    <div
                      className={composerMainSurfaceClassName()}
                      onDragOver={(e) => {
                        if (room.archived || sending) return;
                        e.preventDefault();
                        setDragOver(true);
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        if (!room.archived && !sending && e.dataTransfer.files.length) {
                          void addAttachmentFiles(e.dataTransfer.files);
                        }
                      }}
                    >
                      <div
                        className={cn(
                          "rounded-2xl transition-colors duration-150",
                          dragOver && "bg-accent/40 ring-1 ring-inset ring-primary/60",
                        )}
                      >
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept={ROOM_ATTACHMENT_ACCEPT}
                          multiple
                          className="hidden"
                          disabled={room.archived || sending}
                          onChange={(e) => {
                            if (e.target.files?.length) void addAttachmentFiles(e.target.files);
                            e.target.value = "";
                          }}
                        />

                        {/* Attachment previews */}
                        {attachments.length > 0 ? (
                          <div className="flex flex-wrap gap-2 px-4 pt-3">
                            {attachments.map((file) => {
                              const isImage = SUPPORTED_IMAGE_MIME.has(file.mimeType);
                              return (
                                <div
                                  key={file.id}
                                  className={cn(
                                    "relative overflow-hidden rounded-lg border border-border/70 bg-muted/40",
                                    isImage
                                      ? "size-14"
                                      : "flex h-10 max-w-52 items-center gap-2 pr-6 pl-2.5",
                                  )}
                                >
                                  {isImage ? (
                                    <img
                                      src={file.dataUrl}
                                      alt={file.name}
                                      className="size-full object-cover"
                                    />
                                  ) : (
                                    <>
                                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                                      <span className="min-w-0 truncate text-xs text-foreground">
                                        {file.name}
                                      </span>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    aria-label={text(`Remove ${file.name}`, `移除 ${file.name}`)}
                                    onClick={() =>
                                      setAttachments((prev) =>
                                        prev.filter((item) => item.id !== file.id),
                                      )
                                    }
                                    className="absolute top-0.5 right-0.5 flex size-4 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white opacity-90 hover:opacity-100"
                                  >
                                    <X className="size-2.5" />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}

                        {/* Clean borderless text input matching T3 ChatComposer body */}
                        <div className="px-4 pt-3.5 pb-2">
                          <textarea
                            ref={textareaRef}
                            rows={1}
                            disabled={room.archived || sending}
                            placeholder={
                              room.archived
                                ? text(
                                    "This room is archived. Unarchive it under Manage to resume the chat.",
                                    "群聊已归档，可在右上角「管理」中取消归档后继续对话",
                                  )
                                : room.mode === "mention"
                                  ? text(
                                      "Type @member or @all to collaborate. You can paste screenshots…",
                                      "输入 @负责人 或 @全员 发起协同，可粘贴截图…",
                                    )
                                  : text(
                                      "Message the room. Use @ to mention a member or paste a screenshot…",
                                      "发消息给群里的负责人，输入 @ 精准点名，支持粘贴截图…",
                                    )
                            }
                            className="block max-h-52 min-h-[26px] w-full resize-none border-0 bg-transparent p-0 text-sm leading-relaxed text-foreground outline-none placeholder:text-placeholder disabled:cursor-not-allowed disabled:opacity-60"
                            value={draft}
                            onChange={(e) => {
                              setDraft(e.target.value);
                              setCursorPos(e.target.selectionStart ?? e.target.value.length);
                            }}
                            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart)}
                            onCompositionStart={() => {
                              composingRef.current = true;
                              setComposing(true);
                            }}
                            onCompositionEnd={() => {
                              composingRef.current = false;
                              setComposing(false);
                            }}
                            onPaste={(e) => {
                              const pastedFiles = Array.from(e.clipboardData.items)
                                .filter((item) => item.kind === "file")
                                .map((item) => item.getAsFile())
                                .filter((f): f is File => Boolean(f));
                              if (pastedFiles.length > 0) {
                                e.preventDefault();
                                void addAttachmentFiles(pastedFiles);
                              }
                            }}
                            onKeyDown={(e) => {
                              if (
                                composingRef.current ||
                                e.nativeEvent.isComposing ||
                                e.nativeEvent.keyCode === 229
                              )
                                return;
                              if (mentionCandidates.length > 0 && !e.shiftKey) {
                                if (e.key === "ArrowDown") {
                                  e.preventDefault();
                                  setMentionIdx((i) => (i + 1) % mentionCandidates.length);
                                  return;
                                }
                                if (e.key === "ArrowUp") {
                                  e.preventDefault();
                                  setMentionIdx(
                                    (i) =>
                                      (i - 1 + mentionCandidates.length) % mentionCandidates.length,
                                  );
                                  return;
                                }
                                if (e.key === "Enter" || e.key === "Tab") {
                                  e.preventDefault();
                                  const picked =
                                    mentionCandidates[mentionIdx] ?? mentionCandidates[0];
                                  if (picked) applyMention(picked.insert);
                                  return;
                                }
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  if (mentionMatch) setMentionDismissedStart(mentionMatch.start);
                                  return;
                                }
                              }
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                void handleSend();
                              }
                            }}
                          />
                        </div>

                        {/* Inner bottom toolbar matching T3 ChatComposer footer */}
                        <div className="flex min-w-0 items-center justify-between gap-2 px-2 pb-2">
                          <div className="flex min-w-0 items-center gap-1">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost-muted"
                              className="size-7 rounded-full"
                              disabled={room.archived || sending}
                              title={text("Add files or images", "添加文件或图片")}
                              aria-label={text("Add attachment", "添加附件")}
                              onClick={() => fileInputRef.current?.click()}
                            >
                              <Paperclip className="size-4" />
                            </Button>

                            {!room.archived && members.length > 0 ? (
                              <Menu>
                                <MenuTrigger
                                  render={
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost-muted"
                                      className="h-7 gap-1 rounded-full px-2 text-xs font-normal"
                                      title={text(
                                        "Mention a member or reference a T3 thread",
                                        "提及成员或引用 T3 线程",
                                      )}
                                    />
                                  }
                                >
                                  <AtSign className="size-3.5" />
                                  <span className="hidden sm:inline">
                                    {text("Mention", "提及")}
                                  </span>
                                </MenuTrigger>
                                <MenuPopup align="start" className="w-56">
                                  <MenuItem
                                    onClick={() => insertQuickMention(text("@all", "@全员"))}
                                  >
                                    <Users className="size-3.5 text-muted-foreground" />
                                    <span>{text("@all", "@全员")}</span>
                                  </MenuItem>
                                  <MenuItem onClick={() => insertQuickMention("@", false)}>
                                    <MessagesSquare className="size-3.5 text-muted-foreground" />
                                    {text("Reference T3 thread", "引用 T3 线程")}
                                  </MenuItem>
                                  {members.map((m) => (
                                    <MenuItem
                                      key={m.id}
                                      onClick={() => insertQuickMention(`@${m.name}`)}
                                    >
                                      <Avatar
                                        appearance={m.avatarAppearance}
                                        icon={m.icon}
                                        color={m.color}
                                        seed={m.id}
                                        size={16}
                                      />
                                      <span className="truncate">{m.name}</span>
                                    </MenuItem>
                                  ))}
                                </MenuPopup>
                              </Menu>
                            ) : null}

                            <Menu>
                              <MenuTrigger
                                render={
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost-muted"
                                    disabled={room.archived}
                                    className="h-7 gap-1 rounded-full px-2.5 text-xs font-normal"
                                    title={ROOM_MODE_LABELS[room.mode].hint}
                                  />
                                }
                              >
                                <span>
                                  {room.mode === "lead" && leadBot
                                    ? text(
                                        `Coordinator · ${leadBot.name}`,
                                        `统筹 · ${leadBot.name}`,
                                      )
                                    : ROOM_MODE_LABELS[room.mode].label}
                                </span>
                                <ChevronDown className="size-3 opacity-65" />
                              </MenuTrigger>
                              <MenuPopup align="start" className="w-60">
                                <MenuRadioGroup
                                  value={room.mode}
                                  onValueChange={(v) => void handleModeChange(v as RoomMode)}
                                >
                                  {(["smart", "mention", "lead"] as const).map((item) => (
                                    <MenuRadioItem key={item} closeOnClick value={item}>
                                      <div className="flex flex-col">
                                        <span className="text-xs font-medium">
                                          {ROOM_MODE_LABELS[item].label}
                                        </span>
                                        <span className="text-[11px] text-muted-foreground">
                                          {ROOM_MODE_LABELS[item].hint}
                                        </span>
                                      </div>
                                    </MenuRadioItem>
                                  ))}
                                </MenuRadioGroup>
                              </MenuPopup>
                            </Menu>
                          </div>

                          {/* Native T3 circular primary Send / Stop button */}
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ComposerSpeechNotice
                              state={speech.state}
                              download={speechDownload}
                              disabled={
                                voiceDisabled ||
                                composing ||
                                (!speech.available && speech.state.errorAction !== "settings")
                              }
                              onStart={() => void speech.start()}
                              onCancel={speech.cancel}
                              onCancelDownload={() => void speech.setup.cancelDownload()}
                              onSkipPostProcessing={speech.skipPostProcessing}
                            />
                            {showWaveform ? (
                              <span
                                className="flex w-16 items-center overflow-hidden"
                                aria-hidden="true"
                              >
                                <ComposerDictationLevel
                                  ownerKey={voiceOwner}
                                  live={speech.state.phase === "recording"}
                                  size="compact"
                                />
                              </span>
                            ) : null}
                            {showMic ? (
                              <ComposerSpeechControls
                                size="compact"
                                floatingStatus
                                state={speech.state}
                                download={speechDownload}
                                shortcutLabel={dictationShortcutLabel}
                                disabled={voiceDisabled || composing || speech.busyElsewhere}
                                onStart={() => void speech.start()}
                                onPrewarm={speech.prewarm}
                                onStop={() => void speech.stop()}
                                onCancel={speech.cancel}
                                onSkipPostProcessing={speech.skipPostProcessing}
                              />
                            ) : null}
                            {showStopPrimary ? (
                              <button
                                type="button"
                                aria-label={text("Stop current generation", "停止当前生成")}
                                title={text("Stop all active members", "停止所有正在运行的成员")}
                                onClick={() => void stopRoom(room.id)}
                                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-control-highlight transition-colors duration-150 hover:bg-destructive active:inset-shadow-control-pressed active:shadow-none"
                              >
                                <Square className="size-3.5 fill-current" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                aria-label={text("Send message", "发送消息")}
                                disabled={
                                  room.archived ||
                                  sending ||
                                  startingTopic ||
                                  speech.blocksSubmission ||
                                  composing ||
                                  !hasSendableContent
                                }
                                onClick={() => void handleSend()}
                                className="relative isolate flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none disabled:hover:scale-100"
                              >
                                <ArrowUp className="size-4 stroke-[2.25]" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  </ComposerSurface.Host>

                  {/* Native T3 bare ContextStrip beneath the composer card: single place for members + status */}
                  {members.length > 0 ? (
                    <ComposerSurface.ContextStrip className="justify-between text-xs">
                      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                        {members.map((m) => {
                          const st = getRoomLaneShellStatus(room, m.id, threadShells);
                          const lane = room.lanes?.[m.id];
                          const activeRun = runtime.activeRuns[m.id];
                          const laneRequest = laneRequests.find(
                            (request) => request.botId === m.id,
                          );
                          const targetThread =
                            laneRequest ??
                            (activeRun
                              ? {
                                  environmentId: activeRun.environmentId,
                                  threadId: activeRun.threadId,
                                }
                              : lane?.environmentId && lane.threadId
                                ? { environmentId: lane.environmentId, threadId: lane.threadId }
                                : null);
                          const statusKind: BotStatusKind =
                            st === "approval"
                              ? "approval"
                              : st === "input"
                                ? "input"
                                : st === "running"
                                  ? "running"
                                  : "idle";
                          const highlightedInDraft = explicitDraftTargetIds.has(m.id);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              disabled={room.archived}
                              title={
                                st === "approval"
                                  ? text(
                                      `${m.name} is awaiting approval. Open request`,
                                      `${m.name} 等待审批，点击前往`,
                                    )
                                  : st === "input"
                                    ? text(
                                        `${m.name} is awaiting a reply. Open request`,
                                        `${m.name} 等待回复，点击前往`,
                                      )
                                    : targetThread
                                      ? text(
                                          `Mention @${m.name} (Shift+click to view work thread)`,
                                          `点击 @${m.name}（Shift+点击查看工作线程）`,
                                        )
                                      : text(`Mention @${m.name}`, `点击 @${m.name}`)
                              }
                              onClick={(e) => {
                                if (
                                  (st === "approval" || st === "input" || e.shiftKey) &&
                                  targetThread
                                ) {
                                  jumpToThread(targetThread.environmentId, targetThread.threadId);
                                } else {
                                  insertQuickMention(`@${m.name}`);
                                }
                              }}
                              className={cn(
                                "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs transition-colors hover:bg-accent/60 hover:text-foreground disabled:cursor-default disabled:opacity-60",
                                (st === "approval" || st === "input") &&
                                  "bg-warning/15 font-medium text-warning-foreground hover:bg-warning/20",
                                highlightedInDraft &&
                                  st !== "approval" &&
                                  st !== "input" &&
                                  "bg-primary/12 font-medium text-primary hover:bg-primary/18 hover:text-primary",
                                st === "running" && !highlightedInDraft && "text-foreground",
                              )}
                            >
                              <Avatar
                                appearance={m.avatarAppearance}
                                icon={m.icon}
                                color={m.color}
                                seed={m.id}
                                size={15}
                                status={statusKind}
                                showStatusBadge={st !== "idle"}
                              />
                              <span className="max-w-28 truncate">{m.name}</span>
                            </button>
                          );
                        })}
                      </div>
                      <span
                        className={cn(
                          "hidden shrink-0 text-[11px] sm:inline",
                          wakePrediction?.kind === "none"
                            ? "text-warning-foreground"
                            : wakePrediction
                              ? "text-foreground/75"
                              : "text-muted-foreground/75",
                        )}
                      >
                        {wakeHintText}
                      </span>
                    </ComposerSurface.ContextStrip>
                  ) : null}
                </ComposerSurface.Shell>
              </div>
            </div>
          </div>
        </div>
      </div>

      {settingsOpen ? (
        <RoomDialog
          bots={bots}
          room={room}
          close={() => setSettingsOpen(false)}
          saved={applyRoomUpdate}
          deleted={() => void navigate({ to: "/" })}
        />
      ) : null}

      <Dialog open={Boolean(lightboxUrl)} onOpenChange={(o) => !o && setLightboxUrl(null)}>
        <DialogPopup className="max-w-4xl border-0 bg-transparent p-2 shadow-none">
          {lightboxUrl ? (
            <img
              src={lightboxUrl}
              alt={text("Image preview", "图片预览")}
              className="max-h-[85vh] w-auto rounded-lg object-contain"
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}

async function downloadRoomAttachment(roomId: string, mediaFile: string, name: string) {
  try {
    const members = getCachedRooms().find((r) => r.id === roomId)?.memberBotIds ?? [];
    const url = URL.createObjectURL(await memberMedia(roomId, mediaFile, members));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  } catch (e) {
    toastManager.add({
      type: "error",
      title: pickLocale("Could not download attachment", "下载附件失败"),
      description: messageOf(e),
    });
  }
}

function RoomAttachmentImage({
  roomId,
  mediaFile,
  name,
  onPreview,
}: {
  roomId: string;
  mediaFile: string;
  name: string;
  onPreview: (url: string) => void;
}) {
  const { text } = useYotileText();
  const [broken, setBroken] = useState(false);
  const [url, setUrl] = useState("");
  useEffect(() => {
    let active = true;
    let objectUrl = "";
    const controller = new AbortController();
    const members = getCachedRooms().find((r) => r.id === roomId)?.memberBotIds ?? [];
    void memberMedia(roomId, mediaFile, members, controller.signal)
      .then((blob) => {
        if (active) {
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
        }
      })
      .catch(() => {
        if (active) setBroken(true);
      });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [roomId, mediaFile]);
  if (!url && !broken)
    return <span>{text("Checking attachment access…", "正在核对附件范围…")}</span>;
  if (broken) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/50 px-2.5 py-1 text-xs text-muted-foreground">
        <ImageOff className="size-3.5 shrink-0" />
        <span className="max-w-44 truncate">{name}</span>
        <span className="text-[10px] opacity-75">
          {text("Available on the originating device only", "仅存于发起本机")}
        </span>
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={name}
      onError={() => setBroken(true)}
      className="max-h-48 max-w-full cursor-pointer rounded-xl object-contain"
      onClick={() => onPreview(url)}
    />
  );
}

function RoomMessageRow({
  roomId,
  message,
  bot,
  members,
  botsById,
  onInspectThread,
  onPreviewImage,
  onQuoteReply,
  onMentionBot,
}: {
  roomId: string;
  message: RoomMessage;
  bot?: BotSummary | undefined;
  members: ReadonlyArray<BotSummary>;
  botsById: ReadonlyMap<string, BotSummary>;
  onInspectThread: (environmentId: string, threadId: string) => void;
  onPreviewImage: (url: string) => void;
  onQuoteReply?: ((message: RoomMessage) => void) | undefined;
  onMentionBot?: ((name: string) => void) | undefined;
}) {
  const { text } = useYotileText();
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    if (!message.text) return;
    void navigator.clipboard
      ?.writeText(message.text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  }

  if (isRoomDivider(message)) {
    return <TopicDivider date={message.createdAt} title={message.text} />;
  }

  if (message.senderType === "system") {
    return (
      <div className="flex justify-center">
        <span className="rounded-full bg-muted/50 px-3 py-1 text-[11px] text-muted-foreground">
          {message.text}
        </span>
      </div>
    );
  }

  if (message.senderType === "human") {
    const { quoteLines, body } = splitHumanQuoteAndBody(message.text);
    const bodyTokens = tokenizeRoomMentions(body, members);
    return (
      <div className="group flex flex-col items-end gap-1">
        <div
          data-user-message-bubble
          className="max-w-[80%] rounded-2xl bg-message px-3.5 py-2.5 text-sm leading-relaxed text-message-foreground"
        >
          {message.attachments?.length ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {message.attachments.map((att) =>
                att.mediaFile && SUPPORTED_IMAGE_MIME.has(att.mimeType) ? (
                  <RoomAttachmentImage
                    key={att.id}
                    roomId={roomId}
                    mediaFile={att.mediaFile}
                    name={att.name}
                    onPreview={onPreviewImage}
                  />
                ) : att.mediaFile ? (
                  <button
                    key={att.id}
                    type="button"
                    onClick={() => {
                      if (att.mediaFile)
                        void downloadRoomAttachment(roomId, att.mediaFile, att.name);
                    }}
                    className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/70 px-2.5 py-1 text-xs hover:bg-background/25"
                    title={att.name}
                  >
                    <FileText className="size-3.5 shrink-0" />
                    <span className="truncate">{att.name}</span>
                  </button>
                ) : (
                  <Badge key={att.id} variant="outline" className="text-[11px]">
                    {att.name}
                  </Badge>
                ),
              )}
            </div>
          ) : null}
          {quoteLines.length > 0 ? (
            <div className="mb-1.5 border-l-2 border-foreground/20 pl-2.5 text-xs text-muted-foreground">
              {quoteLines.map((line, i) => (
                <p key={i} className="line-clamp-2 break-words">
                  {line}
                </p>
              ))}
            </div>
          ) : null}
          {body ? (
            <p className="whitespace-pre-wrap break-words">
              {bodyTokens.map((tok, i) =>
                tok.kind === "text" ? (
                  <span key={i}>{tok.text}</span>
                ) : (
                  <span
                    key={i}
                    className={cn(
                      "rounded px-1 py-0.5 font-medium",
                      tok.kind === "owner"
                        ? "bg-warning/18 text-warning-foreground"
                        : "bg-primary/12 text-primary",
                    )}
                  >
                    {tok.text}
                  </span>
                ),
              )}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 px-1">
          {message.text ? (
            <button
              type="button"
              title={text("Copy", "复制")}
              aria-label={text("Copy message", "复制消息")}
              onClick={handleCopy}
              className="inline-flex cursor-pointer items-center text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
            >
              {copied ? (
                <Check className="size-3 text-success-foreground" />
              ) : (
                <Copy className="size-3" />
              )}
            </button>
          ) : null}
          <span className="text-[10px] tabular-nums text-muted-foreground/70">
            {formatMessageTime(message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  const callsOwner = mentionsOwner(message.text);
  const handoffTargets = (message.mentions ?? [])
    .filter((id) => id !== "all" && id !== message.botId)
    .map((id) => botsById.get(id))
    .filter((b): b is BotSummary => Boolean(b));

  return (
    <div
      className={cn(
        "group flex items-start gap-3",
        callsOwner && "-ml-2.5 border-l-2 border-warning/75 pl-2",
      )}
    >
      <Avatar
        appearance={bot?.avatarAppearance}
        icon={bot?.icon}
        color={bot?.color ?? "#6366f1"}
        seed={message.botId ?? message.senderName}
        size={28}
        className="mt-0.5"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-xs font-medium text-foreground">{message.senderName}</span>
          {bot?.projects.length ? (
            <span className="truncate text-[11px] text-muted-foreground">
              {bot.projects.map((p) => p.name).join(" · ")}
            </span>
          ) : null}
          {callsOwner ? (
            <span className="inline-flex items-center rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning-foreground">
              {text("@owner", "@主人")}
            </span>
          ) : null}
          {handoffTargets.length > 0 ? (
            <span className="inline-flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
              <span aria-hidden>→</span>
              {handoffTargets.map((target, idx) => (
                <button
                  key={target.id}
                  type="button"
                  disabled={!onMentionBot}
                  onClick={() => onMentionBot?.(target.name)}
                  className={cn(
                    "inline-flex items-center text-[11px] text-muted-foreground transition-colors",
                    onMentionBot && "cursor-pointer hover:text-foreground",
                  )}
                >
                  @{target.name}
                  {idx < handoffTargets.length - 1 ? text(", ", "、") : ""}
                </button>
              ))}
            </span>
          ) : null}
          <span className="text-[10px] tabular-nums text-muted-foreground/85">
            {formatMessageTime(message.createdAt)}
          </span>
          <div className="ms-auto flex items-center gap-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            {message.text ? (
              <button
                type="button"
                title={text("Copy text", "复制正文")}
                aria-label={text("Copy message", "复制消息")}
                onClick={handleCopy}
                className="inline-flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
              >
                {copied ? (
                  <Check className="size-3 text-success-foreground" />
                ) : (
                  <Copy className="size-3" />
                )}
              </button>
            ) : null}
            {onQuoteReply ? (
              <button
                type="button"
                title={text(
                  `Quote and mention @${message.senderName}`,
                  `引用并 @${message.senderName}`,
                )}
                aria-label={text(
                  `Quote reply from ${roomSenderLabel(message.senderName, message.senderType)}`,
                  `引用回复 ${roomSenderLabel(message.senderName, message.senderType)}`,
                )}
                onClick={() => onQuoteReply(message)}
                className="inline-flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <Reply className="size-3" />
                {text("Reply", "回复")}
              </button>
            ) : null}
            {message.sourceThread ? (
              <button
                type="button"
                onClick={() =>
                  onInspectThread(
                    message.sourceThread!.environmentId,
                    message.sourceThread!.threadId,
                  )
                }
                className="inline-flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
              >
                {text("View work thread", "查看工作线程")}
                <ArrowUpRight className="size-3" />
              </button>
            ) : null}
          </div>
        </div>
        <ChatMarkdown
          text={message.text}
          cwd={bot?.dir}
          environmentId={message.sourceThread?.environmentId}
        />
      </div>
    </div>
  );
}
