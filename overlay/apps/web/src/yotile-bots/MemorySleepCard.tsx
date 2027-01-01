import { useState } from "react";
import { ChevronDown, Moon, Settings2 } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { updateSleepSchedule, type EnginesStatus } from "./client";
import { engineDate, engineError } from "./EnginePipelines";
import { EngineField, EngineSettingsSheet, SettingsActions } from "./EngineSettingsFields";
import { cardClass } from "./ManagementPanels";
import { useYotileText } from "./i18n";

export function MemorySleepCard({
  sleep,
  canManageHost,
  refresh,
}: {
  sleep: EnginesStatus["memorySleep"];
  canManageHost: boolean;
  refresh: () => void;
}) {
  const { text } = useYotileText();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const batches =
    sleep.batches ??
    sleep.recentRuns?.map((run) => ({
      ...run,
      totalTargets: 1,
      archivedTotal: run.archivedCount,
      failedCount: Number(run.status === "failed"),
      items: [{ ...run, projectName: null, examined: null, error: null }],
    })) ??
    [];
  return (
    <section className={cardClass} aria-label={text("Memory Sleep", "Memory Sleep 夜间整理")}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Moon className="size-4" /> {text(" Memory Sleep", " Memory Sleep 夜间整理")}
        </h2>
        <Button
          size="sm"
          variant="outline"
          disabled={!canManageHost}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings2 className="size-3.5" /> {text(" Settings", " 设置")}
        </Button>
      </header>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge size="sm" variant={sleep.isPrimaryHost ? "success" : "secondary"}>
          {sleep.isPrimaryHost
            ? text("Organized on This Host", "本机负责整理")
            : text("Organized on Another Host", "由其他主机整理")}
        </Badge>
        {sleep.primaryDeviceId && !sleep.isPrimaryHost && (
          <span>
            {text("Memory Sleep Host ", "整理主机 ")} {sleep.primaryDeviceId}
          </span>
        )}
        <span>
          {sleep.enabled
            ? text("Daily at ", "每天 ") + sleep.dailyTime + text(" (host time)", "（主机时间）")
            : text("Paused", "已暂停")}
        </span>
        {sleep.sleeping && <span role="status">{text("Organizing…", "整理中…")}</span>}
      </div>
      {batches.length ? (
        <ul
          aria-label={text("Recent Memory Sleep Runs", "最近整理记录")}
          className="divide-y divide-border/70 border-t border-border/70"
        >
          {batches.map((batch) => (
            <li key={batch.id}>
              <Collapsible>
                <CollapsibleTrigger
                  render={<Button type="button" size="sm" variant="ghost-muted" />}
                  className="group h-auto min-h-8 w-full justify-start whitespace-normal py-1.5 text-left text-xs"
                >
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-180" />
                  <span>
                    <time dateTime={batch.startedAt}>{engineDate(batch.startedAt)}</time> ·{" "}
                    {batch.trigger === "scheduled"
                      ? text("Scheduled", "定时")
                      : text("Manual", "手动")}{" "}
                    · {batch.totalTargets} {text(" targets · Archived ", " 个目标 · 归档 ")}{" "}
                    {batch.archivedTotal} {text(" entries", " 条")}
                  </span>
                  {batch.failedCount > 0 && (
                    <Badge size="sm" variant="error">
                      {text("Failed ", "失败 ")} {batch.failedCount}
                    </Badge>
                  )}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <ul
                    aria-label={text("Batch Details", "批次整理明细")}
                    className="mb-2 ms-3.5 space-y-2 border-s border-border ps-3 text-xs"
                  >
                    {batch.items.map((item) => (
                      <li key={item.id} className="space-y-0.5 wrap-anywhere">
                        <div className="flex flex-wrap items-center gap-x-2">
                          <span className="font-medium">
                            {item.botName ??
                              (item.botId
                                ? "Bot " + item.botId
                                : text("Project Memory", "项目记忆"))}
                          </span>
                          {(item.projectName || item.projectId) && (
                            <span>
                              {item.projectName ?? text("Project ", "项目 ") + item.projectId}
                            </span>
                          )}
                          {item.status === "failed" && (
                            <Badge size="sm" variant="error">
                              {text("Failed", "失败")}
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground">
                          {item.examined !== null &&
                            text("Checked ", "检查 ") +
                              item.examined +
                              text(" entries · ", " 条 · ")}
                          {text("Archived ", "归档 ")} {item.archivedCount}{" "}
                          {text(" entries", " 条")}
                        </p>
                        {item.error && (
                          <p className="text-destructive-foreground">{engineError(item.error)}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </CollapsiblePanel>
              </Collapsible>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          {text("No Memory Sleep history yet.", "暂无可查看的整理记录。")}
        </p>
      )}
      {settingsOpen && canManageHost && (
        <SleepSettings
          initial={sleep.dailyTime}
          onClose={() => setSettingsOpen(false)}
          refresh={refresh}
        />
      )}
    </section>
  );
}

function SleepSettings({
  initial,
  onClose,
  refresh,
}: {
  initial: string;
  onClose: () => void;
  refresh: () => void;
}) {
  const { text } = useYotileText();
  const [baseline] = useState(initial);
  const [time, setTime] = useState(baseline);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const invalid = time === baseline || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(time);
  async function save() {
    if (invalid || busy) return;
    setBusy(true);
    setError("");
    try {
      await updateSleepSchedule(time);
      onClose();
      refresh();
      toastManager.add({
        type: "success",
        title: text("Memory Sleep time saved", "已保存夜间整理时间"),
      });
    } catch (error) {
      setError(engineError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <EngineSettingsSheet
      title={text("Memory Sleep Settings", "夜间整理设置")}
      onClose={onClose}
      busy={busy}
    >
      <form
        aria-label={text("Memory Sleep Settings", "夜间整理设置")}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <EngineField label={text("Daily Run Time (local time)", "每日整理时间（本机时间）")}>
          {(id) => (
            <Input
              id={id}
              type="time"
              step={60}
              value={time}
              required
              disabled={busy}
              onChange={(event) => setTime(event.currentTarget.value)}
            />
          )}
        </EngineField>
        {error && (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        )}
        <SettingsActions invalid={invalid} busy={busy} onCancel={onClose} />
      </form>
    </EngineSettingsSheet>
  );
}
