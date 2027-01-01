import { isDefaultRoomTopicTitle, roomSenderLabel } from "./roomLabels.ts";
import type { RoomSummary } from "./rooms";
import { isRoomDivider } from "./topics.ts";
import { pickLocale } from "./localeText.ts";

export function stripPreview(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .split("\n\n[AGENTS.md](", 1)[0]!
    .replace(/\s*\[[^\]]*\]\(t3-context:\/\/v1\/yotile-[^)]+\)/g, "")
    .replace(/\bmodel:yotile-bot\/[0-9a-f-]{36}\b/gi, "@Bot")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function roomSidebarPreview(message: RoomSummary["lastMessage"], memberCount: number) {
  if (message) {
    const text = stripPreview(message.text);
    if (isRoomDivider(message))
      return text && !isDefaultRoomTopicTitle(text)
        ? pickLocale(`New Topic: ${text}`, `新话题：${text}`)
        : pickLocale("New Topic", "新话题");
    const preview =
      text || (message.attachments?.length ? pickLocale("[Image attachment]", "（图片附件）") : "");
    const sender = roomSenderLabel(message.senderName, message.senderType);
    if (preview) return sender ? `${sender}: ${preview}` : preview;
  }
  return memberCount
    ? pickLocale(
        `${memberCount} members · Click to collaborate`,
        `${memberCount} 位负责人 · 点击开始协同`,
      )
    : pickLocale("Open room", "点击打开群聊");
}
