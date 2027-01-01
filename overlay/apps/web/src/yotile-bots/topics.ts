import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import type { RoomMessage } from "./rooms";

export const isRoomDivider = (message: RoomMessage) =>
  message.senderType === "system" && message.kind === "divider";

// The closing boundary stays stable when paging reveals older messages or
// the opening divider of a partially loaded topic.
export function splitTopics<T extends { id: string }>(
  rows: readonly T[],
  startsTopic: (row: T) => boolean,
) {
  const history: { id: string; rows: T[] }[] = [];
  let start = 0;
  for (const [index, row] of rows.entries()) {
    if (!startsTopic(row)) continue;
    if (index > start) history.push({ id: "topic:" + row.id, rows: rows.slice(start, index) });
    start = index;
  }
  return { history, current: start === 0 ? rows : rows.slice(start) };
}

export function toggleTopic(open: ReadonlySet<string>, id: string) {
  const next = new Set(open);
  if (!next.delete(id)) next.add(id);
  return next;
}

export function privateTopicBoundaries(
  rows: readonly MessagesTimelineRow[],
  runs: readonly OrchestrationV2Run[],
) {
  const boundaries = new Set<string>();
  const freshRuns = new Map(runs.filter((run) => run.freshContext).map((run) => [run.id, run]));
  for (const row of rows) {
    if (row.kind !== "message" || row.message.role !== "user") continue;
    const item = row.projectedItem?.item;
    // A schedule can start a separate provider session without clearing this chat.
    if (item?.type !== "user_message" || item.scheduledTaskId || item.status === "pending")
      continue;
    const run = item.runId && freshRuns.get(item.runId);
    if (
      run &&
      (run.status === "queued" ||
        run.status === "rolled_back" ||
        (run.status === "cancelled" && run.startedAt === null && !run.restartContinuationOfRunId))
    )
      continue;
    if (
      item.freshContext ||
      (run &&
        run.userMessageId === item.messageId &&
        (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"))
    ) {
      boundaries.add(row.id);
    }
  }
  return boundaries;
}
