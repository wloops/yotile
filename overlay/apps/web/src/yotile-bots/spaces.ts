import type { BotSummary, SpaceSummary } from "./client";
import type { RoomSummary } from "./rooms";
import { pickLocale } from "./localeText.ts";

export const GENERAL_SPACE = {
  id: "general",
  get name() {
    return pickLocale("General", "通用");
  },
  color: "#94a3b8",
  order: 0,
};

export function groupBySpace<T extends { spaceId?: string | null | undefined }>(
  items: readonly T[],
  spaces: readonly SpaceSummary[],
) {
  const groups = new Map(spaces.map((space) => [space.id, { space, items: [] as T[] }]));
  const general = { space: GENERAL_SPACE, items: [] as T[] };
  for (const item of items) (groups.get(item.spaceId ?? "") ?? general).items.push(item);
  return [...groups.values(), general].filter((group) => group.items.length > 0);
}

export function sidebarEntries(
  bots: readonly BotSummary[],
  rooms: readonly RoomSummary[],
  spaces: readonly SpaceSummary[],
  activeSpaceId: string | null,
) {
  const entries = [
    ...bots.map((bot) => ({ kind: "bot" as const, spaceId: bot.spaceId, bot })),
    ...rooms
      .filter((room) => !room.archived)
      .map((room) => ({ kind: "room" as const, spaceId: room.spaceId, room })),
  ];
  if (activeSpaceId) return entries.filter((entry) => entry.spaceId === activeSpaceId);

  const pinnedBots = entries.filter((entry) => entry.kind === "bot" && entry.bot.pinned);
  const unpinned = entries.filter((entry) => entry.kind === "room" || !entry.bot.pinned);
  return [...pinnedBots, ...groupBySpace(unpinned, spaces).flatMap(({ items }) => items)];
}
