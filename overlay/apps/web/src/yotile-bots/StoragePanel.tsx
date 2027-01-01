import { useEffect, useState } from "react";
import { ChevronDown, Copy, Plus } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { EngineConfirmation } from "./EnginePipelines";
import { BotRequestError, messageOf, request } from "./client";
import { Confirm, ReadStatus, useManagementAction } from "./ManagementPanels";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { changedLines } from "./revisionDiff";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import {
  revisionPresentation,
  storageConnectionLabel,
  storageTime,
  type StorageConnection,
} from "./storagePresentation";
import { useYotileText } from "./i18n";

interface Overview extends StorageConnection {
  sqliteVersion: string;
  fts5: boolean;
  hubUrl: string | null;
  counts: Record<string, number | null>;
  upstream?: {
    backups: Overview["backups"];
    snapshot: Overview["snapshot"];
    lastSnapshotError: string | null;
  } | null;
  backups: { latestAt: number | null; count: number; keep: number } | null;
  snapshot: {
    configured: boolean;
    remoteState: string;
    commit?: string | null;
    revision?: number | null;
  } | null;
  lastFollowerSync: number | null;
  lastSnapshotError: string | null;
}
interface Device {
  id: string;
  label: string;
  version: number;
  can_write: number;
  created_at: number;
  revoked_at: number | null;
}
interface Revision {
  id: string;
  transaction_id: string;
  actor: string;
  entity: string;
  operation: string;
  created_at: number;
  summary: string | null;
  targetName?: string | null;
  rolledBack?: boolean;
  previewable: boolean;
}
interface RevisionPage {
  revisions: Revision[];
  nextBefore: number | null;
}
interface Preview {
  path: string;
  current: string | null;
  previous: string | null;
  expectedRevision: number;
  canRollback: boolean;
}

function useStorageData<T>(path: string | null, version: number, poll?: number) {
  const [state, setState] = useState<{
    path: string;
    data?: T;
    error?: string;
    unsupported?: boolean;
  }>();
  useEffect(() => {
    if (!path) return;
    let active = true;
    let sequence = 0;
    const load = () => {
      const id = ++sequence;
      void request<T>(path).then(
        (data) => {
          if (active && id === sequence) setState({ path, data });
        },
        (error) => {
          if (active && id === sequence)
            setState({
              path,
              error: messageOf(error),
              unsupported: error instanceof BotRequestError && error.status === 404,
            });
        },
      );
    };
    load();
    const timer = poll ? window.setInterval(load, poll) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [path, version, poll]);
  return path && state?.path === path ? state : undefined;
}

function SnapshotCommit({ commit }: { commit: string }) {
  const { text } = useYotileText();
  async function copy() {
    try {
      await navigator.clipboard.writeText(commit);
      toastManager.add({
        type: "success",
        title: text("Full commit SHA copied", "已复制完整提交号"),
      });
    } catch (error) {
      toastManager.add({ type: "error", title: messageOf(error) });
    }
  }
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      className="-ms-1 px-1 font-mono"
      aria-label={text("Copy Full Snapshot Commit SHA", "复制完整快照提交号")}
      title={commit}
      onClick={() => void copy()}
    >
      {commit.slice(0, 7)} <Copy className="size-3" />
    </Button>
  );
}

