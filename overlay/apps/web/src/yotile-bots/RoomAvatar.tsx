import { Users } from "lucide-react";
import { cn } from "~/lib/utils";
import { activityDotStyles, Avatar, type BotStatusKind, botStatusStyles } from "./BotIdentity";
import type { BotSummary } from "./client";
import { useYotileText } from "./i18n";

export function RoomAvatar({
  members,
  size = 38,
  status,
  showStatusBadge = false,
  className,
}: {
  members: ReadonlyArray<Pick<BotSummary, "id" | "icon" | "color" | "avatarAppearance">>;
  size?: number;
  status?: BotStatusKind | undefined;
  showStatusBadge?: boolean;
  className?: string;
}) {
  const { text } = useYotileText();
  const shown = members.slice(0, 4);
  const isWorking = status === "running";
  const isDone = status === "done";
  const needsPrompt = status === "approval" || status === "input";
  const animate = isWorking ? "hover" : "never";
  const compact = size <= 24;
  const gridCellSize = Math.max(10, Math.round(size * 0.54));
  const pairSize = Math.round(size * 0.64);
  const pairInset = compact ? 0 : 1;
  const plushShadow = "drop-shadow-[0_1px_2px_rgba(0,0,0,0.3)]";
  const badgeClassName = cn(
    "absolute flex items-center justify-center rounded-full border-sidebar",
    compact ? "-right-px -bottom-px border-[1.5px]" : "-right-0.5 -bottom-0.5 border-2",
  );

  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center overflow-visible",
        className,
      )}
    >
      <span className="flex size-full items-center justify-center overflow-visible">
        {shown.length === 0 ? (
          <span className="flex size-full items-center justify-center rounded-full bg-foreground/[0.04]">
            <Users className={cn(compact ? "size-3" : "size-4", "text-muted-foreground")} />
          </span>
        ) : shown.length === 1 ? (
          <Avatar
            appearance={shown[0]!.avatarAppearance}
            icon={shown[0]!.icon}
            color={shown[0]!.color}
            seed={shown[0]!.id}
            size={Math.round(size * 0.92)}
            status={status}
            animate={animate}
            className={plushShadow}
          />
        ) : shown.length === 2 ? (
          <span className="relative block size-full">
            <span className="absolute" style={{ top: pairInset, left: pairInset }}>
              <Avatar
                appearance={shown[0]!.avatarAppearance}
                icon={shown[0]!.icon}
                color={shown[0]!.color}
                seed={shown[0]!.id}
                size={pairSize}
                status={status}
                animate={animate}
                className={plushShadow}
              />
            </span>
            <span className="absolute" style={{ right: pairInset, bottom: pairInset }}>
              <Avatar
                appearance={shown[1]!.avatarAppearance}
                icon={shown[1]!.icon}
                color={shown[1]!.color}
                seed={shown[1]!.id}
                size={pairSize}
                status={status}
                animate={animate}
                className={plushShadow}
              />
            </span>
          </span>
        ) : (
          <span
            className="grid shrink-0 grid-cols-2 place-items-center gap-0"
            style={{
              gridTemplateColumns: `repeat(2, ${gridCellSize}px)`,
              gridAutoRows: gridCellSize,
            }}
          >
            {shown.map((m, index) => (
              <span
                key={m.id}
                className={cn("inline-flex", shown.length === 3 && index === 0 && "col-span-2")}
              >
                <Avatar
                  appearance={m.avatarAppearance}
                  icon={m.icon}
                  color={m.color}
                  seed={m.id}
                  size={gridCellSize}
                  status={status}
                  animate={animate}
                  className={plushShadow}
                />
              </span>
            ))}
          </span>
        )}
      </span>

      {showStatusBadge && needsPrompt ? (
        <span
          aria-label={botStatusStyles[status][0]()}
          className={cn(
            badgeClassName,
            "font-bold leading-none text-black shadow-xs",
            activityDotStyles.attention,
            compact ? "size-3 text-[8px]" : "size-3.5 text-[9px]",
          )}
        >
          ?
        </span>
      ) : showStatusBadge && (isWorking || isDone) ? (
        <span
          aria-label={isDone ? text("Unread reply", "有未读回复") : botStatusStyles.running[0]()}
          className={cn(
            badgeClassName,
            botStatusStyles[status][1],
            compact ? "size-2.5" : "size-3",
          )}
        />
      ) : null}
    </span>
  );
}
