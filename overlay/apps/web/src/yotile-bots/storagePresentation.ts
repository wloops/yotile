import { pickLocale } from "./i18n";

export interface StorageConnection {
  mode: "standalone" | "hub" | "agent" | "snapshot-follower";
  degraded: boolean;
  readOnly: boolean;
  sseOnline: boolean;
  hubDeviceId: string | null;
}

export function storageConnectionLabel({
  mode,
  degraded,
  readOnly,
  sseOnline,
  hubDeviceId,
}: StorageConnection) {
  const hub = hubDeviceId ? pickLocale(` (${hubDeviceId})`, `（${hubDeviceId}）`) : "";
  switch (mode) {
    case "hub":
      return (
        pickLocale("This host is the Hub", "本机作为主库运行") +
        hub +
        (degraded
          ? pickLocale(" · Sync Error", " · 同步异常")
          : readOnly
            ? pickLocale(" · Read-only", " · 当前只读")
            : pickLocale(" · Live Sync Active", " · 实时同步正常"))
      );
    case "agent": {
      if (degraded)
        return pickLocale(
          "Disconnected from Hub · Local Read-Only Cache",
          "与主库断连 · 本机只读缓存",
        );
      const access = readOnly
        ? pickLocale(" · Read-only", " · 当前只读")
        : pickLocale(" · Read/Write", " · 读写正常");
      return sseOnline
        ? pickLocale("Live Connection to Hub", "已实时连接到主库") + hub + access
        : pickLocale("Connected to Hub", "已连接到主库") +
            hub +
            pickLocale(" · Polling", " · 轮询同步中") +
            access;
    }
    case "snapshot-follower":
      return degraded
        ? pickLocale("Read-only snapshot has not synced yet", "只读快照暂未同步")
        : pickLocale("This host uses a read-only snapshot", "本机正在使用只读快照");
    case "standalone":
      return (
        pickLocale("This host uses standalone storage", "本机独立存储") +
        (degraded
          ? pickLocale(" · Storage Error", " · 存储异常")
          : readOnly
            ? pickLocale(" · Read-only", " · 当前只读")
            : pickLocale(" · Read/Write", " · 读写正常"))
      );
  }
}

const dayFormat = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function storageTime(value: number | null | undefined, now = Date.now()) {
  if (value == null || Number.isNaN(new Date(value).getTime())) return "—";
  const day = dayFormat.format(value);
  return (
    (day === dayFormat.format(now) ? pickLocale("Today", "今天") : day) +
    " " +
    timeFormat.format(value)
  );
}

export function revisionPresentation(row: {
  entity: string;
  operation: string;
  summary: string | null;
  targetName?: string | null;
  rolledBack?: boolean;
}) {
  const documentTypes: Record<string, string> = {
    "bot.json": pickLocale("Bot Settings", "助手配置"),
    "space.json": pickLocale("Space Settings", "领域配置"),
    "project.json": pickLocale("Project Settings", "项目配置"),
    "room.json": pickLocale("Group Chat Settings", "群聊配置"),
    "routines.json": pickLocale("Scheduled Task", "定时任务"),
    "INSTRUCTIONS.md": pickLocale("Bot Rules", "助手规则"),
    "SHARED.md": pickLocale("Shared Rules", "共享规则"),
    "SKILL.md": pickLocale("Skill", "技能"),
    "PROJECT.md": pickLocale("Project Overview", "项目说明"),
    "DECISIONS.md": pickLocale("Project Decisions", "项目决策"),
    "messages.jsonl": pickLocale("Group Chat History", "群聊记录"),
    "avatar.png": pickLocale("Avatar", "头像"),
  };
  const entities: Record<string, string> = {
    bots: pickLocale("Bot Settings", "助手配置"),
    spaces: pickLocale("Space Settings", "领域配置"),
    projects: pickLocale("Project Settings", "项目配置"),
    project_members: pickLocale("Project Members", "项目成员"),
    project_resources: pickLocale("Project Resources", "项目资源"),
    rooms: pickLocale("Group Chat Settings", "群聊配置"),
    room_members: pickLocale("Group Chat Members", "群聊成员"),
    room_messages: pickLocale("Group Chat Messages", "群聊消息"),
    skills: pickLocale("Skill", "技能"),
    playbooks: pickLocale("Playbook", "操作手册"),
    memory_entries: pickLocale("Memory Index", "记忆索引"),
    binary_assets: pickLocale("Attachment", "附件"),
    jobs: pickLocale("Scheduled Task", "定时任务"),
    job_runs: pickLocale("Task Run History", "任务运行记录"),
    job_watermarks: pickLocale("Task Progress", "任务进度"),
    leases_and_freezes: pickLocale("Task Lock Status", "任务锁定状态"),
    context_deliveries: pickLocale("Context Delivery", "上下文投递"),
    host_bindings: pickLocale("Local Binding", "本机绑定"),
    hub_devices: pickLocale("Device Credentials", "设备凭据"),
    meta: pickLocale("Administrative Record", "管理记录"),
  };
  const path = row.summary ?? "";
  const parts = path.split("/");
  const file = parts.at(-1) ?? "";
  const kind =
    row.entity === "documents"
      ? (documentTypes[file] ??
        (parts[0] === "_playbooks"
          ? pickLocale("Playbook", "操作手册")
          : file === "STATE.md"
            ? parts[0] === "_projects"
              ? pickLocale("Project Status", "项目状态")
              : pickLocale("Bot State", "助手状态")
            : file === "MEMORY.md" ||
                parts.some((part) => ["memory", "people", "archive"].includes(part))
              ? parts[0] === "_projects"
                ? pickLocale("Project Memory", "项目记忆")
                : pickLocale("Bot Memory", "助手记忆")
              : pickLocale("Document", "文档")))
      : (entities[row.entity] ?? pickLocale("System Record", "系统记录"));
  let title: string;
  if (row.rolledBack || row.operation.startsWith("rollback:"))
    title = pickLocale("Rollback Document", "回滚文档");
  else if (row.operation === "storage:snapshot")
    title = pickLocale("Create Hot Backup and Snapshot", "执行热备与快照");
  else if (row.entity === "meta") title = pickLocale("Run Administrative Action", "执行管理操作");
  else if (row.operation === "create") title = pickLocale(`Created ${kind}`, `新增${kind}`);
  else if (row.operation === "delete") title = pickLocale(`Deleted ${kind}`, `删除${kind}`);
  else
    title = pickLocale(
      `Updated ${kind}`,
      row.entity === "documents" && file === "SHARED.md" ? "修改共享规则" : `更新${kind}`,
    );
  const relativePath = row.targetName
    ? parts.slice(parts[0]?.startsWith("_") ? 2 : 1).join("/")
    : path;
  const summary = [row.targetName, relativePath].filter(Boolean).join(" · ");
  return { title, summary };
}
