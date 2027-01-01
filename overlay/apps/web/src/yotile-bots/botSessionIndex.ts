import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { OrchestrationV2ThreadReference } from "@t3tools/contracts/orchestrationV2";
import { botIdFromWorkspaceRoot, botProjectId, isBotProject, type BotSummary } from "./client";
import { isRoomLaneThread } from "./rooms";

type IndexedProject = Pick<EnvironmentProject, "id" | "environmentId" | "workspaceRoot">;
type BotProject = Pick<BotSummary, "id" | "environmentId" | "projectId">;

export function isBotSessionCandidate(thread: EnvironmentThreadShell): boolean {
  return !thread.archivedAt && !thread.deletedAt && !isRoomLaneThread(thread.id);
}

function addThread(
  byBot: Map<string, EnvironmentThreadShell[]>,
  botId: string,
  thread: EnvironmentThreadShell,
) {
  const threads = byBot.get(botId);
  if (threads) threads.push(thread);
  else byBot.set(botId, [thread]);
}

function threadRef(thread: EnvironmentThreadShell) {
  return scopeThreadRef(thread.environmentId, thread.id);
}

export function isSessionTurnActive(thread: EnvironmentThreadShell | undefined): boolean {
  // Mirrors the upstream delegated-child predicate without counting rolled-up work.
  return threadRuntimeIsActive(thread?.runtime) && thread?.blockedOnThreadWait !== true;
}

function taskParentRef(
  thread: EnvironmentThreadShell,
  key: string,
  launchedFrom: ReadonlyMap<string, OrchestrationV2ThreadReference | null>,
  missingLaunchOrigins: Map<string, ScopedThreadRef>,
): ScopedThreadRef | null | undefined {
  if (thread.delegatedFrom) return thread.delegatedFrom;
  if (thread.source?.createdBy !== "agent" || thread.source.creationSource !== "mcp") return null;
  const origin = launchedFrom.get(key);
  if (origin === undefined) {
    missingLaunchOrigins.set(key, threadRef(thread));
    return undefined;
  }
  return origin ? scopeThreadRef(origin.environmentId ?? thread.environmentId, origin.threadId) : null;
}

export function indexRunningSessionTasks(
  shells: readonly EnvironmentThreadShell[],
  launchedFrom: ReadonlyMap<string, OrchestrationV2ThreadReference | null>,
  connectedIds: readonly EnvironmentId[],
) {
  const connected = new Set(connectedIds);
  const shellsByKey = new Map(shells.map((shell) => [scopedThreadKey(threadRef(shell)), shell]));
  const missingLaunchOrigins = new Map<string, ScopedThreadRef>();
  const parentKeys = new Set<string>();
  for (const [key, task] of shellsByKey) {
    if (
      !connected.has(task.environmentId) ||
      !isBotSessionCandidate(task) ||
      !isSessionTurnActive(task)
    ) continue;

    const seen = new Set([key]);
    let childKey = key;
    let child = task;
    // An intermediate task may have finished its own turn before its children do.
    while (true) {
      const parent = taskParentRef(child, childKey, launchedFrom, missingLaunchOrigins);
      if (!parent) break;
      const parentKey = scopedThreadKey(parent);
      const shell = shellsByKey.get(parentKey);
      if (!shell || seen.has(parentKey) || !isBotSessionCandidate(shell)) break;
      parentKeys.add(parentKey);
      seen.add(parentKey);
      childKey = parentKey;
      child = shell;
    }
  }
  return { parentKeys, missingLaunchOrigins };
}

function isExternalActivity(thread: EnvironmentThreadShell) {
  return (
    !thread.settledAt &&
    thread.latestRun?.status !== "completed" &&
    (thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.pendingSubagentRequest != null ||
      isThreadWorking(thread))
  );
}

type Request = NonNullable<EnvironmentThreadShell["pendingSubagentRequest"]>;

