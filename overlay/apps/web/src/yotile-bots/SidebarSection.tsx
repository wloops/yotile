import { useKernelFreezes } from "./KernelFreezes";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { DevicePairingPanel } from "./ManagementPanels";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  Archive,
  ArchiveRestore,
  CheckIcon,
  ChevronDownIcon,
  Cloud,
  Ellipsis,
  Globe,
  LayoutGrid,
  List,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  Type,
  Users,
  Workflow,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "~/components/ui/preview-card";
import { SidebarGroup } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { useProjects, waitForThreadShell, useThreadProjection } from "~/state/entities";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentConnectedWithConfig } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { cn } from "~/lib/utils";
import {
  type Bot,
  type BotSummary,
  type SyncStatus,
  consumeSuppressedMemory,
  getSyncStatus,
  isBotProject,
  matchLocalProjects,
  messageOf,
  refreshBots,
  request,
  setPendingBotTab,
  triggerSync,
  useBots,
} from "./client";
import { useBindBot } from "./native";
import { CreateBot } from "./CreateBot";
import { DeleteBotDialog } from "./DeleteBotDialog";
import { SharedMemoryDialog } from "./SharedMemoryDialog";
import { SyncDialog } from "./SyncDialog";
import { SidebarUnifiedSearchResults, UnifiedSearchDialog } from "./UnifiedSearchDialog";
import { activityDotStyles, Avatar, type BotStatusKind, botStatusStyles } from "./BotIdentity";
import { RoomAvatar } from "./RoomAvatar";
import { loadSidebarPreferences, sidebarPreferenceKey } from "./sidebarPreferences";
import { roomSidebarPreview, stripPreview } from "./sidebarPreview";
import { sidebarEntries } from "./spaces";
import { RoomDialog } from "./RoomDialog";
import {
  type RoomSummary,
  hasRoomUnread,
  refreshRooms,
  updateRoom,
  useRoomReadSeqMap,
  useRooms,
} from "./rooms";
import {
  getRoomLaneShellStatus,
  startRoomLaneWatcher,
  useRoomsRuntimeVersion,
} from "./roomRuntime";
import { registerRoomNavigator, setActiveRoomRoute } from "./roomNotifications";
import {
  isSubordinateBotSession,
  lastSessionTarget,
  relativeIsoTime,
  relativeTime,
  sortBots,
  useBotsStatusSummary,
  useClock,
  useSortedBotSessions,
} from "./sessions";
import { pickLocale, useYotileText } from "./i18n";

const previewQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "yotile-bots:last-message",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

function useBotPreview(bot: BotSummary, sessions: readonly EnvironmentThreadShell[]) {
  const allSessions = useSortedBotSessions(bot, sessions);
  const delegatedUnderParent = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const latest = allSessions.find((t) => !isSubordinateBotSession(t, delegatedUnderParent));
  const envId = latest?.environmentId ?? bot.environmentId;
  const thread = envId && latest ? { environmentId: envId, threadId: latest.id } : null;
  const live = useThreadProjection(thread);
  const query = useEnvironmentQuery(
    thread && envId && latest?.latestUserMessageAt && !live
      ? previewQuery({
          environmentId: envId,
          input: {
            threadId: thread.threadId,
            fields: ["messages"],
            acceptPrunedOffWindowMessages: true,
          },
        })
      : null,
  );
  const refresh = query.refresh;
  useEffect(() => {
    if (latest?.latestUserMessageAt && !live) refresh();
  }, [latest?.latestUserMessageAt, latest?.latestRun?.completedAt, !!live, refresh]);
  const messages = live?.projection.messages ?? query.data?.messages;
  const raw = messages?.findLast(
    (m) => (m.role === "assistant" || m.role === "user") && m.text.trim(),
  )?.text;
  return { latest, text: stripPreview(raw) };
}

