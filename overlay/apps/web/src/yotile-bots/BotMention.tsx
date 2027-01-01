import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { BotIcon, MessageSquare, SlidersHorizontal } from "lucide-react";
import { ContextChipPopover } from "~/components/contextChipParts";
import { Button } from "~/components/ui/button";
import { Avatar } from "./BotIdentity";
import { yotileBotsAtom } from "./client";
import { lastSessionTarget } from "./sessions";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import type { ComposerCommandItem } from "~/components/chat/ComposerCommandMenu";
import { YOTILE_BOT_MENTION_INSTANCE } from "./mentions";
import { useYotileText } from "./i18n";

function useMentionedBot(botId: string) {
  return useAtomValue(yotileBotsAtom, (bots) => bots.find((bot) => bot.id === botId) ?? null);
}

export function YotileBotMentionIcon({ botId, size }: { botId: string; size: number }) {
  const bot = useMentionedBot(botId);
  return bot ? (
    <Avatar
      appearance={bot.avatarAppearance}
      icon={bot.icon}
      color={bot.color}
      seed={bot.id}
      size={size}
      animate="never"
    />
  ) : (
    <BotIcon aria-hidden style={{ width: size, height: size }} className="shrink-0" />
  );
}

export function YotileBotMentionChip({ botId, source }: { botId: string; source: string }) {
  const { text } = useYotileText();
  const bot = useMentionedBot(botId);
  const navigate = useNavigate();
  const name = bot?.name ?? botId.slice(0, 8);

  return (
    <ContextChipPopover
      kind="neutral"
      icon={<YotileBotMentionIcon botId={botId} size={14} />}
      label={name}
      accessibleLabel={`Bot ${name}`}
      copyMarkdown={source}
    >
      <div className="space-y-2 p-2.5 text-sm">
        <div className="flex items-center gap-2">
          <YotileBotMentionIcon botId={botId} size={22} />
          <div className="min-w-0">
            <p className="truncate font-medium">{name}</p>
            <p className="text-xs text-muted-foreground">
              {bot?.projects.length
                ? text(
                    `${bot.projects.length} linked projects`,
                    `已关联 ${bot.projects.length} 个项目`,
                  )
                : text("Global Yotile Bot", "全局 Yotile Bot")}
            </p>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {text(
            "Sending includes this Bot’s instructions, long-term memory, and chat references so the agent in this thread can use them or follow up.",
            "发送时将附带该 Bot 的人设、长期记忆与会话引用，本线程 Agent 可直接参考或跟进。",
          )}
        </p>
        {bot ? (
          <div className="flex items-center gap-1.5 border-t border-border/60 pt-2">
            {bot.environmentId && bot.threadId ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={async () => {
                  const target = await lastSessionTarget(bot);
                  if (!target) return;
                  void navigate({ to: "/$environmentId/$threadId", params: target });
                }}
              >
                <MessageSquare className="size-3" />
                {text("Open chat", "打开对话")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => void navigate({ to: "/yotile-bot/$botId", params: { botId: bot.id } })}
            >
              <SlidersHorizontal className="size-3" />
              {text("Manage", "管理")}
            </Button>
          </div>
        ) : null}
      </div>
    </ContextChipPopover>
  );
}

export function MentionModelIcon({ item }: { item: ComposerCommandItem }) {
  if (item.type !== "model") return null;
  if (item.instanceId === YOTILE_BOT_MENTION_INSTANCE)
    return <YotileBotMentionIcon botId={item.model} size={16} />;
  return (
    <ProviderInstanceIcon
      driverKind={item.driverKind}
      displayName={item.providerDisplayName}
      acpRegistryAgentId={item.acpRegistryAgentId}
      acpRegistryIconUrl={item.acpRegistryIconUrl}
      className="size-4 shrink-0"
      iconClassName="size-4"
    />
  );
}

export function MentionModelChip({
  instanceId,
  model,
  source,
}: {
  instanceId: string;
  model: string;
  source: string;
}) {
  return instanceId === YOTILE_BOT_MENTION_INSTANCE ? (
    <YotileBotMentionChip botId={model} source={source} />
  ) : null;
}
