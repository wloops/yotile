import { useId, useLayoutEffect, useRef, useState } from "react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { ThreadActivityRing } from "./ActivityRing";
import "./WorkspaceTilesSection.css";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { AlertCircle, Check, ChevronDownIcon, LayoutGrid, Plus } from "lucide-react";
import { useSnoozeWakeClock } from "~/components/Sidebar.logic";
import { YotileBotsSidebarSection } from "./SidebarSection";
import { ProjectFavicon, type ProjectFaviconProject } from "~/components/ProjectFavicon";
import { Button } from "~/components/ui/button";
import { SidebarGroup } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import type { SidebarThreadSummary } from "~/types";
import { useYotileText } from "./i18n";

const preferenceKey = "yotile-bots.workspace-tiles.v1";
const compactWorkspaceCount = 5;

function loadPreferences() {
  try {
    const stored = JSON.parse(localStorage.getItem(preferenceKey) ?? "{}") as {
      collapsed?: unknown;
      expanded?: unknown;
    } | null;
    return { collapsed: stored?.collapsed === true, expanded: stored?.expanded === true };
  } catch {
    return { collapsed: false, expanded: false };
  }
}

interface WorkspaceTilesSectionProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly threads: readonly SidebarThreadSummary[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly projectIconFallbacksByKey: ReadonlyMap<string, readonly ProjectFaviconProject[]>;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenAddProject: () => void;
  readonly hidden: boolean;
}

interface StatusCounts {
  working: number;
  attention: number;
  failed: number;
  completed: number;
}

interface WorkspaceStats extends StatusCounts {
  readonly group: SidebarProjectSnapshot;
  total: number;
  active: number;
  latestUpdatedAt: number;
  primaryActiveThread: SidebarThreadSummary | null;
}

function urgency({ attention, working, failed, completed }: StatusCounts) {
  if (attention > 0) return 3;
  if (working > 0) return 2;
  return Number(failed > 0 || completed > 0);
}

function StatusDot({ attention, working, failed, completed }: StatusCounts) {
  const { text } = useYotileText();
  const label = [
    working > 0 && text(`${working} running`, `${working} 运行中`),
    attention > 0 && text(`${attention} awaiting attention`, `${attention} 等待处理`),
    failed > 0 && text(`${failed} failed`, `${failed} 失败`),
    completed > 0 && text(`${completed} done`, `${completed} 已完成`),
  ]
    .filter(Boolean)
    .join(text(", ", "，"));
  if (!label) return null;
  const color =
    attention > 0
      ? "bg-warning"
      : working > 0
        ? "bg-primary"
        : failed > 0
          ? "bg-red-500"
          : "bg-emerald-500";
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn("size-1.5 shrink-0 rounded-full", color)}
    />
  );
}

function UnseenBadge({ failed, completed }: Pick<StatusCounts, "failed" | "completed">) {
  const { text } = useYotileText();
  if (!failed && !completed) return null;
  const label = [
    failed > 0 && text(`${failed} unread failed chats`, `${failed} 个会话失败未读`),
    completed > 0 && text(`${completed} unread completed chats`, `${completed} 个会话已完成未读`),
  ]
    .filter(Boolean)
    .join(text(", ", "，"));
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "grid size-[18px] shrink-0 place-items-center rounded-full ring-1 ring-inset",
        failed > 0
          ? "bg-red-500/12 text-red-600 dark:text-red-400 ring-red-500/25"
          : "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 ring-emerald-500/25",
      )}
    >
      {failed > 0 ? (
        <AlertCircle aria-hidden size={11} />
      ) : (
        <Check aria-hidden size={11} strokeWidth={2.2} />
      )}
    </span>
  );
}

function tileClassName(selected: boolean) {
  return cn(
    "relative flex min-w-0 cursor-pointer items-center gap-2 rounded-[11px] px-2.5 py-2 text-left transition-[color,background-color,box-shadow,opacity] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
    selected
      ? "bg-foreground/[0.11] ring-1 ring-inset ring-foreground/[0.20] text-sidebar-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.10),0_1px_2px_rgba(0,0,0,0.18)]"
      : "bg-foreground/[0.04] ring-1 ring-inset ring-foreground/[0.06] hover:bg-foreground/[0.075] hover:ring-foreground/[0.11] text-sidebar-foreground/90 hover:text-sidebar-foreground",
  );
}

