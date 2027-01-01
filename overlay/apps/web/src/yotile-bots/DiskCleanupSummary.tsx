import { Badge } from "~/components/ui/badge";
import type { DiskCheckStatus, DiskWorktree } from "./client";
import { pickLocale, useYotileText } from "./i18n";

type Scan = NonNullable<DiskCheckStatus["lastScan"]>;
type Advisory = NonNullable<Scan["advisory"]>;

export function diskSize(kib: number | null | undefined) {
  if (kib == null) return "—";
  if (Math.abs(kib) >= 1_048_576) return (kib / 1_048_576).toFixed(2) + " GiB";
  if (Math.abs(kib) >= 1024) return (kib / 1024).toFixed(1) + " MiB";
  if (Math.abs(kib) >= 1) return Math.round(kib) + " KiB";
  return Math.round(kib * 1024) + " B";
}

function gitStatus(item: DiskWorktree) {
  return [
    item.dirtyCount == null
      ? pickLocale("Git Status Unknown", "Git 状态未知")
      : item.dirtyCount
        ? pickLocale("Uncommitted Changes: ", "未提交改动 ") + item.dirtyCount
        : pickLocale("Working Tree Clean", "工作区干净"),
    item.ahead ? pickLocale("Ahead of Upstream: ", "领先上游 ") + item.ahead : null,
    item.behind ? pickLocale("Behind Upstream: ", "落后上游 ") + item.behind : null,
    item.upstreamGone
      ? pickLocale("Upstream Branch Deleted", "上游分支已删除")
      : !item.hasUpstream
        ? pickLocale("No Upstream", "无上游")
        : null,
    item.busy
      ? pickLocale("In Use by a Process", "检测到进程占用")
      : pickLocale("No Process Usage Detected", "未检测到进程占用"),
    item.locked ? pickLocale("Locked", "已锁定") : null,
    item.orphan ? pickLocale("Missing Git Metadata", "Git 元数据缺失") : null,
    item.kind === "repo" ? pickLocale("Main Repository", "主仓库") : null,
  ].filter((status) => status !== null);
}

export function diskCleanupPrompt(
  deviceId: string | null,
  scan: NonNullable<DiskCheckStatus["reportScan"]>,
  version: string,
  generatedAt: string,
) {
  const { reportReference, advisory } = scan;
  if (!reportReference || !advisory) return null;
  const report =
    reportReference === "default"
      ? "~/.local/state/yotile-disk-report.txt"
      : pickLocale(
          "diskCheck.reportPath in the local maintenance config (read from YOTILE_BOTS_MAINTENANCE_CONFIG if set, or ~/.yotile/maintenance.json)",
          "本机维护配置的 diskCheck.reportPath（优先读取 YOTILE_BOTS_MAINTENANCE_CONFIG 指定的配置，否则读取 ~/.yotile/maintenance.json）",
        );
  const { worktrees, caches } = advisory;
  if (
    [...worktrees, ...caches].some(
      (item) => item.number === null || !Number.isSafeInteger(item.number) || item.number < 1,
    )
  )
    return null;
  const host =
    deviceId && /^[a-z0-9_-]{1,64}$/i.test(deviceId) ? deviceId : pickLocale("Unset", "未设置");
  const space = Number.isFinite(scan.availKib)
    ? diskSize(scan.availKib)
    : pickLocale("Unknown", "未知");
  const used =
    scan.capacity && /^[0-9]{1,4}%$/.test(scan.capacity)
      ? scan.capacity
      : pickLocale("Unknown", "未知");
  const threshold = Number.isFinite(scan.thresholdGiB)
    ? scan.thresholdGiB
    : pickLocale("Unknown", "未知");
  return [
    pickLocale("# Disk Cleanup Review Request", "# 磁盘清理复核请求"),
    "",
    pickLocale(
      "Do not delete anything directly. First read the report on this host. For each numbered item, verify its path, ownership, uncommitted and unmerged changes, unpushed commits, and active processes or sessions. The report may refresh. Verify the report version, scan time, item number, category, size, and status. If they differ, ask for the latest prompt first. Propose cleanup by item number with estimated space savings, then wait for my approval of each item before taking action.",
      "严禁直接删除。先在本机读取巡检报告，按编号核实具体路径、归属、未提交和未合并改动、未推送提交与进程或会话的活跃状态。报告可能刷新。请核对报告版本、扫描时间、编号、类别、体积与状态。发现不一致时先索取最新提示词。给出带编号和预计回收空间的清理提案，等我逐项确认后再执行。",
    ),
    "",
    pickLocale("- Report Version: ", "- 报告版本：") + version,
    pickLocale("- Scan Time: ", "- 扫描时间：") + scan.startedAt,
    ...(generatedAt !== scan.startedAt
      ? [pickLocale("- Report Generated: ", "- 报告生成时间：") + generatedAt]
      : []),
    pickLocale("- Host ID: ", "- 主机 ID：") + host,
    pickLocale("- Free Space: ", "- 可用空间：") +
      space +
      pickLocale(", usage ", "，占用率 ") +
      used +
      pickLocale(", low space threshold ", "，低空间阈值 ") +
      threshold +
      " GiB",
    pickLocale("- Local Disk Check Report: ", "- 本机巡检报告：") + report,
    "",
    ...worktrees.map(
      (item) =>
        "- worktree #" +
        item.number +
        " · " +
        diskSize(item.kib) +
        " · " +
        (item.dirtyCount == null ? "unknown" : item.dirtyCount === 0 ? "clean" : "dirty"),
    ),
    ...caches.map((item) => "- cache #" + item.number + " · " + diskSize(item.kib)),
  ].join("\n");
}

