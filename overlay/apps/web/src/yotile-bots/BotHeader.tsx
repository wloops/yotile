import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useAtomValue } from "@effect/atom-react";
import { ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import {
  Archive,
  ArrowLeft,
  Check,
  ChevronDown,
  Folder,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import { titleRegenerationToast } from "~/components/threadTitleRegenerationToast";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { MenuItem, MenuSeparator } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { readProject, useThreadShell, waitForThreadShell } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useUiStateStore } from "~/uiStateStore";
import { cn } from "~/lib/utils";
import { Avatar, botStatusStyles, sessionStatus } from "./BotIdentity";
import {
  botIdFromWorkspaceRoot,
  botProjectId,
  botThreadId,
  messageOf,
  refreshBots,
  useBots,
  type BotSummary,
} from "./client";
import { unwrap, useBindBot } from "./native";
import { UNTITLED_SESSION_TITLE, useCreateBotSession } from "./createBotSession";
import {
  relativeTime,
  rememberSession,
  sessionRowActivity,
  useBotSessions,
  useClock,
} from "./sessions";
import { TopicActions } from "./TopicControls";
import { RoomDialog } from "./RoomDialog";
import { parseRoomLaneThreadId } from "./rooms";
import { ThreadFocusControl } from "./ThreadFocusControl";
import { focusEnvironmentIds, threadFocusLabel, useThreadFocuses } from "./threadFocus";
import { pickLocale, useYotileText } from "./i18n";

export { UNTITLED_SESSION_TITLE } from "./createBotSession";

export function displaySessionTitle(raw: string) {
  const trimmed = raw.trim();
  return trimmed === "" || trimmed === UNTITLED_SESSION_TITLE
    ? pickLocale("New Chat", "新会话")
    : raw;
}

interface SessionDialogTarget {
  mode: "rename" | "archive";
  environmentId: EnvironmentId;
  threadId: ThreadId;
  label: string;
  isCurrent: boolean;
}

interface SessionRowItem {
  id: ThreadId;
  label: string;
  rawTitle: string;
  isMain: boolean;
  shell: EnvironmentThreadShell | undefined;
}

const headerGhostButtonClass =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent !border-transparent !bg-transparent !text-muted-foreground transition-colors hover:!bg-accent hover:!text-foreground data-[pressed]:!bg-accent data-[pressed]:!text-foreground data-[popup-open]:!bg-accent data-[popup-open]:!text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60";

const otherSessionRunningDescription = () =>
  pickLocale("Other chats are running", "有其他会话正在运行");

function isOtherRunningSession(
  session: EnvironmentThreadShell,
  activeEnvId: EnvironmentId,
  threadId: ThreadId,
  connectedIds: readonly EnvironmentId[],
): boolean {
  return (
    (session.environmentId !== activeEnvId || session.id !== threadId) &&
    connectedIds.includes(session.environmentId) &&
    !session.blockedOnThreadWait &&
    // The menu's working state also covers queued runs and provider idle/waiting.
    session.runtime?.status === "running" &&
    sessionStatus(session) === "running"
  );
}

export function useHeaderBot(env: EnvironmentId, project?: ProjectId) {
  const { bots } = useBots();
  if (project == null) return undefined;
  const direct = bots.find(
    (b) => (b.environmentId === env && b.projectId === project) || botProjectId(b.id) === project,
  );
  if (direct) return direct;
  const wsBotId = botIdFromWorkspaceRoot(
    readProject({ environmentId: env, projectId: project })?.workspaceRoot,
  );
  return wsBotId ? bots.find((b) => b.id === wsBotId) : undefined;
}

export interface BotHeaderActions {
  pending: boolean;
  toggle: (() => void) | undefined;
  send: ((text: string) => Promise<void>) | undefined;
}

const distillPrompt = () =>
  [
    pickLocale(
      "Save confirmed decisions, open tasks, and root causes from the current topic.",
      "请沉淀当前话题中已确认的结论、待办和排障根因。",
    ),
    pickLocale(
      "Update active work in STATE.md and append progress to today's memory/YYYY-MM-DD.md.",
      "进行中的工作更新到 STATE.md，过程记录追加到今日 memory/YYYY-MM-DD.md。",
    ),
    pickLocale(
      "Write lasting agreements to ## Learned in MEMORY.md. Never edit ## Pinned.",
      "稳定的长期约定写入 MEMORY.md 的 ## Learned，绝不修改 ## Pinned。",
    ),
    pickLocale(
      "Skip duplicates and unconfirmed details. Briefly report what you saved.",
      "跳过重复或未经确认的内容，简要说明写入结果。",
    ),
  ].join("\n");

export function BotHeader({
  actions,
  environmentId,
  bot,
  threadId,
  title,
  rightPanelOpen,
}: {
  actions?: BotHeaderActions | undefined;
  environmentId?: EnvironmentId;
  rightPanelOpen?: boolean;
  bot: BotSummary;
  threadId: ThreadId;
  title: string;
}) {
  const { text } = useYotileText();
  const navigate = useNavigate();
  const route = useParams({ strict: false });
  const local = useAtomValue(localEnvironmentIdAtom);
  const identities = useEnvironmentIdentities();
  const connectedIds = useConnectedEnvironmentIds();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const { sessions, backgroundTaskParentKeys } = useBotSessions(bot, switcherOpen, connectedIds);
  const now = useClock();
  const createSession = useCreateBotSession();
  const bind = useBindBot();
  const rename = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const regenerateTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const archive = useOrchestrationCommand(threadEnvironment.archive);
  const messages = useMessages();
  const [dialogTarget, setDialogTarget] = useState<SessionDialogTarget | null>(null);
  const [name, setName] = useState("");
  const [inlineRename, setInlineRename] = useState<string | null>(null);
  const inlineCommittedRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const { bots, storageMode } = useBots();
  const laneInfo = parseRoomLaneThreadId(threadId);
  const hasThreadFocus = Boolean(storageMode && storageMode !== "snapshot-follower" && !laneInfo);
  const activeEnvId =
    environmentId ??
    (route.environmentId as EnvironmentId | undefined) ??
    bot.environmentId ??
    local;
  const activeShell = useThreadShell(activeEnvId ? { environmentId: activeEnvId, threadId } : null);
  const showFocus = hasThreadFocus && Boolean(activeEnvId);
  const activeConnected = Boolean(
    activeEnvId && (activeEnvId === local || connectedIds.includes(activeEnvId)),
  );
  const focusFor = useThreadFocuses(
    bot.id,
    focusEnvironmentIds(
      showFocus && activeConnected ? activeEnvId : null,
      connectedIds,
      hasThreadFocus && switcherOpen ? sessions.map((session) => session.environmentId) : [],
    ),
  );
  const activeFocus = activeEnvId ? focusFor(activeEnvId) : undefined;
  const mainThreadId = ThreadId.make(botThreadId(bot.id));
  const isMainSession = (envId: EnvironmentId | null, id: ThreadId) =>
    id === mainThreadId || (envId === bot.environmentId && id === bot.threadId);
  const main = isMainSession(activeEnvId, threadId);
  const isRemote = Boolean(activeEnvId && local && activeEnvId !== local);
  const labelOf = (envId: EnvironmentId) =>
    identities.find((i) => i.environmentId === envId)?.label ?? envId.slice(0, 8);

  useEffect(() => {
    if (activeEnvId) rememberSession(bot, threadId, activeEnvId);
  }, [bot, threadId, activeEnvId]);

  const go = (envId: EnvironmentId, id: ThreadId) =>
    navigate({ to: "/$environmentId/$threadId", params: { environmentId: envId, threadId: id } });

  async function bindLocalAndOpen(force = false) {
    if ((!force && busy) || !local) return;
    setSwitcherOpen(false);
    setBusy(true);
    try {
      const ready = await bind(bot, local);
      const targetThread = ready.threadId;
      if (targetThread) {
        await waitForThreadShell({ environmentId: local, threadId: targetThread });
        await go(local, targetThread);
      }
      await refreshBots();
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  async function createSessionOn(targetEnv: EnvironmentId, explicitProjectId?: ProjectId | null) {
    if (busy) return;
    setSwitcherOpen(false);
    setBusy(true);
    try {
      await createSession(
        bot,
        targetEnv,
        explicitProjectId ?? sessions.find((s) => s.environmentId === targetEnv)?.projectId,
      );
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  async function submitDialog() {
    if (busy || !dialogTarget) return;
    setBusy(true);
    try {
      if (dialogTarget.mode === "rename") {
        const trimmed = name.trim();
        if (!trimmed) return;
        unwrap(
          await rename({
            environmentId: dialogTarget.environmentId,
            input: { threadId: dialogTarget.threadId, title: trimmed },
          }),
          messages,
        );
      } else {
        unwrap(
          await archive({
            environmentId: dialogTarget.environmentId,
            input: { threadId: dialogTarget.threadId },
          }),
          messages,
        );
        if (dialogTarget.isCurrent) {
          if (dialogTarget.environmentId === localEnvId && !localMainId) {
            setDialogTarget(null);
            await bindLocalAndOpen(true);
            return;
          }
          const fallbackThread =
            dialogTarget.environmentId === bot.environmentId && bot.threadId
              ? bot.threadId
              : mainThreadId;
          rememberSession(bot, fallbackThread, dialogTarget.environmentId);
          await go(dialogTarget.environmentId, fallbackThread);
        }
      }
      setDialogTarget(null);
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  function startInlineRename() {
    if (main || busy) return;
    setSwitcherOpen(false);
    inlineCommittedRef.current = false;
    setInlineRename(title.trim() === UNTITLED_SESSION_TITLE ? "" : title);
  }

  async function commitInlineRename(raw: string) {
    if (inlineCommittedRef.current) return;
    inlineCommittedRef.current = true;
    setInlineRename(null);
    const trimmed = raw.trim();
    if (!trimmed || trimmed === title.trim() || !activeEnvId || main) return;
    setBusy(true);
    try {
      unwrap(
        await rename({ environmentId: activeEnvId, input: { threadId, title: trimmed } }),
        messages,
      );
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  function handleInlineRenameKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commitInlineRename(e.currentTarget.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      inlineCommittedRef.current = true;
      setInlineRename(null);
    }
  }

  async function handleRegenerateTitle(
    targetEnvId: EnvironmentId,
    targetThreadId: ThreadId,
    alreadyRegenerating: boolean,
  ) {
    if (busy || alreadyRegenerating) return;
    const result = await regenerateTitle({
      environmentId: targetEnvId,
      input: { threadId: targetThreadId },
    });
    const toast = titleRegenerationToast([result], messages);
    if (toast) toastManager.add(toast);
  }

  const localEnvId = local ?? bot.environmentId;
  const isRegeneratingTitle = !main && activeShell?.titleRegeneration != null;
  const shownTitle = displaySessionTitle(title);
  const localSessions = localEnvId ? sessions.filter((t) => t.environmentId === localEnvId) : [];
  const localMainId =
    (localEnvId === bot.environmentId ? bot.threadId : null) ??
    (localSessions.some((t) => t.id === mainThreadId) ? mainThreadId : null);
  const localMainShell = localSessions.find((t) => t.id === localMainId);
  const localProjectId =
    (localEnvId === bot.environmentId ? bot.projectId : null) ??
    localSessions[0]?.projectId ??
    null;
  const localList: SessionRowItem[] = [
    ...(localMainId
      ? [
          {
            id: localMainId,
            label: hasThreadFocus ? text("Main chat", "主对话") : "Main chat",
            rawTitle: localMainShell?.title ?? bot.name,
            isMain: true,
            shell: localMainShell,
          },
        ]
      : []),
    ...localSessions
      .filter((t) => t.id !== localMainId)
      .map((t) => ({
        id: t.id,
        label: displaySessionTitle(t.title),
        rawTitle: t.title,
        isMain: false,
        shell: t,
      })),
  ];

  const remoteEnvIds = [...new Set(sessions.map((t) => t.environmentId))].filter(
    (envId) => envId !== localEnvId,
  );
  const remoteGroups = remoteEnvIds.map((envId) => {
    const envSessions = sessions.filter((t) => t.environmentId === envId);
    const envMain = envSessions.find((t) => isMainSession(envId, t.id));
    return {
      environmentId: envId,
      projectId: envSessions[0]?.projectId ?? null,
      label: labelOf(envId),
      items: [
        ...(envMain
          ? [
              {
                id: envMain.id,
                label: hasThreadFocus ? text("Main chat", "主对话") : "Main chat",
                rawTitle: envMain.title,
                isMain: true,
                shell: envMain,
              },
            ]
          : []),
        ...envSessions
          .filter((t) => !isMainSession(envId, t.id))
          .map((t) => ({
            id: t.id,
            label: displaySessionTitle(t.title),
            rawTitle: t.title,
            isMain: false,
            shell: t,
          })),
      ] satisfies SessionRowItem[],
    };
  });

  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);

  const renderSessionItem = (envId: EnvironmentId, item: SessionRowItem) => {
    const selected = envId === activeEnvId && item.id === threadId;
    const hasRunningTask =
      backgroundTaskParentKeys?.has(scopedThreadKey(scopeThreadRef(envId, item.id))) ?? false;
    const { status, unread, backgroundTaskRunning } = sessionRowActivity(
      item.shell,
      selected,
      hasRunningTask,
      localLastVisitedAtById,
    );
    const regenerating = !item.isMain && item.shell?.titleRegeneration != null;
    const snapshot = hasThreadFocus ? focusFor(envId) : undefined;
    const rowFocus = snapshot?.focuses.get(item.id);
    const focusLabel =
      rowFocus && rowFocus.mode !== "auto"
        ? threadFocusLabel(
            rowFocus,
            !snapshot?.error && (envId === local || connectedIds.includes(envId)),
          )
        : null;

    return (
      <div
        key={`${envId}:${item.id}`}
        className={cn(
          "group/session relative flex items-center gap-1 rounded-md pr-1 text-sm transition-colors hover:bg-accent/70 focus-within:bg-accent/70",
          selected && "bg-accent/45",
        )}
      >
        <button
          type="button"
          aria-current={selected ? "page" : undefined}
          onClick={() => {
            setSwitcherOpen(false);
            void go(envId, item.id);
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1.5 pl-2 pr-1 text-left outline-none"
        >
          <span className="flex size-3 shrink-0 items-center justify-center">
            <span
              title={botStatusStyles[status][0]()}
              className={cn("size-1.5 rounded-full", botStatusStyles[status][1])}
            />
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 truncate",
                (selected || unread) && "font-medium",
                regenerating && "animate-pulse text-muted-foreground",
              )}
            >
              {item.label}
            </span>
            {item.isMain && hasThreadFocus && (
              <span className="shrink-0 rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
                {text("Default", "默认")}
              </span>
            )}
            {focusLabel && (
              <span
                className={cn(
                  "inline-flex min-w-0 max-w-[45%] shrink-0 items-center gap-0.5 text-[11px] leading-4 text-muted-foreground",
                  rowFocus?.mode === "project" && "rounded bg-muted px-1",
                )}
                title={focusLabel}
              >
                {rowFocus?.mode === "project" && <Folder aria-hidden className="size-3 shrink-0" />}
                <span className="truncate">{focusLabel}</span>
              </span>
            )}
          </span>
          {backgroundTaskRunning && (
            <span className="shrink-0 whitespace-nowrap rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
              {text("Background task running", "后台任务运行中")}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center">
          <span
            className={cn(
              "flex min-w-5 items-center justify-end pr-1",
              !item.isMain &&
                !selected &&
                "group-hover/session:hidden group-focus-within/session:hidden",
            )}
          >
            {selected ? (
              <Check className="size-3.5 shrink-0 text-muted-foreground" />
            ) : unread ? (
              <small className="shrink-0 font-medium text-success-foreground">
                {text("Completed", "已完成")}
              </small>
            ) : (
              <small className="shrink-0 text-muted-foreground tabular-nums">
                {relativeTime(item.shell, now)}
              </small>
            )}
          </span>

          {!item.isMain ? (
            <div className="hidden items-center gap-0.5 group-hover/session:flex group-focus-within/session:flex">
              <button
                type="button"
                title={text("Rename", "重命名")}
                aria-label={text(`Rename ${item.label}`, `重命名 ${item.label}`)}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  setSwitcherOpen(false);
                  setName(item.rawTitle.trim() === UNTITLED_SESSION_TITLE ? "" : item.rawTitle);
                  setDialogTarget({
                    mode: "rename",
                    environmentId: envId,
                    threadId: item.id,
                    label: item.label,
                    isCurrent: selected,
                  });
                }}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
              >
                <Pencil className="size-3" />
              </button>
              <button
                type="button"
                title={
                  regenerating
                    ? text("Generating title…", "正在生成标题…")
                    : text("Regenerate title", "重新生成标题")
                }
                aria-label={text(
                  `Regenerate title for ${item.label}`,
                  `重新生成 ${item.label} 标题`,
                )}
                disabled={busy || regenerating}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleRegenerateTitle(envId, item.id, regenerating);
                }}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
              >
                <RefreshCw className={cn("size-3", regenerating && "animate-spin")} />
              </button>
              <button
                type="button"
                title={text("Archive chat", "归档会话")}
                aria-label={text(`Archive ${item.label}`, `归档 ${item.label}`)}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  setSwitcherOpen(false);
                  setDialogTarget({
                    mode: "archive",
                    environmentId: envId,
                    threadId: item.id,
                    label: item.label,
                    isCurrent: selected,
                  });
                }}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive-foreground disabled:pointer-events-none disabled:opacity-50"
              >
                <Archive className="size-3" />
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  async function distill() {
    if (!actions?.send || busy) return;
    setBusy(true);
    try {
      await actions.send(distillPrompt());
    } catch (error) {
      toastManager.add({ type: "error", title: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  const hasRemoteGroups = remoteGroups.length > 0;
  const otherSessionRunning =
    activeEnvId != null &&
    sessions.some((session) => isOtherRunningSession(session, activeEnvId, threadId, connectedIds));
  const activityDescription = otherSessionRunning ? otherSessionRunningDescription() : undefined;
  const switcherTitle = main
    ? hasThreadFocus
      ? text("Main chat", "主对话")
      : "Main chat"
    : shownTitle;
  const newSessionLabel =
    isRemote && activeEnvId
      ? text(`New chat on ${labelOf(activeEnvId)}`, `在 ${labelOf(activeEnvId)} 新建会话`)
      : text("New Chat", "新建会话");

  return (
    <div
      className={cn(
        "@container/chatbar flex min-w-0 flex-1 items-center gap-1 text-sm [-webkit-app-region:no-drag]",
        // Reserve one gap per native toggle, accounting for the header gutter and titlebar's mr-px.
        rightPanelOpen
          ? "pr-[calc(var(--workspace-titlebar-control-size)+1rem-var(--workspace-gutter))]"
          : "pr-[calc(3*var(--workspace-titlebar-control-size)+1.5rem+1px-var(--workspace-gutter))] wco:pr-[calc(3*var(--workspace-titlebar-control-size)+0.75rem+1px)]",
      )}
    >
      <span className="hidden shrink-0 text-muted-foreground @min-[30rem]/chatbar:inline">
        Bots{" "}
        <span aria-hidden className="ms-1 opacity-45">
          /
        </span>
      </span>
      <button
        type="button"
        onClick={() => void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } })}
        title={bot.name}
        aria-label={bot.name}
        className="flex min-w-7 max-w-[42%] cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/60"
      >
        <Avatar
          appearance={bot.avatarAppearance}
          icon={bot.icon}
          color={bot.color}
          seed={bot.id}
          size={20}
          status={sessionStatus(activeShell)}
          gazeOnHover
        />
        <span className="min-w-0 truncate font-medium text-foreground @max-[11rem]/chatbar:hidden">
          {bot.name}
        </span>
      </button>
      <span aria-hidden className="shrink-0 text-muted-foreground/45">
        /
      </span>
      {laneInfo ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-muted-foreground">
            {title || text("Room thread", "群聊工作线程")}
          </span>
          <button
            type="button"
            aria-label={text("Back to room", "返回群聊")}
            onClick={() =>
              void navigate({ to: "/yotile-room/$roomId", params: { roomId: laneInfo.roomId } })
            }
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ArrowLeft className="size-3.5" />
            <span className="@max-[11rem]/chatbar:hidden">{text("Back to room", "返回群聊")}</span>
          </button>
        </div>
      ) : (
        <div className="flex min-w-7 items-center gap-0.5">
          {inlineRename !== null ? (
            <div className="flex min-w-0 items-center gap-1.5 px-1">
              {isRemote && activeEnvId ? (
                <span className="hidden max-w-28 shrink-0 items-center gap-1 truncate rounded bg-muted @min-[28rem]/chatbar:inline-flex px-1.5 py-0.5 text-[11px] font-medium text-foreground/85">
                  <Monitor className="size-3" />
                  {labelOf(activeEnvId)}
                </span>
              ) : null}
              <input
                autoFocus
                dir="auto"
                aria-label={text("Chat name", "会话名称")}
                placeholder={text("New Chat", "新会话")}
                maxLength={180}
                value={inlineRename}
                onChange={(e) => setInlineRename(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={(e) => void commitInlineRename(e.currentTarget.value)}
                onKeyDown={handleInlineRenameKeyDown}
                className="h-7 w-44 min-w-0 rounded-md bg-accent/40 px-2 text-sm font-normal text-foreground outline-none ring-1 ring-inset ring-ring/60 focus:ring-ring sm:w-60"
              />
            </div>
          ) : (
            <Popover open={switcherOpen} onOpenChange={setSwitcherOpen}>
              <Tooltip disabled={!otherSessionRunning || switcherOpen}>
                <PopoverTrigger
                  render={
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={switcherTitle}
                          title={otherSessionRunning ? undefined : switcherTitle}
                          aria-description={activityDescription}
                          onDoubleClick={(e) => {
                            if (main || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                            if ((e.target as HTMLElement).closest("[data-session-chevron]")) return;
                            startInlineRename();
                          }}
                          className={cn(
                            headerGhostButtonClass,
                            "min-w-0 shrink gap-0.5 px-0.5 text-sm font-normal @min-[23rem]/chatbar:gap-1.5 @min-[23rem]/chatbar:px-1.5",
                          )}
                        />
                      }
                    />
                  }
                >
                  {isRemote && activeEnvId ? (
                    <span className="hidden max-w-28 shrink-0 items-center gap-1 truncate rounded bg-muted @min-[28rem]/chatbar:inline-flex px-1.5 py-0.5 text-[11px] font-medium text-foreground/85">
                      <Monitor className="size-3" />
                      {labelOf(activeEnvId)}
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      "truncate @max-[12rem]/chatbar:hidden",
                      isRegeneratingTitle && "animate-pulse text-muted-foreground",
                    )}
                  >
                    {main && !hasThreadFocus ? (
                      <>
                        <span className="hidden @min-[23rem]/chatbar:inline">Main chat</span>
                        <span className="@min-[23rem]/chatbar:hidden">
                          {text("Main chat", "主聊")}
                        </span>
                      </>
                    ) : (
                      switcherTitle
                    )}
                  </span>
                  <ChevronDown
                    data-session-chevron
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 shrink-0",
                      otherSessionRunning
                        ? "rounded-sm bg-sky-500/15 text-sky-600 dark:text-sky-500"
                        : "opacity-65",
                    )}
                  />
                </PopoverTrigger>
                {otherSessionRunning ? (
                  <TooltipPopup side="bottom" describesTrigger={false}>
                    {activityDescription}
                  </TooltipPopup>
                ) : null}
              </Tooltip>
              <PopoverPopup
                align="start"
                padding="none"
                className="w-76 max-w-[calc(100vw-1rem)] [&>[data-slot=popover-viewport]]:max-h-[min(70vh,var(--available-height))] [&>[data-slot=popover-viewport]]:p-1"
              >
                {hasThreadFocus && (
                  <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    {text("Chat", "会话")}
                  </h2>
                )}
                {localEnvId ? (
                  <div className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs font-medium text-muted-foreground">
                      <span className="flex min-w-0 items-center gap-1.5 truncate">
                        <Monitor className="size-3 shrink-0" />
                        <span className="truncate">
                          {hasRemoteGroups
                            ? text(
                                `Local · ${labelOf(localEnvId)}`,
                                `本机 · ${labelOf(localEnvId)}`,
                              )
                            : labelOf(localEnvId)}
                        </span>
                      </span>
                      {localEnvId === local || localProjectId ? (
                        <button
                          type="button"
                          title={
                            hasRemoteGroups
                              ? text("New local chat", "在本机新建会话")
                              : text("New Chat", "新建会话")
                          }
                          aria-label={
                            hasRemoteGroups
                              ? text("New local chat", "在本机新建会话")
                              : text("New Chat", "新建会话")
                          }
                          disabled={busy}
                          onClick={() => void createSessionOn(localEnvId, localProjectId)}
                          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                        >
                          <Plus className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                    {!localMainId && local ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void bindLocalAndOpen()}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent/70 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Plus className="size-3.5 shrink-0 text-muted-foreground" />
                        <span>
                          {hasThreadFocus
                            ? text("Open main chat", "打开主对话")
                            : localList.length > 0
                              ? text("Create main chat", "创建 Main chat")
                              : text("Connect local chat", "连接本机会话")}
                        </span>
                      </button>
                    ) : null}
                    {localList.map((item) => renderSessionItem(localEnvId, item))}
                  </div>
                ) : null}

                {remoteGroups.map((group) => (
                  <div key={group.environmentId}>
                    {localEnvId ? <div className="my-1 h-px bg-border/70" /> : null}
                    <div className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs font-medium text-muted-foreground">
                        <span className="flex min-w-0 items-center gap-1.5 truncate">
                          <Monitor className="size-3 shrink-0" />
                          <span className="truncate">{group.label}</span>
                        </span>
                        <button
                          type="button"
                          title={text(`New chat on ${group.label}`, `在 ${group.label} 新建会话`)}
                          aria-label={text(
                            `New chat on ${group.label}`,
                            `在 ${group.label} 新建会话`,
                          )}
                          disabled={busy}
                          onClick={() => void createSessionOn(group.environmentId, group.projectId)}
                          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                        >
                          <Plus className="size-3.5" />
                        </button>
                      </div>
                      {group.items.map((item) => renderSessionItem(group.environmentId, item))}
                    </div>
                  </div>
                ))}
              </PopoverPopup>
            </Popover>
          )}

          {activeEnvId && (
            <button
              type="button"
              aria-label={newSessionLabel}
              title={newSessionLabel}
              disabled={busy}
              className={cn(headerGhostButtonClass, "w-7")}
              onClick={() => void createSessionOn(activeEnvId)}
            >
              <Plus className="size-4" />
            </button>
          )}
          {showFocus && activeEnvId && (
            <ThreadFocusControl
              key={bot.id + "/" + activeEnvId + "/" + threadId}
              botId={bot.id}
              target={{ environmentId: activeEnvId, threadId }}
              focus={activeFocus?.focuses.get(threadId)}
              readOnlyMessage={
                activeConnected
                  ? activeFocus?.error
                  : text(
                      "The device hosting this chat is disconnected. Thread focus is read-only.",
                      "会话所属设备未连接，项目焦点只读。",
                    )
              }
              ready={Boolean(activeFocus)}
            />
          )}
        </div>
      )}

      <div className="ms-auto shrink-0">
        <TopicActions
          pending={actions?.pending}
          disabled={busy || !actions?.toggle}
          start={laneInfo ? undefined : () => actions?.toggle?.()}
          distill={actions?.send && !busy ? () => void distill() : undefined}
        >
          {!laneInfo && activeEnvId ? (
            <MenuItem disabled={busy} onClick={() => void createSessionOn(activeEnvId)}>
              <Plus className="size-3.5" />
              {newSessionLabel}
            </MenuItem>
          ) : null}
          {!laneInfo && bots.length > 0 ? (
            <MenuItem onClick={() => setCreatingRoom(true)}>
              <Users className="size-3.5" />
              {text("Create room", "拉群")}
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={() => void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } })}
          >
            <SlidersHorizontal className="size-3.5" />
            {text("Manage", "管理")}
          </MenuItem>
          {!laneInfo && !main && activeEnvId ? (
            <>
              <MenuSeparator />
              <MenuItem disabled={busy} onClick={() => startInlineRename()}>
                <Pencil className="size-3.5" />
                {text("Rename", "重命名")}
              </MenuItem>
              <MenuItem
                disabled={busy || isRegeneratingTitle}
                onClick={() =>
                  void handleRegenerateTitle(activeEnvId, threadId, isRegeneratingTitle)
                }
              >
                <RefreshCw className={cn("size-3.5", isRegeneratingTitle && "animate-spin")} />
                {isRegeneratingTitle
                  ? text("Generating title…", "正在生成标题…")
                  : text("Regenerate title", "重新生成标题")}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  setDialogTarget({
                    mode: "archive",
                    environmentId: activeEnvId,
                    threadId,
                    label: shownTitle,
                    isCurrent: true,
                  })
                }
              >
                <Archive className="size-3.5" />
                {text("Archive chat", "归档会话")}
              </MenuItem>
            </>
          ) : null}
        </TopicActions>
      </div>

      {creatingRoom ? (
        <RoomDialog
          bots={bots}
          preselectBotIds={[bot.id]}
          initialSpaceId={bot.spaceId ?? null}
          close={() => setCreatingRoom(false)}
          saved={(created) =>
            void navigate({ to: "/yotile-room/$roomId", params: { roomId: created.id } })
          }
        />
      ) : null}

      {dialogTarget && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDialogTarget(null);
          }}
        >
          <DialogPopup className="max-w-sm p-5">
            <form
              className="grid gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void submitDialog();
              }}
            >
              <DialogTitle>
                {dialogTarget.mode === "rename"
                  ? text("Rename chat", "重命名会话")
                  : text("Archive this chat?", "归档此会话？")}
              </DialogTitle>
              {dialogTarget.mode === "rename" ? (
                <Input
                  aria-label={text("Chat name", "会话名称")}
                  placeholder={text("New Chat", "新会话")}
                  autoFocus
                  maxLength={180}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  {dialogTarget.isCurrent
                    ? text(
                        `Archiving “${dialogTarget.label}” will return you to the main chat.`,
                        `归档「${dialogTarget.label}」后将返回 Main chat。`,
                      )
                    : text(
                        `Archiving “${dialogTarget.label}” will hide it from the chat list.`,
                        `归档「${dialogTarget.label}」后将从会话列表隐藏。`,
                      )}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDialogTarget(null)}
                >
                  {text("Cancel", "取消")}
                </Button>
                <Button
                  type="submit"
                  variant={dialogTarget.mode === "archive" ? "destructive" : "default"}
                  disabled={busy || (dialogTarget.mode === "rename" && !name.trim())}
                >
                  {text("Confirm", "确认")}
                </Button>
              </div>
            </form>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
