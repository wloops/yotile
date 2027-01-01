import { pickLocale } from "./localeText.ts";

// Older room transcripts may store the default owner label in Chinese.
export function roomSenderLabel(senderName: string, senderType: string | undefined) {
  if (
    senderType === "human" &&
    (senderName === "Owner" || senderName === pickLocale("Owner", "主人", "zh"))
  ) {
    return pickLocale("Owner", "主人");
  }
  return senderName;
}

export const isDefaultRoomTopicTitle = (title: string) =>
  title === "新话题" || title === "New Topic";
