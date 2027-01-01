import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { CalendarClock, ExternalLink } from "lucide-react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  routineScheduleLabel,
  type Routine,
  type RoutineOverview,
  type RoutineRun,
} from "./routineTypes";
import { useYotileText } from "./i18n";

type Card = Routine | RoutineOverview;

function RunResult({
  run,
  activeThreadId,
  running,
}: {
  run: RoutineRun | null;
  activeThreadId?: string | null | undefined;
  running?: boolean;
}) {
  const { text, locale } = useYotileText();
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const threadId = activeThreadId ?? run?.threadId;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {running && (
        <Badge size="sm" variant="info">
          {text("Running", "运行中")}
        </Badge>
      )}
      {run ? (
        <>
          <Badge
            size="sm"
            variant={
              run.status === "failed"
                ? "error"
                : run.status === "succeeded"
                  ? "success"
                  : "secondary"
            }
          >
            {
              {
                succeeded: text("Completed", "已完成"),
                skipped: text("Skipped", "已跳过"),
                failed: text("Run Failed", "运行失败"),
              }[run.status]
            }
          </Badge>
          <time dateTime={run.finishedAt}>{new Date(run.finishedAt).toLocaleString(locale)}</time>
          {(run.error || run.summary) && (
            <span className="wrap-anywhere">{run.error || run.summary}</span>
          )}
        </>
      ) : (
        !running && <span>{text("Never Run", "尚未运行")}</span>
      )}
      {threadId && environmentId && (
        <Link
          className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: threadId as ThreadId }}
        >
          {text("View Session ", "查看会话 ")} <ExternalLink className="size-3" />
        </Link>
      )}
    </div>
  );
}

export function RoutineCard({
  task,
  deviceId,
  busy,
  toggle,
  run,
  edit,
  remove,
}: {
  task: Card;
  deviceId: string | null;
  busy: boolean;
  toggle: (enabled: boolean) => void;
  run: () => void;
  edit?: () => void;
  remove?: () => void;
}) {
  const { text, locale } = useYotileText();
  const detail = "execution" in task ? task : null;
  const overview = "botId" in task ? task : null;
  const scheduled = task.schedule.type !== "manual" && task.schedulerDeviceId;
  const host = scheduled
    ? task.schedulerDeviceId === deviceId
      ? text(`This Host (${task.schedulerDeviceId})`, `本机（${task.schedulerDeviceId}）`)
      : task.schedulerDeviceId
    : text("Manual Only", "仅手动");
  return (
    <article
      aria-label={task.name}
      className={
        overview
          ? "space-y-3 border-t border-border/60 py-3"
          : "space-y-3 rounded-xl border border-border bg-card p-3.5"
      }
    >
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {overview && <p className="text-xs text-muted-foreground">{overview.botName}</p>}
          <h4 className="wrap-anywhere text-sm font-semibold">{task.name}</h4>
        </div>
        <Switch
          size="sm"
          aria-label={task.name + text(" enabled", " 启用")}
          checked={task.enabled}
          disabled={busy}
          onCheckedChange={toggle}
        />
      </header>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <CalendarClock className="size-3.5" />
          {routineScheduleLabel(task.schedule, locale)} / {host}
        </span>
        {task.projectName && (
          <Badge size="sm" variant="outline">
            {task.projectName}
          </Badge>
        )}
        {detail && !task.projectName && (
          <Badge size="sm" variant="outline">
            {detail.projectScope?.type === "space_read"
              ? text("Read-Only Space Summary", "领域只读汇总")
              : detail.projectScope?.type === "project_set"
                ? text("Multiple Projects", "多个项目")
                : detail.projectScope
                  ? text("Project unavailable", "项目当前不可用")
                  : text("Private Bot Memory", "Bot 私有记忆")}
          </Badge>
        )}
        {(detail?.precheck || overview?.hasPrecheck) && (
          <Badge size="sm" variant="secondary">
            {detail?.precheck?.module ?? text("Preflight Trigger", "前置触发器")}
          </Badge>
        )}
        {detail && (
          <span className="wrap-anywhere text-muted-foreground">
            {detail.execution.model} /{" "}
            {detail.execution.freshSession
              ? text("New Session", "新建会话")
              : text("Reuse Session", "复用会话")}
          </span>
        )}
      </div>
      {task.stateError && (
        <p role="status" className="text-xs text-warning-foreground">
          {task.stateError}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
        <RunResult run={task.lastRun} activeThreadId={task.activeThreadId} running={task.running} />
        <div className="ms-auto flex flex-wrap gap-1">
          <Button size="xs" variant="outline" disabled={busy || task.running} onClick={run}>
            {text("Run Now", "立即运行")}
          </Button>
          {overview ? (
            <Button
              size="xs"
              variant="ghost"
              render={
                <Link
                  to="/yotile-bot/$botId"
                  params={{ botId: overview.botId }}
                  search={{ routine: task.id }}
                />
              }
            >
              {text("Edit", "编辑")}
            </Button>
          ) : (
            <Button size="xs" variant="ghost" disabled={busy} onClick={edit}>
              {text("Edit", "编辑")}
            </Button>
          )}
          {remove && (
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={busy || task.running}
              onClick={remove}
            >
              {text("Delete", "删除")}
            </Button>
          )}
        </div>
      </div>
      {detail && detail.recentRuns.length > 1 && (
        <details className="space-y-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{text("Run History", "运行历史")}</summary>
          {detail.recentRuns.slice(1).map((run) => (
            <RunResult key={run.id} run={run} />
          ))}
        </details>
      )}
    </article>
  );
}