export function WorktreeReportList({ advisory }: { advisory: Advisory }) {
  const { text } = useYotileText();
  return (
    <>
      {advisory.worktrees.length ? (
        <ul className="divide-y divide-border/70 text-xs">
          {advisory.worktrees.map((item, index) => (
            <li key={index} className="space-y-2 py-3 first:pt-0">
              <ReportPath {...item} />
              <p className="wrap-anywhere text-muted-foreground">
                {item.branch ?? text("Branch Unknown", "分支未知")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {gitStatus(item).map((label) => (
                  <Badge key={label} size="sm" variant="secondary">
                    {label}
                  </Badge>
                ))}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          {text("No working directories found.", "未发现工作目录。")}
        </p>
      )}
      {advisory.worktrees.length < advisory.worktreeCount && <MoreInReport />}
    </>
  );
}

export function CacheReportList({ advisory }: { advisory: Advisory }) {
  const { text } = useYotileText();
  return (
    <>
      {advisory.caches.length ? (
        <ul className="divide-y divide-border/70 text-xs">
          {advisory.caches.map((item, index) => (
            <li key={index} className="py-3 first:pt-0">
              <ReportPath {...item} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          {text("No cache directories found.", "未发现缓存目录。")}
        </p>
      )}
      {advisory.caches.length < advisory.cacheCount && <MoreInReport />}
    </>
  );
}

function ReportPath({
  number,
  path,
  kib,
}: {
  number: number | null;
  path: string;
  kib: number | null;
}) {
  return (
    <div className="flex items-baseline gap-2">
      {number !== null && (
        <span className="shrink-0 font-mono text-muted-foreground">#{number}</span>
      )}
      <code className="min-w-0 flex-1 select-text wrap-anywhere">{path}</code>
      <span className="shrink-0 tabular-nums">{diskSize(kib)}</span>
    </div>
  );
}

function MoreInReport() {
  const { text } = useYotileText();
  return (
    <p className="mt-3 text-xs text-muted-foreground">
      {text("See the raw report for the remaining directories.", "其余目录可在原始报告中查看。")}
    </p>
  );
}