function SidebarCard({
  names,
  name,
  label,
  description,
  title,
  active,
  icon,
  open,
  avatar,
  disabled,
  navigationDisabled,
  isRoom,
  preview,
  row,
  children,
}: {
  names: boolean;
  name: string;
  label: string;
  description?: string | undefined;
  title?: string;
  active: boolean;
  icon?: ReactNode;
  open: () => void;
  avatar: ReactNode;
  disabled: boolean;
  navigationDisabled?: boolean;
  isRoom?: boolean;
  preview?: ReactNode;
  row?: { status: BotStatusKind; pinned: boolean; subtitle: string; time: string } | undefined;
  children: ReactNode;
}) {
  const { text } = useYotileText();
  const [menuOpen, setMenuOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const recede =
    !active &&
    row?.status !== "approval" &&
    row?.status !== "input" &&
    row?.status !== "running" &&
    row?.status !== "done";
  const unread =
    row?.status === "done"
      ? isRoom
        ? text("New reply", "新回复")
        : text("Completed", "已完成")
      : "";
  const buttonProps = {
    type: "button" as const,
    onClick: open,
    disabled: disabled || navigationDisabled,
    title,
    "aria-current": active ? ("page" as const) : undefined,
    "aria-label": label,
    "aria-description": row
      ? [description, row.pinned && text("Pinned", "已置顶"), row.time, row.subtitle]
          .filter(Boolean)
          .join(" · ")
      : description,
    className: cn(
      "flex w-full min-w-0 cursor-pointer items-center outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      row
        ? "gap-2 rounded-md px-1.5 py-1 text-start"
        : "h-16 flex-col justify-center gap-1 rounded-[11px] px-1.5",
    ),
  };
  const content = row ? (
    <>
      <span className="grid w-[38px] shrink-0 place-items-center">{avatar}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1">
            <span
              dir="auto"
              className={cn(
                "truncate text-sm leading-tight",
                recede
                  ? "text-sidebar-foreground/80 group-hover/tile:text-sidebar-foreground group-focus-within/tile:text-sidebar-foreground"
                  : "font-medium",
              )}
            >
              {name}
            </span>
            {row.pinned && (
              <Pin
                role="img"
                aria-label={text("Pinned", "已置顶")}
                className="size-3 shrink-0 text-sidebar-muted-foreground/75"
              />
            )}
          </span>
          {(unread || row.time) && (
            <span
              title={unread && row.time ? `${unread} · ${row.time}` : undefined}
              className={cn(
                "shrink-0 text-xs leading-tight tabular-nums",
                unread ? "font-medium text-success-foreground" : "text-sidebar-muted-foreground",
              )}
            >
              {unread || row.time}
            </span>
          )}
        </span>
        <span className="mt-0.5 block pe-6">
          <span
            dir="auto"
            title={row.subtitle}
            className="block truncate text-xs leading-tight text-sidebar-muted-foreground"
          >
            {row.subtitle}
          </span>
        </span>
      </span>
    </>
  ) : (
    <>
      <span className="grid size-8 shrink-0 place-items-center">{avatar}</span>
      {names && (
        <span className="w-full truncate text-center text-[11px] leading-tight font-medium">
          {name}
        </span>
      )}
    </>
  );

  return (
    <div
      data-bots-sidebar-card={isRoom ? "room" : "bot"}
      data-avatar-hover=""
      onContextMenu={(event) => {
        event.preventDefault();
        if (!disabled) {
          setPreviewOpen(false);
          setMenuOpen(true);
        }
      }}
      onKeyDown={(event) => {
        if (disabled || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")))
          return;
        event.preventDefault();
        setPreviewOpen(false);
        setMenuOpen(true);
      }}
      className={cn(
        "group/tile relative min-w-0 text-sidebar-foreground transition-colors",
        row
          ? cn(
              "rounded-md",
              active
                ? "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70"
                : "hover:bg-sidebar-row-hover",
            )
          : cn(
              "rounded-[11px]",
              active
                ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border"
                : "bg-sidebar-foreground/5 hover:bg-sidebar-foreground/[0.08]",
            ),
      )}
    >
      {preview ? (
        <PreviewCard open={previewOpen && !menuOpen} onOpenChange={setPreviewOpen}>
          <PreviewCardTrigger delay={450} render={<button {...buttonProps} />}>
            {content}
          </PreviewCardTrigger>
          <PreviewCardPopup side="right" align="start" sideOffset={10} className="w-56 p-3">
            {preview}
          </PreviewCardPopup>
        </PreviewCard>
      ) : (
        <button {...buttonProps}>{content}</button>
      )}
      {!row && icon && (
        <span className="pointer-events-none absolute top-1.5 right-1.5 text-sidebar-muted-foreground/70 group-hover/tile:opacity-0 group-focus-within/tile:opacity-0">
          {icon}
        </span>
      )}
      <Menu
        open={menuOpen}
        onOpenChange={(open) => {
          setPreviewOpen(false);
          setMenuOpen(open);
        }}
      >
        <MenuTrigger
          render={
            <Button
              type="button"
              size="icon-tiny"
              variant="ghost-muted"
              aria-label={name + text(" actions", " 操作")}
              title={row ? text(`${name} actions`, `${name} 操作`) : undefined}
              disabled={disabled}
              className={cn(
                "absolute opacity-0 group-hover/tile:opacity-100 group-focus-within/tile:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100",
                row ? "end-1.5 bottom-1" : "top-0.5 right-0.5",
              )}
            />
          }
        >
          <Ellipsis className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">{children}</MenuPopup>
      </Menu>
    </div>
  );
}

function BotCard({
  list,
  names,
  bot,
  status,
  sessions,
  open,
  togglePin,
  remove,
  busy,
  connected,
  now,
}: {
  list: boolean;
  names: boolean;
  bot: BotSummary;
  status: BotStatusKind;
  sessions: readonly EnvironmentThreadShell[];
  open: () => void;
  togglePin: () => void;
  remove: (active: boolean) => void;
  busy: boolean;
  connected: boolean;
  now: number;
}) {
  const { text } = useYotileText();
  const navigate = useNavigate();
  const route = useParams({ strict: false });
  const { latest, text: preview } = useBotPreview(bot, sessions);
  const label = botStatusStyles[status][0]();
  const active =
    route.botId === bot.id ||
    sessions.some((t) => t.environmentId === route.environmentId && t.id === route.threadId) ||
    (bot.environmentId !== null &&
      route.environmentId === bot.environmentId &&
      route.threadId === bot.threadId);
  const time = relativeTime(latest, now);
  const previewText = status === "running" ? text("Running…", "运行中…") : preview;
  const subtitle =
    status === "running" || status === "approval" || status === "input"
      ? `${label}…`
      : preview ||
        (status === "draft" || status === "unbound" || status === "missing"
          ? label
          : bot.projects.length
            ? text(`${bot.projects.length} linked projects`, `已关联 ${bot.projects.length} 个项目`)
            : text("Send a message to start a chat", "发送消息开始对话"));

  return (
    <SidebarCard
      row={list ? { status, pinned: Boolean(bot.pinned), subtitle, time } : undefined}
      names={names}
      name={bot.name}
      label={bot.name + " · " + label}
      title={bot.name}
      active={active}
      icon={bot.pinned ? <Pin aria-label={text("Pinned", "已置顶")} className="size-3" /> : null}
      open={open}
      avatar={
        <Avatar
          appearance={bot.avatarAppearance}
          icon={bot.icon}
          color={bot.color}
          seed={bot.id}
          size={list ? 38 : 32}
          status={status}
          gazeOnHover
          showStatusBadge
        />
      }
      disabled={busy}
      navigationDisabled={!connected}
      preview={
        previewText || time ? (
          <>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium">{bot.name}</span>
              <span className="shrink-0 text-muted-foreground">{time || label}</span>
            </div>
            {previewText && (
              <p className="mt-1.5 line-clamp-3 text-xs wrap-anywhere text-muted-foreground">
                {previewText}
              </p>
            )}
          </>
        ) : null
      }
    >
      <MenuItem
        onClick={() => {
          setPendingBotTab("settings");
          void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } });
        }}
      >
        <Settings2 className="size-3.5" />
        {text("Bot settings", "Bot 设置")}
      </MenuItem>
      <MenuItem onClick={togglePin}>
        {bot.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
        {bot.pinned ? text("Unpin", "取消置顶") : text("Pin", "置顶")}
      </MenuItem>
      <MenuItem variant="destructive" onClick={() => remove(active)}>
        <Trash2 className="size-3.5" />
        {text("Delete Bot…", "删除 Bot…")}
      </MenuItem>
    </SidebarCard>
  );
}

