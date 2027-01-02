import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { useEffect, useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { environmentThreadShells, threadFamilies } from "~/state/threads";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  readProject,
  readThreadShell,
  readEnvironmentThreadsWithFamily,
  useProjects,
} from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { environmentSummaries } from "~/state/presentation";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "~/state/olderSettledShelf";
import { useUiStateStore } from "~/uiStateStore";
import { botStatus, sessionStatus, type BotStatusKind } from "./BotIdentity";
import {
  indexBotSessions,
  indexRunningSessionTasks,
  isBotSessionCandidate,
  isSessionTurnActive,
} from "./botSessionIndex";
import { botIdFromWorkspaceRoot, botProjectId, botThreadId, type BotSummary } from "./client";
import { isRoomLaneThread } from "./rooms";
import { useEnsureThreadLaunchOrigins, useLaunchOrigins } from "./threadLaunchOrigins";
import { pickLocale } from "./i18n";

export interface SessionTarget {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}

export function isSubordinateBotSession(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "lineage" | "delegatedFrom">,
  delegatedUnderParent?: ReadonlySet<string>,
): boolean {
  if (thread.delegatedFrom || (thread.lineage && !isListedThreadLineage(thread.lineage))) return true;
  return Boolean(
    delegatedUnderParent?.size &&
    delegatedUnderParent.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
}

export function isSessionUnread(
  session: EnvironmentThreadShell,
  localLastVisitedAtById: Readonly<Record<string, string>>,
): boolean {
  const lastVisitedAt = resolveThreadLastVisitedAt(
    session.lastVisitedAt,
    localLastVisitedAtById[scopedThreadKey(scopeThreadRef(session.environmentId, session.id))],
  );
  return hasUnseenCompletion({ ...session, lastVisitedAt });
}

export function sessionRowActivity(
  session: EnvironmentThreadShell | undefined,
  selected: boolean,
  hasRunningTask: boolean,
  localLastVisitedAtById: Readonly<Record<string, string>>,
) {
  const ownTurnActive = isSessionTurnActive(session);
  const rawStatus = sessionStatus(session ?? null);
  // The general working status includes remote roll-ups and parked background waits.
  const turnStatus = rawStatus === "running" && !ownTurnActive ? "idle" : rawStatus;
  const unread =
    !selected &&
    turnStatus === "idle" &&
    session !== undefined &&
    isSessionUnread(session, localLastVisitedAtById);
  const status: BotStatusKind = unread ? "done" : turnStatus;
  return { status, unread, backgroundTaskRunning: hasRunningTask && !ownTurnActive };
}

export function hasBotUnreadSession(
  sessions: readonly EnvironmentThreadShell[],
  localLastVisitedAtById: Readonly<Record<string, string>>,
  activeThread?: { environmentId?: string | undefined; threadId?: string | undefined } | null,
): boolean {
  return sessions.some((session) => {
    if (
      activeThread?.environmentId &&
      activeThread?.threadId &&
      session.environmentId === activeThread.environmentId &&
      session.id === activeThread.threadId
    ) {
      return false;
    }
    return isSessionUnread(session, localLastVisitedAtById);
  });
}

function matchesBotProject(
  bot: BotSummary,
  projectId: ProjectId,
  environmentId?: EnvironmentId,
): boolean {
  if (projectId === botProjectId(bot.id)) return true;
  if (environmentId && environmentId === bot.environmentId && projectId === bot.projectId) {
    return true;
  }
  if (environmentId) {
    const project = readProject({ environmentId, projectId });
    if (botIdFromWorkspaceRoot(project?.workspaceRoot) === bot.id.toLowerCase()) return true;
  }
  return false;
}

function realActivityTimestamp(thread: EnvironmentThreadShell): string {
  if (!thread.latestUserMessageAt && !thread.latestRun) return "";
  return resolveThreadActivityTimestamp(thread) ?? "";
}

const noSessions: readonly EnvironmentThreadShell[] = [];
const noHiddenBots: readonly string[] = [];

export function sortBots<T extends BotSummary>(
  bots: readonly T[],
  ownSessions: ReadonlyMap<string, readonly EnvironmentThreadShell[]>,
): T[] {
  const latestByBot = new Map<string, string>();
  for (const bot of bots) {
    let latest = "";
    for (const t of ownSessions.get(bot.id) ?? noSessions) {
      const stamp = realActivityTimestamp(t);
      if (stamp > latest) latest = stamp;
    }
    latestByBot.set(bot.id, latest);
  }
  return [...bots].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const actA = latestByBot.get(a.id) ?? "";
    const actB = latestByBot.get(b.id) ?? "";
    if (actA !== actB) return actB.localeCompare(actA);
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });
}

