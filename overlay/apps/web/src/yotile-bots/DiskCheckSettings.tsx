import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import {
  cleanRows,
  EngineNumber,
  EngineSelect,
  SettingsActions,
  StringRows,
} from "./EngineSettingsFields";
import type { DiskCheckSettings as Settings } from "./client";
import { useYotileText } from "./i18n";
import { routineWeekdays } from "./routineTypes";

type CacheRow = { name: string; path: string };

export function DiskCheckSettings({
  initial,
  busy,
  error,
  onSave,
  onCancel,
}: {
  initial: Settings;
  busy: boolean;
  error: string;
  onSave: (settings: Partial<Settings>) => void;
  onCancel: () => void;
}) {
  const { text, locale } = useYotileText();
  const days = routineWeekdays(locale).map((label, index) => ({ value: String(index), label }));
  const scheduleTypes = [
    { value: "weekly", label: text("Weekly", "每周") },
    { value: "interval", label: text("Fixed Interval", "固定间隔") },
  ];
  const numbers = [
    {
      key: "thresholdGiB",
      label: text("Low Space Threshold (GiB)", "低空间阈值（GiB）"),
      min: 0,
      max: 1e6,
      step: "any",
    },
    {
      key: "hysteresisGiB",
      label: text("Recovery Buffer (GiB)", "恢复缓冲（GiB）"),
      min: 0,
      max: 1e6,
      step: "any",
    },
    {
      key: "logRetentionDays",
      label: text("Rotated Log Retention (days)", "轮转日志保留天数"),
      min: 1,
      max: 3650,
      step: 1,
    },
    {
      key: "duTimeoutSec",
      label: text("Scan Timeout per Directory (seconds)", "单目录扫描超时（秒）"),
      min: 1,
      max: 600,
      step: "any",
    },
  ] as const;
  const [baseline] = useState(initial);
  const [scheduleType, setScheduleType] = useState(initial.schedule.type);
  const [weekday, setWeekday] = useState(
    initial.schedule.type === "weekly" ? initial.schedule.weekday : 0,
  );
  const [hour, setHour] = useState<number | null>(
    initial.schedule.type === "weekly" ? initial.schedule.hour : 4,
  );
  const [minute, setMinute] = useState<number | null>(
    initial.schedule.type === "weekly" ? initial.schedule.minute : 0,
  );
  const [intervalHours, setIntervalHours] = useState<number | null>(
    initial.schedule.type === "interval" ? initial.schedule.intervalHours : 24,
  );
  const [values, setValues] =
    useState<{ [K in (typeof numbers)[number]["key"]]: number | null }>(initial);
  const [autoClean, setAutoClean] = useState(initial.cleanClosedRotatedLogs);
  const [defaultCaches, setDefaultCaches] = useState(initial.defaultCaches);
  const [directories, setDirectories] = useState(initial.extraWorktreeDirs);
  const [caches, setCaches] = useState<CacheRow[]>(() =>
    Object.entries(initial.extraCachePaths).map(([name, path]) => ({ name, path })),
  );
  const [validationError, setValidationError] = useState("");
  const schedule: Settings["schedule"] | null =
    scheduleType === "weekly"
      ? hour === null || minute === null
        ? null
        : { type: "weekly", weekday, hour, minute }
      : intervalHours === null
        ? null
        : { type: "interval", intervalHours };
  const dirs = cleanRows(directories);
  const entries = caches
    .map(({ name, path }) => [name.trim(), path.trim()] as const)
    .filter(([name, path]) => name || path);
  const cachePaths = Object.fromEntries(entries);
  const patch: Partial<Settings> = {
    ...(schedule && JSON.stringify(schedule) !== JSON.stringify(baseline.schedule) && { schedule }),
    ...(autoClean !== baseline.cleanClosedRotatedLogs && { cleanClosedRotatedLogs: autoClean }),
    ...(defaultCaches !== baseline.defaultCaches && { defaultCaches }),
    ...(JSON.stringify(dirs) !== JSON.stringify(baseline.extraWorktreeDirs) && {
      extraWorktreeDirs: dirs,
    }),
    ...(JSON.stringify(cachePaths) !== JSON.stringify(baseline.extraCachePaths) && {
      extraCachePaths: cachePaths,
    }),
  };
  const invalidNumber = numbers.some(({ key, min, max, step }) => {
    const value = values[key];
    if (value === null || value < min || value > max || (step === 1 && !Number.isInteger(value)))
      return true;
    if (value !== baseline[key]) patch[key] = value;
    return false;
  });
  const invalidSchedule =
    !schedule ||
    (schedule.type === "weekly"
      ? !Number.isInteger(schedule.hour) ||
        schedule.hour < 0 ||
        schedule.hour > 23 ||
        !Number.isInteger(schedule.minute) ||
        schedule.minute < 0 ||
        schedule.minute > 59
      : schedule.intervalHours < 1 || schedule.intervalHours > 744);
  const invalid =
    invalidNumber ||
    invalidSchedule ||
    (!Object.keys(patch).length && entries.length === Object.keys(cachePaths).length);
  function updateCache(index: number, patch: Partial<CacheRow>) {
    setCaches((rows) =>
      rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)),
    );
  }
  return (
    <form
      aria-label={text("Disk Check Settings", "磁盘巡检设置")}
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || invalid) return;
        if (
          entries.length !== Object.keys(cachePaths).length ||
          entries.some(([name, path]) => !/^[\w.-]{1,64}$/.test(name) || !path)
        ) {
          setValidationError(
            text(
              "Enter a unique name and path for each extra cache directory. Names can contain letters, numbers, underscores, periods, and hyphens.",
              "请为每个额外缓存目录填写唯一名称和路径。名称可使用字母、数字、下划线、点和连字符。",
            ),
          );
          return;
        }
        setValidationError("");
        onSave(patch);
      }}
    >
      <fieldset disabled={busy} className="space-y-5">
        <section className="space-y-2.5" aria-label={text("Schedule", "排程")}>
          <h3 className="text-sm font-medium">{text("Schedule", "排程")}</h3>
          <EngineSelect
            label={text("Schedule Type", "排程类型")}
            value={scheduleType}
            options={scheduleTypes}
            onChange={(value) => setScheduleType(value === "weekly" ? "weekly" : "interval")}
          />
          {scheduleType === "weekly" ? (
            <div className="grid gap-2 sm:grid-cols-3">
              <EngineSelect
                label={text("Day of Week", "星期")}
                value={String(weekday)}
                options={days}
                onChange={(value) => setWeekday(Number(value))}
              />
              <EngineNumber
                label={text("Hour (host time)", "小时（主机时间）")}
                min={0}
                max={23}
                value={hour}
                onChange={setHour}
              />
              <EngineNumber
                label={text("Minute", "分钟")}
                min={0}
                max={59}
                value={minute}
                onChange={setMinute}
              />
            </div>
          ) : (
            <EngineNumber
              label={text("Interval (hours)", "间隔（小时）")}
              min={1}
              max={744}
              step="any"
              value={intervalHours}
              onChange={setIntervalHours}
            />
          )}
        </section>
        <section
          className="space-y-2.5 border-t border-border/70 pt-4"
          aria-label={text("Disk Space Thresholds", "空间阈值")}
        >
          <h3 className="text-sm font-medium">{text("Disk Space Thresholds", "空间阈值")}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {numbers.slice(0, 2).map(({ key, ...field }) => (
              <EngineNumber
                key={key}
                {...field}
                value={values[key]}
                onChange={(value) => setValues((previous) => ({ ...previous, [key]: value }))}
              />
            ))}
          </div>
        </section>
        <section
          className="space-y-2.5 border-t border-border/70 pt-4"
          aria-label={text("Expired Logs", "过期日志")}
        >
          <h3 className="text-sm font-medium">{text("Expired Logs", "过期日志")}</h3>
          <label className="flex items-center justify-between gap-3 text-xs font-medium">
            {text(
              "Automatically clean up expired rotated logs that are no longer in use ",
              "定时清理过期且未占用的轮转日志 ",
            )}{" "}
            <Switch size="sm" checked={autoClean} onCheckedChange={setAutoClean} />
          </label>
          <EngineNumber
            {...numbers[2]}
            value={values.logRetentionDays}
            onChange={(logRetentionDays) =>
              setValues((previous) => ({ ...previous, logRetentionDays }))
            }
          />
        </section>
        <section
          className="space-y-3 border-t border-border/70 pt-4"
          aria-label={text("Directories to Scan", "巡检目录")}
        >
          <h3 className="text-sm font-medium">{text("Directories to Scan", "巡检目录")}</h3>
          <label className="flex items-center justify-between gap-3 text-xs font-medium">
            {text("Scan Default Cache Directories ", "扫描默认缓存目录 ")}{" "}
            <Switch size="sm" checked={defaultCaches} onCheckedChange={setDefaultCaches} />
          </label>
          <EngineNumber
            {...numbers[3]}
            value={values.duTimeoutSec}
            onChange={(duTimeoutSec) => setValues((previous) => ({ ...previous, duTimeoutSec }))}
          />
          <p className="text-xs text-muted-foreground">
            {text(
              "Use absolute paths or paths starting with ~/ for extra directories.",
              "额外目录支持绝对路径或 ~/ 路径。",
            )}
          </p>
          <StringRows
            label={text("Extra Worktree Directories", "额外 Worktree 目录")}
            itemLabel={text("Worktree Directory", "Worktree 目录")}
            addLabel={text("Add Worktree Directory", "添加 Worktree 目录")}
            values={directories}
            onChange={setDirectories}
          />
          <fieldset className="space-y-2">
            <legend className="mb-1 text-xs font-medium">
              {text("Extra Cache Directories", "额外缓存目录")}
            </legend>
            {caches.length > 0 && (
              <div
                className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] gap-2 text-xs text-muted-foreground"
                aria-hidden="true"
              >
                <span>{text("Name", "名称")}</span>
                <span>{text("Path", "路径")}</span>
                <span aria-hidden className="px-2.5" />
              </div>
            )}
            {caches.map(({ name, path }, index) => (
              <div
                key={index}
                className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] items-center gap-2"
              >
                <Input
                  aria-label={text("Cache Name ", "缓存名称 ") + (index + 1)}
                  value={name}
                  onChange={(event) => updateCache(index, { name: event.currentTarget.value })}
                />
                <Input
                  aria-label={text("Cache Path ", "缓存路径 ") + (index + 1)}
                  value={path}
                  onChange={(event) => updateCache(index, { path: event.currentTarget.value })}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={text("Remove Cache Directory ", "删除缓存目录 ") + (index + 1)}
                  onClick={() => setCaches(caches.filter((_, row) => row !== index))}
                >
                  {text("Delete", "删除")}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setCaches([...caches, { name: "", path: "" }])}
            >
              {text("Add Cache Directory", "添加缓存目录")}
            </Button>
          </fieldset>
        </section>
      </fieldset>
      {(validationError || error) && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {validationError || error}
        </p>
      )}
      <SettingsActions busy={busy} invalid={invalid} onCancel={onCancel} />
    </form>
  );
}
