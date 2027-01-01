import { pickLocale } from "./localeText.ts";

export function canApproveCleanup(candidate: {
  grade: string;
  approvable: boolean;
  reasons: ReadonlyArray<{ grade: string }>;
}) {
  return (
    (candidate.grade === "green" || (candidate.grade === "yellow" && candidate.approvable)) &&
    candidate.reasons.every((reason) => reason.grade !== "red")
  );
}

export function cleanupCountdown(expiresAt: string | null, now: number) {
  const expires = expiresAt === null ? NaN : Date.parse(expiresAt);
  if (!Number.isFinite(expires)) return pickLocale("Unknown Expiry", "到期时间未知");
  const seconds = Math.ceil((expires - now) / 1000);
  if (seconds <= 0)
    return pickLocale(
      "Expired. Waiting for the daemon to update the status.",
      "已到期，等待守护进程更新状态",
    );
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return (
    hours +
    pickLocale(" h ", " 小时 ") +
    minutes +
    pickLocale(" m ", " 分 ") +
    (seconds % 60) +
    pickLocale(" s", " 秒")
  );
}

export function cleanupReasonLabel(code: string) {
  const reasonLabels: Partial<Record<string, string>> = {
    settlement_window: pickLocale(
      "Linked thread closed less than 7 days ago",
      "关联线程结单未满 7 天",
    ),
    upgrade_window: pickLocale(
      "Upgrade has not run stably for 14 days yet",
      "升级后稳定运行未满 14 天",
    ),
    merge_unverified: pickLocale(
      "Could not verify that HEAD is merged into the target branch",
      "无法证明 HEAD 已合入目标分支",
    ),
    unmerged_head: pickLocale("HEAD contains unmerged commits", "HEAD 包含尚未合入的提交"),
    settlement_unverified: pickLocale(
      "No verified settlement for this worktree",
      "暂无此工作树的结单证据",
    ),
    rebuildable_artifact: pickLocale(
      "Ignored build output with a build script or lockfile. Review its contents before approving.",
      "Git 忽略的构建产物，具有构建脚本或锁文件。请核对目录内容后再批复。",
    ),
    artifact_rebuild_unverified: pickLocale(
      "Could not verify how to rebuild this directory",
      "无法确认如何重建此目录",
    ),
    artifact_unsafe_content: pickLocale("Unsafe artifact contents", "产物包含不安全的内容"),
    backup_review: pickLocale("Review this backup before removing it", "请核对备份后再移除"),
    backup_timestamp_unverified: pickLocale("Could not verify the backup date", "无法确认备份时间"),
    backup_unsafe_content: pickLocale("Unsafe backup contents", "备份包含不安全的内容"),
    newer_equivalent_recovery_unverified: pickLocale(
      "No newer equivalent recovery point was found",
      "未找到更新的等效恢复点",
    ),
    nested_worktree_unverified: pickLocale(
      "Nested repository status needs review",
      "嵌套仓库状态需核对",
    ),
    git_move_unverified: pickLocale(
      "Could not verify that the entire worktree can be moved safely",
      "无法确认整棵工作树可安全移动",
    ),
    contains_submodules: pickLocale(
      "The worktree contains Git submodules",
      "工作树包含 Git 子模块",
    ),
    process_visibility_unverified: pickLocale(
      "Some local processes could not be checked. Review this item before approving.",
      "部分本机进程无法检查。请核对该项目后再批复。",
    ),
  };
  return reasonLabels[code] ?? pickLocale("Review the recorded evidence", "请核对记录中的证据");
}

export function cleanupIssueLabel(issue: string) {
  const paths = [
    ["project path unavailable: ", "Registered project path unavailable", "注册项目路径不可用"],
    [
      "thread worktree path unavailable: ",
      "Thread worktree path unavailable",
      "线程工作树路径不可用",
    ],
    ["directory inventory unavailable: ", "Directory listing unavailable", "无法读取目录列表"],
    ["asset inventory unavailable: ", "Asset inventory unavailable", "无法读取资产清单"],
    [
      "Git alternates unavailable: ",
      "Git alternate object directories could not all be read",
      "部分 Git 备用对象目录无法读取",
    ],
    ["Git worktree path unavailable: ", "Git worktree path unavailable", "Git 工作树路径不可用"],
    ["Git metadata unavailable: ", "Git metadata unavailable", "Git 元数据不可用"],
    ["Git metadata needs review: ", "Git metadata needs review", "Git 元数据需核对"],
    [
      "migration recovery point unavailable: ",
      "Migration recovery point unavailable",
      "迁移恢复点不可用",
    ],
  ] as const;
  for (const [prefix, en, zh] of paths) {
    if (issue.startsWith(prefix)) return pickLocale(en, zh) + " · " + issue.slice(prefix.length);
  }
  if (issue.startsWith("local T3 projection: "))
    return pickLocale("Local T3 projection unavailable", "本机 T3 投影不可用");
  const labels: Record<string, [string, string]> = {
    "local T3 projection changed during cleanup scan": [
      "The local T3 projection changed during the scan",
      "扫描期间本机 T3 投影发生变化",
    ],
    "rolling backup inventory unavailable": [
      "Rolling backup inventory unavailable",
      "无法读取滚动备份清单",
    ],
    本机资产生命周期证据未就绪: [
      "Local cleanup evidence unavailable",
      "本机资产生命周期证据未就绪",
    ],
    无法刷新本机清理证据或执行自动回收: [
      "Could not refresh cleanup evidence or run auto-quarantine",
      "无法刷新本机清理证据或执行自动回收",
    ],
    自动回收批次数量触发熔断: [
      "Auto-quarantine paused because the batch limit was exceeded",
      "自动回收超过每批上限，已暂停",
    ],
  };
  const label = labels[issue];
  return label
    ? pickLocale(...label)
    : pickLocale("The local cleanup check could not finish", "本机清理检查未完成");
}
