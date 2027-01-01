import { useEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { getClientSettings } from "~/hooks/useSettings";
import { hasDesktopNotifications } from "~/threadNotifications";
import { toastManager } from "~/components/ui/toast";
import { messageOf } from "./client";
import { CleanupCountdown } from "./CleanupCountdown";
import { runCleanupActions, useCleanupStatus } from "./diskSafetyStatus";
import { useYotileText } from "./i18n";

export function CleanupNotifications() {
  const { text } = useYotileText();
  const { status } = useCleanupStatus();
  const navigate = useNavigate();
  const shown = useRef(
    new Map<
      string,
      {
        toastId: ReturnType<typeof toastManager.add> | null;
        desktop: Notification | undefined;
      }
    >(),
  );

  useEffect(() => {
    const pending = new Set<string>();
    for (const item of status?.items ?? []) {
      if (
        !status?.canManageHost ||
        !status.available ||
        item.pending ||
        item.state !== "quarantined" ||
        !item.noticePending ||
        item.asset.identity.host !== status.host
      )
        continue;
      const key = JSON.stringify([status.host, item.id]);
      pending.add(key);
      if (shown.current.has(key)) continue;
      const openQuarantine = () =>
        void navigate({
          to: "/settings/maintenance",
          search: { machine: undefined, project: undefined, checkout: undefined },
          hash: "disk-safety-quarantine",
        });
      let desktop: Notification | undefined;
      if (
        !document.hasFocus() &&
        hasDesktopNotifications(getClientSettings().notificationMode) &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          desktop = new Notification(
            text("Assets were moved to local quarantine", "有资产已移入本机回收区"),
            {
              tag: "yotile-cleanup-" + item.id,
              body: text(
                "Open T3 to view the countdown or restore them.",
                "打开 T3 查看倒计时或恢复。",
              ),
            },
          );
          desktop.addEventListener("click", () => {
            desktop?.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            openQuarantine();
          });
        } catch {
          // The in-app notification remains available if the operating system rejects the alert.
        }
      }
      const toastId = toastManager.add({
        type: "warning",
        timeout: 0,
        title: text("Assets were moved to local quarantine", "有资产已移入本机回收区"),
        description: (
          <>
            <span className="block wrap-anywhere">{item.asset.path}</span>
            <CleanupCountdown expiresAt={item.expiresAt} />
          </>
        ),
        actionProps: {
          children: text("Undo", "一键恢复"),
          onClick: () => {
            void runCleanupActions((send) =>
              send({ type: "restore", body: { id: item.id } }),
            ).catch((error: unknown) => {
              toastManager.add({
                type: "error",
                title: text("Restore request could not be confirmed", "恢复请求未确认"),
                description: messageOf(error),
              });
            });
          },
        },
        data: {
          secondaryActionProps: {
            children: text("View Quarantine", "查看回收区"),
            onClick: openQuarantine,
          },
        },
        onRemove: () => {
          const notice = shown.current.get(key);
          if (notice?.toastId === toastId) notice.toastId = null;
        },
      });
      shown.current.set(key, { toastId, desktop });
    }
    for (const [key, notice] of shown.current) {
      if (pending.has(key)) continue;
      shown.current.delete(key);
      if (notice.toastId !== null) toastManager.close(notice.toastId);
      notice.desktop?.close();
    }
  }, [status, navigate]);

  useEffect(() => {
    const toasts = shown.current;
    return () => {
      for (const { toastId, desktop } of toasts.values()) {
        if (toastId !== null) toastManager.close(toastId);
        desktop?.close();
      }
      toasts.clear();
    };
  }, []);

  return null;
}
