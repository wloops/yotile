import { pickLocale, type YotileLocale } from "./localeText.ts";
export function getRetiredProjectChatMessage(locale?: YotileLocale) {
  return pickLocale("This legacy project chat is read-only", "旧项目主聊已退役，仅可查看", locale);
}

export function hasRetiredProjectChatId(...ids: ReadonlyArray<string | null | undefined>) {
  return ids.some((id) => id?.startsWith("yotile-project-chat-"));
}

export function isRetiredProjectChatThread(thread: {
  id?: string | undefined;
  projectId?: string | undefined;
  lineage?: { parentThreadId: string | null; rootThreadId: string } | undefined;
  forkedFrom?: { type: string; threadId?: string | undefined } | null | undefined;
  launchedFrom?: { threadId: string } | null | undefined;
}) {
  return hasRetiredProjectChatId(
    thread.id,
    thread.projectId,
    thread.lineage?.parentThreadId,
    thread.lineage?.rootThreadId,
    thread.forkedFrom?.threadId,
    thread.launchedFrom?.threadId,
  );
}
