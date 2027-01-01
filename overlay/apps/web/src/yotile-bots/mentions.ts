import { useAtomValue } from "@effect/atom-react";
import { yotileBotsAtom } from "./client";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ComposerCommandItem } from "~/components/chat/ComposerCommandMenu";
import type { BotSummary } from "./client";
import { pickLocale, useYotileLocale, type YotileLocale } from "./i18n";

export const YOTILE_BOT_MENTION_INSTANCE = "yotile-bot" as ProviderInstanceId;

const BOT_MENTION_LIMIT = 5;
const BOT_MENTION_RE = /\bmodel:yotile-bot\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/gi;

export function collectBotMentionIds(text: string): string[] {
  if (!text.includes("model:yotile-bot/")) return [];
  const seen = new Set<string>();
  for (const match of text.matchAll(BOT_MENTION_RE)) {
    const id = match[1]?.toLowerCase();
    if (id) seen.add(id);
  }
  return [...seen];
}

export function withYotileBotMentions(
  items: ComposerCommandItem[],
  bots: ReadonlyArray<BotSummary>,
  environmentId: EnvironmentId,
  query: string,
  excludeProjectId?: ProjectId | null,
  locale?: YotileLocale,
): ComposerCommandItem[] {
  const localBots = bots.filter(
    (bot) =>
      bot.environmentId === environmentId &&
      (!excludeProjectId || bot.projectId !== excludeProjectId),
  );
  if (localBots.length === 0) return items;

  const trimmed = query.trim().toLocaleLowerCase();
  const matched = trimmed
    ? localBots.filter(
        (bot) =>
          bot.name.toLocaleLowerCase().includes(trimmed) ||
          bot.projects.some((project) => project.name.toLocaleLowerCase().includes(trimmed)),
      )
    : localBots;

  const mentionItems: ComposerCommandItem[] = matched.slice(0, BOT_MENTION_LIMIT).map((bot) => ({
    id: `model:${YOTILE_BOT_MENTION_INSTANCE}:${bot.id}`,
    type: "model",
    instanceId: YOTILE_BOT_MENTION_INSTANCE,
    model: bot.id,
    driverKind: "codex" as ProviderDriverKind,
    providerDisplayName: "Yotile Bot",
    acpRegistryAgentId: undefined,
    acpRegistryIconUrl: undefined,
    label: bot.name,
    description: bot.projects.length
      ? pickLocale(
          `Bot · ${bot.projects.length} linked projects`,
          `Bot · ${bot.projects.length} 个关联项目`,
          locale,
        )
      : "Yotile Bot",
  }));

  if (mentionItems.length === 0) return items;
  const afterThreads = items.findLastIndex(
    (item) => item.type === "thread" || item.type === "environment",
  );
  return [...items.slice(0, afterThreads + 1), ...mentionItems, ...items.slice(afterThreads + 1)];
}

export function useBotMentionItems() {
  const locale = useYotileLocale();
  const bots = useAtomValue(yotileBotsAtom);
  return (
    items: ComposerCommandItem[],
    environmentId: EnvironmentId,
    query: string,
    projectId?: ProjectId | null,
  ) => withYotileBotMentions(items, bots, environmentId, query, projectId, locale);
}

export function addBotMentionKeys(
  keys: Set<string>,
  bots: readonly BotSummary[],
  serialize: (instance: string, model: string) => string,
) {
  for (const bot of bots) keys.add(serialize(YOTILE_BOT_MENTION_INSTANCE, bot.id));
}