type BotActivityCounts = { attention: number; running: number; unread: number };

export function useBotsStatusSummary(
  bots: ReadonlyArray<BotSummary>,
  activeThread?: { environmentId?: string | undefined; threadId?: string | undefined } | null,
  hiddenBotIds: readonly string[] = noHiddenBots,
) {
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useProjects();
  const delegatedUnderParent = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const connectedIds = useConnectedEnvironmentIds();
  const launchedFrom = useLaunchOrigins();
  const { ownSessions, externalThreads, missingLaunchOrigins } = useMemo(
    () => indexBotSessions(bots, shells, projects, launchedFrom),
    [bots, shells, projects, launchedFrom],
  );
  useEnsureThreadLaunchOrigins(missingLaunchOrigins, connectedIds);
  const activeEnvironmentId = activeThread?.environmentId;
  const activeThreadId = activeThread?.threadId;
  return useMemo(() => {
    const hidden = new Set(hiddenBotIds);
    const active = { environmentId: activeEnvironmentId, threadId: activeThreadId };
    const total: BotActivityCounts = { attention: 0, running: 0, unread: 0 };
    const bySpace = new Map<string | null, BotActivityCounts>();
    const statusByBot = new Map<string, BotStatusKind>();
    for (const bot of bots) {
      if (hidden.has(bot.id)) continue;
      const sessions = ownSessions.get(bot.id) ?? noSessions;
      let status: BotStatusKind = botStatus(bot, sessions, externalThreads.get(bot.id));
      if (
        status !== "approval" &&
        status !== "input" &&
        status !== "running" &&
        hasBotUnreadSession(
          sessions.filter((t) => !isSubordinateBotSession(t, delegatedUnderParent)),
          localLastVisitedAtById,
          active,
        )
      ) {
        status = "done";
      }
      statusByBot.set(bot.id, status);
      const activity =
        status === "approval" || status === "input"
          ? "attention"
          : status === "running"
            ? "running"
            : status === "done"
              ? "unread"
              : null;
      if (!activity) continue;
      total[activity]++;
      const key = bot.spaceId ?? null;
      const counts = bySpace.get(key) ?? { attention: 0, running: 0, unread: 0 };
      counts[activity]++;
      bySpace.set(key, counts);
    }
    return { ...total, bySpace, statusByBot, ownSessions };
  }, [
    bots,
    ownSessions,
    externalThreads,
    hiddenBotIds,
    delegatedUnderParent,
    localLastVisitedAtById,
    activeEnvironmentId,
    activeThreadId,
  ]);
}

export function useBotSessions(
  bot: BotSummary,
  includeBackgroundTasks: boolean,
  connectedIds: readonly EnvironmentId[],
) {
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const allSessions = useSortedBotSessions(bot, sessionsForBot(bot, shells));
  const delegatedUnderParent = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const launchedFrom = useLaunchOrigins();
  const tasks = useMemo(
    () =>
      includeBackgroundTasks
        ? indexRunningSessionTasks(shells, launchedFrom, connectedIds)
        : undefined,
    [includeBackgroundTasks, shells, launchedFrom, connectedIds],
  );
  useEnsureThreadLaunchOrigins(tasks?.missingLaunchOrigins, connectedIds);
  const sessions = allSessions.filter((t) => !isSubordinateBotSession(t, delegatedUnderParent));
  return { sessions, backgroundTaskParentKeys: tasks?.parentKeys };
}

