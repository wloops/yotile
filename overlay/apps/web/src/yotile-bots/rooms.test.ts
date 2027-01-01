import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";
import {
  computeNextLaneSeenSeq,
  currentRoomThreadId,
  hasRoomUnread,
  isRoomDocument,
  isRoomLaneThread,
  isSilentRoomReply,
  parseRoomLaneThreadId,
  parseRoomMentions,
  planRoomHandoff,
  predictRoomWakeTargets,
  REMOTE_RECONCILE_GRACE_MS,
  ROOM_MODE_LABELS,
  roomLaneThreadId,
  roomSenderLabel,
  roomThreadReference,
  type RoomSummary,
  shouldReconcileLane,
  shouldWatcherHandleLane,
  splitHumanQuoteAndBody,
  stripLeadingBotPrefix,
  tokenizeRoomMentions,
} from "./rooms";
import { mentionsOwner, shouldSuppressThreadNotification } from "./roomNotifications";
import { getRoomLaneRequests } from "./roomRuntime";
import { pickLocale, setYotileLocaleOverrideForTests } from "./i18n";

describe("room mention and sentinel parsing", () => {
  const roster = [
    { id: "b1", name: "测试接口" },
    { id: "b2", name: "测试接口负责人" },
    { id: "b3", name: "QA.Bot" },
    { id: "b4", name: "Bot" },
  ];

  it("matches longest Chinese & ASCII names first and skips email addresses", () => {
    const res = parseRoomMentions(
      "请 @测试接口负责人 和 @qa.bot 查下接口，邮箱 user@测试接口.com 和 foo@Bot.io 不应触发，@Botman 也不应触发",
      roster,
    );
    expect(res.all).toBe(false);
    expect(res.botIds).toEqual(["b2", "b3"]);
  });

  it("recognizes @all, @全员, and @所有人 without false-matching emails", () => {
    expect(parseRoomMentions("@全员 一起排查下", roster).all).toBe(true);
    expect(parseRoomMentions("请 @all 看下日志", roster).all).toBe(true);
    expect(parseRoomMentions("@所有人 对齐一下字段", roster).all).toBe(true);
    expect(parseRoomMentions("mail@all.example.com", roster).all).toBe(false);
    expect(parseRoomMentions("@allow this", roster).all).toBe(false);
  });

  it("detects silent sentinels cleanly", () => {
    expect(isSilentRoomReply("(no output)")).toBe(true);
    expect(isSilentRoomReply("`（no output）`")).toBe(true);
    expect(isSilentRoomReply("（无输出）")).toBe(true);
    expect(isSilentRoomReply("[PASS]")).toBe(true);
    expect(isSilentRoomReply("   \n  ")).toBe(true);
    expect(isSilentRoomReply("已定位：sync_status 返回 null")).toBe(false);
  });

  it("strips accidental leading bot name prefix", () => {
    expect(stripLeadingBotPrefix("[测试接口负责人]: 字段为 sync_status", "测试接口负责人")).toBe(
      "字段为 sync_status",
    );
    expect(stripLeadingBotPrefix("测试接口负责人：已改完", "测试接口负责人")).toBe("已改完");
    expect(stripLeadingBotPrefix("正常正文", "测试接口负责人")).toBe("正常正文");
  });

  it("encodes and parses deterministic room lane thread ids", () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    const botId = "22222222-2222-4222-8222-222222222222";
    const tid = roomLaneThreadId(roomId, botId);
    expect(isRoomLaneThread(tid)).toBe(true);
    expect(parseRoomLaneThreadId(tid)).toEqual({ roomId, botId });
    expect(isRoomLaneThread("yotile-bot-thread-" + botId)).toBe(false);
    expect(parseRoomLaneThreadId("yotile-bot-thread-" + botId)).toBeNull();
  });

  it("scopes hidden lane thread IDs to the latest divider and keeps the original lane compatible", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const botId = "22222222-2222-4222-8222-222222222222";
    const topicId = "33333333-3333-4333-8333-333333333333";
    const original = roomLaneThreadId(id, botId);
    const room = {
      id,
      lanes: {
        [botId]: { environmentId: null, projectId: null, threadId: original, lastSeenSeq: 10 },
      },
    };
    expect(currentRoomThreadId(room, botId)).toBe(original);
    const next = currentRoomThreadId({ ...room, topicDivider: { id: topicId, seq: 12 } }, botId);
    expect(next).not.toBe(original);
    expect(isRoomLaneThread(next)).toBe(true);
    expect(parseRoomLaneThreadId(next)).toEqual({ roomId: id, botId, topicId });
  });

  it("finds approvals and input requests in the current topic even before lane bindings arrive", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const botA = "22222222-2222-4222-8222-222222222222";
    const botB = "33333333-3333-4333-8333-333333333333";
    const topicId = "44444444-4444-4444-8444-444444444444";
    const environmentId = EnvironmentId.make("mac");
    const remoteId = EnvironmentId.make("linux");
    const room = {
      id,
      memberBotIds: [botA, botB],
      topicDivider: { id: topicId, seq: 12 },
      lanes: {},
    } as RoomSummary;
    const threadA = roomLaneThreadId(id, botA, topicId);
    const threadB = roomLaneThreadId(id, botB, topicId);
    const shell = (fields: Partial<EnvironmentThreadShell>) => fields as EnvironmentThreadShell;
    const shells = [
      shell({ id: roomLaneThreadId(id, botA), environmentId, hasPendingApprovals: true }),
      shell({ id: threadA, environmentId, hasPendingApprovals: true }),
      shell({ id: threadB, environmentId: remoteId, pendingSubagentRequest: "user_input" }),
    ];
    expect(getRoomLaneRequests(room, shells)).toEqual([
      { botId: botA, threadId: threadA, environmentId, status: "approval" },
      { botId: botB, threadId: threadB, environmentId: remoteId, status: "input" },
    ]);
  });

  it.each(["en", "zh"] as const)("localizes room labels and thread references in %s", (locale) => {
    setYotileLocaleOverrideForTests(locale);
    try {
      expect(roomSenderLabel("Owner", "human")).toBe(pickLocale("Owner", "主人", locale));
      expect(roomSenderLabel("Fixture Contact", "human")).toBe("Fixture Contact");
      expect(ROOM_MODE_LABELS.smart.label).toBe(pickLocale("Smart quiet", "智能安静", locale));
      expect(
        roomThreadReference({ title: "", environmentId: "test-env", id: "test-thread" }),
      ).toContain(pickLocale("Untitled thread", "未命名线程", locale));
    } finally {
      setYotileLocaleOverrideForTests();
    }
  });

  it("inserts a readable T3 thread reference with both IDs without waking members named in the title", () => {
    const reference = roomThreadReference({
      title: "Investigate @Bot and @全员",
      environmentId: "test-env",
      id: "test-thread",
    });
    expect(reference).toContain("Investigate ＠Bot and ＠全员");
    expect(reference).toContain(
      JSON.stringify({ environmentId: "test-env", threadId: "test-thread" }),
    );
    expect(parseRoomMentions(reference, roster)).toEqual({ all: false, botIds: [] });
    expect(parseRoomMentions("@Bot " + reference, roster).botIds).toEqual(["b4"]);
  });

  it("accepts the supported document extensions, independent of case", () => {
    expect(isRoomDocument("request.LOG")).toBe(true);
    expect(isRoomDocument("plan.docx")).toBe(true);
    expect(isRoomDocument("fixture.tsx")).toBe(true);
    expect(isRoomDocument("plan.docx.exe")).toBe(false);
    expect(isRoomDocument("plan")).toBe(false);
  });

  it("detects explicit owner @mentions and suppresses only room-lane completion toasts", () => {
    expect(mentionsOwner("方案已对齐，@主人 请拍板")).toBe(true);
    expect(mentionsOwner("@老板 确认一下接口")).toBe(true);
    expect(mentionsOwner("Need @owner approval")).toBe(true);
    expect(mentionsOwner("email@owner.com")).toBe(false);
    expect(mentionsOwner("@ownership")).toBe(false);
    expect(mentionsOwner("请 @新品应用负责人 查一下")).toBe(false);

    const laneId = roomLaneThreadId(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    );
    expect(shouldSuppressThreadNotification(laneId, "completion")).toBe(true);
    expect(shouldSuppressThreadNotification(laneId, "request")).toBe(false);
    expect(shouldSuppressThreadNotification("yotile-bot-thread-123", "completion")).toBe(false);

    expect(
      hasRoomUnread(
        {
          id: "r1",
          lastSeq: 5,
          archived: false,
          lastMessage: {
            id: "m5",
            seq: 5,
            senderType: "bot",
            botId: "b1",
            senderName: "Alpha Bot",
            text: "查完了",
            mentions: [],
            createdAt: "2026-12-26T06:00:00Z",
          },
        },
        { r1: 3 },
      ),
    ).toBe(true);
    expect(
      hasRoomUnread(
        {
          id: "r1",
          lastSeq: 5,
          archived: false,
          lastMessage: {
            id: "m5",
            seq: 5,
            senderType: "human",
            botId: null,
            senderName: "主人",
            text: "收到",
            mentions: [],
            createdAt: "2026-12-26T06:00:00Z",
          },
        },
        { r1: 3 },
      ),
    ).toBe(false);
    expect(
      hasRoomUnread(
        {
          id: "r1",
          lastSeq: 5,
          archived: false,
          lastMessage: {
            id: "m5",
            seq: 5,
            senderType: "bot",
            botId: "b1",
            senderName: "Alpha Bot",
            text: "查完了",
            mentions: [],
            createdAt: "2026-12-26T06:00:00Z",
          },
        },
        { r1: 5 },
      ),
    ).toBe(false);
  });

  it("accumulates late concurrent @targets during cap-pause and respects manual stop (PM-004)", () => {
    expect(
      planRoomHandoff({
        targets: ["b2"],
        manuallyPaused: false,
        paused: false,
        autoHandoffCount: 1,
        maxAutoHandoffs: 4,
        existingPendingBotIds: [],
      }),
    ).toEqual({ action: "wake", targets: ["b2"], nextAutoHandoffCount: 2 });

    // Already cap-paused by another bot (#8), now concurrent bot (#9) finishes and @s b3
    expect(
      planRoomHandoff({
        targets: ["b3", "b2"],
        manuallyPaused: false,
        paused: true,
        autoHandoffCount: 4,
        maxAutoHandoffs: 4,
        existingPendingBotIds: ["b1", "b2"],
      }),
    ).toEqual({ action: "pause", pendingHandoffBotIds: ["b1", "b2", "b3"] });

    // User manually clicked Stop -> never accumulate or wake
    expect(
      planRoomHandoff({
        targets: ["b3"],
        manuallyPaused: true,
        paused: true,
        autoHandoffCount: 2,
        maxAutoHandoffs: 4,
        existingPendingBotIds: [],
      }),
    ).toEqual({ action: "none" });
  });

  it("never advances lastSeenSeq past interleaved teammate messages (PM-004)", () => {
    // Sequential: read up to #6, posted #7 -> safe to advance to 7
    expect(
      computeNextLaneSeenSeq({
        prevSeenSeq: 4,
        preparedLatestSeq: 6,
        postedSeq: 7,
        botId: "b1",
      }),
    ).toBe(7);

    // Concurrent: read up to #6, teammates posted #7 & #8, then bot posted #9 -> keep 6!
    expect(
      computeNextLaneSeenSeq({
        prevSeenSeq: 0,
        preparedLatestSeq: 6,
        postedSeq: 9,
        botId: "b1",
      }),
    ).toBe(6);

    // Async recovery: prevSeenSeq=9, posted #10 with no interleaved teammate messages -> advance to 10
    expect(
      computeNextLaneSeenSeq({
        prevSeenSeq: 9,
        postedSeq: 10,
        botId: "b1",
        messages: [
          { seq: 9, senderType: "bot", botId: "b1" },
          { seq: 10, senderType: "bot", botId: "b1" },
        ],
      }),
    ).toBe(10);

    // Async recovery with interleaved teammate message #7/#8 -> keep prevSeenSeq=6
    expect(
      computeNextLaneSeenSeq({
        prevSeenSeq: 6,
        postedSeq: 10,
        botId: "b1",
        messages: [
          { seq: 7, senderType: "bot", botId: "b2" },
          { seq: 8, senderType: "bot", botId: "b3" },
          { seq: 9, senderType: "bot", botId: "b1" },
        ],
      }),
    ).toBe(6);
  });

  it("predicts wake targets and tokenizes human quotes & @mentions cleanly", () => {
    const room = {
      mode: "mention" as const,
      leadBotId: "b1",
      memberBotIds: ["b1", "b2", "b3"],
    };
    expect(predictRoomWakeTargets(room, "纯记录不点名", roster)).toEqual({
      kind: "none",
      botIds: [],
      allMentioned: false,
    });
    expect(predictRoomWakeTargets({ ...room, mode: "smart" }, "大家看看这个报错", roster)).toEqual({
      kind: "smart",
      botIds: ["b1", "b2", "b3"],
      allMentioned: false,
    });
    expect(predictRoomWakeTargets({ ...room, mode: "lead" }, "先拆一下任务", roster)).toEqual({
      kind: "lead",
      botIds: ["b1"],
      allMentioned: false,
    });
    expect(predictRoomWakeTargets(room, "请 @测试接口负责人 核对", roster)).toEqual({
      kind: "explicit",
      botIds: ["b2"],
      allMentioned: false,
    });

    const split = splitHumanQuoteAndBody(
      "> Alpha Bot: 原始记录含 item_id\n@测试接口负责人 按这个改",
    );
    expect(split).toEqual({
      quoteLines: ["Alpha Bot: 原始记录含 item_id"],
      body: "@测试接口负责人 按这个改",
    });

    const tokens = tokenizeRoomMentions(
      "请 @测试接口负责人 和 @主人 确认，邮箱 a@Bot.io 不高亮 @全员",
      roster,
    );
    expect(tokens.filter((t) => t.kind !== "text")).toEqual([
      { text: "@测试接口负责人", kind: "member", botId: "b2" },
      { text: "@主人", kind: "owner" },
      { text: "@全员", kind: "all" },
    ]);
  });

  it("restricts live watcher to host environment and delays remote reconciliation (PM-005)", () => {
    expect(
      shouldWatcherHandleLane({
        localEnvironmentId: "env-fedora",
        laneEnvironmentId: "env-fedora",
      }),
    ).toBe(true);
    expect(
      shouldWatcherHandleLane({ localEnvironmentId: "env-fedora", laneEnvironmentId: "env-mac" }),
    ).toBe(false);
    expect(
      shouldWatcherHandleLane({ localEnvironmentId: null, laneEnvironmentId: "env-mac" }),
    ).toBe(true);

    const now = Date.parse("2026-12-26T10:55:00.000Z");
    const fiveSecAgo = new Date(now - 5_000).toISOString();
    const twentySecAgo = new Date(now - REMOTE_RECONCILE_GRACE_MS - 5_000).toISOString();

    // Local lane reconciles immediately
    expect(
      shouldReconcileLane({
        localEnvironmentId: "env-mac",
        laneEnvironmentId: "env-mac",
        completedAtIso: fiveSecAgo,
        nowMs: now,
      }),
    ).toBe(true);

    // Remote lane waits 15s grace so host machine can publish the reply first
    expect(
      shouldReconcileLane({
        localEnvironmentId: "env-fedora",
        laneEnvironmentId: "env-mac",
        completedAtIso: fiveSecAgo,
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      shouldReconcileLane({
        localEnvironmentId: "env-fedora",
        laneEnvironmentId: "env-mac",
        completedAtIso: twentySecAgo,
        nowMs: now,
      }),
    ).toBe(true);
  });
});