function SidebarMenuLabel({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span
        aria-hidden
        className="grid size-4 shrink-0 place-items-center [&>svg]:mx-0! [&>svg]:text-muted-foreground"
      >
        {icon}
      </span>
      <span dir="auto" className="truncate">
        {children}
      </span>
    </span>
  );
}

function SidebarMenuCheckSlot({ children }: { children?: ReactNode }) {
  return (
    <span
      aria-hidden
      className="col-start-2 row-start-1 flex size-4 items-center justify-center"
      data-slot="bots-sidebar-menu-check"
    >
      {children}
    </span>
  );
}

function SidebarMenuCheck() {
  return <CheckIcon className="mx-0! size-4" />;
}

function SidebarMenuCheckboxItem({
  children,
  ...props
}: Pick<ComponentProps<typeof MenuCheckboxItem>, "checked" | "onCheckedChange" | "title"> & {
  children: ReactNode;
}) {
  return (
    <MenuCheckboxItem
      {...props}
      indicatorPlacement="end"
      // Replace only the row content; Base UI still owns checked state and keyboard interaction.
      render={(itemProps, { checked }) => (
        <div {...itemProps}>
          <span className="col-start-1 row-start-1">{children}</span>
          <SidebarMenuCheckSlot>{checked && <SidebarMenuCheck />}</SidebarMenuCheckSlot>
        </div>
      )}
    />
  );
}

function SidebarViewItem({
  value,
  icon,
  children,
}: {
  value: "list" | "tiles";
  icon: ReactNode;
  children: string;
}) {
  return (
    <MenuRadioItem closeOnClick value={value}>
      <span className="grid grid-cols-[minmax(0,1fr)_1rem] items-center gap-3">
        <SidebarMenuLabel icon={icon}>{children}</SidebarMenuLabel>
        <SidebarMenuCheckSlot>
          <MenuRadioItemIndicator>
            <SidebarMenuCheck />
          </MenuRadioItemIndicator>
        </SidebarMenuCheckSlot>
      </span>
    </MenuRadioItem>
  );
}

type Activity = { attention: number; running: number; unread: number };
const noSessions: readonly EnvironmentThreadShell[] = [];
const activityKey = {
  approval: "attention",
  input: "attention",
  running: "running",
  done: "unread",
  idle: null,
} as const;

function ActivityDot({
  bots,
  rooms,
  className,
}: {
  bots?: Activity | undefined;
  rooms?: Activity | undefined;
  className?: string;
}) {
  const { text } = useYotileText();
  const attention = (bots?.attention ?? 0) + (rooms?.attention ?? 0);
  const running = (bots?.running ?? 0) + (rooms?.running ?? 0);
  const unread = (bots?.unread ?? 0) + (rooms?.unread ?? 0);
  if (!(attention || running || unread)) return null;
  const label = [
    attention && attention + text(" awaiting approval or reply", " 等待审批或回复"),
    running && running + text(" running", " 运行中"),
    unread && unread + text(" unread", " 未读"),
  ]
    .filter(Boolean)
    .join(text(", ", "，"));
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "inline-block size-[5px] shrink-0 rounded-full",
        activityDotStyles[attention ? "attention" : running ? "running" : "unread"],
        className,
      )}
    />
  );
}

