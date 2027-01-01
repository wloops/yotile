import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { reportedScheduledRunStatus, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { CalendarClock, Trash2 } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Switch } from "~/components/ui/switch";
import { Button } from "~/components/ui/button";
import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { useClientSettings } from "~/hooks/useSettings";
import { unwrap } from "./native";
import { messageOf } from "./client";
import { BotPipelines } from "./EnginePipelines";
import { AgentRoutines } from "./AgentRoutines";
import { useYotileText } from "./i18n";

export function Routines({
  botId,
  thread,
  projectId,
  sessionIds,
  routineId,
  clearRoutine,
}: {
  botId: string;
  thread: ScopedThreadRef | null;
  projectId: string | null;
  sessionIds: ReadonlySet<string>;
  routineId?: string | undefined;
  clearRoutine?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  return (
    <div className="space-y-3">
      <AgentRoutines botId={botId} routineId={routineId} clearRoutine={clearRoutine} />
      <BotPipelines key={botId} botId={botId} />
      {thread && projectId ? (
        <NativeRoutines thread={thread} projectId={projectId} sessionIds={sessionIds} />
      ) : (
        <div className="rounded-xl border border-dashed border-border bg-card/80 p-6 text-center text-muted-foreground">
          <CalendarClock className="mx-auto mb-3 size-6" />
          {text(
            "Open the Bot from the sidebar to connect to its native session.",
            "先从侧栏打开 Bot，连接原生会话。",
          )}
        </div>
      )}
    </div>
  );
}

function NativeRoutines({
  thread,
  projectId,
  sessionIds,
}: {
  thread: ScopedThreadRef;
  projectId: string;
  sessionIds: ReadonlySet<string>;
}) {
  const { text } = useYotileText();
  const { environmentId, threadId } = thread;
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled);
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask);
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const canRemove = useAtomValue(
    serverEnvironment.deleteScheduledTask.permissionAtom(environmentId),
  );
  const messages = useMessages();
  const format = useClientSettings((s) => s.timestampFormat);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmId, setConfirmId] = useState("");
  const ownsThread = (id: string | null | undefined) =>
    !!id && (id === threadId || sessionIds.has(id));
  const tasks = query.data?.tasks.filter(
    (t) =>
      t.projectId === projectId ||
      (!t.projectId &&
        (ownsThread(t.threadId) ||
          (ownsThread(t.createdFrom?.threadId) &&
            (t.createdFrom?.environmentId ?? environmentId) === environmentId))),
  );
  async function change(task: ScheduledTask, deleting: boolean) {
    if (!deleting && !task.enabled) return;
    setBusy(true);
    setError("");
    try {
      if (deleting) unwrap(await remove({ environmentId, input: { id: task.id } }), messages);
      else
        unwrap(await toggle({ environmentId, input: { id: task.id, enabled: false } }), messages);
      setConfirmId("");
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  const statuses = {
    never: text("Never Run", "尚未运行"),
    running: text("Running", "运行中"),
    queued: text("Queued", "已排队"),
    succeeded: text("Completed", "已完成"),
    failed: text("Run Failed", "运行失败"),
  } as const;
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">{text("Native T3 Routines", "T3 原生定时任务")}</h3>
      <p className="text-sm text-muted-foreground">
        {text(
          "View, pause, or delete existing native routines here. T3 schedules enabled routines independently.",
          "此处可查看、暂停或删除已有的 T3 原生任务。启用中的任务由 T3 独立调度。",
        )}
      </p>
      {(error || query.error) && (
        <p role="alert" className="text-destructive-foreground">
          {error || query.error}
        </p>
      )}
      {!tasks && !query.error && (
        <p className="text-muted-foreground">{text("Loading routines…", "正在读取任务…")}</p>
      )}
      {tasks?.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/25 px-4 py-8 text-center">
          <span className="grid size-11 place-items-center rounded-xl border border-border bg-background">
            <CalendarClock className="size-5 text-muted-foreground" />
          </span>
          <h4 className="font-medium">{text("No routines yet", "还没有定时任务")}</h4>
        </div>
      )}
      {tasks?.map((task) => {
        const status = reportedScheduledRunStatus(task);
        return (
          <article
            key={task.id}
            className="space-y-3 rounded-xl border border-border bg-card p-3.5"
          >
            <header className="flex items-start justify-between gap-2">
              <h4 className="min-w-0 wrap-anywhere font-medium">{task.title}</h4>
              <Switch
                size="sm"
                aria-label={task.title + text(" enabled", " 启用")}
                checked={task.enabled}
                disabled={busy || !canToggle || !task.enabled}
                onCheckedChange={() => void change(task, false)}
              />
            </header>
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <CalendarClock className="size-3.5 shrink-0" />
              {scheduleLabel(task.schedule, format, query.data?.timeZone, task.nextRunAt, messages)}
            </p>
            {task.blockedByPolicy && (
              <p className="text-xs text-warning-foreground">{task.blockedByPolicy}</p>
            )}
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
              <Badge size="sm" variant={task.enabled ? "success" : "secondary"}>
                {task.enabled ? text("Enabled", "已启用") : text("Paused", "已暂停")}
              </Badge>
              <Badge
                size="sm"
                variant={
                  status === "failed" ? "error" : status === "running" ? "info" : "secondary"
                }
              >
                {statuses[status]}
              </Badge>
              <div className="ms-auto flex items-center gap-1">
                {confirmId === task.id ? (
                  <>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setConfirmId("")}
                    >
                      {text("Cancel", "取消")}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={busy || !canRemove}
                      onClick={() => void change(task, true)}
                    >
                      {text("Confirm Deletion", "确认删除")}
                    </Button>
                  </>
                ) : (
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    title={text("Delete Task", "删除任务")}
                    aria-label={text("Delete ", "删除 ") + task.title}
                    disabled={busy || !canRemove}
                    onClick={() => setConfirmId(task.id)}
                  >
                    <Trash2 />
                  </Button>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </section>
  );
}
