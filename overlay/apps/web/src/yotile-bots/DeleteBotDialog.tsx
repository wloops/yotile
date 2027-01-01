import { useState } from "react";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  type Bot,
  type BotSummary,
  disconnectIdentity,
  messageOf,
  refreshBots,
  request,
} from "./client";
import { useYotileText } from "./i18n";

export function DeleteBotDialog({
  bot,
  revision,
  close,
  deleted,
}: {
  bot: BotSummary;
  revision?: string | undefined;
  close: () => void;
  deleted: () => void;
}) {
  const { text } = useYotileText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    setBusy(true);
    setError("");
    try {
      const route = "/" + bot.id;
      const expectedRevision = revision ?? (await request<Bot>(route)).revision;
      await request(route, "DELETE", { revision: expectedRevision });
      disconnectIdentity(bot.id);
      await refreshBots();
      close();
      deleted();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {text(`Delete “${bot.name}”?`, `删除「${bot.name}」？`)}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {text(
              "This permanently deletes this Bot’s local directory, instructions, and memory.",
              "将永久删除此 Bot 的本地目录、指令和记忆。",
            )}
            {bot.threadId &&
              text(
                "T3 chat history and scheduled tasks will remain. Threads will lose Bot context. Pause tasks that use this directory first.",
                "T3 聊天记录和定时任务会保留，线程将失去 Bot 上下文。请先暂停仍在使用此目录的任务。",
              )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {text("Cancel", "取消")}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {text("Confirm Bot deletion", "确认删除 Bot")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
