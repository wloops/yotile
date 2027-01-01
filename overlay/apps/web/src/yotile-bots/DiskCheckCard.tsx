import { useEffect, useId, useState } from "react";
import { HardDrive, ScanLine, Settings2 } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import {
  scanDisk,
  updateDiskCheckSettings,
  type DiskCheckMode,
  type DiskCheckSettings as DiskSettings,
  type DiskCheckStatus,
} from "./client";
import { DiskCheckSettings } from "./DiskCheckSettings";
import { diskSize } from "./DiskCleanupSummary";
import { DiskReportSheet } from "./DiskReportSheet";
import { EngineConfirmation, engineDate, engineError } from "./EnginePipelines";
import { EngineSettingsSheet } from "./EngineSettingsFields";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { DiskSafetySettings } from "./DiskSafetySettings";
import { pickLocale, useYotileText, type YotileLocale } from "./i18n";
import { routineWeekdays } from "./routineTypes";

// Leave one minute for the final status request after the worker's 15-minute deadline.
const scanTimeoutMs = 16 * 60_000;

type ScanRequest = { id?: string; previous: DiskCheckStatus };

function useDiskRun(status: DiskCheckStatus | null, refreshing: boolean, refresh: () => void) {
  const [request, setRequest] = useState<ScanRequest>();
  const [expired, setExpired] = useState<string>();
  const [notice, setNotice] = useState<"interrupted" | "timed-out">();
  const activeId = status?.activeRunId;
  const lastRun = status?.lastRun;
  const completed =
    request &&
    (request.id
      ? lastRun?.runId === request.id && activeId !== request.id
      : !!lastRun && !status?.running && lastRun.startedAt !== request.previous.lastRun?.startedAt);
  const interrupted =
    request?.id &&
    status &&
    !refreshing &&
    status !== request.previous &&
    activeId !== request.id &&
    (activeId !== undefined || !status.running) &&
    !completed;
  const pollKey =
    request && !completed && !interrupted
      ? (request.id ?? "manual")
      : status?.running
        ? (activeId ?? "scheduled")
        : undefined;
  const scanning = !!pollKey && pollKey !== expired;
  useEffect(() => {
    if (completed) setRequest(undefined);
    if (interrupted) {
      setRequest(undefined);
      setNotice("interrupted");
    }
  }, [completed, interrupted]);
  useEffect(() => {
    if (!pollKey) return;
    const timer = setTimeout(() => {
      setExpired(pollKey);
      setRequest(undefined);
      setNotice("timed-out");
      refresh();
    }, scanTimeoutMs);
    return () => clearTimeout(timer);
  }, [pollKey, refresh]);
  useEffect(() => {
    if (!scanning || refreshing) return;
    const timer = setTimeout(refresh, 1000);
    return () => clearTimeout(timer);
  }, [refresh, refreshing, scanning]);
  return {
    scanning,
    notice,
    resetNotice: () => {
      setNotice(undefined);
      setExpired(undefined);
    },
    track: (next: ScanRequest) => setRequest(next),
  };
}

function diskSchedule(schedule: DiskCheckStatus["schedule"], locale: YotileLocale) {
  if (schedule.type === "interval") {
    return pickLocale(
      `Every ${schedule.intervalHours} hours`,
      `每 ${schedule.intervalHours} 小时`,
      locale,
    );
  }
  const time = [schedule.hour, schedule.minute]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const day = routineWeekdays(locale)[schedule.weekday];
  return pickLocale(`Every ${day} at ${time} (host time)`, `每${day} ${time}（主机时间）`, locale);
}