export function useBotAllSessions(bot: BotSummary) {
  const allShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  return useSortedBotSessions(bot, sessionsForBot(bot, allShells));
}

function sessionsForBot(bot: BotSummary, shells: readonly EnvironmentThreadShell[]) {
  return shells.filter(
    (t) => isBotSessionCandidate(t) && matchesBotProject(bot, t.projectId, t.environmentId),
  );
}

export function useSortedBotSessions(bot: BotSummary, sessions: readonly EnvironmentThreadShell[]) {
  const connectedIds = useConnectedEnvironmentIds();
  const projectId = bot.projectId ?? ProjectId.make(botProjectId(bot.id));
  const scopeEnvs = new Set<EnvironmentId>(connectedIds);
  if (bot.environmentId) scopeEnvs.add(bot.environmentId);
  for (const session of sessions) scopeEnvs.add(session.environmentId);

  const shelf = useOlderSettledShelf({
    scopes: [...scopeEnvs].map((environmentId) => ({
      environmentId,
      projectIds: [
        environmentId === bot.environmentId ? projectId : ProjectId.make(botProjectId(bot.id)),
      ],
    })),
    expanded: true,
    visibleCount: Number.MAX_SAFE_INTEGER,
  });
  useOlderSettledShelfGrowth(shelf, sessions);

  const rootsKey = JSON.stringify(
    [
      ...new Set(
        sessions.map((t) => JSON.stringify([t.environmentId, t.lineage?.rootThreadId ?? t.id])),
      ),
    ].sort(),
  );
  useEffect(() => {
    const pairs = (JSON.parse(rootsKey) as string[]).map(
      (raw) => JSON.parse(raw) as [EnvironmentId, ThreadId],
    );
    const releases = pairs.map(([envId, id]) => threadFamilies.mount(appAtomRegistry, envId, id));
    return () => {
      for (const release of releases) release();
    };
  }, [rootsKey]);

  return useMemo(
    () =>
      sessions.toSorted((a, b) =>
        (resolveThreadActivityTimestamp(b) ?? "").localeCompare(
          resolveThreadActivityTimestamp(a) ?? "",
        ),
      ),
    [sessions],
  );
}

export function useClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function relativeTime(thread: EnvironmentThreadShell | undefined, now: number) {
  return relativeIsoTime(thread && resolveThreadActivityTimestamp(thread), now);
}

export function relativeIsoTime(stamp: string | null | undefined, now: number) {
  if (!stamp) return "";
  const ms = Date.parse(stamp);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.max(0, Math.floor((now - ms) / 60000));
  if (!minutes) return pickLocale("Just now", "刚刚");
  if (minutes < 60) return minutes + pickLocale("m", "分");
  if (minutes < 1440) return Math.floor(minutes / 60) + pickLocale("h", "小时");
  return Math.floor(minutes / 1440) + pickLocale("d", "天");
}

const sessionKey = (botId: string) => "yotile-bots.session.v2." + botId;
const legacyKey = (bot: BotSummary) =>
  "yotile-bots.session." + (bot.environmentId ?? "local") + "." + bot.id;

export function rememberSession(
  bot: BotSummary,
  threadId: ThreadId,
  environmentId?: EnvironmentId | null,
) {
  if (isRoomLaneThread(threadId)) return;
  const envId = environmentId ?? bot.environmentId;
  if (!envId) return;
  const shell = readThreadShell({ environmentId: envId, threadId });
  const delegatedUnderParent = appAtomRegistry.get(
    environmentThreadShells.delegatedUnderParentAtom,
  );
  if (shell && isSubordinateBotSession(shell, delegatedUnderParent)) return;
  try {
    localStorage.setItem(sessionKey(bot.id), JSON.stringify({ environmentId: envId, threadId }));
  } catch {
    /* Storage can be disabled. */
  }
}

function readRememberedSession(bot: BotSummary): SessionTarget | null {
  try {
    const raw = localStorage.getItem(sessionKey(bot.id));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SessionTarget>;
      if (parsed.environmentId && parsed.threadId) {
        return { environmentId: parsed.environmentId, threadId: parsed.threadId };
      }
    }
    const legacy = localStorage.getItem(legacyKey(bot)) as ThreadId | null;
    if (legacy && bot.environmentId) {
      return { environmentId: bot.environmentId, threadId: legacy };
    }
  } catch {
    /* Ignore malformed storage. */
  }
  return null;
}

