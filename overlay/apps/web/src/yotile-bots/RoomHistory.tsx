import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { isRoomDivider, splitTopics, toggleTopic } from "./topics";
import {
  isDefaultRoomTopicTitle,
  splitHumanQuoteAndBody,
  type RoomDetail,
  type RoomMessage,
} from "./rooms";
import { TopicFold } from "./TopicControls";
import { pickLocale, useYotileText } from "./i18n";

function roomTopicTitle(rows: RoomMessage[]) {
  const divider = rows[0];
  if (divider && isRoomDivider(divider) && divider.text && !isDefaultRoomTopicTitle(divider.text))
    return divider.text;
  const first = rows.find((m) => m.senderType === "human") ?? rows.find((m) => !isRoomDivider(m));
  if (!first) return "";
  return (
    splitHumanQuoteAndBody(first.text).body.trim() ||
    first.attachments?.[0]?.name ||
    pickLocale("Attachment", "附件")
  );
}

export function RoomHistory({
  room,
  loadEarlier,
  renderMessage,
  leaveBottom,
}: {
  room: RoomDetail;
  loadEarlier: () => Promise<void>;
  renderMessage: (message: RoomMessage, prev?: RoomMessage) => ReactNode;
  leaveBottom: () => void;
}) {
  const { text } = useYotileText();
  const { history, current } = useMemo(
    () => splitTopics(room.messages, isRoomDivider),
    [room.messages],
  );
  const [open, setOpen] = useState(new Set<string>());
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const target = useLocation({ select: (location) => location.hash });
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key });
  const activation = target + ":" + locationKey;
  const targetRef = useRef<HTMLDivElement>(null);
  const [located, setLocated] = useState("");
  const more = room.messageCount > room.messages.length;
  const seeking = target.startsWith("message-") && activation !== located;
  const matches = (message: RoomMessage) => "message-" + encodeURIComponent(message.id) === target;
  const load = async () => {
    leaveBottom();
    setLoading(true);
    try {
      await loadEarlier();
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useLayoutEffect(() => {
    if (!target && located) setLocated("");
    if (!seeking || loading) return;
    leaveBottom();
    if (targetRef.current) {
      targetRef.current.scrollIntoView({ block: "center" });
      setLocated(activation);
      return;
    }
    const topic = history.find((group) => group.rows.some(matches));
    if (topic) {
      // Legacy consecutive dividers have no visible message to scroll to.
      if (topic.rows.every(isRoomDivider) || open.has(topic.id)) setLocated(activation);
      else setOpen((prev) => new Set(prev).add(topic.id));
    } else if (more && !failed) void load();
  });

  const renderRows = (rows: readonly RoomMessage[]) =>
    rows.map((msg, index) => (
      <div
        key={msg.id}
        className="flex min-w-0 flex-col gap-5"
        data-room-message={msg.id}
        ref={matches(msg) ? targetRef : undefined}
      >
        {renderMessage(msg, rows[index - 1])}
      </div>
    ));
  return (
    <>
      {more && (
        <Button
          type="button"
          className="self-center"
          size="xs"
          variant="ghost-muted"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading
            ? text("Loading…", "加载中…")
            : failed
              ? text("Loading failed. Retry", "加载失败，重试")
              : text("Load earlier messages", "加载更早的消息")}
        </Button>
      )}
      {seeking && !more && !room.messages.some(matches) && (
        <p role="status" className="text-center text-xs text-muted-foreground">
          {text("Message not found", "找不到这条消息")}
        </p>
      )}
      {history.map(({ id, rows }) => {
        if (rows.every(isRoomDivider)) return null;
        const expanded = open.has(id);
        return (
          <Fragment key={id}>
            <TopicFold
              title={roomTopicTitle(rows)}
              date={rows[0]!.createdAt}
              expanded={expanded}
              toggle={() => {
                leaveBottom();
                setOpen((prev) => toggleTopic(prev, id));
              }}
            />
            {expanded && renderRows(rows)}
          </Fragment>
        );
      })}
      {renderRows(current)}
    </>
  );
}
