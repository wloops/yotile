import type { OrchestrationV2ThreadProjection, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

// Room replies may use either locale’s silent sentinel, regardless of the UI language.
const SILENT_SENTINEL_RE =
  /^(?:\(no\s+output\)|（no\s+output）|\(无输出\)|（无输出）|\[no\s+output\]|\[pass\]|no\s+output)$/i;

export function isSilentRoomReply(text: string): boolean {
  const trimmed = text
    .trim()
    .replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, "")
    .trim();
  return !trimmed || SILENT_SENTINEL_RE.test(trimmed);
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripLeadingBotPrefix(text: string, botName: string): string {
  const escaped = escapeRegex(botName.trim());
  if (!escaped) return text.trim();
  return text
    .trim()
    .replace(new RegExp(`^(?:\\[${escaped}(?:[^\\]]*)\\]|${escaped})\\s*[:：]\\s*`, "i"), "")
    .trim();
}

type AssistantItem = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
type ReplyProjection = Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">;

/** Select the text a completed run addressed to the room. Older providers can omit the phase. */
export function selectRoomReply(
  projection: ReplyProjection,
  runId: string,
  botName: string,
): string | null {
  const assistantItems = projection.turnItems.filter(
    (item): item is AssistantItem => item.type === "assistant_message" && item.runId === runId,
  );
  const completed = assistantItems.filter(
    (item) => item.status === "completed" && !item.streaming && item.delivery !== "async",
  );
  const reply =
    completed.findLast((item) => item.phase === "final_answer") ??
    completed.findLast((item) => item.phase === undefined);

  // A message-only projection has no phase metadata. When present, turn items decide eligibility.
  if (!reply && assistantItems.length > 0) return null;
  const message = reply
    ? projection.messages.find((m) => m.id === reply.messageId)
    : projection.messages.findLast(
        (m) => m.runId === runId && m.role === "assistant" && !m.streaming,
      );
  const text = stripLeadingBotPrefix(reply?.text || message?.text || "", botName);
  return isSilentRoomReply(text) ? null : text;
}
