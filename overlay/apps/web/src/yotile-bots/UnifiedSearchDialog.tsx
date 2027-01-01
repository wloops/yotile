import { useEffect, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { Globe, MessagesSquare } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
} from "~/components/ui/command";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { useProjects } from "~/state/entities";
import { useEnvironmentIdentities } from "~/state/environments";
import { useDebouncedValue } from "~/state/queries";
import { environmentThreadShells } from "~/state/threads";
import { Avatar } from "./BotIdentity";
import {
  type BotSummary,
  botIdFromWorkspaceRoot,
  botProjectId,
  botRequest,
  connectedBotForSearch,
  messageOf,
  request,
  setPendingBotTab,
} from "./client";
import { isRoomLaneThread, roomSenderLabel } from "./rooms";
import { pickLocale, useYotileLocale, useYotileText } from "./i18n";

type MemoryHit =
  | {
      kind: "shared_memory";
      spaceId?: string;
      spaceName?: string;
      title: string;
      line: number;
      updatedAt?: string;
    }
  | {
      kind: "bot_memory";
      botId: string;
      botName: string;
      botIcon: string;
      botAvatarAppearance?: BotSummary["avatarAppearance"];
      botColor: string;
      source: "memory" | "state" | "note" | "person";
      sourceLabel: string;
      line: number;
      updatedAt?: string;
    };

type RoomHit = {
  kind: "room_message";
  roomId: string;
  roomName: string;
  messageId: string;
  senderName: string;
  senderType?: string;
  senderBotId: string | null;
  createdAt: string;
};

type WorkspaceHit = (MemoryHit | RoomHit) & { snippet: string; score: number };
type UnifiedSearchResponse = { hits: WorkspaceHit[] };

type SessionHit = {
  kind: "bot_session";
  title: string;
  bot: BotSummary;
  device: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  updatedAt: string;
  score: number;
};

type Hit = WorkspaceHit | SessionHit;

const filters = () =>
  [
    ["all", pickLocale("All", "全部")],
    ["memory", pickLocale("Memory", "记忆")],
    ["rooms", pickLocale("Rooms", "群聊")],
    ["sessions", pickLocale("Bot chats", "Bot 会话")],
  ] as const;
type Filter = ReturnType<typeof filters>[number][0];

function category(hit: Hit): Exclude<Filter, "all"> {
  if (hit.kind === "bot_session") return "sessions";
  return hit.kind === "room_message" ? "rooms" : "memory";
}

function resultTime(hit: Hit) {
  return hit.kind === "room_message" ? hit.createdAt : (hit.updatedAt ?? "");
}

function resultKey(hit: Hit) {
  switch (hit.kind) {
    case "shared_memory":
      return JSON.stringify([hit.kind, hit.spaceId, hit.line]);
    case "bot_memory":
      return JSON.stringify([hit.kind, hit.botId, hit.sourceLabel, hit.line]);
    case "room_message":
      return JSON.stringify([hit.kind, hit.roomId, hit.messageId]);
    case "bot_session":
      return JSON.stringify([hit.kind, hit.environmentId, hit.threadId]);
  }
}

function makeTerms(query: string) {
  const terms = new Set([query, ...(query.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]+/gu) ?? [])]);
  for (const [han] of query.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...han];
    if (chars.length === 1) terms.add(han);
    for (let i = 1; i < chars.length; i++) terms.add(chars.slice(i - 1, i + 1).join(""));
  }
  return [...terms].filter(Boolean);
}

function HighlightedText({ text, terms }: { text: string; terms: readonly string[] }) {
  const matches = terms
    .flatMap((term) => {
      const lengths: number[] = [];
      return findThreadSearchOccurrences(text, term, lengths).map((start, index) => ({
        start,
        end: start + (lengths[index] ?? term.length),
      }));
    })
    .sort((a, b) => a.start - b.start);
  const merged: typeof matches = [];
  for (const match of matches) {
    const last = merged.at(-1);
    if (last && match.start <= last.end) last.end = Math.max(last.end, match.end);
    else merged.push(match);
  }
  let cursor = 0;
  return (
    <>
      {merged.map(({ start, end }) => {
        const before = text.slice(cursor, start);
        cursor = end;
        return (
          <span key={start}>
            {before}
            <mark className="rounded-sm bg-warning/25 text-inherit">{text.slice(start, end)}</mark>
          </span>
        );
      })}
      {text.slice(cursor)}
    </>
  );
}