export function DiskCheckCard({
  deviceId,
  status,
  canManageHost,
  refreshing,
  refresh,
}: {
  deviceId: string | null;
  status: DiskCheckStatus | null;
  canManageHost: boolean;
  refreshing: boolean;
  refresh: () => void;
}) {
  const { text, locale } = useYotileText();
  const hintId = useId();
  const run = useDiskRun(status, refreshing, refresh);
  const scanNotice =
    run.notice === "interrupted"
      ? text("Disk check was interrupted. You can scan again.", "巡检已中断，可以重新扫描。")
      : run.notice === "timed-out"
        ? text(
            "Timed out waiting for the disk check. Refresh the status and try again.",
            "等待巡检结果超时，请刷新状态后重试。",
          )
        : "";
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"enable" | "pause" | "clean-logs">();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [pendingSettings, setPendingSettings] = useState<Partial<DiskSettings>>();
  const [error, setError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const { lastScan, lastRun } = status ?? {};
  const cleanable = lastScan?.cleanableLogs;
  const scanBusy = busy || run.scanning;
  const cleanDisabledReason =
    !canManageHost || !status?.canCleanLogs
      ? text("Expired logs cannot be cleaned up right now.", "当前无法清理过期日志。")
      : scanBusy
        ? text("A disk check is running.", "巡检正在进行。")
        : !status.enabled
          ? text("Disk checks are paused.", "磁盘巡检已暂停。")
          : !cleanable?.count
            ? text("No expired logs to clean up.", "当前没有可清理的过期日志。")
            : null;
  async function perform(action: DiskCheckMode | Partial<DiskSettings>, fromSettings = false) {
    if (!status || busy) return;
    setConfirm(undefined);
    setBusy(true);
    const reportError = fromSettings ? setSettingsError : setError;
    reportError("");
    try {
      if (typeof action === "string") {
        run.resetNotice();
        const response = await scanDisk(action);
        if (!response.accepted)
          throw new Error(
            text(
              "The disk check request was rejected. Refresh the status and try again.",
              "巡检请求未被接受，请刷新状态后重试。",
            ),
          );
        run.track({ previous: status, ...(response.runId && { id: response.runId }) });
        if (action === "report") setReportOpen(true);
      } else {
        await updateDiskCheckSettings(action);
        if (fromSettings) {
          setSettingsOpen(false);
          toastManager.add({
            type: "success",
            title: text("Disk check settings saved", "已保存磁盘巡检设置"),
          });
        }
      }
    } catch (error) {
      reportError(engineError(error));
    } finally {
      refresh();
      setBusy(false);
    }
  }
  return (
    <DiskSafetySettings
      summary={
        <section
          className="space-y-3"
          aria-label={text("Disk and T3 Log Checks", "磁盘与 T3 日志巡检")}
        >
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                <HardDrive aria-hidden className="size-4" />
              </span>
              <div>
                <h3 className="text-sm font-semibold">{text("Disk status", "磁盘状态")}</h3>
                <p className="text-xs text-muted-foreground">
                  {lastScan?.startedAt
                    ? text("Last scan · ", "上次扫描 · ") + engineDate(lastScan.startedAt)
                    : text("No scan recorded", "暂无扫描记录")}
                  {lastScan?.dryRun && text(" (read-only)", "（只读）")}
                </p>
              </div>
            </div>
            {status && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setReportOpen(true)}>
                  {text("View Report", "查看报告")}
                </Button>
                <Button
                  size="sm"
                  disabled={!canManageHost || scanBusy}
                  onClick={() => void perform("report")}
                >
                  <ScanLine aria-hidden className="size-3.5" /> {text("Scan Now", "立即扫描")}
                </Button>
              </div>
            )}
          </header>
          {status ? (
            <>
              <div className="flex flex-wrap gap-1.5">
                <Badge size="sm" variant={status.enabled ? "success" : "secondary"}>
                  {status.enabled ? text("Enabled", "已启用") : text("Paused", "已暂停")}
                </Badge>
                <Badge size="sm" variant="secondary">
                  {status.cleanClosedRotatedLogs
                    ? text("Scheduled log cleanup on", "定时日志清理已开启")
                    : text("Scheduled log cleanup off", "定时日志清理已关闭")}
                </Badge>
                {lastScan && (
                  <Badge size="sm" variant={lastScan.lowSpace ? "warning" : "success"}>
                    {lastScan.lowSpace
                      ? text("Low Disk Space", "可用空间不足")
                      : text("Disk Space Normal", "空间正常")}
                  </Badge>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-3 border-t border-border/60 pt-3 text-xs [&_dt]:mb-1 [&_dt]:text-muted-foreground">
                <div>
                  <dt>{text("Free Space / Usage", "可用空间 / 占用率")}</dt>
                  <dd>
                    {diskSize(lastScan?.availKib)} / {lastScan?.capacity ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt>{text("Expired rotated logs", "可清理的过期轮转日志")}</dt>
                  <dd>
                    {cleanable
                      ? cleanable.count +
                        text(" files · ", " 个 · ") +
                        diskSize(cleanable.bytes / 1024)
                      : "—"}
                  </dd>
                </div>
              </dl>
              {lastScan?.logOccupancyVerified === false && (
                <p className="text-xs text-muted-foreground">
                  {text(
                    "Some logs could not be verified. See the report for details.",
                    "部分日志无法核验，请查看报告。",
                  )}
                </p>
              )}
              {run.scanning && (
                <p role="status" className="text-xs text-muted-foreground">
                  {text("Checking disk…", "正在巡检…")}
                </p>
              )}
              {!run.scanning && run.notice && (
                <p role="status" className="text-xs text-muted-foreground">
                  {scanNotice}
                </p>
              )}
              {!run.scanning && lastRun?.outcome === "failed" && (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {text("The last disk check failed. ", "上次巡检失败。 ")}
                  {lastRun.error && engineError(lastRun.error)}
                </p>
              )}
              {!run.scanning && lastRun?.outcome === "locked" && (
                <p role="status" className="text-xs text-muted-foreground">
                  {text(
                    "The last disk check was skipped because the scan lock was held.",
                    "上次巡检跳过，巡检锁已被占用。",
                  )}
                </p>
              )}
              {lastRun?.mode === "clean-logs" && lastRun.outcome === "completed" && !scanBusy && (
                <p role="status" className="text-xs text-muted-foreground">
                  {text(
                    `The last cleanup removed ${lastRun.deletedLogs ?? 0} expired rotated logs.`,
                    `上次清理了 ${lastRun.deletedLogs ?? 0} 个过期轮转日志。`,
                  )}
                </p>
              )}
              {(error || status.stateError) && (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {error || engineError(status.stateError)}
                </p>
              )}
              {reportOpen && (
                <DiskReportSheet
                  status={status}
                  deviceId={deviceId}
                  scanning={run.scanning}
                  scanNotice={scanNotice}
                  refreshStatus={refresh}
                  onClose={() => setReportOpen(false)}
                />
              )}
              {settingsOpen && (
                <EngineSettingsSheet
                  title={text("Disk Check Settings", "磁盘巡检设置")}
                  onClose={() => setSettingsOpen(false)}
                  busy={busy}
                >
                  <DiskCheckSettings
                    initial={status.settings}
                    busy={scanBusy}
                    error={settingsError}
                    onCancel={() => setSettingsOpen(false)}
                    onSave={(settings) =>
                      !status.cleanClosedRotatedLogs && settings.cleanClosedRotatedLogs
                        ? setPendingSettings(settings)
                        : void perform(settings, true)
                    }
                  />
                  {pendingSettings && (
                    <EngineConfirmation
                      title={text("Enable Scheduled Log Cleanup", "启用定时日志清理")}
                      description={text(
                        "Future checks will remove rotated logs past their retention period once verified that no process is using them.",
                        "后续巡检将清理已超过保留期且确认未被进程占用的轮转日志。",
                      )}
                      onCancel={() => setPendingSettings(undefined)}
                      onConfirm={() => {
                        setPendingSettings(undefined);
                        void perform(pendingSettings, true);
                      }}
                    />
                  )}
                </EngineSettingsSheet>
              )}
              {confirm && (
                <EngineConfirmation
                  title={
                    confirm === "clean-logs"
                      ? text("Confirm Expired Log Cleanup", "确认清理过期日志")
                      : confirm === "enable"
                        ? text("Enable Disk Checks", "启用磁盘巡检")
                        : text("Pause Disk Checks", "暂停磁盘巡检")
                  }
                  description={
                    confirm === "clean-logs"
                      ? text("Candidate files: ", "候选文件 ") +
                        (cleanable?.count ?? 0) +
                        text(", totaling ", " 个，共 ") +
                        diskSize((cleanable?.bytes ?? 0) / 1024) +
                        text(", retained for ", "，保留期 ") +
                        status.settings.logRetentionDays +
                        text(
                          " days. Only expired rotated logs verified to be unused by any process will be deleted. Code and active logs will be kept.",
                          " 天。仅删除已过保留期且确认未被进程占用的轮转日志。代码与活跃日志会保留。",
                        )
                      : confirm === "enable"
                        ? text(
                            "This host will run disk checks using the current schedule and log cleanup settings.",
                            "本机将按现有排程和日志清理设置运行巡检。",
                          )
                        : text(
                            "Scheduled disk checks will stop on this host. Any check already in progress will finish.",
                            "本机将停止排程，已开始的巡检会继续完成。",
                          )
                  }
                  onCancel={() => setConfirm(undefined)}
                  onConfirm={() => {
                    if (confirm !== "clean-logs" || !cleanDisabledReason)
                      void perform(
                        confirm === "clean-logs" ? confirm : { enabled: confirm === "enable" },
                      );
                    else setConfirm(undefined);
                  }}
                />
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {text(
                "Enable disk checks in the local maintenance configuration.",
                "请在本机维护配置中启用磁盘巡检。",
              )}
            </p>
          )}
        </section>
      }
      scanSettings={
        status && (
          <SettingsDisclosure
            title={text("Schedule & Scan Settings", "排程与扫描设置")}
            description={text(
              "Scheduled checks, scan locations, and expired logs",
              "定时巡检、扫描目录与过期日志",
            )}
          >
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              {text("Disk Check Schedule", "磁盘巡检排程")}
              <Switch
                size="sm"
                checked={status.enabled}
                disabled={!canManageHost || busy}
                onCheckedChange={(next) => setConfirm(next ? "enable" : "pause")}
              />
            </label>
            <dl className="grid gap-3 text-xs sm:grid-cols-2 [&_dt]:text-muted-foreground">
              <div>
                <dt>{text("Schedule", "排程")}</dt>
                <dd>{diskSchedule(status.schedule, locale)}</dd>
              </div>
              <div>
                <dt>{text("Next Check", "下次巡检")}</dt>
                <dd>{engineDate(status.nextRunAt)}</dd>
              </div>
            </dl>
            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
              <Button
                size="sm"
                variant="outline"
                disabled={!canManageHost || busy}
                onClick={() => {
                  setSettingsError("");
                  setSettingsOpen(true);
                }}
              >
                <Settings2 aria-hidden className="size-3.5" />{" "}
                {text("Edit Scan Settings", "编辑扫描设置")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={cleanDisabledReason !== null}
                aria-describedby={cleanDisabledReason ? hintId : undefined}
                onClick={() => setConfirm("clean-logs")}
              >
                {text("Clean Up Expired Logs", "清理过期日志")}
              </Button>
              {cleanDisabledReason && (
                <span id={hintId} className="text-xs text-muted-foreground">
                  {cleanDisabledReason}
                </span>
              )}
            </div>
          </SettingsDisclosure>
        )
      }
    />
  );
}
