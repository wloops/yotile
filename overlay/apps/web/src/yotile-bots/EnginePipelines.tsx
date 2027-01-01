import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Play, Settings2, TestTubeDiagonal, Workflow } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useIsClientHostEnvironment } from "~/state/clientHostEnvironment";
import { useEnvironmentLabel } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  engineIdentitySnapshot,
  getEnginesStatus,
  messageOf,
  patchPipelinesGlobal,
  runPipeline,
  updatePipelineSettings,
  subscribeIdentityChanges,
  type EnginesStatus,
  type PipelineRunResult,
  type PipelineSettingsPatch,
  type PipelineStatus,
} from "./client";
import { EngineNumber, EngineSettingsSheet, SettingsActions } from "./EngineSettingsFields";
import { cardClass } from "./ManagementPanels";
import { PipelineSettings } from "./PipelineSettings";
import { getYotileLocale, pickLocale, useYotileText, type YotileLocale } from "./i18n";

export const engineDate = (
  value: string | null | undefined,
  locale: YotileLocale = getYotileLocale(),
) => (value ? new Date(value).toLocaleString(locale) : "—");

export function engineError(error: unknown) {
  const message = messageOf(error);
  return /allowHttpApply|hostAdmin/i.test(message)
    ? pickLocale("This action is temporarily unavailable on this host.", "本机暂时无法执行此操作。")
    : message;
}

