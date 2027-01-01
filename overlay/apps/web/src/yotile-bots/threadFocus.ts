import { useEffect, useSyncExternalStore } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { BotRequestError, botRequest, messageOf, subscribeIdentityChanges } from "./client";
import type { SessionTarget } from "./sessions";
import { pickLocale } from "./i18n";

export type FocusSelection = { mode: "auto" | "none" } | { mode: "project"; projectId: string };

export interface ThreadFocus {
  hostId: string;
  botId: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  mode: FocusSelection["mode"];
  projectId: string | null;
  version: number;
  updatedAt: number;
  updatedBy: string;
  accessible?: boolean;
  projectName?: string | null;
}

interface FocusSnapshot {
  focuses: ReadonlyMap<ThreadId, ThreadFocus>;
  readVersion: number;
  hostId?: string;
  error?: string;
}

let cache = new Map<string, FocusSnapshot>();
const pending = new Map<string, Promise<void>>();
const queue: (() => void)[] = [];
const maxConcurrentReads = 4;
let activeReads = 0;
const listeners = new Set<() => void>();
const keyOf = (botId: string, environmentId: EnvironmentId) =>
  JSON.stringify([botId, environmentId]);
const endpoint = (botId: string) => "/" + encodeURIComponent(botId) + "/thread-focus";
let identityVersion = 0;

function notify() {
  for (const listener of listeners) listener();
}

const getSnapshot = () => cache;

function publish(key: string, snapshot: FocusSnapshot) {
  cache = new Map(cache).set(key, snapshot);
  notify();
}