function workspaceTileLabel(displayName: string, allDisplayNames: readonly string[]) {
  const repoName = displayName.split("/").filter(Boolean).at(-1) ?? displayName;
  const ambiguous = allDisplayNames.some(
    (name) => name !== displayName && (name.split("/").filter(Boolean).at(-1) ?? name) === repoName,
  );
  return ambiguous ? displayName : repoName;
}

function TileSubtitle({
  total,
  active,
  attention,
  failed,
  completed,
}: Pick<WorkspaceStats, "total" | "active" | "attention" | "failed" | "completed">) {
  return (
    <span className="block truncate text-[10.5px] leading-3.5 tabular-nums text-sidebar-muted-foreground/80">
      {total === 1 ? "1 tab" : `${total} tabs`}
      {active > 0 ? (
        <>
          {" · "}
          <span className={attention > 0 ? "text-warning" : "text-primary"}>{active}</span>
        </>
      ) : failed > 0 ? (
        <>
          {" · "}
          <span className="text-red-600 dark:text-red-400">! {failed}</span>
        </>
      ) : completed > 0 ? (
        <>
          {" · "}
          <span className="text-emerald-600 dark:text-emerald-400">✓ {completed}</span>
        </>
      ) : null}
    </span>
  );
}

export function WorkspaceTilesSection({
  scopeGroups,
  projectScopeKeys,
  threads,
  delegatedUnderParent,
  projectIconFallbacksByKey,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenAddProject,
  hidden,
}: WorkspaceTilesSectionProps) {
  const { text } = useYotileText();
  const [prefs, setPrefs] = useState(loadPreferences);
  const expanded = prefs.expanded && scopeGroups.length > compactWorkspaceCount;
  const gridId = useId();
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const sectionRef = useRef<HTMLDivElement>(null);
  const allRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const focusAfterCompacting = useRef<HTMLButtonElement | null>(null);

  function updatePreferences(patch: Partial<typeof prefs>) {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(next));
    } catch {
      /* Keep controls usable when storage is unavailable. */
    }
  }

  function compact(target: HTMLButtonElement) {
    if (!expanded) return;
    focusAfterCompacting.current = target;
    updatePreferences({ expanded: false });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus and scroll need the committed compact layout.
  useLayoutEffect(() => {
    const target = focusAfterCompacting.current;
    if (expanded || !target) return;
    focusAfterCompacting.current = null;
    const section = sectionRef.current;
    if (!section) return;
    const focus = section.contains(target) ? target : allRef.current;
    focus?.focus({ preventScroll: true });
    // Anchor the compact section inside the sidebar, not the removed grid row or the page.
    const viewport = section.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (viewport) {
      const viewportTop = viewport.getBoundingClientRect().top;
      const sectionTop = section.getBoundingClientRect().top;
      const focusBottom = focus?.getBoundingClientRect().bottom ?? sectionTop;
      viewport.scrollTop += Math.max(
        sectionTop - viewportTop,
        focusBottom - viewportTop - viewport.clientHeight,
      );
    }
  }, [expanded]);

  if (hidden || scopeGroups.length === 0) return null;

  const stats: WorkspaceStats[] = scopeGroups.map((group) => ({
    group,
    total: 0,
    working: 0,
    attention: 0,
    active: 0,
    failed: 0,
    completed: 0,
    latestUpdatedAt: 0,
    primaryActiveThread: null,
  }));
  const statsByProject = new Map(
    stats.flatMap((entry) =>
      entry.group.memberProjectRefs.map(
        (ref) => [`${ref.environmentId}:${ref.projectId}`, entry] as const,
      ),
    ),
  );
  let totalActive = 0;
  let totalWorking = 0;
  let totalAttention = 0;
  let totalFailed = 0;
  let totalCompleted = 0;
  const visibleThreads = filterVisibleThreadListThreads(threads, { delegatedUnderParent }).filter(
    (thread) =>
      !delegatedUnderParent.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  const now = new Date(snoozeWakeClock).toISOString();
  function preferThread(current: SidebarThreadSummary | null, next: SidebarThreadSummary) {
    const needsAttention = (thread: SidebarThreadSummary) =>
      Boolean(
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest != null,
      );
    return current === null ||
      Number(needsAttention(next)) > Number(needsAttention(current)) ||
      (needsAttention(next) === needsAttention(current) &&
        Date.parse(next.updatedAt) > Date.parse(current.updatedAt))
      ? next
      : current;
  }
  for (const thread of visibleThreads) {
    const eligible = thread.settledOverride !== "settled" && !effectiveSnoozed(thread, { now });
    const working = eligible && isThreadWorking(thread);
    const attention =
      eligible &&
      Boolean(
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest != null,
      );
    const active = working || attention;
    const failed = eligible && !active && hasUnseenRunFailure(thread);
    const completed =
      eligible &&
      !active &&
      !failed &&
      !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
      hasUnseenCompletion(thread);
    totalFailed += Number(failed);
    totalCompleted += Number(completed);
    totalWorking += Number(working);
    totalAttention += Number(attention);
    totalActive += Number(active);
    const entry = statsByProject.get(`${thread.environmentId}:${thread.projectId}`);
    if (!entry) continue;
    entry.total += 1;
    entry.working += Number(working);
    entry.attention += Number(attention);
    entry.active += Number(active);
    entry.failed += Number(failed);
    entry.completed += Number(completed);
    if (active) entry.primaryActiveThread = preferThread(entry.primaryActiveThread, thread);
    entry.latestUpdatedAt = Math.max(entry.latestUpdatedAt, Date.parse(thread.updatedAt) || 0);
  }
  stats.sort(
    (left, right) =>
      urgency(right) - urgency(left) ||
      Number(right.group.pinned) - Number(left.group.pinned) ||
      right.latestUpdatedAt - left.latestUpdatedAt ||
      left.group.displayName.localeCompare(right.group.displayName) ||
      left.group.projectKey.localeCompare(right.group.projectKey),
  );

  const selectedKeys = new Set(projectScopeKeys);
  const compactKeys = new Set(
    stats
      .filter((entry) => selectedKeys.has(entry.group.projectKey))
      .map((entry) => entry.group.projectKey),
  );
  for (const entry of stats) {
    if (compactKeys.size >= compactWorkspaceCount) break;
    compactKeys.add(entry.group.projectKey);
  }
  const compactStats = stats.filter((entry) => compactKeys.has(entry.group.projectKey));
  const visibleStats = expanded ? stats : compactStats;
  const hiddenStats = stats.filter((entry) => !compactKeys.has(entry.group.projectKey));
  const hiddenCount = hiddenStats.length;
  const spillover: StatusCounts = { attention: 0, working: 0, failed: 0, completed: 0 };
  for (const entry of hiddenStats) {
    spillover.attention += entry.attention;
    spillover.working += entry.working;
    spillover.failed += entry.failed;
    spillover.completed += entry.completed;
  }
  const summary =
    totalActive > 0
      ? `${totalActive} active`
      : totalFailed > 0
        ? `${totalFailed} failed`
        : `${totalCompleted} done`;
  const allDisplayNames = scopeGroups.map((group) => group.displayName);

  return (
    <SidebarGroup ref={sectionRef} role="presentation" className="pb-1">
      <div className="group/workspaces flex h-7 items-center gap-1 px-2 text-xs font-medium text-sidebar-muted-foreground">
        <button
          type="button"
          aria-expanded={!prefs.collapsed}
          aria-controls={gridId}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          onClick={() => updatePreferences({ collapsed: !prefs.collapsed })}
        >
          <span className="truncate">Workspaces</span>
          {prefs.collapsed &&
          (projectScopeKeys.length > 0 ||
            totalActive > 0 ||
            totalFailed > 0 ||
            totalCompleted > 0) ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] leading-none tabular-nums">
              <StatusDot
                attention={totalAttention}
                working={totalWorking}
                failed={totalFailed}
                completed={totalCompleted}
              />
              {projectScopeKeys.length > 0 ? `${projectScopeKeys.length} selected` : summary}
            </span>
          ) : null}
        </button>
        {!prefs.collapsed && expanded && (
          <button
            type="button"
            title={text("Show fewer projects", "收起更多项目")}
            className="shrink-0 cursor-pointer whitespace-nowrap rounded px-1 py-0.5 text-[11px] focus-visible:ring-2 focus-visible:ring-ring/70 hover:bg-foreground/[0.05] hover:text-sidebar-foreground"
            onClick={(event) => compact(moreRef.current ?? event.currentTarget)}
          >
            {text("Collapse", "收起")}
          </button>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={text("Add project", "添加项目")}
          title={text("Add project", "添加项目")}
          className="opacity-0 transition-opacity group-hover/workspaces:opacity-100 group-focus-within/workspaces:opacity-100"
          onClick={onOpenAddProject}
        >
          <Plus className="size-3.5" />
        </Button>
        <button
          type="button"
          aria-label={
            prefs.collapsed
              ? text("Expand Workspaces", "展开 Workspaces")
              : text("Collapse Workspaces", "折叠 Workspaces")
          }
          aria-expanded={!prefs.collapsed}
          aria-controls={gridId}
          onClick={() => updatePreferences({ collapsed: !prefs.collapsed })}
          className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-sidebar-muted-foreground hover:text-sidebar-foreground"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 transition-transform", prefs.collapsed && "-rotate-90")}
          />
        </button>
      </div>
      <div id={gridId} hidden={prefs.collapsed}>
        <div className="grid grid-cols-2 gap-1.5 px-1.5 pb-1" aria-label="Workspace filters">
          <button
            ref={allRef}
            type="button"
            aria-pressed={projectScopeKeys.length === 0}
            className={tileClassName(projectScopeKeys.length === 0)}
            onClick={(event) => {
              onSetProjectScopeKeys([]);
              compact(event.currentTarget);
            }}
          >
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-foreground/[0.07] ring-1 ring-inset ring-foreground/[0.08]">
              <LayoutGrid aria-hidden className="size-3.5 text-sidebar-muted-foreground" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span className="truncate text-[12.5px] leading-4 font-medium tracking-[-0.01em]">
                  All
                </span>
              </span>
              <TileSubtitle
                total={visibleThreads.length}
                active={totalActive}
                attention={totalAttention}
                failed={totalFailed}
                completed={totalCompleted}
              />
            </span>
          </button>
          {visibleStats.map(
            ({ group, total, active, attention, failed, completed, primaryActiveThread }) => (
              <button
                key={group.projectKey}
                type="button"
                title={group.displayName}
                aria-pressed={selectedKeys.has(group.projectKey)}
                className={cn(
                  tileClassName(selectedKeys.has(group.projectKey)),
                  expanded &&
                    total === 0 &&
                    !selectedKeys.has(group.projectKey) &&
                    "opacity-70 hover:opacity-100 focus-visible:opacity-100",
                )}
                onClick={(event) => {
                  if (event.ctrlKey || event.metaKey || event.shiftKey) {
                    onToggleProjectScopeKey(group.projectKey);
                  } else {
                    onSetProjectScopeKeys(
                      projectScopeKeys.length === 1 && projectScopeKeys[0] === group.projectKey
                        ? []
                        : [group.projectKey],
                    );
                    compact(event.currentTarget);
                  }
                }}
              >
                {attention > 0 ? (
                  <span
                    aria-hidden
                    className="yotile-workspace-flow pointer-events-none absolute inset-0 rounded-[inherit]"
                  />
                ) : null}
                <ProjectFavicon
                  project={group}
                  fallbackProjects={projectIconFallbacksByKey.get(group.projectKey) ?? []}
                  monogramTitle={group.displayName}
                  className="size-6 shrink-0 rounded-md"
                  defer
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    <span className="truncate text-[12.5px] leading-4 font-medium tracking-[-0.01em]">
                      {workspaceTileLabel(group.displayName, allDisplayNames)}
                    </span>
                  </span>
                  <TileSubtitle
                    total={total}
                    active={active}
                    attention={attention}
                    failed={failed}
                    completed={completed}
                  />
                </span>
                {!prefs.collapsed && active > 0 && primaryActiveThread ? (
                  <ThreadActivityRing thread={primaryActiveThread} size={18} />
                ) : !prefs.collapsed && active === 0 ? (
                  <UnseenBadge failed={failed} completed={completed} />
                ) : null}
              </button>
            ),
          )}
        </div>
        {expanded || hiddenCount > 0 ? (
          <button
            ref={moreRef}
            type="button"
            aria-expanded={expanded}
            className="mx-1.5 mt-0.5 flex w-[calc(100%-0.75rem)] cursor-pointer items-center justify-center gap-1 rounded-lg py-1 text-[11px] text-sidebar-muted-foreground/75 transition-colors hover:bg-foreground/[0.05] hover:text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            onClick={(event) =>
              expanded ? compact(event.currentTarget) : updatePreferences({ expanded: true })
            }
          >
            {expanded ? text("Collapse", "收起") : `${hiddenCount} more`}
            {!expanded && <StatusDot {...spillover} />}
          </button>
        ) : null}
      </div>
    </SidebarGroup>
  );
}

export function SidebarSections({
  searchQuery,
  ...tiles
}: WorkspaceTilesSectionProps & { searchQuery: string }) {
  return (
    <>
      <YotileBotsSidebarSection searchQuery={searchQuery} />
      <WorkspaceTilesSection {...tiles} />
    </>
  );
}