export function YotileBotsSidebarSection({ searchQuery = "" }: { searchQuery?: string }) {
  const { text } = useYotileText();
  const freezeCount = useKernelFreezes()?.length ?? 0;
  const catalog = useBots();
  const local = useAtomValue(localEnvironmentIdAtom);
  const connected = useEnvironmentConnectedWithConfig(local);
  const serverConfig = useAtomValue(
    local
      ? serverEnvironment.configValueAtom(local)
      : serverEnvironment.configValueAtom("" as never),
  );
  const allProjects = useProjects();
  const navigate = useNavigate();
  const sidebarRoute = useParams({ strict: false });
  const openStorageSettings = () =>
    catalog.storageMode
      ? void navigate({ to: "/yotile-bots/engines", search: { tab: "storage" } })
      : setSyncOpen(true);
  const bind = useBindBot();

  const [pairingOpen, setPairingOpen] = useState(false);
  const [prefs, setPrefs] = useState(loadSidebarPreferences);
  const now = useClock();
  const sectionId = useId();
  const [creating, setCreating] = useState<{ kind: "bot" | "room"; spaceId: string | null } | null>(
    null,
  );
  const [editingRoom, setEditingRoom] = useState<{
    room: RoomSummary;
    confirmDelete: boolean;
  } | null>(null);
  const [deletingBot, setDeletingBot] = useState<{ bot: BotSummary; active: boolean } | null>(null);
  const [showArchivedRooms, setShowArchivedRooms] = useState(false);
  const [shared, setShared] = useState<{ spaceId: string | null } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const [quickSyncing, setQuickSyncing] = useState(false);
  const [quickSyncError, setQuickSyncError] = useState("");
  const quickSyncLock = useRef(false);
  const syncStatusRequest = useRef(0);
  const isSyncing = quickSyncing || syncStatus?.state === "syncing";
  const syncError =
    quickSyncError ||
    (syncStatus?.state === "error" ? syncStatus.lastError || text("Sync error", "同步异常") : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const roomsCatalog = useRooms();
  const roomReadMap = useRoomReadSeqMap();
  const threadShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  useRoomsRuntimeVersion();
  const activeThread =
    typeof sidebarRoute.environmentId === "string" && typeof sidebarRoute.threadId === "string"
      ? { environmentId: sidebarRoute.environmentId, threadId: sidebarRoute.threadId }
      : null;
  const summary = useBotsStatusSummary(catalog.bots, activeThread, prefs.hidden);
  const { ownSessions } = summary;
  const bots = useMemo(() => sortBots(catalog.bots, ownSessions), [catalog.bots, ownSessions]);
  const shownBots = bots.filter((bot) => !prefs.hidden.includes(bot.id));
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  const spaces = catalog.spaces.toSorted((a, b) => a.order - b.order);
  const activeSpaceId = spaces.some((space) => space.id === prefs.activeSpaceId)
    ? prefs.activeSpaceId
    : null;
  const entries = sidebarEntries(shownBots, roomsCatalog.rooms, spaces, activeSpaceId);
  const archivedRooms = roomsCatalog.rooms.filter(
    (room) => room.archived && (!activeSpaceId || room.spaceId === activeSpaceId),
  );
  const roomStatuses = new Map<string, BotStatusKind>();
  const roomActivityBySpace = new Map<string | null, Activity>();
  const roomActivity: Activity = { attention: 0, running: 0, unread: 0 };
  for (const room of roomsCatalog.rooms) {
    if (room.archived) continue;
    const lanes = room.memberBotIds.map((id) => getRoomLaneShellStatus(room, id, threadShells));
    const status =
      (["approval", "input", "running"] as const).find((kind) => lanes.includes(kind)) ??
      (room.id !== sidebarRoute.roomId && hasRoomUnread(room, roomReadMap) ? "done" : "idle");
    roomStatuses.set(room.id, status);
    const activity = activityKey[status];
    if (!activity) continue;
    const key = room.spaceId ?? null;
    const counts = roomActivityBySpace.get(key) ?? { attention: 0, running: 0, unread: 0 };
    counts[activity]++;
    roomActivityBySpace.set(key, counts);
    roomActivity[activity]++;
  }

  useEffect(() => {
    setActiveRoomRoute(typeof sidebarRoute.roomId === "string" ? sidebarRoute.roomId : null);
    return () => setActiveRoomRoute(null);
  }, [sidebarRoute.roomId]);

  useEffect(() => startRoomLaneWatcher(), []);

  useEffect(() => {
    function openSearch(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        !event.shiftKey ||
        (!event.metaKey && !event.ctrlKey) ||
        event.key.toLowerCase() !== "k"
      ) {
        return;
      }
      event.preventDefault();
      setSearchOpen(true);
    }
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, []);

  const recordSyncStatus = useCallback((next: SyncStatus) => {
    ++syncStatusRequest.current;
    setQuickSyncError("");
    setSyncStatus(next);
  }, []);

  const readSyncStatus = useCallback(async () => {
    // A read started before a sync action must not overwrite its result.
    const ticket = quickSyncLock.current ? null : ++syncStatusRequest.current;
    const next = await getSyncStatus();
    if (ticket === syncStatusRequest.current) setSyncStatus(next);
    return next;
  }, []);

  const pullSyncStatus = useCallback(() => {
    if (catalog.root && !quickSyncLock.current) void readSyncStatus().catch(() => {});
  }, [catalog.root, readSyncStatus]);

  useEffect(() => {
    pullSyncStatus();
    window.addEventListener("focus", pullSyncStatus);
    return () => {
      ++syncStatusRequest.current;
      window.removeEventListener("focus", pullSyncStatus);
    };
  }, [pullSyncStatus]);

  const externalSyncing = !quickSyncing && syncStatus?.state === "syncing";
  useEffect(() => {
    if (!externalSyncing) return;
    let stopped = false;
    let timer = window.setTimeout(poll, 2000);
    async function poll() {
      await readSyncStatus().catch(() => {});
      if (!stopped) timer = window.setTimeout(poll, 2000);
    }
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [externalSyncing, readSyncStatus]);

  const matchSignatureRef = useRef("");
  useEffect(() => {
    if (!local || !catalog.root) return;
    const localProjects = allProjects
      .filter(
        (p) =>
          p.environmentId === local &&
          !p.archivedAt &&
          !isBotProject(p.id) &&
          !isScratchProject(p, serverConfig?.scratchWorkspaceRoot ?? null) &&
          !/[\\/]\.t3[\\/]scratch(?:[\\/]|$)/i.test(p.workspaceRoot) &&
          !/^no project$/i.test(p.title.trim()) &&
          p.workspaceRoot !== catalog.root &&
          !p.workspaceRoot.startsWith(catalog.root + "/"),
      )
      .map((p) => ({ id: String(p.id), name: p.title, path: p.workspaceRoot }));
    const hasMissing = catalog.bots.some((b) => b.projects.some((p) => p.missing));
    const sig = JSON.stringify([
      localProjects.map((p) => [p.id, p.path]),
      catalog.bots.map((b) => [b.id, b.projects.map((p) => [p.key, p.missing])]),
    ]);
    if (
      !localProjects.length ||
      (!hasMissing && !matchSignatureRef.current) ||
      sig === matchSignatureRef.current
    ) {
      if (!hasMissing) matchSignatureRef.current = sig;
      return;
    }
    matchSignatureRef.current = sig;
    void matchLocalProjects(localProjects)
      .then((res) => {
        if (res.matched > 0 || res.updated > 0) void refreshBots();
      })
      .catch(() => {});
  }, [local, catalog.root, catalog.bots, allProjects, serverConfig?.scratchWorkspaceRoot]);

  useEffect(() => {
    if (catalog.root && prefs.activeSpaceId && !activeSpaceId) {
      setPrefs((prev) => ({ ...prev, activeSpaceId: null }));
    }
  }, [catalog.root, prefs.activeSpaceId, activeSpaceId]);

  useEffect(() => {
    try {
      localStorage.setItem(sidebarPreferenceKey, JSON.stringify(prefs));
    } catch {
      /* Keep preferences in memory. */
    }
  }, [prefs]);

  async function runQuickSync() {
    if (!syncStatus?.enabled || isSyncing || quickSyncLock.current) return;
    quickSyncLock.current = true;
    ++syncStatusRequest.current;
    setQuickSyncing(true);
    setQuickSyncError("");
    try {
      const next = await triggerSync();
      setSyncStatus(next);
      if (next.state === "error") {
        toastManager.add({
          type: "error",
          title: text("Sync failed", "多机同步失败"),
          description: next.lastError || undefined,
        });
      } else {
        toastManager.add({ type: "success", title: text("Bot data synced", "Bot 数据已同步") });
      }
      void refreshBots();
      void refreshRooms();
    } catch (e) {
      const error = messageOf(e);
      setQuickSyncError(error);
      toastManager.add({
        type: "error",
        title: text("Sync failed", "多机同步失败"),
        description: error,
      });
    } finally {
      quickSyncLock.current = false;
      setQuickSyncing(false);
    }
  }

  function openSharedMemory(spaceId?: string) {
    setShared({ spaceId: spaceId ?? null });
  }

  useEffect(() => {
    return registerRoomNavigator((roomId) => {
      setPrefs((prev) => (prev.collapsed ? { ...prev, collapsed: false } : prev));
      void navigate({ to: "/yotile-room/$roomId", params: { roomId } });
    });
  }, [navigate]);

  async function open(bot: BotSummary) {
    if (busy || !local) return;
    setBusy(true);
    setError("");
    try {
      let target = await lastSessionTarget(bot);
      if (!target) {
        const ready = bot.environmentId && bot.threadId ? bot : await bind(bot, local);
        if (ready.environmentId && ready.threadId) {
          target = { environmentId: ready.environmentId, threadId: ready.threadId };
        }
      }
      if (!target) throw new Error(text("No native chat connected", "尚未连接原生会话"));
      await waitForThreadShell(target);
      await navigate({ to: "/$environmentId/$threadId", params: target });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
      await refreshBots();
    }
  }

  async function togglePin(bot: BotSummary) {
    if (busy) return;
    setBusy(true);
    try {
      const current = await request<Bot>("/" + bot.id);
      await request<Bot>("/" + bot.id, "PATCH", {
        revision: current.revision,
        pinned: !current.pinned,
      });
      await refreshBots();
    } catch (e) {
      toastManager.add({ type: "error", title: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  function revealCreatedCard(spaceId: string | null | undefined) {
    setPrefs((prev) => ({
      ...prev,
      collapsed: false,
      activeSpaceId: prev.activeSpaceId === spaceId ? prev.activeSpaceId : null,
    }));
  }

  function openRoom(roomId: string) {
    void navigate({ to: "/yotile-room/$roomId", params: { roomId } });
  }

  function patchRoom(room: RoomSummary, patch: { pinned?: boolean; archived?: boolean }) {
    void updateRoom(room.id, { ...patch, revision: room.revision }).catch((e) =>
      toastManager.add({ type: "error", title: messageOf(e) }),
    );
  }

  function renderRoom(room: RoomSummary) {
    const members = room.memberBotIds.flatMap((id) => {
      const bot = botsById.get(id);
      return bot ? [bot] : [];
    });
    const status = roomStatuses.get(room.id) ?? "idle";
    const label = botStatusStyles[status][0]();
    return (
      <SidebarCard
        key={"room:" + room.id}
        row={
          prefs.list
            ? {
                status,
                pinned: room.pinned,
                subtitle:
                  status === "approval" || status === "input" || status === "running"
                    ? `${label}…`
                    : roomSidebarPreview(room.lastMessage, room.memberBotIds.length),
                time: relativeIsoTime(room.lastMessage?.createdAt ?? room.updatedAt, now),
              }
            : undefined
        }
        names={prefs.names}
        name={room.name}
        label={text("Room ", "群聊 ") + room.name}
        description={
          status === "done"
            ? text("Unread reply", "有未读回复")
            : status === "idle"
              ? undefined
              : label
        }
        title={[room.name, members.map((bot) => bot.name).join(text(", ", "、"))]
          .filter(Boolean)
          .join(" · ")}
        active={sidebarRoute.roomId === room.id}
        icon={<Users aria-hidden className="size-3" />}
        open={() => openRoom(room.id)}
        avatar={
          <RoomAvatar
            members={members}
            size={prefs.list ? 36 : 32}
            status={status}
            showStatusBadge
          />
        }
        disabled={busy}
        isRoom
      >
        <MenuItem onClick={() => setEditingRoom({ room, confirmDelete: false })}>
          <Settings2 className="size-3.5" />
          {text("Room settings", "群聊设置")}
        </MenuItem>
        {!room.archived && (
          <MenuItem onClick={() => patchRoom(room, { pinned: !room.pinned })}>
            {room.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            {room.pinned ? text("Unpin", "取消置顶") : text("Pin", "置顶")}
          </MenuItem>
        )}
        <MenuItem onClick={() => patchRoom(room, { archived: !room.archived })}>
          {room.archived ? (
            <ArchiveRestore className="size-3.5" />
          ) : (
            <Archive className="size-3.5" />
          )}
          {room.archived ? text("Unarchive", "取消归档") : text("Archive room", "归档群聊")}
        </MenuItem>
        <MenuItem
          variant="destructive"
          onClick={() => setEditingRoom({ room, confirmDelete: true })}
        >
          <Trash2 className="size-3.5" />
          {text("Delete room…", "删除群聊…")}
        </MenuItem>
      </SidebarCard>
    );
  }

  const prevRunningRef = useRef(0);
  useEffect(() => {
    const prev = prevRunningRef.current;
    prevRunningRef.current = summary.running;
    if (prev > summary.running) {
      const id = window.setTimeout(() => void refreshBots(), 600);
      return () => window.clearTimeout(id);
    }
  }, [summary.running]);

  const seenMemoryRef = useRef<
    Map<string, { hash: string | undefined; learned: string | null | undefined }>
  >(new Map());
  useEffect(() => {
    if (!catalog.root) return;
    const seen = seenMemoryRef.current;
    const activeIds = new Set<string>();
    for (const bot of catalog.bots) {
      activeIds.add(bot.id);
      const prev = seen.get(bot.id);
      seen.set(bot.id, { hash: bot.memoryHash, learned: bot.latestLearned });
      if (
        prev?.hash &&
        bot.memoryHash &&
        prev.hash !== bot.memoryHash &&
        bot.latestLearned &&
        bot.latestLearned !== prev.learned &&
        !consumeSuppressedMemory(bot.id, bot.memoryHash)
      ) {
        toastManager.add({
          type: "info",
          title: pickLocale(`${bot.name} saved a new memory`, `${bot.name} 记住了新内容`),
          description: bot.latestLearned,
          actionProps: {
            children: pickLocale("View memory", "查看记忆"),
            onClick: () => {
              setPendingBotTab("memory");
              void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } });
            },
          },
        });
      }
    }
    for (const id of seen.keys()) {
      if (!activeIds.has(id)) seen.delete(id);
    }
  }, [catalog.root, catalog.bots, navigate]);

  useEffect(() => {
    if (!catalog.root || !catalog.bots.length) return;
    const storageKey = "yotile-bots.seen-sleep-runs.v1";
    let seenIds: string[] = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(parsed)) seenIds = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      seenIds = [];
    }
    const seenSet = new Set(seenIds);
    const nowMs = Date.now();
    let changed = false;
    for (const bot of catalog.bots) {
      const notice = bot.latestSleepNotice;
      if (!notice || seenSet.has(notice.id)) continue;
      seenSet.add(notice.id);
      changed = true;
      const endedMs = Date.parse(notice.endedAt);
      if (Number.isFinite(endedMs) && nowMs - endedMs > 48 * 3_600_000) continue;
      const detail = [
        notice.archivedTotal > 0
          ? pickLocale(
              `Archived ${notice.archivedTotal} duplicate or expired memories (recoverable for 30 days)`,
              `已归档 ${notice.archivedTotal} 条重复或到期记忆（30 天内可恢复）`,
            )
          : "",
        notice.purgedArchive > 0
          ? pickLocale(
              `Purged ${notice.purgedArchive} expired archive entries`,
              `清理 ${notice.purgedArchive} 条超期旧归档`,
            )
          : "",
      ]
        .filter(Boolean)
        .join(pickLocale(" · ", "；"));
      if (!detail) continue;
      toastManager.add({
        type: "info",
        title: pickLocale(
          `${bot.name} finished automatic memory cleanup`,
          `${bot.name} 完成了自动睡眠整理`,
        ),
        description: detail,
        actionProps: {
          children: pickLocale("View archive", "查看归档"),
          onClick: () => {
            setPendingBotTab("memory");
            void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } });
          },
        },
      });
    }
    if (changed) {
      try {
        localStorage.setItem(storageKey, JSON.stringify([...seenSet].slice(-100)));
      } catch {
        /* Ignore storage errors. */
      }
    }
  }, [catalog.root, catalog.bots, navigate]);

  const isSidebarSearching = searchQuery.trim().length > 0;
  const cardsClass = cn(
    "grid px-1.5 pb-1",
    prefs.list ? "grid-cols-1 gap-0.5" : "grid-cols-3 gap-1.5",
  );

  return (
    <SidebarGroup role="presentation" className="pb-1">
      {isSidebarSearching ? (
        <SidebarUnifiedSearchResults
          query={searchQuery}
          bots={catalog.bots}
          onOpenSharedMemory={openSharedMemory}
          onOpenFullSearch={(q) => {
            setSearchInitialQuery(q);
            setSearchOpen(true);
          }}
        />
      ) : (
        <>
          <div
            data-bots-sidebar-header
            className="flex h-7 items-center gap-1 px-2 text-xs font-medium text-sidebar-muted-foreground"
          >
            {spaces.length ? (
              <div
                role="group"
                aria-label={text("Filter by space", "领域筛选")}
                className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto whitespace-nowrap py-1 [scrollbar-width:none]"
              >
                {[{ id: null, name: text("All", "全部") }, ...spaces].map((space) => {
                  const selected = space.id === activeSpaceId;
                  return (
                    <button
                      type="button"
                      key={space.id ?? "all"}
                      aria-label={space.name}
                      aria-pressed={selected}
                      onClick={() => setPrefs((prev) => ({ ...prev, activeSpaceId: space.id }))}
                      className={cn(
                        "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                        selected
                          ? "font-medium text-foreground"
                          : "font-normal text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {space.name}
                      {!prefs.collapsed && activeSpaceId !== null && !selected && (
                        <ActivityDot
                          bots={summary.bySpace.get(space.id)}
                          rooms={roomActivityBySpace.get(space.id)}
                          className="mt-0.5 self-start"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span className="min-w-0 flex-1 truncate">Bots</span>
            )}
            {prefs.collapsed && <ActivityDot bots={summary} rooms={roomActivity} />}
            <Menu
              onOpenChange={(open) => {
                if (open) pullSyncStatus();
              }}
            >
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="relative shrink-0"
                    aria-label={text("More Bots & Rooms actions", "更多 Bot 与群聊操作")}
                    aria-description={
                      isSyncing ? text("Syncing Bots", "正在同步 Bot") : syncError || undefined
                    }
                    title={text("More Bots & Rooms actions", "更多 Bot 与群聊操作")}
                  />
                }
              >
                <Ellipsis className="size-3.5" />
                {(isSyncing || syncError) && (
                  <span
                    title={isSyncing ? text("Syncing Bots", "正在同步 Bot") : syncError}
                    className={cn(
                      "absolute top-0.5 right-0.5 size-[5px] rounded-full",
                      isSyncing ? "bg-info motion-safe:animate-pulse" : "bg-warning",
                    )}
                  />
                )}
                {freezeCount > 0 && (
                  <span
                    title={freezeCount + text(" frozen tasks", " 项任务已冻结")}
                    aria-label={freezeCount + text(" frozen tasks", " 项任务已冻结")}
                    className="absolute -top-1 -right-1 rounded-full bg-destructive px-1 text-[9px] text-white"
                  >
                    {freezeCount}
                  </span>
                )}
              </MenuTrigger>
              <MenuPopup align="end" className="w-56">
                <MenuGroup>
                  <MenuGroupLabel>{text("View", "视图")}</MenuGroupLabel>
                  <MenuRadioGroup
                    aria-label={text("View", "视图")}
                    value={prefs.list ? "list" : "tiles"}
                    onValueChange={(value) =>
                      setPrefs((prev) => ({ ...prev, list: value === "list" }))
                    }
                  >
                    <SidebarViewItem value="list" icon={<List className="size-3.5" />}>
                      {text("List View", "列表")}
                    </SidebarViewItem>
                    <SidebarViewItem value="tiles" icon={<LayoutGrid className="size-3.5" />}>
                      {text("Tile View", "磁贴")}
                    </SidebarViewItem>
                  </MenuRadioGroup>
                  {!prefs.list && (
                    <SidebarMenuCheckboxItem
                      checked={prefs.names}
                      onCheckedChange={(names) => setPrefs((prev) => ({ ...prev, names }))}
                    >
                      <SidebarMenuLabel icon={<Type className="size-3.5" />}>
                        {text("Show Names", "显示名称")}
                      </SidebarMenuLabel>
                    </SidebarMenuCheckboxItem>
                  )}
                </MenuGroup>
                <MenuSeparator />
                {!catalog.storageMode && syncStatus?.enabled && (
                  <MenuItem disabled={isSyncing} onClick={() => void runQuickSync()}>
                    <SidebarMenuLabel
                      icon={
                        <RefreshCw
                          className={cn("size-3.5", isSyncing && "motion-safe:animate-spin")}
                        />
                      }
                    >
                      {isSyncing ? text("Syncing…", "同步中…") : text("Sync Now", "立即同步")}
                    </SidebarMenuLabel>
                  </MenuItem>
                )}
                <MenuItem onClick={openStorageSettings}>
                  <SidebarMenuLabel icon={<Cloud className="size-3.5" />}>
                    {text("Storage & Sync", "存储与多设备同步")}
                  </SidebarMenuLabel>
                </MenuItem>
                <MenuItem onClick={() => openSharedMemory()}>
                  <SidebarMenuLabel icon={<Globe className="size-3.5" />}>
                    {text("Shared Memory & Spaces", "共享记忆与领域管理")}
                  </SidebarMenuLabel>
                </MenuItem>
                <MenuItem onClick={() => void navigate({ to: "/yotile-bots/engines" })}>
                  <SidebarMenuLabel icon={<Workflow className="size-3.5" />}>
                    {text("System Settings", "系统设置")}
                    {freezeCount > 0 && " · " + freezeCount + text(" frozen", " 项冻结")}
                  </SidebarMenuLabel>
                </MenuItem>
                {bots.length > 0 && <MenuSeparator />}
                {bots.length > 0 && (
                  <MenuGroup>
                    <MenuGroupLabel>{text("Show or hide Bots", "显示/隐藏 Bot")}</MenuGroupLabel>
                    {bots.map((bot) => (
                      <SidebarMenuCheckboxItem
                        key={bot.id}
                        title={bot.name}
                        checked={!prefs.hidden.includes(bot.id)}
                        onCheckedChange={(visible) =>
                          setPrefs((prev) => ({
                            ...prev,
                            hidden: visible
                              ? prev.hidden.filter((id) => id !== bot.id)
                              : [...prev.hidden, bot.id],
                          }))
                        }
                      >
                        <SidebarMenuLabel
                          icon={
                            <Avatar
                              appearance={bot.avatarAppearance}
                              icon={bot.icon}
                              color={bot.color}
                              seed={bot.id}
                              size={16}
                            />
                          }
                        >
                          {bot.name}
                        </SidebarMenuLabel>
                      </SidebarMenuCheckboxItem>
                    ))}
                  </MenuGroup>
                )}
              </MenuPopup>
            </Menu>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="shrink-0"
                    aria-label={text("New", "新建")}
                    title={text("New", "新建")}
                  />
                }
              >
                <Plus className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end" width="content">
                <MenuItem
                  disabled={!local || !connected || !catalog.root || busy}
                  onClick={() => setCreating({ kind: "bot", spaceId: activeSpaceId })}
                >
                  <Plus className="size-3.5" />
                  {text("New Bot", "新建 Bot")}
                </MenuItem>
                <MenuItem
                  disabled={!catalog.root || bots.length === 0 || busy}
                  onClick={() => setCreating({ kind: "room", spaceId: activeSpaceId })}
                >
                  <Users className="size-3.5" />
                  {text("New Room", "新建群聊")}
                </MenuItem>
                <MenuItem onClick={() => setPairingOpen(true)}>
                  {text("Pair local device", "本机设备配对")}
                </MenuItem>
              </MenuPopup>
            </Menu>
            <button
              type="button"
              aria-label={
                prefs.collapsed
                  ? text("Expand Bots & Rooms", "展开 Bots 与群聊")
                  : text("Collapse Bots & Rooms", "折叠 Bots 与群聊")
              }
              aria-expanded={!prefs.collapsed}
              aria-controls={sectionId}
              onClick={() => setPrefs((prev) => ({ ...prev, collapsed: !prev.collapsed }))}
              className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3 transition-transform motion-reduce:transition-none",
                  prefs.collapsed && "-rotate-90",
                )}
              />
            </button>
          </div>

          {(error || catalog.error || roomsCatalog.error) && (
            <p role="alert" className="px-2.5 pb-1 text-xs text-muted-foreground">
              {error || catalog.error || roomsCatalog.error}{" "}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-foreground"
                onClick={() => {
                  setError("");
                  void refreshBots();
                  void refreshRooms();
                }}
              >
                {text("Refresh", "刷新")}
              </button>
            </p>
          )}

          <div id={sectionId} hidden={prefs.collapsed}>
            {!prefs.collapsed && (
              <>
                <div
                  role="group"
                  aria-label={text("Bots & Rooms", "Bots 与群聊")}
                  className={cardsClass}
                >
                  {entries.map((entry) =>
                    entry.kind === "room" ? (
                      renderRoom(entry.room)
                    ) : (
                      <BotCard
                        list={prefs.list}
                        names={prefs.names}
                        key={"bot:" + entry.bot.id}
                        bot={entry.bot}
                        status={summary.statusByBot.get(entry.bot.id) ?? "idle"}
                        sessions={ownSessions.get(entry.bot.id) ?? noSessions}
                        open={() => void open(entry.bot)}
                        togglePin={() => void togglePin(entry.bot)}
                        remove={(active) => setDeletingBot({ bot: entry.bot, active })}
                        busy={busy}
                        connected={Boolean(local && connected)}
                        now={now}
                      />
                    ),
                  )}
                </div>
                {archivedRooms.length > 0 && (
                  <>
                    <button
                      type="button"
                      aria-expanded={showArchivedRooms}
                      onClick={() => setShowArchivedRooms((prev) => !prev)}
                      className="flex w-full cursor-pointer items-center gap-1 rounded px-2 py-1 text-[11px] text-sidebar-muted-foreground hover:text-sidebar-foreground"
                    >
                      <Archive className="size-3" />
                      {text("Archived (", "已归档 (")}
                      {archivedRooms.length})
                      <ChevronDownIcon
                        className={cn("ml-auto size-3", !showArchivedRooms && "-rotate-90")}
                      />
                    </button>
                    {showArchivedRooms && (
                      <div
                        role="group"
                        aria-label={text("Archived rooms", "已归档群聊")}
                        className={cn(cardsClass, "opacity-75")}
                      >
                        {archivedRooms.map(renderRoom)}
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}

      {creating?.kind === "bot" && local && (
        <CreateBot
          environmentId={local}
          initialSpaceId={creating.spaceId}
          close={() => setCreating(null)}
          created={async (bot) => {
            revealCreatedCard(bot.spaceId);
            await open(bot);
          }}
        />
      )}
      {creating?.kind === "room" && (
        <RoomDialog
          bots={bots}
          initialSpaceId={creating.spaceId}
          close={() => setCreating(null)}
          saved={(room) => {
            revealCreatedCard(room.spaceId);
            openRoom(room.id);
          }}
        />
      )}
      {editingRoom && (
        <RoomDialog
          bots={bots}
          room={editingRoom.room}
          initialConfirmDelete={editingRoom.confirmDelete}
          close={() => setEditingRoom(null)}
          deleted={() => {
            if (sidebarRoute.roomId === editingRoom.room.id) void navigate({ to: "/" });
          }}
        />
      )}
      {deletingBot && (
        <DeleteBotDialog
          bot={deletingBot.bot}
          revision={deletingBot.bot.revision}
          close={() => setDeletingBot(null)}
          deleted={() => {
            if (deletingBot.active) void navigate({ to: "/" });
          }}
        />
      )}
      <Dialog open={pairingOpen} onOpenChange={setPairingOpen}>
        <DialogPopup className="max-w-md space-y-3 p-5">
          <DialogTitle>{text("Pair local device", "本机设备配对")}</DialogTitle>
          <DevicePairingPanel embedded />
        </DialogPopup>
      </Dialog>
      <UnifiedSearchDialog
        bots={catalog.bots}
        open={searchOpen}
        initialQuery={searchInitialQuery}
        onOpenChange={(next) => {
          setSearchOpen(next);
          if (!next) setSearchInitialQuery("");
        }}
        onOpenSharedMemory={openSharedMemory}
      />
      <SyncDialog
        open={syncOpen}
        onOpenChange={setSyncOpen}
        onStatusChange={recordSyncStatus}
        readStatus={readSyncStatus}
        quickSyncError={quickSyncError}
        status={syncStatus}
        quickSyncing={quickSyncing}
      />
      <SharedMemoryDialog
        open={shared !== null}
        initialSpaceId={shared?.spaceId ?? null}
        onOpenSync={openStorageSettings}
        onOpenChange={(open) => {
          if (!open) setShared(null);
        }}
      />
    </SidebarGroup>
  );
}
