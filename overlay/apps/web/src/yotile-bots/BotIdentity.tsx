import type { CSSProperties } from "react";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import type { BotSummary } from "./client";
import { PlushCharacter } from "./PlushAvatar";
import { StickerAvatar } from "./StickerAvatar";
import {
  resolveAvatarAppearance,
  resolvePlushShape,
  resolveStickerScene,
  type AvatarAppearance,
} from "./avatarAppearance";
import { pickLocale, useYotileLocale } from "./i18n";

export const defaultColor = "#d64550";
export const validColor = (color: string) => /^#[0-9a-f]{6}$/i.test(color);
export function tint(color: string) {
  return { "--bot-color": validColor(color) ? color : defaultColor } as CSSProperties;
}

export type BotStatusKind = keyof typeof botStatusStyles;

export const activityDotStyles = {
  attention: "bg-amber-500",
  running: "bg-sky-500 motion-safe:animate-pulse",
  unread: "bg-emerald-500",
} as const;

export const botStatusStyles = {
  draft: [() => pickLocale("Pending creation", "待创建"), "bg-muted-foreground"],
  unbound: [() => pickLocale("Disconnected", "待连接"), activityDotStyles.attention],
  missing: [() => pickLocale("Out of sync", "未同步"), "bg-muted-foreground"],
  approval: [() => pickLocale("Awaiting approval", "等待审批"), activityDotStyles.attention],
  input: [() => pickLocale("Awaiting reply", "等待回复"), activityDotStyles.attention],
  running: [() => pickLocale("Running", "运行中"), activityDotStyles.running],
  done: [() => pickLocale("Completed", "已完成"), activityDotStyles.unread],
  idle: [() => pickLocale("Idle", "空闲"), "invisible"],
} as const;

function statusToPlushState(status?: BotStatusKind) {
  if (status === "running") return "thinking";
  if (status === "approval" || status === "input") return "notify";
  return "idle";
}

export function Avatar({
  color,
  icon,
  appearance,
  seed = "yotile-bot",
  size,
  large = false,
  status,
  showStatusBadge = false,
  animate = "hover",
  follow = false,
  gazeOnHover = false,
  transition = "cut",
  className,
}: {
  color: string;
  icon?: string | undefined;
  appearance?: AvatarAppearance | undefined;
  seed?: string | undefined;
  size?: number | undefined;
  large?: boolean;
  status?: BotStatusKind | undefined;
  showStatusBadge?: boolean;
  animate?: "always" | "hover" | "never";
  follow?: boolean;
  gazeOnHover?: boolean;
  transition?: "flip" | "pop" | "warp" | "dissolve" | "cut";
  className?: string;
}) {
  useYotileLocale();
  const px = size ?? (large ? 58 : 28);
  const plushShape = resolvePlushShape(icon, seed);
  const options = resolveAvatarAppearance(appearance);
  const isWorking = status === "running";
  const isDone = status === "done";
  const needsPrompt = status === "approval" || status === "input";
  const plushState = statusToPlushState(status);

  const plush = plushShape ? (
    <PlushCharacter
      key={seed}
      shape={plushShape}
      color={color}
      expression={options.expression}
      seed={seed}
      size={px}
      state={plushState}
      animate={large && animate !== "never" ? "always" : animate}
      follow={follow}
      gazeOnHover={gazeOnHover}
      transition={transition}
    />
  ) : null;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center",
        className,
      )}
      style={{ width: px, height: px }}
    >
      {plushShape ? (
        options.material === "sticker" ? (
          <StickerAvatar
            key={seed}
            scene={resolveStickerScene(plushShape, color, options, plushState)}
            size={px}
            animate={animate !== "never"}
            fallback={plush}
          />
        ) : (
          plush
        )
      ) : (
        <span
          style={{ ...tint(color), width: px, height: px, fontSize: Math.round(px * 0.56) }}
          className="inline-grid shrink-0 place-items-center rounded-xl bg-[color-mix(in_srgb,var(--bot-color)_18%,var(--background))] ring-1 ring-inset ring-[color-mix(in_srgb,var(--bot-color)_24%,transparent)]"
        >
          {icon}
        </span>
      )}
      {showStatusBadge && needsPrompt ? (
        <span
          aria-label={botStatusStyles[status][0]()}
          className={cn(
            "absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full border-2 border-sidebar text-[9px] font-bold leading-none text-black shadow-xs",
            activityDotStyles.attention,
          )}
        >
          ?
        </span>
      ) : showStatusBadge && (isWorking || isDone) ? (
        <span
          aria-label={botStatusStyles[status][0]()}
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-sidebar",
            botStatusStyles[status][1],
          )}
        />
      ) : null}
    </span>
  );
}

export function botStatus(
  bot: BotSummary,
  sessions: readonly EnvironmentThreadShell[],
  externalThreads: readonly EnvironmentThreadShell[] = [],
) {
  let status: "input" | "running" | undefined;
  for (const threads of [sessions, externalThreads]) {
    for (const thread of threads) {
      const kind = sessionStatus(thread);
      if (kind === "approval") return kind;
      if (kind === "input" || (kind === "running" && status === undefined)) status = kind;
    }
  }
  return status ?? (sessions.length ? "idle" : bot.threadId ? "missing" : "unbound");
}

export function sessionStatus(shell: EnvironmentThreadShell | null) {
  if (!shell) return "missing";
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") return "approval";
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") return "input";
  return isThreadWorking(shell) ? "running" : "idle";
}

export function BotStatus({ status, badge = false }: { status: BotStatusKind; badge?: boolean }) {
  useYotileLocale();
  const [getLabel, dot] = botStatusStyles[status];
  const content = (
    <>
      {status !== "idle" && (
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot)} />
      )}
      {getLabel()}
    </>
  );
  return badge ? (
    <Badge variant="secondary">{content}</Badge>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-[10px] leading-4 text-muted-foreground">
      {content}
    </span>
  );
}
