import { useMemo, useState } from "react";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import { privateTopicBoundaries, splitTopics, toggleTopic } from "./topics";
import { pickLocale, useYotileLocale, type YotileLocale } from "./i18n";

function summarize(rows: MessagesTimelineRow[], locale: YotileLocale) {
  const messages = rows.filter((row) => row.kind === "message");
  const first = messages.find((row) => row.message.role === "user") ?? messages[0];
  if (!first)
    return {
      title: pickLocale("History", "历史记录", locale),
      createdAt: rows[0]?.createdAt ?? "",
    };
  const text = replaceComposerContextReferences(first.message.text, () => "").trim();
  return {
    title:
      stripAttachmentOnlyBootstrapPrompt(text).trim() ||
      first.message.attachments?.[0]?.name ||
      pickLocale("Attachment", "附件", locale),
    createdAt: first.createdAt,
  };
}

// Project only the loaded rows, after T3 has derived turn folds and revert counts.
// The virtual list still owns measurement, positioning and loading history gaps.
export function useTopicRows(
  rows: MessagesTimelineRow[],
  runs: readonly OrchestrationV2Run[],
  identity: string,
  enabled: boolean,
  reveal: { key: string; rowId: string } | null,
) {
  const locale = useYotileLocale();
  const topics = useMemo(() => {
    if (!enabled) return null;
    const boundaries = privateTopicBoundaries(rows, runs);
    if (!boundaries.size) return null;
    const marked = rows.map((row) =>
      row.kind === "message" && boundaries.has(row.id) ? { ...row, botTopicStart: true } : row,
    );
    return splitTopics(marked, (row) => boundaries.has(row.id));
  }, [rows, runs, enabled]);
  const [state, setState] = useState({ identity, open: new Set<string>(), revealed: "" });
  if (identity !== state.identity) setState({ identity, open: new Set(), revealed: "" });
  else if (reveal && reveal.key !== state.revealed && topics) {
    const target = topics.history.find((topic) =>
      topic.rows.some((row) => row.id === reveal.rowId),
    );
    if (target)
      setState({ identity, open: new Set(state.open).add(target.id), revealed: reveal.key });
  } else if (!reveal && state.revealed) setState({ ...state, revealed: "" });

  const visible = useMemo(() => {
    if (!topics) return rows;
    const result: MessagesTimelineRow[] = [];
    for (const topic of topics.history) {
      const expanded = state.open.has(topic.id);
      result.push({ kind: "bot-topic", id: topic.id, expanded, ...summarize(topic.rows, locale) });
      if (expanded) result.push(...topic.rows);
    }
    return result.concat(topics.current);
  }, [topics, rows, state.open, locale]);
  return {
    rows: visible,
    toggleTopic: (id: string) =>
      setState((current) => ({ ...current, open: toggleTopic(current.open, id) })),
  };
}

export function topicReveal(input: {
  findActive: boolean;
  activeFindMatch: { entryId: string } | null | undefined;
  findNavigationId: number;
  citationRequest: { key: string; citation: { messageId: string } } | null | undefined;
  citationFailed: boolean;
  restoringThreadPosition: boolean;
  rememberedPosition: { atEnd: boolean; rowId?: string } | null | undefined;
}) {
  const {
    findActive,
    activeFindMatch,
    findNavigationId,
    citationRequest,
    citationFailed,
    restoringThreadPosition,
    rememberedPosition,
  } = input;
  if (findActive && activeFindMatch)
    return {
      key: "find:" + findNavigationId + activeFindMatch.entryId,
      rowId: activeFindMatch.entryId,
    };
  if (citationRequest && !citationFailed)
    return { key: citationRequest.key, rowId: citationRequest.citation.messageId };
  if (restoringThreadPosition && rememberedPosition?.atEnd === false && rememberedPosition.rowId)
    return { key: "restore", rowId: rememberedPosition.rowId };
  return null;
}
