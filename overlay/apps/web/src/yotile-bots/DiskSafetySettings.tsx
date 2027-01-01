import { type ReactNode, useState } from "react";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { useSettingsSearchTarget } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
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
import { messageOf } from "./client";
import { CleanupCountdown } from "./CleanupCountdown";
import type {
  CleanupAction,
  CleanupCandidate,
  CleanupItem,
  CleanupSettings,
  CleanupStatus,
} from "./diskSafetyClient";
import { canApproveCleanup, cleanupIssueLabel, cleanupReasonLabel } from "./diskSafetyPresentation";
import { refreshCleanupStatus, runCleanupActions, useCleanupStatus } from "./diskSafetyStatus";
import { cardClass } from "./ManagementPanels";
import { pickLocale, useYotileText } from "./i18n";

function diskSize(bytes: number | null) {
  if (bytes === null) return pickLocale("Unknown", "未知");
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + " GiB";
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(2) + " MiB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(2) + " KiB";
  return bytes + " B";
}

function candidateKey(candidate: CleanupCandidate) {
  return JSON.stringify([candidate.kind, candidate.projectId, candidate.identity]);
}

function CandidateDetails({ candidate }: { candidate: CleanupCandidate }) {
  const { text } = useYotileText();
  const evidenceLabels = {
    git: text("Git Merge and Working Tree Status", "Git 合并与工作区状态"),
    nested: text("Nested Repository Status", "嵌套仓库状态"),
    threads: text("Thread Closure Status", "线程结单状态"),
    reverseDependencies: text("Git Reverse Dependencies", "Git 反向依赖"),
    recovery: text("Rollback Points and Schema", "回滚点与 Schema"),
  } as const;
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-xs font-medium">
        {text("Show Evidence", "展开证据")}
      </summary>
      <dl className="grid gap-2 border-s border-border ps-3">
        {Object.entries(evidenceLabels).map(([key, label]) => {
          const value = candidate.evidence[key as keyof typeof evidenceLabels];
          return (
            <div key={key}>
              <dt className="text-xs font-medium">{label}</dt>
              <dd className="m-0">
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
                  {value == null
                    ? text("No applicable evidence", "无适用证据")
                    : JSON.stringify(value, null, 2)}
                </pre>
              </dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}

function CleanupOptions({
  status,
  disabled,
  save,
}: {
  status: CleanupStatus;
  disabled: boolean;
  save: (settings: CleanupSettings) => void;
}) {
  const { text } = useYotileText();
  const { settings, projects, available } = status;
  const [batchLimit, setBatchLimit] = useState(String(settings.batchLimit));
  const limit = Number(batchLimit);
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {text("Hot backups retained · ", "热备保留份数 · ")}
        {status.recovery?.keep ?? 14}
      </p>
      {status.recovery && (
        <p className="text-xs text-muted-foreground">
          {text(
            `Existing hot backups: ${status.recovery.count} total, ${status.recovery.usableCount} passed restore-point checks.`,
            `现有热备 ${status.recovery.count} 份，其中 ${status.recovery.usableCount} 份通过恢复点检查。`,
          )}
        </p>
      )}
      <fieldset disabled={disabled || !available} className="space-y-2">
        <legend className="mb-2 text-sm font-medium">
          {text("Automatic Cleanup by Project", "按项目自动回收")}
        </legend>
        {projects.length === 0 && (
          <p className="text-xs text-muted-foreground">
            {text("No verified local projects yet.", "暂无已核验的本机项目。")}
          </p>
        )}
        {projects.map((project) => (
          <label
            key={project.projectId}
            className="flex items-center justify-between gap-3 text-xs"
          >
            <span className="min-w-0 wrap-anywhere">
              {project.path}
              {!project.eligible && text(" (unavailable)", "（不可用）")}
            </span>
            <Switch
              size="sm"
              checked={settings.projects.includes(project.projectId)}
              disabled={disabled || !available || !project.eligible}
              onCheckedChange={(checked) =>
                save({
                  ...settings,
                  projects: checked
                    ? [...settings.projects, project.projectId]
                    : settings.projects.filter((id) => id !== project.projectId),
                })
              }
            />
          </label>
        ))}
      </fieldset>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (
            !disabled &&
            available &&
            Number.isSafeInteger(limit) &&
            limit > 0 &&
            limit <= 50 &&
            limit !== settings.batchLimit
          ) {
            save({ ...settings, batchLimit: limit });
          }
        }}
      >
        <label className="space-y-1 text-xs font-medium">
          {text("Automatic Cleanup Limit per Run (1–50 items)", "单次自动回收上限（1–50 项）")}
          <Input
            type="number"
            min={1}
            max={50}
            step={1}
            value={batchLimit}
            disabled={disabled || !available}
            onChange={(event) => setBatchLimit(event.currentTarget.value)}
            className="w-28"
          />
        </label>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={
            disabled ||
            !available ||
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > 50 ||
            limit === settings.batchLimit
          }
        >
          {text("Save Limit", "保存上限")}
        </Button>
      </form>
    </div>
  );
}

export function DiskSafetySettings({
  summary,
  scanSettings,
}: {
  summary?: ReactNode;
  scanSettings?: ReactNode;
}) {
  const { text } = useYotileText();
  const compact = summary !== undefined;
  const states: Record<CleanupItem["state"], string> = {
    auto_queued: text("Queued for Automatic Quarantine", "自动回收排队中"),
    approved: text("Approved, Awaiting Recheck", "已批复，等待复检"),
    quarantined: text("In Quarantine", "回收区内"),
    restored: text("Restored", "已恢复"),
    purged: text("Permanently Removed", "已释放"),
    "needs-review": text("Blocked, Needs Review", "已阻断，待复核"),
  };
  const kinds = {
    artifact: text("Rebuildable Dependencies and Build Artifacts", "可重建依赖与构建产物"),
    worktree: text("Entire Worktree", "整棵 Worktree"),
    backup: text("Migration or Upgrade Backup", "迁移或升级备份"),
  };
  const { status, error, busy } = useCleanupStatus();
  const quarantineRef = useSettingsSearchTarget<HTMLElement>("disk-safety-quarantine");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [operationError, setOperationError] = useState<string>();

  const [releaseTarget, setReleaseTarget] = useState<{ host: string; id: string }>();
  const disabled = busy || !status?.canManageHost;
  const candidates = (status?.candidates ?? [])
    .filter(
      (candidate) =>
        candidate.grade !== "red" && !candidate.reasons.some(({ grade }) => grade === "red"),
    )
    .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.path.localeCompare(b.path));
  const checked = candidates.filter(
    (candidate) =>
      canApproveCleanup(candidate) &&
      candidate.identity.host === status?.host &&
      candidate.path === candidate.identity.path &&
      selected.has(candidateKey(candidate)),
  );
  const selectedBytes = checked.reduce((total, { bytes }) => total + (bytes ?? 0), 0);
  const release =
    status && status.host === releaseTarget?.host
      ? status.items.find(
          (item) => item.id === releaseTarget.id && item.state === "quarantined" && !item.pending,
        )
      : undefined;

  async function apply(action: CleanupAction) {
    setOperationError(undefined);
    try {
      await runCleanupActions((send) => send(action));
    } catch (error) {
      setOperationError(messageOf(error));
    }
  }

  function saveSettings(settings: CleanupSettings) {
    void apply({ type: "settings", body: { ...settings, confirmed: true } });
  }
  const options = status && (
    <CleanupOptions
      key={status.host + ":" + status.settings.batchLimit}
      status={status}
      disabled={disabled}
      save={saveSettings}
    />
  );

  async function approve() {
    setOperationError(undefined);
    setProgress({ done: 0, total: checked.length });
    try {
      await runCleanupActions(async (send) => {
        for (const [index, candidate] of checked.entries()) {
          const key = candidateKey(candidate);
          const { identity, kind, projectId } = candidate;
          try {
            await send({ type: "approve", body: { identity, kind, projectId } });
          } catch (error) {
            throw new Error(
              text("Approvals paused · ", "批复已暂停 · ") +
                candidate.path +
                " · " +
                messageOf(error),
              {
                cause: error,
              },
            );
          }
          setSelected((previous) => new Set([...previous].filter((id) => id !== key)));
          setProgress({ done: index + 1, total: checked.length });
        }
      });
    } catch (error) {
      setOperationError(messageOf(error));
    }
  }

  const autoQuarantine = status && (
    <div className="flex items-center justify-between gap-3">
      <div className="space-y-1">
        <p className="text-sm font-medium">{text("Auto-quarantine", "自动回收")}</p>
        <p className="text-xs text-muted-foreground">
          {text(
            "Pausing stops automatic quarantine and expiry-based deletion. Hot backups continue.",
            "关闭后暂停自动移入与到期释放。热备独立运行。",
          )}
        </p>
      </div>
      <Switch
        size="sm"
        aria-label={text("Auto-quarantine", "自动回收总开关")}
        checked={status.settings.enabled}
        disabled={disabled || (!status.available && !status.settings.enabled)}
        onCheckedChange={(enabled) => saveSettings({ ...status.settings, enabled })}
      />
    </div>
  );

  return (
    <div className={compact ? "space-y-4" : cardClass}>
      {compact ? (
        <div className="space-y-4 rounded-xl border border-border/70 bg-card px-4 py-4 sm:px-5">
          {summary}
          {autoQuarantine && <div className="border-t border-border/60 pt-3">{autoQuarantine}</div>}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {status
              ? text("This Host · ", "本机 · ") + status.host
              : text("Local Daemon", "本机守护进程")}
          </span>
          <Button variant="outline" size="xs" disabled={busy} onClick={refreshCleanupStatus}>
            {text("Refresh Status", "刷新状态")}
          </Button>
        </div>
      )}
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
            {error}
          </p>
          {compact && (
            <Button variant="outline" size="xs" disabled={busy} onClick={refreshCleanupStatus}>
              {text("Refresh Status", "刷新状态")}
            </Button>
          )}
        </div>
      )}
      {operationError && (
        <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
          {operationError}
        </p>
      )}
      {!status && !error && (
        <p role="status" className="text-sm">
          {text("Loading local status…", "正在读取本机状态…")}
        </p>
      )}
      {status && (
        <>
          {!status.canManageHost && (
            <p role="status" className="text-sm">
              {text(
                "This desktop lacks local cleanup permissions. Use the Owner device to make changes.",
                "当前桌面设备没有本机清理管理权限。需要守护进程配置的 Owner 设备身份。",
              )}
            </p>
          )}
          {status.canManageHost && !status.available && (
            <p role="status" className="text-sm">
              {text("Waiting for local cleanup evidence.", "正在等待本机清理证据。")}
            </p>
          )}
          {status.issues.length > 0 && (
            <ul
              aria-label={text("Local Check Issues", "本机检查问题")}
              className="list-disc space-y-1 ps-5 text-xs text-muted-foreground"
            >
              {status.issues.map((issue, index) => (
                <li key={index} className="wrap-anywhere">
                  {cleanupIssueLabel(issue)}
                </li>
              ))}
            </ul>
          )}
          {!compact && autoQuarantine}
          {!compact && options}
          <section
            aria-label={text("Cleanup Review", "清理审核")}
            className="space-y-2 border-t border-border/60 pt-3"
          >
            <h3 className="text-sm font-medium">{text("Cleanup Review", "清理审核")}</h3>
            <p className="text-xs text-muted-foreground">
              {text(
                `Selectable items could free ${diskSize(status.estimatedBytes)}. Quarantined items use disk space until permanently removed.`,
                `可选项目预计可释放 ${diskSize(status.estimatedBytes)}。移入同盘回收区后，空间在释放时才回收。`,
              )}
            </p>
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer hover:text-foreground">
                {text("Protected items", "受保护的项目")}
              </summary>
              <p className="text-xs text-muted-foreground">
                {text(
                  "Uncommitted or untracked work, active processes or threads, registered project roots, and live Git dependencies are protected. The authoritative SQLite database and remote read-only snapshots are permanently protected.",
                  "未提交或未跟踪的改动、运行中的进程或线程、注册项目根目录，以及仍被 Git 引用的资产均受保护。SQLite 权威主库与远端只读快照受永久保护。",
                )}
              </p>
            </details>
            {candidates.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {text(
                  "No safe or reviewable cleanup candidates to show.",
                  "暂无可展示的绿灯或黄灯候选。",
                )}
              </p>
            )}
            {candidates.map((candidate) => {
              const key = candidateKey(candidate);
              const approvable =
                canApproveCleanup(candidate) &&
                candidate.identity.host === status.host &&
                candidate.path === candidate.identity.path;
              return (
                <div key={key} className="space-y-1.5 border-t border-border/60 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={
                        candidate.grade === "green"
                          ? "text-emerald-700 dark:text-emerald-400"
                          : "text-amber-700 dark:text-amber-400"
                      }
                    >
                      {candidate.grade === "green"
                        ? text("Verified Safe", "严格绿灯")
                        : text("Needs Manual Approval", "黄灯 · 人工批复")}
                    </span>
                    <span>
                      {kinds[candidate.kind]} · {diskSize(candidate.bytes)}
                    </span>
                  </div>
                  <p className="wrap-anywhere font-mono">{candidate.path}</p>
                  {candidate.reasons.length > 0 && (
                    <p className="wrap-anywhere text-muted-foreground">
                      {text("Check Result · ", "检查结果 · ")}
                      {candidate.reasons
                        .map(({ code }) => cleanupReasonLabel(code))
                        .join(text(", ", "、"))}
                    </p>
                  )}
                  {approvable ? (
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        aria-label={text("Approve ", "批复 ") + candidate.path}
                        checked={selected.has(key)}
                        disabled={disabled || !status.available}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          const overlaps = new Set(
                            candidates
                              .filter(
                                ({ path }) =>
                                  path === candidate.path ||
                                  path.startsWith(candidate.path + "/") ||
                                  candidate.path.startsWith(path + "/"),
                              )
                              .map(candidateKey),
                          );
                          setSelected((previous) => {
                            const next = new Set(
                              [...previous].filter((id) =>
                                checked ? !overlaps.has(id) : id !== key,
                              ),
                            );
                            if (checked) next.add(key);
                            return next;
                          });
                        }}
                      />
                      {text(
                        "Select to approve moving this item to quarantine",
                        "勾选此项以批准移入回收区",
                      )}
                    </label>
                  ) : (
                    <p>{text("Current safety checks block approval.", "当前安全条件阻断批复。")}</p>
                  )}
                  <CandidateDetails candidate={candidate} />
                </div>
              );
            })}
            {(candidates.some(canApproveCleanup) || progress) && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {checked.length > 0 && (
                  <span className="text-xs">
                    {text("Selected reclaimable space · ", "所选项目预计可释放 · ")}
                    {diskSize(selectedBytes)}
                    {checked.some(({ bytes }) => bytes === null) && text(" + unknown", " + 未知")}
                  </span>
                )}
                <Button
                  size="sm"
                  disabled={disabled || !status.available || checked.length === 0}
                  onClick={() => void approve()}
                >
                  {text(
                    `Approve Selected (${checked.length})`,
                    `批复所选项目（${checked.length}）`,
                  )}
                </Button>
                {progress && (
                  <span role="status" className="text-xs">
                    {text(
                      `Daemon confirmed ${progress.done} of ${progress.total} approvals`,
                      `守护进程已确认 ${progress.done} / ${progress.total} 项批复`,
                    )}
                  </span>
                )}
              </div>
            )}
          </section>
          <section
            id="disk-safety-quarantine"
            ref={quarantineRef}
            tabIndex={-1}
            aria-label={text("Quarantine and Activity", "回收区与执行记录")}
            className="space-y-2 border-t border-border/60 pt-3"
          >
            <h3 className="text-sm font-medium">
              {text("Quarantine and Activity", "回收区与执行记录")}
            </h3>
            {status.items.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {text("No cleanup activity yet.", "暂无执行记录。")}
              </p>
            )}
            {status.items.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 py-3 text-xs"
              >
                <div className="min-w-0 flex-[1_1_16rem] space-y-1">
                  <p className="font-medium">
                    {states[item.state]} · {kinds[item.asset.kind]}
                  </p>
                  <p className="wrap-anywhere font-mono">{item.asset.path}</p>
                  {item.reason && (
                    <p className="wrap-anywhere text-destructive-foreground">{item.reason}</p>
                  )}
                  {item.pending && (
                    <p role="status">
                      {text("The daemon is processing the request…", "守护进程正在执行操作…")}
                    </p>
                  )}
                  {item.state === "quarantined" &&
                    !item.pending &&
                    (status.available || !status.canManageHost) && (
                      <p className="text-muted-foreground">
                        {status.settings.enabled
                          ? text("Expected Expiry · ", "预计到期 · ")
                          : text(
                              "Automatic removal paused · Original expiry · ",
                              "自动释放已暂停 · 原到期时间 · ",
                            )}
                        <CleanupCountdown expiresAt={item.expiresAt} />
                      </p>
                    )}
                </div>
                {status.canManageHost &&
                !status.available &&
                (item.state === "quarantined" || item.state === "needs-review") ? (
                  <p>
                    {text(
                      "The local Owner should inspect quarantine and the original path and verify the asset identity and Git registration before restoring it.",
                      "请由本机 Owner 人工核验回收区和原路径，确认资产身份及 Git 登记后再安全恢复。",
                    )}
                  </p>
                ) : item.state === "quarantined" && !item.pending ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        disabled || !status.available || item.asset.identity.host !== status.host
                      }
                      onClick={() => void apply({ type: "restore", body: { id: item.id } })}
                    >
                      {text("Undo", "一键恢复")}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={
                        disabled || !status.available || item.asset.identity.host !== status.host
                      }
                      onClick={() => setReleaseTarget({ host: status.host, id: item.id })}
                    >
                      {text("Remove Now", "立即释放")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        </>
      )}
      {scanSettings}
      {compact && options && (
        <SettingsDisclosure title={text("Automatic Cleanup Options", "自动回收选项")}>
          {options}
        </SettingsDisclosure>
      )}
      <AlertDialog
        open={release !== undefined}
        onOpenChange={(open) => {
          if (!open) setReleaseTarget(undefined);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {text("Permanently remove this item?", "确认立即释放？")}
            </AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              {text(
                "The daemon will recheck and permanently remove ",
                "守护进程将再次检查并永久释放 ",
              )}{" "}
              {release?.asset.path}
              {text(
                ". Once removed, the item cannot be restored from quarantine.",
                "。释放后无法从回收区恢复。",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {text("Cancel", "取消")}
            </AlertDialogClose>
            <AlertDialogAction
              variant="warning-outline"
              disabled={disabled || !status?.available}
              onClick={() => {
                if (!release) return;
                setReleaseTarget(undefined);
                void apply({ type: "release", body: { id: release.id, confirmed: true } });
              }}
            >
              {text("Confirm Permanent Removal", "确认永久释放")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
