import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";
import { makeStreamingTimelineFixture } from "../test-fixtures";
import { selectRoomReply } from "./roomReply";

const { base, runId } = makeStreamingTimelineFixture();
type AssistantItem = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;

function item(
  ordinal: number,
  text: string,
  overrides: Partial<AssistantItem> = {},
): AssistantItem {
  const id = "reply-" + ordinal;
  return {
    ...base(id, runId, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
    ...overrides,
  };
}

function message(item: AssistantItem): OrchestrationV2ConversationMessage {
  return {
    id: item.messageId,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    threadId: item.threadId,
    runId: item.runId,
    nodeId: item.nodeId,
    createdAt: item.updatedAt,
    updatedAt: item.updatedAt,
    attachments: [],
    text: item.text,
    streaming: item.streaming,
  };
}

describe("the reply a completed lane publishes to its room", () => {
  const progress = item(1, "先核对 @后端 提过的情况", { phase: "commentary" });
  const partial = item(2, "尚待确认 @所有人", { phase: "partial_answer" });
  const final = item(3, "[产品]: 请 @前端 确认契约", { phase: "final_answer" });

  it("posts only the final answer and resolves text omitted from the wire item", () => {
    const projection = {
      messages: [progress, partial, final].map(message),
      turnItems: [
        progress,
        partial,
        { ...final, text: "", textOmitted: true as const },
        item(4, "进度记录"),
      ],
    };
    expect(selectRoomReply(projection, runId, "产品")).toBe("请 @前端 确认契约");
  });

  it("keeps a silent final answer silent after progress or a partial answer", () => {
    const quiet = { ...final, text: "产品：（无输出）" };
    expect(
      selectRoomReply({ turnItems: [progress, partial, quiet], messages: [] }, runId, "产品"),
    ).toBeNull();
  });

  it("does not promote commentary, partial answers, async notices or unfinished items", () => {
    const turnItems = [
      progress,
      partial,
      { ...final, status: "interrupted" as const },
      item(4, "@全员 后台通知", { delivery: "async" }),
      item(5, "正在生成", { streaming: true }),
    ];
    expect(
      selectRoomReply({ turnItems, messages: turnItems.map(message) }, runId, "产品"),
    ).toBeNull();
  });

  it("uses the last finished assistant reply for older providers with or without turn items", () => {
    const turnItems = [
      item(1, "我查一下 @后端"),
      item(2, "核对好了"),
      item(3, "下一轮", { runId: null }),
    ];
    const messages = turnItems.map(message);
    expect(selectRoomReply({ turnItems, messages }, runId, "产品")).toBe("核对好了");
    expect(selectRoomReply({ turnItems: [], messages }, runId, "产品")).toBe("核对好了");
  });
});
