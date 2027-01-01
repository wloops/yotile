import { useCallback, useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  createRoutine,
  deleteRoutine,
  getRoutines,
  messageOf,
  runRoutine,
  updateRoutine,
  useLocalIdentity,
} from "./client";
import { RoutineCard } from "./RoutineCards";
import { RoutineSettings } from "./RoutineSettings";
import type { Routine, RoutineList, RoutineOverview } from "./routineTypes";
import { useYotileText } from "./i18n";

export function AgentRoutines({
  botId,
  routineId,
  clearRoutine,
}: {
  botId: string;
  routineId?: string | undefined;
  clearRoutine?: (() => void) | undefined;
}) {
  const { generation } = useLocalIdentity(botId);
  const key = botId + ":" + generation;
  return <BotRoutines key={key} botId={botId} routineId={routineId} clearRoutine={clearRoutine} />;
}

function BotRoutines({
  botId,
  routineId,
  clearRoutine,
}: {
  botId: string;
  routineId?: string | undefined;
  clearRoutine?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const [data, setData] = useState<RoutineList>();
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [editing, setEditing] = useState<Routine | null>();
  const [deleting, setDeleting] = useState<Routine>();
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    let current = true;
    void getRoutines(botId).then(
      (next) => {
        if (current) {
          setData(next);
          setLoadError("");
        }
      },
      (failure) => {
        if (current) setLoadError(messageOf(failure));
      },
    );
    return () => {
      current = false;
    };
  }, [botId, revision]);
  useRoutinePolling(data?.routines.some(({ running }) => running) ?? false, refresh);
  const requested = routineId ? data?.routines.find(({ id }) => id === routineId) : undefined;
  const editor = editing === undefined ? requested : editing;
  function closeEditor() {
    setEditing(undefined);
    clearRoutine?.();
  }
  async function act(task: Routine, action: () => Promise<unknown>) {
    setError("");
    setBusy(task.id);
    try {
      await action();
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <section aria-label={text("Controlled Routines", "Bot 受控定时任务")} className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{text("Controlled Routines", "Bot 受控定时任务")}</h3>
        <Button size="sm" disabled={!data} onClick={() => setEditing(null)}>
          {text("New Routine", "新建定时任务")}
        </Button>
      </header>
      {(error || loadError) && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error || loadError}
          {loadError && (
            <Button size="xs" variant="ghost" onClick={refresh}>
              {text("Retry", "重试")}
            </Button>
          )}
        </p>
      )}
      {!data && !loadError && (
        <p role="status" className="text-sm text-muted-foreground">
          {text("Loading Bot routines…", "正在读取 Bot 定时任务…")}
        </p>
      )}
      {data?.routines.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
          {text("No Bot routines yet", "还没有 Bot 定时任务")}
        </p>
      )}
      {routineId && data && !requested && (
        <p role="status" className="text-sm text-muted-foreground">
          {text("This routine was deleted or is unavailable.", "此任务已删除或当前不可用。")}
        </p>
      )}
      {data?.routines.map((task) => (
        <RoutineCard
          key={task.id}
          task={task}
          deviceId={data.deviceId}
          busy={busy !== undefined}
          toggle={(enabled) => void act(task, () => updateRoutine(botId, task.id, { enabled }))}
          run={() =>
            void act(task, async () => {
              await runRoutine(botId, task.id);
              setData(
                (current) =>
                  current && {
                    ...current,
                    routines: current.routines.map((row) =>
                      row.id === task.id ? { ...row, running: true } : row,
                    ),
                  },
              );
            })
          }
          edit={() => setEditing(task)}
          remove={() => {
            setError("");
            setDeleting(task);
          }}
        />
      ))}
      {data && editor !== undefined && (
        <RoutineSettings
          key={editor?.id ?? "new"}
          routine={editor}
          data={data}
          close={closeEditor}
          save={async (draft) => {
            if (editor) await updateRoutine(botId, editor.id, draft);
            else await createRoutine(botId, draft);
            refresh();
          }}
        />
      )}
      {deleting && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDeleting(undefined);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>{text("Delete Routine", "删除定时任务")}</AlertDialogTitle>
              <AlertDialogDescription>
                {text(
                  `Delete “${deleting.name}” and its local run history.`,
                  `删除「${deleting.name}」及本机运行记录。`,
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {error && (
              <p role="alert" className="px-6 text-sm text-destructive-foreground">
                {error}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />} disabled={Boolean(busy)}>
                {text("Cancel", "取消")}
              </AlertDialogClose>
              <Button
                variant="destructive"
                disabled={Boolean(busy)}
                onClick={() =>
                  void act(deleting, async () => {
                    await deleteRoutine(botId, deleting.id);
                    setDeleting(undefined);
                  })
                }
              >
                {text("Confirm Deletion", "确认删除")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </section>
  );
}

function useRoutinePolling(running: boolean, refresh: () => void) {
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [running, refresh]);
}

export function RoutineOverviewSection({
  routines,
  deviceId,
  refresh,
  stateError,
}: {
  routines: RoutineOverview[];
  deviceId: string | null;
  refresh: () => void;
  stateError?: string | null | undefined;
}) {
  const { text } = useYotileText();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  useRoutinePolling(
    routines.some(({ running }) => running),
    refresh,
  );
  async function act(task: RoutineOverview, action: () => Promise<unknown>) {
    setError("");
    setPending(task.botId + ":" + task.id);
    try {
      await action();
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setPending(undefined);
    }
  }
  return (
    <section aria-label={text("Bot Routines", "Bot 定时任务")} className="space-y-3">
      <h2 className="text-sm font-semibold">{text("Bot Routines", "Bot 定时任务")}</h2>
      {(error || stateError) && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error || stateError}
        </p>
      )}
      {routines.length === 0 && !stateError && (
        <p className="text-sm text-muted-foreground">
          {text("No Bot routines yet", "还没有 Bot 定时任务")}
        </p>
      )}
      {routines.map((task) => (
        <RoutineCard
          key={task.botId + ":" + task.id}
          task={task}
          deviceId={deviceId}
          busy={pending !== undefined}
          toggle={(enabled) =>
            void act(task, () => updateRoutine(task.botId, task.id, { enabled }))
          }
          run={() => void act(task, () => runRoutine(task.botId, task.id))}
        />
      ))}
    </section>
  );
}