function searchResultTitle(hit: Hit) {
  switch (hit.kind) {
    case "shared_memory":
      return hit.spaceId && hit.spaceName
        ? pickLocale(
            `${hit.spaceName} · Space shared memory (SHARED.md)`,
            `${hit.spaceName} · 领域共享记忆 (SHARED.md)`,
          )
        : hit.spaceId
          ? hit.title
          : pickLocale("Global shared memory (SHARED.md)", "全局共享记忆 (SHARED.md)");
    case "bot_memory":
      return `${hit.botName} · ${hit.sourceLabel}`;
    case "room_message":
      return [hit.roomName, roomSenderLabel(hit.senderName, hit.senderType)]
        .filter(Boolean)
        .join(" · ");
    case "bot_session":
      return hit.title;
  }
}

function ResultRow({ hit, terms }: { hit: Hit; terms: readonly string[] }) {
  useYotileLocale();
  const title = searchResultTitle(hit);
  let detail: string;
  let icon;
  switch (hit.kind) {
    case "shared_memory":
      detail = hit.snippet;
      icon = <Globe className="size-4" />;
      break;
    case "bot_memory":
      detail = hit.snippet;
      icon = (
        <Avatar
          appearance={hit.botAvatarAppearance}
          icon={hit.botIcon}
          color={hit.botColor}
          seed={hit.botId}
          size={24}
          animate="never"
        />
      );
      break;
    case "room_message":
      detail = hit.snippet;
      icon = <MessagesSquare className="size-4" />;
      break;
    case "bot_session":
      detail = hit.bot.name + " · " + hit.device;
      icon = (
        <Avatar
          appearance={hit.bot.avatarAppearance}
          icon={hit.bot.icon}
          color={hit.bot.color}
          seed={hit.bot.id}
          size={24}
          animate="never"
        />
      );
      break;
  }
  return (
    <>
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/70">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">
          <HighlightedText text={title} terms={terms} />
        </span>
        <span className="line-clamp-2 text-xs text-muted-foreground">
          <HighlightedText text={detail} terms={terms} />
        </span>
      </span>
    </>
  );
}

function useUnifiedSearch({
  query,
  active,
  bots,
  onOpenSharedMemory,
  onAfterSelect,
}: {
  query: string;
  active: boolean;
  bots: readonly BotSummary[];
  onOpenSharedMemory: (spaceId?: string) => void;
  onAfterSelect?: () => void;
}) {
  const navigate = useNavigate();
  const route = useParams({ strict: false });
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useProjects();
  const identities = useEnvironmentIdentities();
  const [response, setResponse] = useState<{
    query: string;
    hits: WorkspaceHit[];
    error?: string;
  }>();
  const normalized = query.trim();
  const debounced = useDebouncedValue(normalized, 180);

  useEffect(() => {
    if (!active || !debounced || normalized !== debounced) return;
    let current = true;
    const actor = connectedBotForSearch(route.botId);
    const path = "/search?q=" + encodeURIComponent(debounced) + "&limit=30";
    const search = actor
      ? botRequest<UnifiedSearchResponse>(actor, path)
      : request<UnifiedSearchResponse>(path);
    void search
      .then(({ hits }) => {
        if (current) setResponse({ query: debounced, hits });
      })
      .catch((error: unknown) => {
        if (current) setResponse({ query: debounced, hits: [], error: messageOf(error) });
      });
    return () => {
      current = false;
    };
  }, [active, debounced, normalized, route.botId]);

  const resultQuery = active && normalized === debounced ? debounced : "";
  const sessions = useMemo(() => {
    if (!resultQuery) return [];
    const q = resultQuery.toLowerCase();
    const botById = new Map(bots.map((bot) => [bot.id.toLowerCase(), bot]));
    const byProjectId = new Map(bots.map((bot) => [botProjectId(bot.id), bot]));
    for (const bot of bots) {
      if (bot.projectId) byProjectId.set(bot.projectId, bot);
    }
    const byWorkspace = new Map<string, BotSummary>();
    for (const project of projects) {
      const bot = botById.get(botIdFromWorkspaceRoot(project.workspaceRoot) ?? "");
      if (bot) byWorkspace.set(project.environmentId + "/" + project.id, bot);
    }
    const labels = new Map(identities.map(({ environmentId, label }) => [environmentId, label]));
    const hits: SessionHit[] = [];
    for (const thread of threads) {
      if (thread.deletedAt || isRoomLaneThread(thread.id)) continue;
      const bot =
        byWorkspace.get(thread.environmentId + "/" + thread.projectId) ??
        byProjectId.get(thread.projectId);
      if (!bot) continue;
      const device = labels.get(thread.environmentId) ?? thread.environmentId.slice(0, 8);
      const title = thread.title.toLowerCase();
      const score =
        title === q
          ? 1
          : title.includes(q)
            ? 0.85
            : bot.name.toLowerCase().includes(q) || device.toLowerCase().includes(q)
              ? 0.6
              : 0;
      if (!score) continue;
      hits.push({
        kind: "bot_session",
        title: thread.title,
        bot,
        device,
        environmentId: thread.environmentId,
        threadId: thread.id,
        updatedAt: thread.updatedAt,
        score,
      });
    }
    return hits
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30);
  }, [bots, identities, projects, resultQuery, threads]);

  const currentResponse = response?.query === resultQuery ? response : undefined;
  const hits: Hit[] = [...(currentResponse?.hits ?? []), ...sessions];
  hits.sort((a, b) => b.score - a.score || resultTime(b).localeCompare(resultTime(a)));
  const terms = makeTerms(resultQuery);

  function select(hit: Hit) {
    onAfterSelect?.();
    switch (hit.kind) {
      case "shared_memory":
        onOpenSharedMemory(hit.spaceId);
        break;
      case "bot_memory": {
        setPendingBotTab("memory");
        // The current editor reads the pending tab only when it mounts.
        if (route.botId === hit.botId) {
          const tab = document.querySelector<HTMLButtonElement>('[data-bot-tab="memory"]');
          if (tab) {
            tab.click();
            setPendingBotTab(null);
          }
        }
        void navigate({ to: "/yotile-bot/$botId", params: { botId: hit.botId } });
        break;
      }
      case "room_message":
        void navigate({
          to: "/yotile-room/$roomId",
          params: { roomId: hit.roomId },
          hash: "message-" + encodeURIComponent(hit.messageId),
        });
        break;
      case "bot_session":
        void navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: hit.environmentId,
            threadId: hit.threadId,
          },
        });
        break;
    }
  }

  return {
    normalized,
    resultQuery,
    currentResponse,
    hits,
    terms,
    select,
    resetResponse: () => setResponse(undefined),
  };
}