export function indexBotSessions(
  bots: readonly BotProject[],
  shells: readonly EnvironmentThreadShell[],
  projects: readonly IndexedProject[],
  launchedFrom: ReadonlyMap<string, OrchestrationV2ThreadReference | null> = new Map(),
) {
  const canonicalBotByProject = new Map(bots.map((bot) => [botProjectId(bot.id), bot.id]));
  const boundBotByProject = new Map<string, string | null>();
  const botIdsByWorkspaceId = new Map(bots.map((bot) => [bot.id.toLowerCase(), bot.id]));
  for (const bot of bots) {
    if (bot.environmentId && bot.projectId) {
      const key = scopedProjectKey(scopeProjectRef(bot.environmentId, bot.projectId));
      const previous = boundBotByProject.get(key);
      boundBotByProject.set(key, previous === undefined || previous === bot.id ? bot.id : null);
    }
  }

  const workspaceIdsByProject = new Map<string, string>();
  for (const project of projects) {
    const botId = botIdFromWorkspaceRoot(project.workspaceRoot);
    if (botId) {
      workspaceIdsByProject.set(
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
        botId,
      );
    }
  }

  const shellsByKey = new Map<string, EnvironmentThreadShell>();
  const ownBotByThread = new Map<string, string | null>();
  for (const thread of shells) {
    const key = scopedThreadKey(threadRef(thread));
    shellsByKey.set(key, thread);
    const projectKey = scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    const canonicalBot = canonicalBotByProject.get(thread.projectId);
    const workspaceId = workspaceIdsByProject.get(projectKey);
    if (canonicalBot || isBotProject(thread.projectId)) {
      ownBotByThread.set(key, canonicalBot ?? null);
    } else if (workspaceId) {
      ownBotByThread.set(key, botIdsByWorkspaceId.get(workspaceId) ?? null);
    } else {
      const boundBot = boundBotByProject.get(projectKey);
      if (boundBot !== undefined) ownBotByThread.set(key, boundBot);
    }
  }

  const missingLaunchOrigins = new Map<string, ScopedThreadRef>();
  const owners = new Map(ownBotByThread);
  const hasOwnSessions = [...ownBotByThread.values()].some((owner) => owner !== null);
  const visited = new Set<string>();
  function resolveOwnerBot(ref: ScopedThreadRef): string | null {
    const key = scopedThreadKey(ref);
    if (visited.has(key)) return null;
    const cached = owners.get(key);
    if (cached !== undefined) return cached;
    const thread = shellsByKey.get(key);
    if (!thread || !isBotSessionCandidate(thread)) return null;

    let parent = taskParentRef(thread, key, launchedFrom, missingLaunchOrigins);
    if (parent === undefined) return null;
    if (!parent && thread.lineage?.parentThreadId) {
      const lineageParent = scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId);
      if (shellsByKey.get(scopedThreadKey(lineageParent))?.projectId === thread.projectId) {
        parent = lineageParent;
      }
    }

    visited.add(key);
    const owner = parent ? resolveOwnerBot(parent) : null;
    visited.delete(key);
    owners.set(key, owner);
    return owner;
  }

  const ownSessions = new Map<string, EnvironmentThreadShell[]>();
  const externalThreads = new Map<string, EnvironmentThreadShell[]>();
  const externalOwners = new Map<string, string>();
  for (const [key, thread] of shellsByKey) {
    if (
      !hasOwnSessions ||
      !isBotSessionCandidate(thread) ||
      ownBotByThread.has(key) ||
      !isExternalActivity(thread)
    )
      continue;
    const owner = resolveOwnerBot(threadRef(thread));
    if (owner) externalOwners.set(key, owner);
  }

  // The shell retains only the strongest rolled-up request. Trace its possible sources along
  // the upstream roll-up edges before using it as activity for a Bot.
  const knownRequests = new Map<string, Set<Request>>();
  const blockedRequests = new Map<string, Set<Request>>();
  function traceRequest(
    sourceKey: string,
    source: EnvironmentThreadShell,
    request: Request,
    direct: boolean,
  ) {
    const sourceBot = ownBotByThread.get(sourceKey) ?? externalOwners.get(sourceKey);
    const sourceIsEligible = isBotSessionCandidate(source) && sourceBot !== undefined;
    const seen = new Set([sourceKey]);
    const queue = [source];
    for (const child of queue) {
      const parents: ScopedThreadRef[] = [];
      if (child.delegatedFrom)
        parents.push(
          scopeThreadRef(child.delegatedFrom.environmentId, child.delegatedFrom.threadId),
        );
      if (
        child.lineage?.parentThreadId &&
        (child.lineage.relationshipToParent === "subagent" || child.lineage.sideChat === true)
      ) {
        parents.push(scopeThreadRef(child.environmentId, child.lineage.parentThreadId));
      }
      for (const parent of parents) {
        const key = scopedThreadKey(parent);
        const thread = shellsByKey.get(key);
        if (!thread || seen.has(key)) continue;
        seen.add(key);
        queue.push(thread);
        if (direct) {
          const requests = knownRequests.get(key) ?? new Set<Request>();
          requests.add(request);
          knownRequests.set(key, requests);
        }
        const owner = ownBotByThread.get(key) ?? externalOwners.get(key);
        if (owner && (!sourceIsEligible || owner !== sourceBot)) {
          const requests = blockedRequests.get(key) ?? new Set<Request>();
          requests.add(request);
          blockedRequests.set(key, requests);
        }
      }
    }
  }

  for (const [key, thread] of shellsByKey) {
    if (thread.hasPendingApprovals) traceRequest(key, thread, "approval", true);
    if (thread.hasPendingUserInput) traceRequest(key, thread, "user_input", true);
  }
  for (const [key, thread] of shellsByKey) {
    const request = thread.pendingSubagentRequest;
    if (request && !knownRequests.get(key)?.has(request)) traceRequest(key, thread, request, false);
  }

  for (const [key, thread] of shellsByKey) {
    if (!isBotSessionCandidate(thread)) continue;
    const request = thread.pendingSubagentRequest;
    const activity =
      request && blockedRequests.get(key)?.has(request)
        ? { ...thread, pendingSubagentRequest: null }
        : thread;
    const ownBot = ownBotByThread.get(key);
    if (ownBot) addThread(ownSessions, ownBot, activity);
    const externalBot = externalOwners.get(key);
    if (externalBot && isExternalActivity(activity))
      addThread(externalThreads, externalBot, activity);
  }

  return { ownSessions, externalThreads, missingLaunchOrigins };
}