export function useEnginesStatus() {
  const identity = useSyncExternalStore(subscribeIdentityChanges, engineIdentitySnapshot);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const [result, setResult] = useState<{ identity: number; data: EnginesStatus }>();
  const [attempt, setAttempt] = useState<{ identity: number; revision: number; error?: string }>();
  useEffect(() => {
    let current = true;
    void getEnginesStatus().then(
      (data) => {
        if (!current) return;
        setResult({ identity, data });
        setAttempt({ identity, revision });
      },
      (error: unknown) => {
        if (current) setAttempt({ identity, revision, error: engineError(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [identity, revision]);
  return {
    identity,
    data: result?.identity === identity ? result.data : undefined,
    error: attempt?.identity === identity ? attempt.error : undefined,
    loading: attempt?.identity !== identity || attempt.revision !== revision,
    refresh,
  };
}

export function EngineLoadNotice({ status }: { status: ReturnType<typeof useEnginesStatus> }) {
  const { text } = useYotileText();
  if (status.error) {
    return (
      <p
        role="status"
        className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        {status.data
          ? text("Refresh failed. Showing the last cached data.", "刷新失败，当前显示上次缓存数据")
          : text("Could not load Background Engines", "无法读取后台引擎")}{" "}
        · {status.error}
      </p>
    );
  }
  if (status.loading && !status.data) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {text("Loading Background Engines…", "正在读取后台引擎…")}
      </p>
    );
  }
  return null;
}

export function EngineConfirmation({
  title,
  description,
  onCancel,
  onConfirm,
}: {
  title: string;
  description: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { text } = useYotileText();
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {text("Cancel", "取消")}
          </AlertDialogClose>
          <AlertDialogAction onClick={onConfirm}>{text("Confirm", "确认")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

type GlobalSchedule = NonNullable<EnginesStatus["pipelinesGlobal"]>;

function GlobalScheduleSettings({
  initial,
  deviceId,
  onClose,
  refresh,
}: {
  initial: GlobalSchedule;
  deviceId: string | null;
  onClose: () => void;
  refresh: () => void;
}) {
  const { text } = useYotileText();
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const isLocal = useIsClientHostEnvironment(environmentId);
  const localHostLabel =
    useEnvironmentLabel(isLocal ? environmentId : null) ?? text("This Computer", "这台电脑");
  const [baseline] = useState(initial);
  const [interval, setInterval] = useState<number | null>(baseline.intervalSeconds);
  const [local, setLocal] = useState(baseline.isSchedulerHost);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const invalid =
    interval === null ||
    !Number.isInteger(interval) ||
    interval < 30 ||
    interval > 86400 ||
    (interval === baseline.intervalSeconds && local === baseline.isSchedulerHost);
  async function save() {
    if (invalid || busy || interval === null) return;
    setBusy(true);
    setError("");
    try {
      await patchPipelinesGlobal({
        ...(interval !== baseline.intervalSeconds && { intervalSeconds: interval }),
        ...(local !== baseline.isSchedulerHost && { schedulerToThisHost: local }),
        revision: baseline.revision,
        confirmed: true,
      });
      onClose();
      refresh();
      toastManager.add({
        type: "success",
        title: text("Global scheduling settings saved", "已保存全局调度"),
      });
    } catch (error) {
      setError(engineError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <EngineSettingsSheet
      title={text("Global Scheduling", "全局调度")}
      onClose={onClose}
      busy={busy}
    >
      <form
        aria-label={text("Global Scheduling", "全局调度")}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <p className="text-xs text-muted-foreground">
          {text(
            "All external feedback pipelines share this schedule.",
            "所有外部反馈流水线共用此排程。",
          )}
        </p>
        <EngineNumber
          label={text("Schedule Interval (seconds)", "调度间隔（秒）")}
          min={30}
          max={86400}
          value={interval}
          disabled={busy}
          onChange={setInterval}
        />
        <label className="flex items-center justify-between gap-3 text-sm font-medium">
          {text("Schedule Runs on This Host ", "本机负责定时调度 ")}{" "}
          <Switch size="sm" checked={local} disabled={busy} onCheckedChange={setLocal} />
        </label>
        <p className="wrap-anywhere text-xs text-muted-foreground">
          {localHostLabel}
          {deviceId && " · " + deviceId}
          {baseline.schedulerDeviceId &&
            !baseline.isSchedulerHost &&
            text(
              ` · Scheduled by ${baseline.schedulerDeviceId}`,
              ` · 当前由 ${baseline.schedulerDeviceId} 调度`,
            )}
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        )}
        <SettingsActions busy={busy} invalid={invalid} onCancel={onClose} />
      </form>
    </EngineSettingsSheet>
  );
}

export function PipelineSection({
  status,
  botId,
}: {
  status: ReturnType<typeof useEnginesStatus>;
  botId?: string;
}) {
  const { text } = useYotileText();
  const { data, refresh } = status;
  const [globalOpen, setGlobalOpen] = useState(false);
  const global = data?.pipelinesGlobal;
  const available = global?.enabled ?? data?.pipelinesEnabled ?? false;
  const pipelines = data?.pipelines.filter((pipeline) => !botId || pipeline.botId === botId);
  const Heading = botId ? "h3" : "h2";
  return (
    <section
      className={botId ? cardClass : "space-y-4"}
      aria-label={text("External Feedback Pipelines", "外部反馈流水线")}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <Heading className="flex items-center gap-2 text-sm font-semibold">
          <Workflow className="size-4" /> {text(" External Feedback Pipelines", " 外部反馈流水线")}
        </Heading>
        {botId ? (
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/yotile-bots/engines" search={{ tab: "pipelines" }} />}
          >
            {text("Manage in System Settings ", "前往系统设置 ")}{" "}
            <ArrowRight className="size-3.5" />
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setGlobalOpen(true)}
            disabled={!global || !data?.canManageHost}
          >
            <Settings2 className="size-3.5" /> {text(" Global Scheduling", " 全局调度")}
          </Button>
        )}
      </header>
      {botId && (
        <>
          <EngineLoadNotice status={status} />
          {status.error && (
            <Button size="sm" variant="outline" onClick={refresh} disabled={status.loading}>
              {text("Refresh", "刷新")}
            </Button>
          )}
        </>
      )}
      {pipelines &&
        (pipelines.length ? (
          <ul className={botId ? "space-y-2.5" : "divide-y divide-border/60"}>
            {pipelines.map((pipeline) => (
              <PipelineRow
                key={pipeline.botId + ":" + pipeline.id}
                pipeline={pipeline}
                standalone={!botId}
                available={available}
                global={global}
                refresh={refresh}
              />
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            {botId ? (
              text("This Bot has no linked pipelines.", "这个 Bot 暂无绑定流水线。")
            ) : (
              <span>{text("No pipelines configured.", "尚未配置流水线。")}</span>
            )}
            {!botId && (
              <span className="mt-1 block">
                {text("Load optional adapters from ", "可从 ")}
                <code className="wrap-anywhere">~/.yotile/pipeline-adapters/</code>
                {text(" to collect external feedback.", " 加载可选适配器，收集外部反馈。")}
              </span>
            )}
          </p>
        ))}
      {globalOpen && global && data?.canManageHost && (
        <GlobalScheduleSettings
          initial={global}
          deviceId={data.deviceId}
          onClose={() => setGlobalOpen(false)}
          refresh={refresh}
        />
      )}
    </section>
  );
}

function PipelineRow({
  pipeline,
  standalone,
  available,
  global,
  refresh,
}: {
  pipeline: PipelineStatus;
  standalone: boolean;
  available: boolean;
  global: EnginesStatus["pipelinesGlobal"] | undefined;
  refresh: () => void;
}) {
  const { text, isZh } = useYotileText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [result, setResult] = useState<PipelineRunResult>();
  const [dryResult, setDryResult] = useState<PipelineRunResult>();
  const [confirmRun, setConfirmRun] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [identityChange, setIdentityChange] = useState<PipelineSettingsPatch>();
  const { botId, id, botName, projectName, enabled } = pipeline;
  const scheduler = global ? global.schedulerDeviceId : pipeline.schedulerDeviceId;
  const isLocal = global ? global.isSchedulerHost : pipeline.isSchedulerHost;
  const active = available && enabled && !!scheduler && isLocal && !pipeline.stateOwnerMismatch;
  const scheduling = !available
    ? text("Disabled Globally", "全局未启用")
    : !enabled
      ? text("Paused", "单条已暂停")
      : !scheduler
        ? text("Manual Only", "仅手动")
        : isLocal
          ? text("Scheduled on This Host", "本机调度")
          : text("Scheduled on Another Host", "由其他主机调度");
  const runDisabled = !available || busy || pipeline.running || pipeline.stateOwnerMismatch;
  async function perform(dryRun: boolean) {
    setConfirmRun(false);
    setBusy(true);
    setError("");
    try {
      const next = await runPipeline(botId, id, dryRun);
      if (dryRun) setDryResult(next);
      else setResult(next);
    } catch (error) {
      setError(engineError(error));
    } finally {
      refresh();
      setBusy(false);
    }
  }
  async function saveSettings(patch: PipelineSettingsPatch) {
    setBusy(true);
    setSettingsError("");
    try {
      await updatePipelineSettings(botId, id, patch);
      setSettingsOpen(false);
      if (patch.confirmIdentityChange) {
        setDryResult(undefined);
        setResult(undefined);
      }
      refresh();
      toastManager.add({
        type: "success",
        title: text("Pipeline settings saved", "已保存流水线设置"),
      });
    } catch (error) {
      setSettingsError(engineError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <li
      className={
        standalone
          ? "space-y-3 py-4"
          : "space-y-3 rounded-lg border border-border/70 bg-background/40 p-3.5"
      }
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="wrap-anywhere text-sm font-medium">{projectName}</h3>
          <p className="wrap-anywhere text-xs text-muted-foreground">
            {botName && botName + " · "}
            {pipeline.adapterLabel ?? pipeline.adapter}
          </p>
        </div>
        <Badge size="sm" variant={active ? "success" : "secondary"}>
          {scheduling}
        </Badge>
      </div>
      {!!pipeline.targets?.length && (
        <dl
          aria-label={text("Monitoring Scope", "巡检对象")}
          className="grid gap-x-5 gap-y-1.5 text-xs sm:grid-cols-2"
        >
          {pipeline.targets.map(({ role, label, value }, index) => {
            const headings = (locale: YotileLocale) => ({
              source: pickLocale("Source", "来源", locale),
              destination: pickLocale("Target", "目标", locale),
              scope: pickLocale("Local Execution Scope", "本地执行范围", locale),
            });
            const english = headings("en")[role];
            const chinese = headings("zh")[role];
            const heading = isZh ? chinese : english;
            return (
              <div key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                <dt className="text-muted-foreground">
                  {label === english || label === chinese ? heading : heading + " · " + label}
                </dt>
                <dd className="min-w-0 wrap-anywhere">{value}</dd>
              </div>
            );
          })}
        </dl>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {available && enabled && scheduler && (
          <span>
            {text("Every ", "每 ")} {global?.intervalSeconds ?? pipeline.intervalSeconds}{" "}
            {text(" seconds", " 秒")}
          </span>
        )}
        {available && enabled && scheduler && !isLocal && (
          <span className="wrap-anywhere">
            {text("Scheduler Host ", "调度主机 ")} {scheduler}
          </span>
        )}
        {pipeline.lastRunAt ? (
          <span>
            {text("Last Run ", "上次运行 ")} {engineDate(pipeline.lastRunAt)}
            {pipeline.lastRunOk === false
              ? text(" · Failed", " · 失败")
              : pipeline.lastRunOk
                ? text(" · Succeeded", " · 成功")
                : ""}
          </span>
        ) : (
          <span>
            {text("Processed Through ", "最近处理到 ")} {engineDate(pipeline.lastSeenAt)}
          </span>
        )}
        {pipeline.lastDryRunAt && (
          <span>
            {text("Last Dry Run ", "上次演练 ")} {engineDate(pipeline.lastDryRunAt)}
          </span>
        )}
        {pipeline.seenCount !== null && (
          <span>
            {text("Seen ", "已见 ")} {pipeline.seenCount} {text(" · Issues ", " · 工单 ")}{" "}
            {pipeline.issueCount} {text(" · Sessions ", " · 会话 ")} {pipeline.threadCount}{" "}
            {text(" · Pending recovery ", " · 待恢复 ")} {pipeline.pendingCount}
          </span>
        )}
      </div>
      {(error || pipeline.lastError || pipeline.stateOwnerMismatch) && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error ||
            (pipeline.lastError
              ? engineError(pipeline.lastError)
              : text(
                  "The pipeline target does not match its history. Review the settings.",
                  "流水线目标与历史记录的归属不一致，请检查设置。",
                ))}
        </p>
      )}
      {dryResult && <RunSummary result={dryResult} />}
      {result && <RunSummary result={result} />}
      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5">
        <Button
          variant="outline"
          size="sm"
          disabled={runDisabled}
          onClick={() => void perform(true)}
        >
          <TestTubeDiagonal className="size-3.5" /> {text(" Read-Only Dry Run", " 只读演练")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={runDisabled}
          onClick={() => setConfirmRun(true)}
        >
          <Play className="size-3.5" /> {text(" Run Now", " 立即运行")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            setSettingsError("");
            setSettingsOpen(true);
          }}
        >
          {text("Settings", "设置")}
        </Button>
        {(busy || pipeline.running) && (
          <span role="status" className="text-xs text-muted-foreground">
            {pipeline.running
              ? text("Running…", "运行中…")
              : text("Processing request…", "请求处理中…")}
          </span>
        )}
      </div>
      {settingsOpen && (
        <EngineSettingsSheet
          title={text("Pipeline Settings", "流水线设置")}
          onClose={() => setSettingsOpen(false)}
          busy={busy}
        >
          <PipelineSettings
            pipeline={pipeline}
            busy={busy || pipeline.running}
            error={settingsError}
            onCancel={() => setSettingsOpen(false)}
            onSave={(patch, identityChanged) =>
              identityChanged ? setIdentityChange(patch) : void saveSettings(patch)
            }
          />
          {identityChange && (
            <EngineConfirmation
              title={text("Confirm Monitoring Target Change", "确认更改巡检目标")}
              description={text(
                "Changing the target may change which source owns the processing history. Existing history is retained. If ownership no longer matches, the pipeline pauses for manual review.",
                "更改目标可能改变历史水位归属。已有历史会保留，归属不符时流水线会暂停执行，等待人工核对。",
              )}
              onCancel={() => setIdentityChange(undefined)}
              onConfirm={() => {
                setIdentityChange(undefined);
                void saveSettings({ ...identityChange, confirmIdentityChange: true });
              }}
            />
          )}
        </EngineSettingsSheet>
      )}
      {confirmRun && (
        <EngineConfirmation
          title={text("Run Pipeline Now", "立即运行流水线")}
          description={
            projectName +
            text(
              " may create or update external issues and start T3 sessions.",
              " 可能创建或更新外部工单，并启动 T3 会话。",
            )
          }
          onCancel={() => setConfirmRun(false)}
          onConfirm={() => void perform(false)}
        />
      )}
    </li>
  );
}

function RunSummary({ result }: { result: PipelineRunResult }) {
  const { text } = useYotileText();
  const summary = result.results[0];
  if (!summary) return null;
  return (
    <p
      role={"error" in summary ? "alert" : "status"}
      className="rounded-md bg-muted/45 px-3 py-2 text-xs"
    >
      {result.dryRun ? text("Dry Run Results", "演练结果") : text("Run Results", "运行结果")} ·{" "}
      {"error" in summary ? (
        engineError(summary.error)
      ) : (
        <>
          {text(
            `Received ${summary.observed} feedback items · Groups ${summary.batches} · `,
            `收到 ${summary.observed} 条反馈 · 分组 ${summary.batches} · `,
          )}
          {result.dryRun
            ? text(
                `Would create ${summary.issueCreations} issues`,
                `预计创建工单 ${summary.issueCreations}`,
              )
            : text(
                `Created ${summary.issueCreations} issues`,
                `新增工单 ${summary.issueCreations}`,
              )}{" "}
          {text(" · Issue Comments ", " · 工单评论 ")} {summary.issueComments}{" "}
          {text(" · Sessions ", " · 会话 ")} {summary.threads} {text(" · Deferred ", " · 暂缓 ")}{" "}
          {summary.heldBatches}
          {summary.recovered && text(" · Resumed pending batch", " · 已恢复待处理批次")}
          {summary.truncated && text(" · Source results were truncated", " · 来源结果已截断")}
        </>
      )}
    </p>
  );
}

export function BotPipelines({ botId }: { botId: string }) {
  const status = useEnginesStatus();
  return <PipelineSection key={status.identity} status={status} botId={botId} />;
}