const INLINE_SIDEBAR_LIMIT = 6;

export function SidebarUnifiedSearchResults({
  query,
  bots,
  onOpenSharedMemory,
  onOpenFullSearch,
}: {
  query: string;
  bots: readonly BotSummary[];
  onOpenSharedMemory: (spaceId?: string) => void;
  onOpenFullSearch: (query: string) => void;
}) {
  const { text } = useYotileText();
  const { normalized, currentResponse, hits, terms, select } = useUnifiedSearch({
    query,
    active: query.trim().length > 0,
    bots,
    onOpenSharedMemory,
  });
  const pending = Boolean(normalized && !currentResponse);
  if (!normalized || (!pending && hits.length === 0)) return null;
  const shown = hits.slice(0, INLINE_SIDEBAR_LIMIT);

  return (
    <div className="mb-1 border-b border-sidebar-border/60 pb-1.5">
      <div className="flex h-7 items-center justify-between px-2 text-xs font-medium text-sidebar-muted-foreground">
        <span className="truncate">{text("Bots · Memory & Rooms", "Bots · 记忆与群聊")}</span>
        {hits.length > INLINE_SIDEBAR_LIMIT ? (
          <button
            type="button"
            onClick={() => onOpenFullSearch(normalized)}
            className="shrink-0 cursor-pointer text-[11px] font-normal text-sidebar-muted-foreground hover:text-sidebar-foreground"
          >
            {text("All", "全部")} {hits.length} {text(" results", "条")}
          </button>
        ) : hits.length > 0 ? (
          <span className="shrink-0 text-[11px] font-normal tabular-nums opacity-75">
            {hits.length}
          </span>
        ) : null}
      </div>
      {shown.length > 0 ? (
        <div
          className="flex flex-col gap-0.5 px-1.5"
          role="list"
          aria-label={text("Bot search results", "Bots 搜索结果")}
        >
          {shown.map((hit) => {
            const title = searchResultTitle(hit);
            const detail =
              hit.kind === "bot_session" ? `${hit.bot.name} · ${hit.device}` : hit.snippet;
            const icon =
              hit.kind === "shared_memory" ? (
                <Globe className="size-3.5 text-sidebar-muted-foreground" />
              ) : hit.kind === "bot_memory" ? (
                <Avatar
                  appearance={hit.botAvatarAppearance}
                  icon={hit.botIcon}
                  color={hit.botColor}
                  seed={hit.botId}
                  size={18}
                  animate="never"
                />
              ) : hit.kind === "room_message" ? (
                <MessagesSquare className="size-3.5 text-sidebar-muted-foreground" />
              ) : (
                <Avatar
                  appearance={hit.bot.avatarAppearance}
                  icon={hit.bot.icon}
                  color={hit.bot.color}
                  seed={hit.bot.id}
                  size={18}
                  animate="never"
                />
              );
            return (
              <button
                key={resultKey(hit)}
                type="button"
                role="listitem"
                onClick={() => select(hit)}
                className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-sidebar-row-hover"
              >
                <span
                  aria-hidden
                  className="mt-0.5 grid size-5 shrink-0 place-items-center rounded bg-muted/50"
                >
                  {icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-sidebar-foreground">
                    <HighlightedText text={title} terms={terms} />
                  </span>
                  <span className="line-clamp-1 text-[11px] text-sidebar-muted-foreground">
                    <HighlightedText text={detail} terms={terms} />
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="px-2 py-1.5 text-[11px] text-sidebar-muted-foreground">
          {text("Searching Bots…", "正在搜索 Bots…")}
        </p>
      )}
    </div>
  );
}

export function UnifiedSearchDialog({
  open,
  onOpenChange,
  onOpenSharedMemory,
  bots,
  initialQuery = "",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSharedMemory: (spaceId?: string) => void;
  bots: readonly BotSummary[];
  initialQuery?: string;
}) {
  const { text } = useYotileText();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState<Filter>("all");

  useEffect(() => {
    if (open && initialQuery) setQuery(initialQuery);
  }, [open, initialQuery]);

  const { normalized, resultQuery, currentResponse, hits, terms, select, resetResponse } =
    useUnifiedSearch({
      query,
      active: open,
      bots,
      onOpenSharedMemory,
      onAfterSelect: () => changeOpen(false),
    });

  const counts = { all: hits.length, memory: 0, rooms: 0, sessions: 0 };
  for (const hit of hits) counts[category(hit)]++;
  const visible = filter === "all" ? hits : hits.filter((hit) => category(hit) === filter);
  const byKey = new Map(visible.map((hit) => [resultKey(hit), hit]));
  const pending = Boolean(
    normalized && !currentResponse && (filter !== "sessions" || !resultQuery),
  );
  const error = filter === "sessions" ? undefined : currentResponse?.error;

  function changeOpen(next: boolean) {
    onOpenChange(next);
    if (!next) {
      setQuery("");
      setFilter("all");
      resetResponse();
    }
  }

  return (
    <CommandDialog open={open} onOpenChange={changeOpen}>
      <CommandDialogPopup aria-label={text("Search Bots", "搜索 Bots")} className="overflow-hidden">
        <Command items={[...byKey.keys()]} mode="none" value={query} onValueChange={setQuery}>
          <CommandInput
            ref={inputRef}
            aria-label={text("Search query", "搜索关键词")}
            placeholder={text("Search Bot memory, rooms, and chats…", "搜索 Bot 记忆、群聊与会话…")}
            maxLength={256}
          />
          <div
            role="group"
            aria-label={text("Search scope", "搜索范围")}
            className="flex flex-wrap gap-1 border-b border-border/60 px-3 pb-2.5"
          >
            {filters().map(([value, label]) => (
              <Button
                key={value}
                type="button"
                size="xs-pill"
                variant={filter === value ? "secondary" : "ghost-muted"}
                aria-pressed={filter === value}
                onClick={() => {
                  setFilter(value);
                  inputRef.current?.focus();
                }}
              >
                {label} <span className="tabular-nums opacity-75">{counts[value]}</span>
              </Button>
            ))}
          </div>
          <CommandPanel className="flex min-h-0 flex-col">
            {error ? (
              <p role="alert" className="px-4 pt-3 text-xs text-destructive">
                {text("Memory and room search failed: ", "记忆与群聊搜索失败：")}
                {error}
              </p>
            ) : null}
            {visible.length ? (
              <CommandList>
                {(key: string) => {
                  const hit = byKey.get(key);
                  return hit ? (
                    <CommandItem
                      key={key}
                      value={key}
                      onClick={() => select(hit)}
                      className="cursor-pointer"
                    >
                      <ResultRow hit={hit} terms={terms} />
                    </CommandItem>
                  ) : null;
                }}
              </CommandList>
            ) : (
              <p role="status" className="px-4 py-7 text-center text-sm text-muted-foreground">
                {!normalized
                  ? text("Enter a search term", "输入关键词开始搜索")
                  : pending
                    ? text("Searching…", "正在搜索…")
                    : error
                      ? text("No results to display", "暂无可显示的结果")
                      : text("No matches", "没有匹配结果")}
              </p>
            )}
          </CommandPanel>
          <CommandFooter className="justify-start text-xs">
            <KbdGroup>
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              <span>{text("Select", "选择")}</span>
            </KbdGroup>
            <KbdGroup>
              <Kbd>Enter</Kbd>
              <span>{text("Open", "打开")}</span>
            </KbdGroup>
            <KbdGroup>
              <Kbd>Esc</Kbd>
              <span>{text("Close", "关闭")}</span>
            </KbdGroup>
          </CommandFooter>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
