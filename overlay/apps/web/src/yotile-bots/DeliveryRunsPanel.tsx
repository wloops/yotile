import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import {
  hasDeviceIdentity,
  identityIds,
  identityScopeSnapshot,
  messageOf,
  subscribeIdentityChanges,
  useBots,
} from "./client";
import { cardClass, SaveError, selectClass, useManagementAction } from "./ManagementPanels";
import {
  approveDeliveryFix,
  approveDeliveryRelease,
  cancelDeliveryRun,
  createDeliveryRun,
  listDeliveryProjects,
  listDeliveryRuns,
  syncDeliveryTracker,
  type DeliveryProject,
  type DeliveryRun,
  type DeliveryStage,
} from "./delivery";
import { useYotileText } from "./i18n";

type VisibleProject = { project: DeliveryProject; canWrite: boolean };
interface Snapshot {
  projects: Map<string, VisibleProject>;
  runs: DeliveryRun[];
}

export function DeliveryRunsPanel({ botId }: { botId?: string }) {
  const identity = useSyncExternalStore(subscribeIdentityChanges, identityScopeSnapshot);
  return <DeliveryRuns key={JSON.stringify([identity, botId])} botId={botId} />;
}

function DeliveryRuns({ botId }: { botId: string | undefined }) {
  const { text } = useYotileText();
  const { storageMode } = useBots();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ attempt: number; error?: string }>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [creating, setCreating] = useState(false);
  const connected = identityIds().filter((id) => !botId || id === botId);
  const identityKey = connected.join(",");
  const loading = loaded?.attempt !== attempt;
  const writable = !loading && !loaded?.error && storageMode !== "snapshot-follower";
  const eligible =
    writable && snapshot
      ? [...snapshot.projects.values()]
          .filter(
            ({ project, canWrite }) =>
              canWrite && project.status === "active" && project.delivery?.enabled,
          )
          .map(({ project }) => project)
      : [];

  useEffect(() => {
    if (!identityKey) return;
    let active = true;
    const ids = identityKey.split(",");
    const pairedRuns = hasDeviceIdentity() ? listDeliveryRuns(ids[0]!) : undefined;
    void Promise.all(
      ids.map(async (id) => {
        const [list, { runs }] = await Promise.all([
          listDeliveryProjects(id),
          pairedRuns ?? listDeliveryRuns(id),
        ]);
        const writable = list.writesEnabled && !list.sync.paused && !list.sync.conflict;
        const projectIds = new Set(list.projects.map((project) => project.id));
        return {
          projects: list.projects.map((project) => ({
            project,
            canWrite: writable && project.permission === "owner" && project.ownerBotId === id,
          })),
          runs: runs.filter((run) => projectIds.has(run.projectId)),
        };
      }),
    ).then(
      (results) => {
        if (!active) return;
        const projects = new Map<string, VisibleProject>();
        const runs = new Map<string, DeliveryRun>();
        for (const result of results) {
          for (const item of result.projects) {
            const previous = projects.get(item.project.id);
            if (!previous || item.project.permission === "owner")
              projects.set(item.project.id, item);
          }
          for (const run of result.runs) {
            if (run.version >= (runs.get(run.id)?.version ?? 0)) runs.set(run.id, run);
          }
        }
        setSnapshot({
          projects,
          runs: [...runs.values()].sort((a, b) => b.updatedAt - a.updatedAt),
        });
        setLoaded({ attempt });
      },
      (error: unknown) => {
        if (!active) return;
        setSnapshot(undefined);
        setLoaded({ attempt, error: messageOf(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, identityKey]);

  function changed(run: DeliveryRun) {
    setSnapshot((previous) => {
      if (!previous) return previous;
      const current = previous.runs.find((item) => item.id === run.id);
      if (current && current.version > run.version) return previous;
      return { ...previous, runs: [run, ...previous.runs.filter((item) => item.id !== run.id)] };
    });
  }

  return (
    <section className={cardClass} aria-label={text("Project Deliveries", "项目交付单")}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{text("Project Deliveries", "项目交付单")}</h2>
        <div className="flex flex-wrap gap-2">
          {eligible.length > 0 && !creating && (
            <Button size="xs" onClick={() => setCreating(true)}>
              {text("New Delivery", "新建交付单")}
            </Button>
          )}
          {identityKey && (
            <Button
              size="xs"
              variant="outline"
              disabled={loading}
              onClick={() => {
                setCreating(false);
                setAttempt((value) => value + 1);
              }}
            >
              {text("Refresh Deliveries", "刷新交付单")}
            </Button>
          )}
        </div>
      </header>
      {!identityKey && (
        <p className="text-xs text-muted-foreground">
          {text(
            "Connect Bot credentials or pair a device to view project deliveries.",
            "连接 Bot 凭据或配对后可查看项目交付单。",
          )}
        </p>
      )}
      {identityKey && loading && (
        <p role="status" className="text-xs text-muted-foreground">
          {text("Loading deliveries…", "正在读取交付单…")}
        </p>
      )}
      <SaveError error={loaded?.error ?? ""} />
      {creating && eligible.length > 0 && (
        <CreateDelivery projects={eligible} close={() => setCreating(false)} created={changed} />
      )}
      {!loading && snapshot?.runs.length === 0 && (
        <p className="text-xs text-muted-foreground">{text("No deliveries yet", "暂无交付单")}</p>
      )}
      {snapshot?.runs.map((run) => {
        const access = snapshot.projects.get(run.projectId);
        if (!access) return null;
        return (
          <DeliveryCard
            key={JSON.stringify([run.id, run.version, access.project.revision, writable])}
            run={run}
            project={access.project}
            canWrite={writable && access.canWrite}
            changed={changed}
          />
        );
      })}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1 text-sm">
      <span>{label}</span>
      {children}
    </label>
  );
}

function CreateDelivery({
  projects,
  close,
  created,
}: {
  projects: DeliveryProject[];
  close: () => void;
  created: (run: DeliveryRun) => void;
}) {
  const { text } = useYotileText();
  const [projectId, selectProject] = useState(projects.length === 1 ? (projects[0]?.id ?? "") : "");
  const [issueRef, setIssueRef] = useState("");
  const [issueTitle, setIssueTitle] = useState("");
  const [issueUrl, setIssueUrl] = useState("");
  const [highRisk, setHighRisk] = useState(false);
  const [scopeSummary, setScopeSummary] = useState("");
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const action = useManagementAction();
  const project = projects.find((item) => item.id === projectId);

  return (
    <form
      aria-label={text("New Delivery", "新建交付单")}
      className="space-y-3 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!project || !issueRef.trim() || !issueTitle.trim()) return;
        void action.run(async () => {
          const run = await createDeliveryRun(project.ownerBotId, project.id, {
            sourceKind: "manual",
            issueRef: issueRef.trim(),
            issueTitle: issueTitle.trim(),
            highRisk,
            ...(issueUrl.trim() && { issueUrl: issueUrl.trim() }),
            ...(scopeSummary.trim() && { scopeSummary: scopeSummary.trim() }),
            ...(acceptanceCriteria.trim() && { acceptanceCriteria: acceptanceCriteria.trim() }),
          });
          created(run);
          close();
        });
      }}
    >
      <fieldset disabled={action.busy} className="min-w-0 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={text("Project", "项目")}>
            <select
              className={selectClass}
              required
              value={projectId}
              onChange={(event) => selectProject(event.target.value)}
            >
              <option value="">{text("Select a project", "选择项目")}</option>
              {projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.delivery?.tracker?.adapter}
                </option>
              ))}
            </select>
          </Field>
          <Field label={text("Issue ID", "工单号")}>
            <Input
              required
              maxLength={256}
              value={issueRef}
              onChange={(event) => setIssueRef(event.target.value)}
            />
          </Field>
          <Field label={text("Issue Title", "工单标题")}>
            <Input
              required
              maxLength={240}
              value={issueTitle}
              onChange={(event) => setIssueTitle(event.target.value)}
            />
          </Field>
          <Field label={text("Issue URL (optional)", "工单链接（可选）")}>
            <Input
              type="url"
              maxLength={2048}
              value={issueUrl}
              onChange={(event) => setIssueUrl(event.target.value)}
            />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="accent-primary"
            checked={highRisk}
            onChange={(event) => setHighRisk(event.target.checked)}
          />
          {text("High Risk", "高风险")}
        </label>
        <Field label={text("Fix Scope", "修复范围")}>
          <Textarea
            rows={2}
            maxLength={4096}
            value={scopeSummary}
            onChange={(event) => setScopeSummary(event.target.value)}
          />
        </Field>
        <Field label={text("Acceptance Criteria", "验收条件")}>
          <Textarea
            rows={2}
            maxLength={4096}
            value={acceptanceCriteria}
            onChange={(event) => setAcceptanceCriteria(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={!project || !issueRef.trim() || !issueTitle.trim()}
          >
            {text("Create Delivery", "创建交付单")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={close}>
            {text("Back", "返回")}
          </Button>
        </div>
      </fieldset>
      <SaveError error={action.error} />
    </form>
  );
}

function Evidence({ run, project }: { run: DeliveryRun; project: DeliveryProject }) {
  const { text } = useYotileText();
  const { checks, review, headCommitSha } = run;
  const commands = project.delivery?.checkCommands ?? [];
  return (
    <div className="space-y-1 wrap-anywhere text-xs">
      <p>
        {text("Required Checks · ", "必跑检查 · ")}
        {checks
          ? checks.commitSha !== headCommitSha
            ? text("For an older commit", "对应旧提交")
            : checks.passed
              ? text("Passed", "通过")
              : text("Failed", "未通过")
          : text("Not Reported", "未上报")}
      </p>
      {checks?.summary && (
        <p className="whitespace-pre-wrap text-muted-foreground">{checks.summary}</p>
      )}
      {commands.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {commands.map((command, index) => (
            <li key={index}>
              <code>{command}</code> ·{" "}
              {checks?.commitSha === headCommitSha && checks?.commands.includes(command)
                ? text("Recorded in check report", "已记录于检查报告")
                : text("No record for the current commit", "缺少当前提交的记录")}
            </li>
          ))}
        </ul>
      )}
      <p>
        {text("Independent Review · ", "独立评审 · ")}
        {review
          ? (review.verdict === "skipped" ? text("Skipped", "已跳过") : review.verdict) +
            " · " +
            review.rounds +
            text(" round(s)", " 轮") +
            (review.commitSha !== headCommitSha
              ? text(" · For an older commit", " · 对应旧提交")
              : "")
          : text("Not Reported", "未上报")}
      </p>
      {review?.summary && (
        <p className="whitespace-pre-wrap text-muted-foreground">{review.summary}</p>
      )}
    </div>
  );
}

function issueLink(value: string | null) {
  const url = value && URL.parse(value);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : undefined;
}

type Confirmation = "fix" | "release" | "cancel";

function DeliveryCard({
  run,
  project,
  canWrite,
  changed,
}: {
  run: DeliveryRun;
  project: DeliveryProject;
  canWrite: boolean;
  changed: (run: DeliveryRun) => void;
}) {
  const { text } = useYotileText();
  const trackerStates = {
    pending: text("Pending Sync", "待同步"),
    error: text("Sync Failed", "同步失败"),
    synced: text("Synced", "已同步"),
  } as const;
  const checkpointLabels = {
    fix_approved: text("Fix Approval", "修复批准"),
    completed: text("Delivery Complete", "交付完成"),
  } as const;
  const stages: Record<DeliveryStage, string> = {
    draft: text("Awaiting Fix Approval", "待批准修复"),
    fix_approved: text("Fix Approved", "已批准修复"),
    in_review: text("In Review", "评审中"),
    release_approved: text("Release Approved", "已批准发布"),
    completed: text("Completed", "已完成"),
    canceled: text("Canceled", "已取消"),
    frozen: text("Frozen", "已冻结"),
  };
  const [confirm, setConfirm] = useState<Confirmation>();
  const [targetId, setTargetId] = useState("");
  const target = project.delivery?.environments.find(({ id }) => id === targetId);
  const [reason, setReason] = useState("");
  const action = useManagementAction();
  const canAdvance =
    canWrite &&
    project.ownerBotId === run.ownerBotId &&
    project.status === "active" &&
    !!project.delivery?.enabled;
  const canRelease =
    canAdvance &&
    (run.stage === "fix_approved" ||
      run.stage === "in_review" ||
      run.stage === "release_approved") &&
    !!run.headCommitSha;
  const canCancel = canWrite && run.stage !== "completed" && run.stage !== "canceled";
  const checkpoints = (
    Object.keys(checkpointLabels) as Array<keyof typeof checkpointLabels>
  ).flatMap((key) => {
    const receipt = run.writebacks[key];
    return receipt ? [{ key, receipt }] : [];
  });
  const canSync =
    canAdvance &&
    run.stage !== "canceled" &&
    run.stage !== "frozen" &&
    checkpoints.some(({ receipt }) => receipt.status !== "synced");
  const href = issueLink(run.issueUrl);
  const title = {
    fix: text("Confirm Fix Approval", "确认批准修复"),
    release: text("Confirm Merge and Release Approval", "确认批准合并发布"),
    cancel: text("Confirm Delivery Cancellation", "确认取消交付"),
  } as const;

  function apply() {
    const actor = project.ownerBotId;
    const sha = run.headCommitSha;
    if (confirm === "fix" && canAdvance && run.stage === "draft")
      return approveDeliveryFix(actor, run);
    if (confirm === "release" && canRelease && sha && target)
      return approveDeliveryRelease(actor, run, {
        expectedProjectRevision: project.revision,
        commitSha: sha,
        targetEnvironmentId: targetId,
        ...(reason.trim() && { overrideReviewReason: reason.trim() }),
      });
    if (confirm === "cancel" && canCancel && reason.trim())
      return cancelDeliveryRun(actor, run, reason.trim());
    return undefined;
  }

  return (
    <article
      aria-label={run.issueRef + " " + run.issueTitle}
      className="space-y-3 rounded-lg border border-border p-3"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 wrap-anywhere">
          <h3 className="text-sm font-medium">{run.issueTitle}</h3>
          <p className="text-xs text-muted-foreground">
            {project.name} · {run.trackerAdapter} ·{" "}
            {href ? (
              <a className="text-foreground underline" href={href} target="_blank" rel="noreferrer">
                {run.issueRef}
              </a>
            ) : (
              run.issueRef
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {run.highRisk && (
            <Badge size="sm" variant="outline">
              {text("High Risk", "高风险")}
            </Badge>
          )}
          <Badge size="sm" variant={run.stage === "completed" ? "success" : "secondary"}>
            {stages[run.stage]}
          </Badge>
        </div>
      </header>
      <p className="wrap-anywhere text-xs text-muted-foreground">
        {text("Branch · ", "分支 · ")} {run.branch ?? text("Not Reported", "未上报")}　
        {text(" Commit · ", " 提交 · ")}{" "}
        {run.headCommitSha ? (
          <code title={run.headCommitSha}>{run.headCommitSha.slice(0, 12)}</code>
        ) : (
          text("Not Reported", "未上报")
        )}
      </p>
      <Evidence run={run} project={project} />
      {run.releaseApproval && (
        <p className="wrap-anywhere text-xs text-muted-foreground">
          {text("Release Authorization · ", "发布授权 · ")}{" "}
          {run.releaseApproval.targetEnvironmentId} ·{" "}
          <code>{run.releaseApproval.boundCommitSha}</code>
          {run.releaseApproval.invalidatedAt && text(" · Expired", " · 已失效")}
        </p>
      )}
      {run.cancellation && (
        <p className="wrap-anywhere text-xs text-muted-foreground">
          {text("Cancellation Reason · ", "取消原因 · ")} {run.cancellation.reason}
        </p>
      )}
      <div className="space-y-1 text-xs text-muted-foreground">
        {checkpoints.length ? (
          checkpoints.map(({ key, receipt }) => (
            <p key={key} className="wrap-anywhere">
              {text("Issue Writeback · ", "工单回写 · ")} {checkpointLabels[key]} ·{" "}
              {trackerStates[receipt.status]}
              {receipt.lastError && " · " + receipt.lastError}
            </p>
          ))
        ) : (
          <p>{text("Issue Writeback · No records yet", "工单回写 · 暂无记录")}</p>
        )}
      </div>
      {!confirm && (canAdvance || canCancel) && (
        <div className="flex flex-wrap gap-2">
          {canAdvance && run.stage === "draft" && (
            <Button size="xs" disabled={action.busy} onClick={() => setConfirm("fix")}>
              {text("Approve Fix (Gate 1)", "批准修复（门禁 1）")}
            </Button>
          )}
          {canRelease && (
            <Button
              size="xs"
              disabled={action.busy}
              onClick={() => {
                setConfirm("release");
                setReason("");
              }}
            >
              {run.stage === "release_approved"
                ? text("Reapprove Merge and Release", "重新批准合并发布")
                : text("Approve Merge and Release (Gate 2)", "批准合并发布（门禁 2）")}
            </Button>
          )}
          {canSync && (
            <Button
              size="xs"
              variant="outline"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  changed(await syncDeliveryTracker(project.ownerBotId, run.id));
                })
              }
            >
              {text("Retry Issue Sync", "补同步工单")}
            </Button>
          )}
          {canCancel && (
            <Button
              size="xs"
              variant="outline"
              disabled={action.busy}
              onClick={() => {
                setConfirm("cancel");
                setReason("");
              }}
            >
              {text("Cancel Delivery", "取消交付")}
            </Button>
          )}
        </div>
      )}
      {confirm && (
        <form
          aria-label={title[confirm]}
          className="rounded-lg border border-border bg-muted/30 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              const pending = apply();
              if (!pending) return;
              changed(await pending);
              setConfirm(undefined);
            });
          }}
        >
          <fieldset disabled={action.busy} className="min-w-0 space-y-2">
            <legend className="text-sm font-medium">{title[confirm]}</legend>
            {confirm === "fix" && (
              <dl className="space-y-1 wrap-anywhere text-sm">
                <dt className="font-medium">{text("Fix Scope", "修复范围")}</dt>
                <dd className="whitespace-pre-wrap">
                  {run.scopeSummary ?? text("Not provided", "未填写")}
                </dd>
                <dt className="font-medium">{text("Acceptance Criteria", "验收条件")}</dt>
                <dd className="whitespace-pre-wrap">
                  {Array.isArray(run.acceptanceCriteria)
                    ? run.acceptanceCriteria.join("\n")
                    : (run.acceptanceCriteria ?? text("Not provided", "未填写"))}
                </dd>
              </dl>
            )}
            {confirm === "release" && (
              <>
                <p className="wrap-anywhere text-sm font-medium">
                  {text("Release Commit SHA · ", "发布 Commit SHA · ")}{" "}
                  <code>{run.headCommitSha}</code>
                </p>
                <Evidence run={run} project={project} />
                <Field label={text("Target Environment", "目标环境")}>
                  <select
                    required
                    className={selectClass}
                    value={targetId}
                    onChange={(event) => setTargetId(event.target.value)}
                  >
                    <option value="">
                      {project.delivery?.environments.length
                        ? text("Select a release environment", "选择发布环境")
                        : text("No target environments configured", "项目尚未配置目标环境")}
                    </option>
                    {project.delivery?.environments.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name} · {id}
                      </option>
                    ))}
                  </select>
                </Field>
                {target && (
                  <div className="space-y-1 wrap-anywhere text-sm">
                    <p>
                      {text("Host · ", "主机 · ")} {target.hostId ?? text("Unspecified", "未指定")}
                    </p>
                    <p>
                      {text("Deploy Command · ", "部署命令 · ")}{" "}
                      {target.deployCommand ?? text("Not configured", "未配置")}
                    </p>
                    {target.runbook && (
                      <p className="whitespace-pre-wrap">Runbook · {target.runbook}</p>
                    )}
                    {target.verifyCommands?.map((command, index) => (
                      <p key={index}>
                        {text("Verification Command · ", "复验命令 · ")} {command}
                      </p>
                    ))}
                  </div>
                )}
                <Field label={text("Review Override Reason (optional)", "评审覆盖理由（可选）")}>
                  <Textarea
                    rows={2}
                    maxLength={1800}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </Field>
              </>
            )}
            {confirm === "cancel" && (
              <Field label={text("Cancellation Reason", "取消原因")}>
                <Textarea
                  rows={2}
                  required
                  maxLength={1800}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                variant={confirm === "cancel" ? "destructive-outline" : "default"}
                disabled={
                  (confirm === "release" && !target) || (confirm === "cancel" && !reason.trim())
                }
              >
                {title[confirm]}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setConfirm(undefined)}
              >
                {text("Back", "返回")}
              </Button>
            </div>
          </fieldset>
        </form>
      )}
      <SaveError error={action.error} />
    </article>
  );
}