function DeviceTable({
  devices,
  busy = false,
  onRevoke,
}: {
  devices: Device[];
  busy?: boolean;
  onRevoke?: (device: Device) => void;
}) {
  const { text } = useYotileText();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-start text-sm">
        <thead>
          <tr className="border-b border-border text-muted-foreground">
            {[
              text("Device", "设备"),
              text("Permissions", "权限"),
              onRevoke ? text("Status", "状态") : text("Revoked At", "吊销时间"),
              ...(onRevoke ? [text("Actions", "操作")] : []),
            ].map((label, index) => (
              <th
                scope="col"
                key={label}
                className={cn(
                  "pb-2 text-xs font-medium",
                  index === 3 ? "text-end" : "pe-2 text-start",
                )}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {devices.map((device) => (
            <tr key={device.id}>
              <td className="py-3 pe-2 font-medium" title={device.id}>
                {device.label}
              </td>
              <td className="pe-2">
                {device.can_write ? text("Read/Write", "读写") : text("Read-only", "只读")}
              </td>
              <td className="pe-2">
                {onRevoke ? (
                  <span className="text-emerald-700 dark:text-emerald-400">
                    {text("Active", "有效")}
                  </span>
                ) : (
                  storageTime(device.revoked_at)
                )}
              </td>
              {onRevoke && (
                <td className="text-end">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    aria-label={text("Revoke ", "吊销 ") + device.label}
                    onClick={() => onRevoke(device)}
                  >
                    {text("Revoke", "吊销")}
                  </Button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function StoragePanel({ openLegacy }: { openLegacy: () => void }) {
  const { text } = useYotileText();
  const counts = [
    ["active_bots", text("Active Bots", "活跃助手")],
    ["projects", text("Projects", "项目")],
    ["memory_entries", text("Memory Entries", "记忆条目")],
    ["active_hub_devices", text("Active Devices", "有效设备")],
  ] as const;
  const remoteState: Record<string, string> = {
    pushed: text("Pushed", "已推送"),
    pulled: text("Pulled", "已拉取"),
    pending: text("Pending Sync", "待同步"),
    error: text("Error", "异常"),
    unconfigured: text("Remote Not Configured", "未配置远端"),
  };
  const [version, bump] = useState(0);
  const [cursors, setCursors] = useState<number[]>([]);
  const [showInternal, setShowInternal] = useState(false);
  const [showEnrollment, setShowEnrollment] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [confirmation, confirm] = useState<{
    title: string;
    description: string;
    apply: () => Promise<void>;
  }>();
  const { busy, error, run } = useManagementAction();
  const overview = useStorageData<Overview>("/storage/overview", version, busy ? undefined : 6000);
  const data = overview?.data;
  const hub = data?.mode === "hub";
  const follower = data?.mode === "agent" || data?.mode === "snapshot-follower";
  const devices = useStorageData<{ devices: Device[] }>(hub ? "/storage/devices" : null, version);
  const cursor = cursors.at(-1);
  const revisionPath =
    data && data.mode !== "snapshot-follower"
      ? "/revisions?limit=30" +
        (showInternal ? "" : "&contentOnly=1") +
        (cursor ? "&before=" + cursor : "")
      : null;
  const revisions = useStorageData<RevisionPage>(revisionPath, version);
  const preview = useStorageData<Preview>(
    previewId && !confirmation ? "/revisions/" + previewId + "/preview" : null,
    version,
  );
  const refresh = () => bump((n) => n + 1);
  async function mutate(path: string, body: object, timeout = 5000) {
    await request(path, "POST", { ...body, confirmed: true }, timeout);
    refresh();
  }
  if (overview?.unsupported)
    return (
      <Button variant="outline" onClick={openLegacy}>
        {text("Open File Sync Settings", "打开文件同步设置")}
      </Button>
    );
  if (!data) return <ReadStatus error={overview?.error ?? ""} reload={refresh} />;
  const activeDevices = devices?.data?.devices.filter((device) => device.revoked_at == null) ?? [];
  const revokedDevices = devices?.data?.devices.filter((device) => device.revoked_at != null) ?? [];
  const backup = data.backups ?? data.upstream?.backups;
  const snapshot = data.snapshot ?? data.upstream?.snapshot;
  const snapshotError = data.lastSnapshotError ?? data.upstream?.lastSnapshotError;
  const roles = {
    standalone: text("Standalone", "独立主机"),
    hub: text("Hub", "主库"),
    agent: text("Agent", "从机"),
    "snapshot-follower": text("Snapshot follower", "快照跟随端"),
  };
  const syncStatus = data.degraded
    ? text("Needs attention", "需要关注")
    : data.mode === "standalone"
      ? text("Local only", "仅本机")
      : data.mode === "snapshot-follower"
        ? text("Snapshot", "快照同步")
        : hub || data.sseOnline
          ? text("Live sync", "实时同步")
          : text("Polling", "轮询同步");
  const metrics = [
    [text("Storage mode", "存储模式"), "SQLite"],
    [text("Host role", "主机角色"), roles[data.mode]],
    [
      text("Database access", "数据库权限"),
      data.readOnly ? text("Read-only", "只读") : text("Read/Write", "读写"),
    ],
    [text("Sync status", "同步状态"), syncStatus],
  ];
  return (
    <div className="@container space-y-5">
      <section
        className="space-y-4 rounded-xl border border-border/70 bg-card p-4 sm:p-5"
        aria-label={text("Storage and Connection Overview", "存储与连接总览")}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-sm font-medium" role="status">
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                data.degraded ? "bg-amber-500" : "bg-emerald-500",
              )}
            />
            <span className="wrap-anywhere">{storageConnectionLabel(data)}</span>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={refresh}>
              {text("Refresh Status", "刷新状态")}
            </Button>
            <Button size="sm" variant="outline" onClick={openLegacy}>
              {text("Legacy Git Sync", "旧版 Git 同步")}
            </Button>
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-4 border-y border-border/60 py-4 @min-[30rem]:grid-cols-4">
          {metrics.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-sm font-medium">{value}</dd>
            </div>
          ))}
        </dl>
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {counts.map(([key, label]) => (
            <div className="flex items-baseline gap-1.5" key={key}>
              <dt>{label}</dt>
              <dd className="font-medium text-foreground">
                {data.counts[key] ??
                  (key === "active_hub_devices" && devices?.data ? activeDevices.length : "—")}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-xs wrap-anywhere text-muted-foreground">
          SQLite <span>{data.sqliteVersion}</span> · FTS5{" "}
          {data.fts5 ? text("Available", "可用") : text("Unavailable", "不可用")}
          {text(" · Documents ", " · 文档 ")}
          {data.counts.documents ?? "—"}
          {data.hubUrl && " · " + data.hubUrl}
        </p>
      </section>
      <section className="space-y-3 py-1" aria-label={text("Connected Devices", "已接入设备")}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-medium">{text("Connected Devices", "已接入设备")}</h2>
          {hub && (
            <Button
              size="xs"
              variant="outline"
              aria-expanded={showEnrollment}
              onClick={() => setShowEnrollment(!showEnrollment)}
            >
              <Plus className="size-3.5" /> {text(" Connect a New Device", " 接入新设备")}
            </Button>
          )}
        </div>
        {!hub && (
          <p className="text-xs text-muted-foreground">
            {text("Manage connected devices on the Hub host.", "请在主库设备上管理已接入设备。")}
          </p>
        )}
        {hub && showEnrollment && (
          <div className="space-y-1 rounded-lg bg-muted p-2 text-xs">
            <p>
              {text(
                "Run this command in a terminal on the Hub to receive device credentials through a local FIFO.",
                "在主库终端运行以下命令，通过本机 FIFO 接收设备凭据。",
              )}
            </p>
            <code className="block wrap-anywhere">
              {text(
                "node scripts/hub-device.mjs issue --confirm --label <device-label> --token-file <FIFO>",
                "node scripts/hub-device.mjs issue --confirm --label <设备标签> --token-file <FIFO>",
              )}
            </code>
          </div>
        )}
        {hub && !devices?.data && <ReadStatus error={devices?.error ?? ""} reload={refresh} />}
        {devices?.data &&
          (activeDevices.length > 0 ? (
            <DeviceTable
              devices={activeDevices}
              busy={busy}
              onRevoke={(device) => {
                if (busy) return;
                confirm({
                  title: text(`Revoke “${device.label}”?`, `吊销「${device.label}」？`),
                  description: text(
                    "This device’s credentials will be revoked and its connection will close.",
                    "该设备当前的凭据将失效，连接会断开。",
                  ),
                  apply: () =>
                    mutate("/storage/devices/" + device.id + "/revoke", {
                      version: device.version,
                    }),
                });
              }}
            />
          ) : (
            <p className="text-xs text-muted-foreground">
              {text("No active devices are connected.", "当前没有已接入的有效设备。")}
            </p>
          ))}
        {revokedDevices.length > 0 && (
          <details className="group rounded-lg border border-border/70 px-2.5">
            <summary className="flex list-none cursor-pointer items-center justify-between gap-2 py-2 text-xs font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
              {text("Revoked Devices (", "已吊销的历史设备 (")}
              {revokedDevices.length}){" "}
              <ChevronDown aria-hidden className="size-3.5 group-open:rotate-180" />
            </summary>
            <DeviceTable devices={revokedDevices} />
          </details>
        )}
      </section>
      <SettingsDisclosure
        title={text("Hot Backups & Snapshots", "热备与快照")}
        description={text("Recovery points and read-only copies", "恢复点与只读副本")}
      >
        <p className="text-xs text-muted-foreground">
          {text(
            "Automatically create SQLite hot backups and push read-only snapshots for disaster recovery",
            "自动执行 SQLite 热备并单向推送只读快照，仅作灾备留底",
          )}
        </p>
        <dl className="grid grid-cols-2 gap-2 text-xs">
          <div>
            <dt>{text("Last Hot Backup", "最近热备")}</dt>
            <dd>{storageTime(backup?.latestAt)}</dd>
          </div>
          <div>
            <dt>{text("Backups Retained", "保留份数")}</dt>
            <dd>{backup ? backup.count + " / " + backup.keep : "—"}</dd>
          </div>
          <div>
            <dt>{text("Snapshot Commit", "快照提交")}</dt>
            <dd>{snapshot?.commit ? <SnapshotCommit commit={snapshot.commit} /> : "—"}</dd>
          </div>
          <div>
            <dt>{text("Remote Status", "远端状态")}</dt>
            <dd>{snapshot ? (remoteState[snapshot.remoteState] ?? snapshot.remoteState) : "—"}</dd>
          </div>
          {data.lastFollowerSync && (
            <div>
              <dt>{text("Last Pull", "最近拉取")}</dt>
              <dd>{storageTime(data.lastFollowerSync)}</dd>
            </div>
          )}
        </dl>
        {snapshotError && (
          <p role="alert" className="text-xs text-destructive">
            {snapshotError}
          </p>
        )}
        {hub && (
          <Button
            size="sm"
            variant="outline"
            className="font-semibold"
            disabled={busy}
            onClick={() =>
              confirm({
                title: text(
                  "Back up and push a read-only snapshot now?",
                  "立即热备并推送只读快照？",
                ),
                description: text(
                  "Create a SQLite hot backup and push to the configured read-only Git snapshot remote.",
                  "创建 SQLite 热备并向已配置的只读 Git 快照远端发布。",
                ),
                apply: () => mutate("/storage/snapshot", {}, 300_000),
              })
            }
          >
            {text("Back Up and Push Read-Only Snapshot", "立即热备并推送只读快照")}
          </Button>
        )}
        {follower && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => mutate("/storage/snapshot", {}, 90_000))}
          >
            {text("Pull Snapshot Now", "立即拉取刷新")}
          </Button>
        )}
      </SettingsDisclosure>
      <SettingsDisclosure
        title={text("Revision History & Rollback", "修订历史与回滚")}
        description={text(
          "Review changes and restore previous document versions",
          "查看变更并恢复文档的旧版本",
        )}
      >
        <div className="flex justify-end">
          {revisionPath && (
            <Confirm
              checked={showInternal}
              onChange={(checked) => {
                setShowInternal(checked);
                setCursors([]);
              }}
            >
              {text("Show Internal Records", "显示系统内部记录")}
            </Confirm>
          )}
        </div>
        {revisionPath ? (
          !revisions?.data && <ReadStatus error={revisions?.error ?? ""} reload={refresh} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {text("View revisions and rollbacks on the Hub.", "请在主库查看修订与回滚。")}
          </p>
        )}
        {revisions?.data && (
          <>
            <ol className="divide-y divide-border">
              {revisions.data.revisions.map((row) => {
                const { title, summary } = revisionPresentation(row);
                return (
                  <li
                    key={row.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                  >
                    <div className="min-w-0 wrap-anywhere">
                      <p className="font-medium">{title}</p>
                      {summary && (
                        <p className="text-muted-foreground" title={row.summary ?? undefined}>
                          {summary}
                        </p>
                      )}
                      <p className="text-muted-foreground">{storageTime(row.created_at)}</p>
                      {showInternal && (
                        <p className="text-muted-foreground">
                          {row.entity} · {row.operation} · {row.actor} · {row.transaction_id}
                        </p>
                      )}
                    </div>
                    {row.previewable ? (
                      <Button size="xs" variant="outline" onClick={() => setPreviewId(row.id)}>
                        {text("Preview Diff", "预览差异")}
                      </Button>
                    ) : (
                      <span className="text-muted-foreground">{text("Record Only", "仅记录")}</span>
                    )}
                  </li>
                );
              })}
              {revisions.data.revisions.length === 0 && (
                <li className="py-2 text-xs text-muted-foreground">
                  {text("No revisions yet.", "暂无修订记录。")}
                </li>
              )}
            </ol>
            <div className="flex gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={!cursors.length}
                onClick={() => setCursors((old) => old.slice(0, -1))}
              >
                {text("Previous Page", "上一页")}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={!revisions.data.nextBefore}
                onClick={() => {
                  const next = revisions.data?.nextBefore;
                  if (next) setCursors((old) => [...old, next]);
                }}
              >
                {text("Next Page", "下一页")}
              </Button>
            </div>
          </>
        )}
      </SettingsDisclosure>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {previewId && !confirmation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPreviewId(null);
          }}
        >
          <DialogPopup className="max-w-3xl">
            <DialogTitle>{text("Revision Diff", "修订差异")}</DialogTitle>
            {preview?.data ? (
              <RevisionDiff
                preview={preview.data}
                rollback={() => {
                  const { path, expectedRevision } = preview.data!;
                  setPreviewId(null);
                  confirm({
                    title: text("Roll back this document?", "确认回滚文档？"),
                    description:
                      path +
                      text(
                        " will be restored to the version shown, creating a new revision.",
                        " 将恢复为所示内容，并记录一条新修订。",
                      ),
                    apply: () =>
                      mutate("/revisions/" + previewId + "/rollback", { expectedRevision }),
                  });
                }}
              />
            ) : (
              <ReadStatus error={preview?.error ?? ""} reload={refresh} />
            )}
          </DialogPopup>
        </Dialog>
      )}
      {confirmation && (
        <EngineConfirmation
          title={confirmation.title}
          description={confirmation.description}
          onCancel={() => confirm(undefined)}
          onConfirm={() => {
            const { apply } = confirmation;
            confirm(undefined);
            void run(apply);
          }}
        />
      )}
    </div>
  );
}

function RevisionDiff({ preview, rollback }: { preview: Preview; rollback: () => void }) {
  const { text } = useYotileText();
  const { before, after, firstLine } = changedLines(preview.current, preview.previous);
  return (
    <div className="space-y-3 text-sm">
      <p className="break-all">
        {text(`${preview.path} · Line ${firstLine}`, `${preview.path} · 第 ${firstLine} 行`)}
      </p>
      <div className="max-h-[50vh] overflow-auto rounded border border-border bg-muted/30 text-xs">
        {before.length > 0 && (
          <pre className="whitespace-pre-wrap bg-destructive/10 p-2">
            {before.map((line) => "− " + line).join("\n")}
          </pre>
        )}
        {after.length > 0 && (
          <pre className="whitespace-pre-wrap bg-emerald-500/10 p-2">
            {after.map((line) => "+ " + line).join("\n")}
          </pre>
        )}
        {!before.length && !after.length && (
          <p className="p-2">{text("Content is identical", "内容相同")}</p>
        )}
      </div>
      <Button variant="destructive" disabled={!preview.canRollback} onClick={rollback}>
        {text("Roll Back This Revision", "回滚此修订")}
      </Button>
      {!preview.canRollback && (
        <p className="text-xs text-muted-foreground">
          {text(
            "This document has changed. View the latest revision.",
            "此文档已有更新，请查看最新修订。",
          )}
        </p>
      )}
    </div>
  );
}
