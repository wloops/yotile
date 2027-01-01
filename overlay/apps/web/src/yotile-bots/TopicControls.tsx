import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import { BookMarked, ChevronRight, MoreHorizontal, SeparatorHorizontal, X } from "lucide-react";
import type { ReactNode } from "react";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle, toggleVariants } from "~/components/ui/toggle";
import { cn } from "~/lib/utils";
import { useYotileText } from "./i18n";

import { isDefaultRoomTopicTitle } from "./rooms";

const panelToggle = { variant: "ghost", size: "sm" } as const;

export function TopicActions({
  pending,
  disabled,
  start,
  distill,
  children,
}: {
  pending?: boolean | undefined;
  disabled: boolean;
  start?: (() => void) | undefined;
  distill?: (() => void) | undefined;
  children: ReactNode;
}) {
  const { text } = useYotileText();
  const label = pending ? text("Cancel new topic", "取消新话题") : text("New Topic", "开启新话题");
  return (
    <div
      data-panel-layout-controls
      className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
    >
      {start && (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={label}
          side="bottom"
        >
          <Toggle
            {...panelToggle}
            pressed={pending ?? false}
            aria-pressed={pending}
            disabled={disabled}
            aria-label={label}
            onPressedChange={start}
          >
            {pending ? <X className="size-4" /> : <SeparatorHorizontal className="size-4" />}
          </Toggle>
        </SharedTooltipTrigger>
      )}
      <Menu>
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={text("More actions", "更多操作")}
          side="bottom"
        >
          {/* MenuTrigger owns data-pressed. Use the panel slot to avoid themed menu borders. */}
          <MenuTrigger
            data-slot="toggle"
            className={cn(toggleVariants(panelToggle))}
            aria-label={text("More actions", "更多操作")}
          >
            <MoreHorizontal className="size-4" />
          </MenuTrigger>
        </SharedTooltipTrigger>
        <MenuPopup align="end" className="min-w-40 max-w-[calc(100vw-1rem)]">
          {start && (
            <MenuItem disabled={!distill} onClick={distill}>
              <BookMarked className="size-3.5" />
              {text("Save to memory", "沉淀记忆")}
            </MenuItem>
          )}
          {children}
        </MenuPopup>
      </Menu>
    </div>
  );
}

function TopicTime({ date }: { date: string }) {
  const { isZh } = useYotileText();
  const time = new Date(date);
  if (!Number.isFinite(time.getTime())) return null;
  return (
    <time
      dateTime={date}
      title={time.toLocaleString(isZh ? "zh-CN" : "en")}
      className="shrink-0 tabular-nums"
    >
      {time.toLocaleString(isZh ? "zh-CN" : "en", {
        ...(time.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })}
    </time>
  );
}

export function TopicDivider({ date, title }: { date: string; title?: string }) {
  const { text } = useYotileText();
  return (
    <div className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span className="max-w-[80%] truncate">
        {text("New Topic · ", "新话题 ·")} <TopicTime date={date} />
        {title && !isDefaultRoomTopicTitle(title) ? " · " + title : ""}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export function TopicFold({
  title,
  date,
  expanded,
  toggle,
}: {
  title: string;
  date: string;
  expanded: boolean;
  toggle: () => void;
}) {
  const { text } = useYotileText();
  const summary =
    title.trim().replace(/\s+/g, " ").slice(0, 100) || text("Previous topic", "历史话题");
  return (
    <button
      type="button"
      aria-expanded={expanded}
      title={summary}
      onClick={toggle}
      className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ChevronRight
        className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")}
      />
      <span className="min-w-0 flex-1 truncate text-foreground/85">{summary}</span>
      <TopicTime date={date} />
    </button>
  );
}

export function renderTopicRow(row: MessagesTimelineRow, toggle: (id: string) => void) {
  if (row.kind !== "bot-topic") return null;
  return (
    <div className="pb-3" data-timeline-row-id={row.id}>
      <TopicFold
        title={row.title}
        date={row.createdAt}
        expanded={row.expanded}
        toggle={() => toggle(row.id)}
      />
    </div>
  );
}

export function topicDivider(
  row: Extract<MessagesTimelineRow, { kind: "message" }>,
  fresh: React.ReactNode,
) {
  return row.botTopicStart ? <TopicDivider date={row.createdAt} /> : fresh;
}
