import { useSyncExternalStore } from "react";
import { canApproveCleanup } from "./diskSafetyPresentation";
import { BotRequestError, messageOf } from "./client";
import {
  getCleanupStatus,
  sendCleanupAction,
  type CleanupAction,
  type CleanupStatus,
} from "./diskSafetyClient";
import { pickLocale } from "./i18n";

type State = { status?: CleanupStatus; error?: string; busy: boolean };
let state: State = { busy: false };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let read: Promise<void> | undefined;

function publish(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

function refresh() {
  read ??= getCleanupStatus()
    .then(
      (status) => publish({ status, busy: state.busy }),
      (error: unknown) =>
        publish({
          busy: state.busy,
          error:
            error instanceof BotRequestError && error.status === 404
              ? pickLocale(
                  "The local daemon does not provide disk safety cleanup yet",
                  "本机守护进程尚未提供磁盘安全瘦身服务",
                )
              : messageOf(error),
        }),
    )
    .finally(() => {
      read = undefined;
    });
  return read;
}

export function refreshCleanupStatus() {
  if (!state.busy) void refresh();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    refreshCleanupStatus();
    timer = setInterval(refreshCleanupStatus, 15_000);
    window.addEventListener("focus", refreshCleanupStatus);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      window.removeEventListener("focus", refreshCleanupStatus);
    }
  };
}

export function useCleanupStatus() {
  return useSyncExternalStore(subscribe, () => state);
}

export async function runCleanupActions(run: (send: typeof sendCleanupAction) => Promise<void>) {
  if (state.busy || !state.status?.canManageHost)
    throw new Error(
      pickLocale("Local disk cleanup is currently unavailable", "当前无法管理本机磁盘清理"),
    );
  const host = state.status.host;
  publish({ ...state, busy: true });
  try {
    await read;
    await run(async (action: CleanupAction) => {
      if (!state.status?.canManageHost || state.status.host !== host) {
        throw new Error(pickLocale("Local management permissions changed", "本机管理权限已变化"));
      }
      if (!state.status.available && !(action.type === "settings" && !action.body.enabled)) {
        throw new Error(pickLocale("Local cleanup evidence is unavailable", "本机清理证据不可用"));
      }
      if (
        action.type === "approve" &&
        !state.status.candidates.some(
          (candidate) =>
            canApproveCleanup(candidate) &&
            candidate.kind === action.body.kind &&
            candidate.projectId === action.body.projectId &&
            candidate.identity.host === host &&
            candidate.path === candidate.identity.path &&
            JSON.stringify(candidate.identity) === JSON.stringify(action.body.identity),
        )
      )
        throw new Error(
          pickLocale(
            "Approval evidence changed. Review it and select the item again.",
            "审批证据已变化，请重新核对后勾选",
          ),
        );
      if (
        (action.type === "restore" || action.type === "release") &&
        !state.status.items.some(
          (item) =>
            item.id === action.body.id &&
            item.state === "quarantined" &&
            !item.pending &&
            item.asset.identity.host === host,
        )
      ) {
        throw new Error(
          pickLocale(
            "This item has left quarantine or needs review",
            "该项目已离开回收区或需要复核",
          ),
        );
      }
      await sendCleanupAction(action);
    });
  } finally {
    await refresh();
    publish({ ...state, busy: false });
  }
}
