import { getClientSettings } from "~/hooks/useSettings";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";
import { toastManager } from "~/components/ui/toast";
import { isRoomLaneThread } from "./rooms";
import { pickLocale } from "./i18n";

type ToastId = ReturnType<typeof toastManager.add>;

let navigateToRoomHandler: ((roomId: string) => void) | null = null;
let currentActiveRoomId: string | null = null;
const activeRoomToasts = new Map<string, ToastId>();

export function registerRoomNavigator(handler: (roomId: string) => void) {
  navigateToRoomHandler = handler;
  return () => {
    if (navigateToRoomHandler === handler) navigateToRoomHandler = null;
  };
}

export function setActiveRoomRoute(roomId: string | null) {
  currentActiveRoomId = roomId;
  if (roomId) clearRoomNotification(roomId);
}

export function clearRoomNotification(roomId: string) {
  const existing = activeRoomToasts.get(roomId);
  if (existing !== undefined) {
    activeRoomToasts.delete(roomId);
    toastManager.close(existing);
  }
}

/**
 * Suppresses noisy per-lane "Thread completed" toasts/sounds in T3's ThreadNotificationCoordinator
 * for hidden Bot Room lane threads; roomRuntime emits unified room-level notifications instead.
 * Approval / user-input / failed alerts remain active so the user can jump straight in to approve.
 */
export function shouldSuppressThreadNotification(threadId: string, kind: string): boolean {
  return kind === "completion" && isRoomLaneThread(threadId);
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

const OWNER_MENTION_RE = /@(?:主人|老板|owner\b|user\b|boss\b)/gi;

/** Detects when a bot explicitly @mentions the human owner in a room reply. */
export function mentionsOwner(text: string): boolean {
  if (!text.includes("@")) return false;
  for (const match of text.matchAll(OWNER_MENTION_RE)) {
    const start = match.index ?? 0;
    const prev = start > 0 ? text[start - 1] : undefined;
    if (isAsciiWordChar(prev)) continue;
    return true;
  }
  return false;
}

function isUserFocusedOnRoom(roomId: string): boolean {
  return (
    currentActiveRoomId === roomId &&
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus()
  );
}

function openRoom(roomId: string) {
  clearRoomNotification(roomId);
  if (navigateToRoomHandler) {
    navigateToRoomHandler(roomId);
  }
}

function presentRoomAlert(input: {
  roomId: string;
  title: string;
  description: string;
  type: "success" | "info" | "warning";
  soundKind: "completion" | "input";
}) {
  if (isUserFocusedOnRoom(input.roomId)) return;
  const { notificationMode, inAppNotificationsEnabled } = getClientSettings();

  if (hasNotificationSound(notificationMode)) {
    void playNotificationSound(input.soundKind, () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }

  const windowVisibleAndFocused =
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus();

  if (inAppNotificationsEnabled && windowVisibleAndFocused) {
    clearRoomNotification(input.roomId);
    const toastId = toastManager.add({
      type: input.type,
      title: input.title,
      description: input.description,
      onRemove: () => {
        if (activeRoomToasts.get(input.roomId) === toastId) {
          activeRoomToasts.delete(input.roomId);
        }
      },
      actionProps: {
        children: pickLocale("Open room", "打开群聊"),
        onClick: () => openRoom(input.roomId),
      },
    });
    activeRoomToasts.set(input.roomId, toastId);
    return;
  }

  if (
    !hasDesktopNotifications(notificationMode) ||
    windowVisibleAndFocused ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  ) {
    return;
  }

  try {
    const notification = new Notification(input.title, {
      body: input.description,
      tag: `yotile-room-${input.roomId}`,
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      openRoom(input.roomId);
    });
  } catch {
    /* Desktop Notification may be blocked in some environments. */
  }
}

export function notifyRoomOwnerMention(input: {
  roomId: string;
  roomName: string;
  botName: string;
  text: string;
}) {
  const snippet = input.text.replace(/\s+/g, " ").trim().slice(0, 72);
  presentRoomAlert({
    roomId: input.roomId,
    title: pickLocale(`${input.botName} mentioned you in a room`, `${input.botName} 在群里 @了你`),
    description: snippet ? `${input.roomName} · ${snippet}` : input.roomName,
    type: "warning",
    soundKind: "input",
  });
}

export function notifyRoomRoundFinished(input: {
  roomId: string;
  roomName: string;
  repliers: ReadonlyArray<string>;
  awaitingConfirmation?: boolean;
}) {
  const unique = [...new Set(input.repliers)];
  if (unique.length === 0 && !input.awaitingConfirmation) return;
  const who =
    unique.length > 0 ? unique.join(pickLocale(", ", "、")) : pickLocale("Member", "成员");
  presentRoomAlert({
    roomId: input.roomId,
    title: input.awaitingConfirmation
      ? pickLocale("Room awaiting confirmation", "群聊等待你确认")
      : pickLocale("Room replies complete", "群聊已完成回复"),
    description: input.awaitingConfirmation
      ? pickLocale(
          `${input.roomName} · ${who} (automatic handoff limit reached)`,
          `${input.roomName} · ${who}（已达自动接力上限）`,
        )
      : `${input.roomName} · ${who}`,
    type: input.awaitingConfirmation ? "warning" : "success",
    soundKind: input.awaitingConfirmation ? "input" : "completion",
  });
}