async function resolveLiveTarget(
  bot: BotSummary,
  target: SessionTarget,
  connected: ReadonlySet<EnvironmentId>,
): Promise<EnvironmentThreadShell | null> {
  if (connected.size > 0 && !connected.has(target.environmentId)) return null;
  try {
    let shell = readThreadShell(target);
    if (!shell) {
      const family = await readEnvironmentThreadsWithFamily(target.environmentId, target.threadId);
      const raw = family.find((thread) => thread.id === target.threadId);
      if (raw) shell = presentThreadShell(target.environmentId, raw);
    }
    if (
      shell &&
      isBotSessionCandidate(shell) &&
      !isSubordinateBotSession(
        shell,
        appAtomRegistry.get(environmentThreadShells.delegatedUnderParentAtom),
      ) &&
      matchesBotProject(bot, shell.projectId, target.environmentId)
    ) {
      return shell;
    }
  } catch {
    /* Environment may be unreachable; fall back cleanly. */
  }
  return null;
}

function hasSessionActivity(thread: EnvironmentThreadShell) {
  const status = sessionStatus(thread);
  return (
    status === "approval" ||
    status === "input" ||
    status === "running" ||
    (!thread.settledAt && Boolean(realActivityTimestamp(thread)))
  );
}

const toTarget = (thread: EnvironmentThreadShell): SessionTarget => ({
  environmentId: thread.environmentId,
  threadId: thread.id,
});

export async function lastSessionTarget(
  bot: BotSummary,
  { includeMainFallback = true } = {},
): Promise<SessionTarget | null> {
  const connected = new Set(appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom));
  const localLastVisitedAtById = useUiStateStore.getState().threadLastVisitedAtById;

  const delegatedUnderParent = appAtomRegistry.get(
    environmentThreadShells.delegatedUnderParentAtom,
  );
  const liveBotSessions = appAtomRegistry
    .get(environmentThreadShells.threadShellsAtom)
    .filter(
      (t) =>
        isBotSessionCandidate(t) &&
        !isSubordinateBotSession(t, delegatedUnderParent) &&
        matchesBotProject(bot, t.projectId, t.environmentId) &&
        (connected.size === 0 || connected.has(t.environmentId)),
    )
    .sort((a, b) =>
      (resolveThreadActivityTimestamp(b) ?? "").localeCompare(
        resolveThreadActivityTimestamp(a) ?? "",
      ),
    );

  const completionTime = (thread: EnvironmentThreadShell) =>
    thread.source?.latestRunQuiet
      ? (thread.source.lastResultAt?.epochMilliseconds ?? 0)
      : Date.parse(thread.latestRun?.completedAt ?? "");
  const newestUnread = liveBotSessions
    .filter((t) => isSessionUnread(t, localLastVisitedAtById))
    .sort((a, b) => completionTime(b) - completionTime(a))[0];
  if (newestUnread) return toTarget(newestUnread);

  const remembered = readRememberedSession(bot);
  if (remembered) {
    const live = await resolveLiveTarget(bot, remembered, connected);
    if (live) {
      const isMain =
        (live.environmentId === bot.environmentId && live.id === bot.threadId) ||
        live.id === botThreadId(bot.id);
      if (hasSessionActivity(live) || (!isMain && !live.settledAt)) return toTarget(live);
    }
  }

  const recent = liveBotSessions.find(hasSessionActivity);
  if (recent) return toTarget(recent);

  if (includeMainFallback && bot.environmentId && bot.threadId) {
    const main = await resolveLiveTarget(
      bot,
      { environmentId: bot.environmentId, threadId: bot.threadId },
      connected,
    );
    if (main) return toTarget(main);
  }
  return null;
}

export async function lastSession(bot: BotSummary): Promise<ThreadId | null> {
  return (await lastSessionTarget(bot))?.threadId ?? null;
}
