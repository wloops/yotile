import { useId, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { messageOf } from "./client";
import {
  routineWeekdays,
  type Routine,
  type RoutineInput,
  type RoutineList,
  type RoutineSchedule,
} from "./routineTypes";
import { useYotileText } from "./i18n";

const scheduleDefaults = {
  manual: { type: "manual" },
  interval: { type: "interval", intervalMinutes: 30 },
  daily: { type: "daily", time: "09:00" },
  weekly: { type: "weekly", weekday: 1, time: "09:00" },
  cron: { type: "cron", expression: "0 9 1 * *", timeZone: "Asia/Shanghai" },
  once: { type: "once", at: "" },
} as const;

const defaultInput: RoutineInput = {
  name: "",
  enabled: true,
  schedule: scheduleDefaults.manual,
  schedulerDeviceId: null,
  projectScope: null,
  prompt: "",
  execution: {
    provider: "codex",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    freshSession: true,
    silentWhenNoChange: true,
  },
  precheck: null,
};

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

function Choice({
  label,
  value,
  options,
  change,
  disabled,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<readonly [string, string]>;
  change: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={label}>
      {(id) => (
        <Select
          value={value}
          onValueChange={(next) => {
            if (next !== null) change(next);
          }}
          disabled={disabled}
          items={options.map(([value, label]) => ({ value, label }))}
        >
          <SelectTrigger id={id} className="min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map(([value, text]) => (
              <SelectItem key={value} value={value}>
                {text}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
    </Field>
  );
}

export function RoutineSettings({
  routine,
  data,
  save,
  close,
}: {
  routine: Routine | null;
  data: RoutineList;
  save: (draft: RoutineInput) => Promise<void>;
  close: () => void;
}) {
  const { text, locale } = useYotileText();
  const [draft, setDraft] = useState<RoutineInput>(() =>
    routine
      ? {
          name: routine.name,
          enabled: routine.enabled,
          schedule: routine.schedule,
          schedulerDeviceId: routine.schedulerDeviceId,
          projectScope: routine.projectScope,
          prompt: routine.prompt,
          execution: routine.execution,
          precheck: routine.precheck,
        }
      : defaultInput,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { schedule, execution, projectScope, precheck, schedulerDeviceId } = draft;
  const singleProject = projectScope && "yotileProjectId" in projectScope ? projectScope : null;
  const project = data.projects.find(({ id }) => id === singleProject?.yotileProjectId);
  const set = <Key extends keyof RoutineInput>(key: Key, value: RoutineInput[Key]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const setExecution = (value: Partial<RoutineInput["execution"]>) =>
    setDraft((current) => ({ ...current, execution: { ...current.execution, ...value } }));
  const changeSchedule = (value: string) => {
    const next = scheduleDefaults[value as RoutineSchedule["type"]];
    setDraft((current) => ({
      ...current,
      schedule: next,
      schedulerDeviceId: next.type === "manual" ? null : current.schedulerDeviceId,
    }));
  };
  const projects: Array<[string, string]> = [
    ["", text("Private Bot Context", "Bot 私有上下文")],
    ...data.projects.map(({ id, name }): [string, string] => [id, name]),
  ];
  if (singleProject && !project)
    projects.push([
      singleProject.yotileProjectId,
      text("Previous project unavailable", "原项目当前不可用"),
    ]);
  const resources: Array<[string, string]> = [
    ["", text("Use Bot Working Directory", "使用 Bot 工作目录")],
    ...(project?.resources ?? []).map(({ id, name }): [string, string] => [id, name]),
  ];
  if (singleProject?.resourceId && !resources.some(([id]) => id === singleProject.resourceId))
    resources.push([
      singleProject.resourceId,
      text("Previous repository resource unavailable", "原仓库资源当前不可用"),
    ]);
  const hosts: Array<[string, string]> = [["", text("Manual Only", "仅手动")]];
  if (data.deviceId)
    hosts.push([data.deviceId, text(`This Host (${data.deviceId})`, `本机（${data.deviceId}）`)]);
  if (schedulerDeviceId && schedulerDeviceId !== data.deviceId)
    hosts.push([schedulerDeviceId, schedulerDeviceId]);
  const modules: Array<[string, string]> = [
    ["", text("None", "无")],
    ...data.precheckModules.map((name): [string, string] => [name, name]),
  ];
  if (precheck && !data.precheckModules.includes(precheck.module))
    modules.push([
      precheck.module,
      precheck.module + text(" (unavailable on this host)", "（本机不可用）"),
    ]);

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <SheetPopup className="max-w-lg" showCloseButton={!busy}>
        <SheetHeader>
          <SheetTitle>
            {routine ? text("Edit Routine", "编辑定时任务") : text("New Routine", "新建定时任务")}
          </SheetTitle>
        </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            setError("");
            setBusy(true);
            void save(draft)
              .then(close, (failure) => setError(messageOf(failure)))
              .finally(() => setBusy(false));
          }}
        >
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pb-6">
            <Field label={text("Name", "名称")}>
              {(id) => (
                <Input
                  id={id}
                  required
                  maxLength={100}
                  value={draft.name}
                  onChange={(event) => set("name", event.target.value)}
                />
              )}
            </Field>
            <div className="space-y-3 border-t border-border pt-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <Choice
                  label={text("Schedule", "排程")}
                  value={schedule.type}
                  options={[
                    ["manual", text("Manual", "手动")],
                    ["interval", text("Minute Interval", "间隔分钟")],
                    ["daily", text("Daily", "每日")],
                    ["weekly", text("Weekly", "每周")],
                    ["cron", text("Cron (supports monthly schedules)", "Cron（支持每月）")],
                    ["once", text("One-Time", "一次性")],
                  ]}
                  change={changeSchedule}
                />
                <Choice
                  label={text("Scheduler Host", "调度主机")}
                  value={schedulerDeviceId ?? ""}
                  options={hosts}
                  change={(value) => set("schedulerDeviceId", value || null)}
                  disabled={schedule.type === "manual"}
                />
                {schedule.type === "interval" && (
                  <Field label={text("Interval (minutes)", "间隔（分钟）")}>
                    {(id) => (
                      <Input
                        id={id}
                        type="number"
                        min={5}
                        max={10080}
                        required
                        value={schedule.intervalMinutes || ""}
                        onChange={(event) =>
                          set("schedule", {
                            ...schedule,
                            intervalMinutes: Number(event.target.value),
                          })
                        }
                      />
                    )}
                  </Field>
                )}
                {schedule.type === "cron" && (
                  <>
                    <Field label={text("Cron Expression", "Cron 表达式")}>
                      {(id) => (
                        <Input
                          id={id}
                          required
                          value={schedule.expression}
                          onChange={(event) =>
                            set("schedule", { ...schedule, expression: event.target.value })
                          }
                        />
                      )}
                    </Field>
                    <Field label={text("IANA Time Zone", "IANA 时区")}>
                      {(id) => (
                        <Input
                          id={id}
                          required
                          value={schedule.timeZone}
                          onChange={(event) =>
                            set("schedule", { ...schedule, timeZone: event.target.value })
                          }
                        />
                      )}
                    </Field>
                  </>
                )}
                {schedule.type === "once" && (
                  <Field
                    label={text(
                      "Run Time (ISO 8601, with time zone)",
                      "执行时间（ISO 8601，含时区）",
                    )}
                  >
                    {(id) => (
                      <Input
                        id={id}
                        required
                        value={schedule.at}
                        onChange={(event) =>
                          set("schedule", { ...schedule, at: event.target.value })
                        }
                      />
                    )}
                  </Field>
                )}
                {schedule.type === "weekly" && (
                  <Choice
                    label={text("Day of Week", "星期")}
                    value={String(schedule.weekday)}
                    options={routineWeekdays(locale).map((day, index) => [String(index), day])}
                    change={(value) => set("schedule", { ...schedule, weekday: Number(value) })}
                  />
                )}
                {(schedule.type === "daily" || schedule.type === "weekly") && (
                  <Field label={text("Host Time", "主机时间")}>
                    {(id) => (
                      <Input
                        id={id}
                        type="time"
                        required
                        value={schedule.time}
                        onChange={(event) =>
                          set("schedule", { ...schedule, time: event.target.value })
                        }
                      />
                    )}
                  </Field>
                )}
              </div>
              {!data.deviceId && schedule.type !== "manual" && (
                <p className="text-xs text-muted-foreground">
                  {text("This host has no scheduler ID configured.", "本机尚未配置调度主机 ID。")}
                </p>
              )}
            </div>
            <div className="space-y-3 border-t border-border pt-4">
              <Choice
                label={text("Context Scope", "上下文范围")}
                value={
                  projectScope?.type === "space_read"
                    ? "space_read"
                    : projectScope?.type === "project_set"
                      ? "project_set"
                      : (singleProject?.yotileProjectId ?? "")
                }
                options={[
                  ...projects,
                  ...(data.space || projectScope?.type === "space_read"
                    ? [
                        [
                          "space_read",
                          (data.space?.name ?? text("Previous Space", "原领域")) +
                            text(" (read-only)", "（只读）"),
                        ] as [string, string],
                      ]
                    : []),
                  ...(data.projects.length || projectScope?.type === "project_set"
                    ? [["project_set", text("Multiple Projects", "多个项目")] as [string, string]]
                    : []),
                ]}
                change={(value) => {
                  if (value === "space_read" && data.space)
                    set("projectScope", { type: "space_read", spaceId: data.space.id });
                  else if (value === "project_set")
                    set("projectScope", { type: "project_set", projectIds: [] });
                  else if (value !== "space_read")
                    set(
                      "projectScope",
                      value ? { yotileProjectId: value, resourceId: null } : null,
                    );
                }}
              />
              {projectScope?.type === "project_set" && (
                <fieldset className="space-y-1">
                  <legend className="text-sm">{text("Project", "项目")}</legend>
                  {data.projects.map(({ id, name }) => (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={projectScope.projectIds.includes(id)}
                        onChange={(event) =>
                          set("projectScope", {
                            type: "project_set",
                            projectIds: event.target.checked
                              ? [...projectScope.projectIds, id]
                              : projectScope.projectIds.filter((entry) => entry !== id),
                          })
                        }
                      />
                      {name}
                    </label>
                  ))}
                </fieldset>
              )}
              {singleProject && resources.length > 1 && (
                <Choice
                  label={text("Repository Resource", "仓库资源")}
                  value={singleProject.resourceId ?? ""}
                  options={resources}
                  change={(value) =>
                    set("projectScope", { ...singleProject, resourceId: value || null })
                  }
                />
              )}
              <Field label={text("Task Instructions", "任务指令")}>
                {(id) => (
                  <Textarea
                    id={id}
                    required
                    rows={5}
                    maxLength={32000}
                    value={draft.prompt}
                    onChange={(event) => set("prompt", event.target.value)}
                  />
                )}
              </Field>
            </div>
            <fieldset className="space-y-3 border-t border-border pt-3">
              <legend className="pe-2 text-sm font-semibold">
                {text("Execution Settings", "执行配置")}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={text("Provider", "提供商")}>
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={256}
                      value={execution.provider}
                      onChange={(event) => setExecution({ provider: event.target.value })}
                    />
                  )}
                </Field>
                <Field label={text("Model", "模型")}>
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={256}
                      value={execution.model}
                      onChange={(event) => setExecution({ model: event.target.value })}
                    />
                  )}
                </Field>
                <Field label={text("Reasoning Effort", "推理强度")}>
                  {(id) => (
                    <Input
                      id={id}
                      placeholder={text("Provider Default", "提供商默认")}
                      maxLength={256}
                      value={execution.reasoningEffort ?? ""}
                      onChange={(event) =>
                        setExecution({ reasoningEffort: event.target.value || null })
                      }
                    />
                  )}
                </Field>
              </div>
              <label className="flex items-center justify-between gap-2 text-sm">
                {text("Start a New Session Each Run", "每次新建会话")}
                <Switch
                  checked={execution.freshSession}
                  onCheckedChange={(value) => setExecution({ freshSession: value })}
                />
              </label>
              <label className="flex items-center justify-between gap-2 text-sm">
                {text("Stay Silent When Nothing Changes", "无变化时静默")}
                <Switch
                  checked={execution.silentWhenNoChange}
                  onCheckedChange={(value) => setExecution({ silentWhenNoChange: value })}
                />
              </label>
            </fieldset>
            <details
              className="space-y-3 border-t border-border pt-4"
              open={precheck ? true : undefined}
            >
              <summary className="cursor-pointer text-sm font-medium">
                {text(
                  "Preflight Trigger (optional, saves usage for frequent runs)",
                  "前置触发器（可选，高频任务省额度）",
                )}
              </summary>
              <Choice
                label={text("Local Trigger", "本机触发器")}
                options={modules}
                value={precheck?.module ?? ""}
                change={(value) => set("precheck", value ? { module: value } : null)}
              />
            </details>
          </div>
          <footer className="space-y-2 border-t border-border bg-popover px-6 py-4">
            {error && (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={close}>
                {text("Cancel", "取消")}
              </Button>
              <Button type="submit" disabled={busy}>
                {text("Save Routine", "保存任务")}
              </Button>
            </div>
          </footer>
        </form>
      </SheetPopup>
    </Sheet>
  );
}
