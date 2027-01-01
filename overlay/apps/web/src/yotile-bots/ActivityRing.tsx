import {
  Bot,
  Globe,
  Hourglass,
  MessageCircleQuestion,
  Pencil,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { useThreadProjection } from "~/state/entities";
import type { SidebarThreadSummary } from "~/types";
import { pickLocale, useYotileLocale } from "./i18n";

const activities = {
  approval: {
    icon: ShieldAlert,
    get label() {
      return pickLocale("Awaiting approval", "等待审批");
    },
  },
  input: {
    icon: MessageCircleQuestion,
    get label() {
      return pickLocale("Awaiting reply", "等待回复");
    },
  },
  command: {
    icon: Terminal,
    get label() {
      return pickLocale("Running a command", "正在执行命令");
    },
  },
  edit: {
    icon: Pencil,
    get label() {
      return pickLocale("Editing files", "正在编辑文件");
    },
  },
  search: {
    icon: Search,
    get label() {
      return pickLocale("Searching or reading", "正在检索或读取");
    },
  },
  web: {
    icon: Globe,
    get label() {
      return pickLocale("Searching the web", "正在检索网页");
    },
  },
  subagent: {
    icon: Bot,
    get label() {
      return pickLocale("Working with subagents", "子代理协作中");
    },
  },
  waiting: {
    icon: Hourglass,
    get label() {
      return pickLocale("Waiting for a linked thread", "等待关联线程");
    },
  },
  thinking: {
    icon: Sparkles,
    get label() {
      return pickLocale("Thinking and generating", "正在思考与生成");
    },
  },
} as const;

export type ActivityKind = keyof typeof activities;

export function ActivityRing({ kind, size = 18 }: { kind: ActivityKind; size?: number }) {
  useYotileLocale();
  const { icon: Icon, label } = activities[kind];
  const attention = kind === "approval" || kind === "input";
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "relative inline-grid shrink-0 place-items-center",
        attention ? "text-warning" : kind === "waiting" ? "text-primary/60" : "text-primary",
      )}
      style={{ width: size, height: size }}
    >
      <svg
        aria-hidden
        viewBox="0 0 20 20"
        className={cn(
          "absolute inset-0 size-full",
          attention
            ? "animate-pulse [animation-duration:2.8s] motion-reduce:animate-none"
            : "animate-spin motion-reduce:animate-none",
          kind === "waiting" && "[animation-duration:3.6s]",
        )}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      >
        <circle cx="10" cy="10" r="8.5" opacity="0.16" />
        <circle cx="10" cy="10" r="8.5" strokeDasharray="18 36" strokeLinecap="round" />
      </svg>
      <Icon aria-hidden size={size <= 16 ? 8 : 10} strokeWidth={1.8} />
    </span>
  );
}

interface ActivityItem {
  readonly type: string;
  readonly runId: string | null;
  readonly status: string;
  readonly streaming?: boolean | undefined;
  readonly toolName?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly kind?: string | null | undefined;
}

function toolActivity(name: string): ActivityKind | null {
  // Specific web/delegation names win over generic verbs such as search or exec.
  if (/subagent|delegate|agent|swarm|task|thread_launch|collab/i.test(name)) return "subagent";
  if (/web|http|fetch|browser|preview|url/i.test(name)) return "web";
  if (/bash|shell|exec|command|terminal|run_command/i.test(name)) return "command";
  if (/edit|write|patch|replace|apply|create_file/i.test(name)) return "edit";
  if (/read|grep|find|search|glob|list|view|inspect/i.test(name)) return "search";
  return null;
}

export function resolveThreadActivity(
  thread: SidebarThreadSummary,
  items: readonly ActivityItem[] = [],
): ActivityKind {
  // An actionable shell request always takes precedence over stale streamed work.
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest != null) return "input";
  const activeRunId = thread.runtime?.activeRunId;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (activeRunId != null) {
      if (item.runId !== activeRunId) continue;
    } else if (!item.streaming && !["running", "in_progress", "streaming"].includes(item.status)) {
      continue;
    }
    switch (item.type) {
      case "command_execution":
        return "command";
      case "file_change":
        return "edit";
      case "file_search":
        return "search";
      case "web_search":
        return "web";
      case "subagent":
        return "subagent";
      case "reasoning":
      case "assistant_message":
        return "thinking";
      case "dynamic_tool":
      case "tool_call":
      case "mcp_tool_call":
      case "dynamic_tool_call":
      case "collab_agent_tool_call": {
        const kind = toolActivity(
          [item.toolName, item.name, item.title, item.summary, item.kind].filter(Boolean).join(" "),
        );
        if (kind) return kind;
        return item.type === "collab_agent_tool_call" ? "subagent" : "thinking";
      }
    }
  }
  const tasks = thread.pendingBackgroundTasks ?? [];
  if ((thread.runningSubagentCount ?? 0) > 0 || tasks.some((task) => /subagent/i.test(task.kind))) {
    return "subagent";
  }
  if (tasks.some((task) => /command|shell|exec/i.test(task.kind))) return "command";
  if (thread.blockedOnThreadWait) return "waiting";
  return "thinking";
}

// Mount only for active tiles: idle workspaces never subscribe to a projection.
export function ThreadActivityRing({
  thread,
  size = 18,
}: {
  thread: SidebarThreadSummary;
  size?: number;
}) {
  const projection = useThreadProjection({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  return (
    <ActivityRing
      kind={resolveThreadActivity(thread, projection?.projection.turnItems)}
      size={size}
    />
  );
}
