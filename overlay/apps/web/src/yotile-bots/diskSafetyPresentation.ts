import { pickLocale } from "./localeText.ts";

export function canApproveCleanup(candidate: {
  grade: string;
  approvable: boolean;
  reasons: ReadonlyArray<{ grade: string }>;
}) {
  return (
    candidate.grade === "yellow" &&
    candidate.approvable === true &&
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
    nested_setup_changes_unverified: pickLocale(
      "Nested repository setup changes need review",
      "嵌套仓库的安装补丁需核对",
    ),
    nested_worktree_unverified: pickLocale(
      "Nested repository status needs review",
      "嵌套仓库状态需核对",
    ),
    git_move_unverified: pickLocale(
      "Could not verify that the entire worktree can be moved safely",
      "无法确认整棵工作树可安全移动",
    ),
    ignored_files_present: pickLocale(
      "The worktree contains Git-ignored files",
      "工作树含 Git 忽略的文件",
    ),
    contains_submodules: pickLocale(
      "The worktree contains Git submodules",
      "工作树包含 Git 子模块",
    ),
    process_visibility_unverified: pickLocale(
      "Could not fully check local process references",
      "无法完整检查本机进程引用",
    ),
  };
  return reasonLabels[code] ?? code;
}