subscribeIdentityChanges(() => {
  identityVersion++;
  cache = new Map();
  pending.clear();
  notify();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function threadFocusError(error: unknown) {
  if (error instanceof BotRequestError) {
    if (error.code === "HUB_OFFLINE_READ_ONLY" || error.message === "HUB_OFFLINE_READ_ONLY") {
      return pickLocale(
        "The Hub is offline. Thread focus is read-only. Try again when connected.",
        "Hub 离线，项目焦点暂时只读。连接恢复后可重试。",
      );
    }
    if (error.code === "THREAD_FOCUS_HOST_UNVERIFIED")
      return pickLocale(
        "Could not verify the chat host. Check device pairing, connectivity, and access.",
        "无法确认会话归属。请检查设备配对、连接或授权状态。",
      );
    if (error.code === "THREAD_FOCUS_HOST_REVOKED")
      return pickLocale(
        "The host device was revoked. Thread focus is read-only.",
        "会话所属设备已撤销，项目焦点只读。",
      );
    if (error.code === "THREAD_FOCUS_HOST_OFFLINE")
      return pickLocale(
        "The host device cannot verify the workspace right now. Thread focus is read-only.",
        "会话所属设备暂时无法核验工作区，项目焦点只读。",
      );
    if (error.code === "THREAD_FOCUS_READ_ONLY")
      return error.message + pickLocale(". Thread focus is read-only.", "，无法修改项目焦点。");
    if (error.status === 401)
      return pickLocale(
        "Thread focus requires valid credentials. Pair the device again or connect the Bot.",
        "项目焦点需要有效凭据。请重新配对设备或连接 Bot。",
      );
    if (error.status === 403)
      return (
        pickLocale("You lack permission to set this thread focus.", "没有权限设置此项目焦点。") +
        (error.message ? " " + error.message : "")
      );
    if (error.status === 409)
      return error.code === "VERSION_CONFLICT"
        ? pickLocale(
            "The chat or project changed. Refresh and try again.",
            "会话或项目状态已变化。请刷新后重试。",
          )
        : error.message;
    if (error.status === 503)
      return (
        error.message ||
        pickLocale(
          "Could not verify the chat or project. Try again later.",
          "暂时无法核验会话或项目状态，请稍后重试。",
        )
      );
  }
  return messageOf(error);
}

export function isThreadFocusReadOnly(error: unknown) {
  return (
    error instanceof BotRequestError &&
    (error.status === 401 || error.status === 503 || error.code === "THREAD_FOCUS_READ_ONLY")
  );
}

export const noProjectFocusLabel = () => pickLocale("Unlinked", "不关联项目");

export function threadFocusLabel(focus: ThreadFocus | undefined, canShowProject: boolean) {
  if (focus?.mode === "project") {
    if (!canShowProject) return pickLocale("Locked project", "已锁定项目");
    return focus.accessible
      ? (focus.projectName ?? pickLocale("Locked project", "已锁定项目"))
      : pickLocale("Project access revoked", "项目已失权");
  }
  return focus?.mode === "none" ? noProjectFocusLabel() : pickLocale("Auto", "自动");
}

export function focusEnvironmentIds(
  active: EnvironmentId | null,
  connected: readonly EnvironmentId[],
  listed: readonly EnvironmentId[],
) {
  const environments = new Set(listed.filter((id) => connected.includes(id)));
  if (active) environments.add(active);
  return [...environments].sort();
}

export function refreshThreadFocus(botId: string, environmentId: EnvironmentId) {
  const key = keyOf(botId, environmentId);
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const before = cache.get(key);
  const identity = identityVersion;
  const slot = new Promise<void>((resolve) => {
    const start = () => {
      activeReads++;
      resolve();
    };
    if (activeReads < maxConcurrentReads) start();
    else queue.push(start);
  });
  const read = slot
    .then(async () => {
      if (identity !== identityVersion) return;
      const { hostId, focuses } = await botRequest<{ hostId: string; focuses: ThreadFocus[] }>(
        botId,
        endpoint(botId) + "?environmentId=" + encodeURIComponent(environmentId),
      );
      if (identity !== identityVersion) return;
      const next = new Map(
        focuses
          .filter(
            (focus) =>
              focus.hostId === hostId &&
              focus.environmentId === environmentId &&
              focus.botId === botId,
          )
          .map((focus) => [focus.threadId, focus]),
      );
      for (const [id, focus] of cache.get(key)?.focuses ?? []) {
        if (
          focus.hostId === hostId &&
          focus !== before?.focuses.get(id) &&
          (next.get(id)?.version ?? 0) < focus.version
        ) {
          next.set(id, focus);
        }
      }
      publish(key, { hostId, focuses: next, readVersion: (before?.readVersion ?? 0) + 1 });
    })
    .catch((error: unknown) => {
      if (identity !== identityVersion || cache.get(key) !== before) return;
      publish(key, {
        ...before,
        focuses: before?.focuses ?? new Map(),
        readVersion: (before?.readVersion ?? 0) + 1,
        error: threadFocusError(error),
      });
    })
    .finally(() => {
      if (pending.get(key) === read) pending.delete(key);
      activeReads--;
      queue.shift()?.();
    });
  pending.set(key, read);
  return read;
}

export function useThreadFocuses(botId: string, environments: readonly EnvironmentId[]) {
  const key = JSON.stringify(environments);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    const ids = JSON.parse(key) as EnvironmentId[];
    if (!ids.length) return;
    const refresh = () => {
      for (const id of ids) void refreshThreadFocus(botId, id);
    };
    for (const id of ids) {
      if (!cache.has(keyOf(botId, id)) || id !== appAtomRegistry.get(localEnvironmentIdAtom)) {
        void refreshThreadFocus(botId, id);
      }
    }
    const timer = window.setInterval(refresh, 10_000);
    const unsubscribe = subscribeIdentityChanges(refresh);
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [botId, key]);
  return (environmentId: EnvironmentId) => snapshot.get(keyOf(botId, environmentId));
}

export async function updateThreadFocus(
  botId: string,
  target: SessionTarget,
  selection: FocusSelection,
  expectedVersion: number,
) {
  const { environmentId, threadId } = target;
  const identity = identityVersion;
  const key = keyOf(botId, environmentId);
  const before = cache.get(key);
  const focus = await botRequest<ThreadFocus>(botId, endpoint(botId), "PUT", {
    environmentId,
    threadId,
    ...selection,
    expectedVersion,
  });
  if (identity !== identityVersion)
    throw new Error(pickLocale("Local identity changed. Try again.", "本机身份已变化，请重新操作"));
  const cached = cache.get(key);
  if (
    focus.botId !== botId ||
    focus.environmentId !== environmentId ||
    focus.threadId !== threadId ||
    (before?.hostId && before.hostId !== focus.hostId) ||
    (cached?.hostId && cached.hostId !== focus.hostId)
  )
    throw new Error(
      pickLocale(
        "The host device changed. Refresh and try again.",
        "会话所属设备已变化，请刷新后重试",
      ),
    );
  const current = cached?.focuses.get(threadId);
  const readVersion = cached?.readVersion ?? 0;
  const redacted =
    current?.version === focus.version &&
    current.mode === "project" &&
    (current.accessible === false || current.projectName === null);
  if (readVersion > (before?.readVersion ?? 0) || redacted) {
    // Project authorization can change while the focus version stays the same.
    const refresh = () => {
      if (identity === identityVersion) void refreshThreadFocus(botId, environmentId);
    };
    const inFlight = pending.get(key);
    if (inFlight) void inFlight.then(refresh);
    else refresh();
    return current;
  }
  if (!current || current.version <= focus.version) {
    const focuses = new Map(cached?.focuses).set(threadId, focus);
    publish(key, { hostId: focus.hostId, focuses, readVersion });
  }
  return focus;
}
