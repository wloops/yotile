import { useEffect, useState } from "react";
import { CheckCircle2, Cloud, CloudAlert, RefreshCw } from "lucide-react";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Badge } from "~/components/ui/badge";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { type SyncStatus, configureSync, messageOf, refreshBots, triggerSync } from "./client";
import { pickLocale, useYotileText } from "./i18n";

function formatSyncTime(iso: string | null): string {
  if (!iso) return pickLocale("Never synced", "尚未同步");
  const diffMin = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (diffMin < 1) return pickLocale("Just now", "刚刚");
  if (diffMin < 60) return pickLocale(`${diffMin} min ago`, `${diffMin} 分钟前`);
  if (diffMin < 1440)
    return pickLocale(`${Math.floor(diffMin / 60)} hr ago`, `${Math.floor(diffMin / 60)} 小时前`);
  return new Date(iso).toLocaleDateString(pickLocale("en", "zh-CN"));
}

export function SyncDialog({
  open,
  onOpenChange,
  onStatusChange,
  readStatus,
  status,
  quickSyncing = false,
  quickSyncError = "",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStatusChange: (status: SyncStatus) => void;
  readStatus: () => Promise<SyncStatus>;
  status: SyncStatus | null;
  quickSyncing?: boolean;
  quickSyncError?: string;
}) {
  const { text } = useYotileText();
  const [remote, setRemote] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    void readStatus()
      .then((next) => {
        if (!active) return;
        setRemote(next.remote);
        setAutoSync(next.autoSync);
      })
      .catch((e) => {
        if (active) setError(messageOf(e));
      });
    return () => {
      active = false;
    };
  }, [open, readStatus]);

  async function save(runNow: boolean) {
    setBusy(true);
    setError("");
    try {
      const configured = await configureSync({ remote: remote.trim(), autoSync });
      onStatusChange(configured);
      if (runNow && configured.remote) {
        const synced = await triggerSync();
        onStatusChange(synced);
        await refreshBots();
        if (synced.state === "error") {
          setError(synced.lastError || text("Sync failed", "同步失败"));
        } else {
          toastManager.add({ type: "success", title: text("Bot data synced", "Bot 数据已同步") });
        }
      } else {
        toastManager.add({
          type: "success",
          title: configured.remote
            ? text("Sync settings saved", "多机同步配置已保存")
            : text("Sync disabled", "已关闭多机同步"),
        });
      }
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const syncing = quickSyncing || status?.state === "syncing";
  const isSyncing = busy || syncing;
  const problem = error || quickSyncError || status?.lastError;
  const hasRemote = Boolean(remote.trim());

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg p-5">
        <div className="grid gap-4">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <DialogTitle className="flex items-center gap-2">
                <Cloud className="size-4 text-muted-foreground" />
                {text("Automatic Sync (Git)", "多机自动同步（Git）")}
              </DialogTitle>
              <p className="text-xs text-muted-foreground">
                {text(
                  "Sync instructions, long-term memory, and plush avatars using a private GitHub repository or a bare Git repository on Linux.",
                  "通过 GitHub 私有库或自建 Linux 裸仓库，自动同步人设、长期记忆与毛绒头像。",
                )}
              </p>
            </div>
            {status ? (
              <Badge
                variant={
                  !syncing && (quickSyncError || status.state === "error")
                    ? "destructive"
                    : status.enabled
                      ? "secondary"
                      : "outline"
                }
              >
                {syncing
                  ? text("Syncing", "同步中")
                  : quickSyncError || status.state === "error"
                    ? text("Sync error", "同步异常")
                    : status.enabled
                      ? text(
                          `Enabled · ${formatSyncTime(status.lastSyncAt)}`,
                          `已启用 · ${formatSyncTime(status.lastSyncAt)}`,
                        )
                      : text("Disabled", "未启用")}
              </Badge>
            ) : null}
          </div>

          <label className="grid gap-1.5 text-sm font-medium">
            {text("Git remote URL", "Git 远端仓库地址")}
            <Input
              font="mono"
              placeholder={text(
                "git@github.com:you/yotile-bots-data.git or ssh://user@server/path/bots.git",
                "git@github.com:you/yotile-bots-data.git 或 ssh://user@server/path/bots.git",
              )}
              value={remote}
              onChange={(e) => setRemote(e.target.value)}
              disabled={busy}
            />
            <span className="text-xs font-normal text-muted-foreground">
              {text(
                "Leave blank to disable sync. Use a private GitHub repository or a bare repository on your Linux server with passwordless SSH.",
                "留空则关闭同步。支持 GitHub 私有库或你的 Linux 服务器裸仓库，走本机 SSH 免密认证。",
              )}
            </span>
          </label>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/60 px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {text("Sync changes automatically", "变更后自动同步")}
              </p>
              <p className="text-xs text-muted-foreground">
                {text(
                  "Automatically push settings and memory changes. Pull quietly every two minutes and merge MEMORY.md automatically.",
                  "保存配置、记住新事实或 Bot 写入记忆后自动推送，每 2 分钟静默拉取并自动合并\n                MEMORY.md。",
                )}
              </p>
            </div>
            <Switch checked={autoSync} onCheckedChange={setAutoSync} disabled={busy} />
          </div>

          <div className="rounded-xl bg-muted/40 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <p className="flex items-center gap-1.5 font-medium text-foreground/90">
              <CheckCircle2 className="size-3.5 text-success" />
              {text(
                "Synced: instructions, long-term memory, appearance, plush icons, default model, and linked projects. Paths are matched by repository.",
                "同步内容：人设、长期记忆、外观与毛绒图标、默认模型、关联项目（跨机按仓库自动匹配路径）",
              )}
            </p>
            <p className="mt-1">
              {text(
                "Local only: T3 chat history, scheduled tasks, and local project paths (stored in ~/.yotile/local.json).",
                "本机私有（不同步）：T3 原生聊天历史、定时任务及各项目本机路径（独立保存在\n              ~/.yotile/local.json）。",
              )}
            </p>
          </div>

          {problem && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
            >
              <CloudAlert className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-all">{problem}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {text("Close", "关闭")}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy || quickSyncing}
              onClick={() => void save(false)}
            >
              {text("Save settings", "保存配置")}
            </Button>
            <Button
              type="button"
              disabled={isSyncing || !hasRemote}
              onClick={() => void save(true)}
            >
              <RefreshCw className={cn("size-3.5", isSyncing && "motion-safe:animate-spin")} />
              {isSyncing ? text("Syncing…", "同步中…") : text("Sync Now", "立即同步")}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
