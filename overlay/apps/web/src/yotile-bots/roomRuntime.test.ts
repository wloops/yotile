import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { yotileBotsAtom, BotRequestError, request, roomEventStream, type BotSummary } from "./client";
import { notifyRoomRoundFinished } from "./roomNotifications";
import { getRoomRuntimeSnapshot, observeDaemonRoom, sendHumanRoomMessage, startRoomLaneWatcher } from "./roomRuntime";
import {
  getCachedRooms,
  getRoom,
  postRoomMessage,
  roomLaneThreadId,
  type RoomDetail,
} from "./rooms";

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: vi.fn(),
}));
vi.mock(import("~/state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellsAtom: Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]),
    },
  };
});
vi.mock(import("~/state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  localEnvironmentIdAtom: Atom.make("local" as EnvironmentId),
}));
vi.mock(import("./rooms"), async (original) => ({
  ...(await original()),
  getCachedRooms: vi.fn(),
  getRoom: vi.fn(),
  postRoomMessage: vi.fn(),
  saveRoomLane: vi.fn(async () => undefined as never),
  refreshRooms: vi.fn(async () => {}),
}));
vi.mock(import("./client"), async (original) => ({
  ...(await original()),
  roomEventStream: vi.fn(async () => new Response(null, { status: 404 })),
  request: vi.fn(),
}));
vi.mock(import("./roomNotifications"), () => ({
  mentionsOwner: () => false,
  notifyRoomRoundFinished: vi.fn(),
}));

it("withholds background replies without a prepared receipt and preserves a failed human send", async () => {
  const environmentId = "local" as EnvironmentId;
  const projectId = "project" as ProjectId;
  const bots: BotSummary[] = ["采购", "设计", "仓库"].map((name) => ({
    id: crypto.randomUUID(),
    name,
    color: "#444444",
    dir: "/fixture",
    projects: [],
    environmentId,
    projectId,
    threadId: null,
  }));
  const buyer = bots[0]!;
  const room: RoomDetail = {
    id: crypto.randomUUID(),
    name: "排期",
    description: "",
    mode: "mention",
    leadBotId: null,
    memberBotIds: bots.map((b) => b.id),
    maxAutoHandoffs: 0,
    revision: "1",
    pinned: false,
    archived: false,
    createdAt: "",
    updatedAt: "",
    lastMessage: null,
    messageCount: 0,
    lastSeq: 0,
    messages: [],
    lanes: {},
  };
  vi.mocked(getCachedRooms).mockReturnValue([room]);
  vi.mocked(getRoom).mockResolvedValue(room);
  vi.mocked(postRoomMessage).mockImplementation(async (_, body) => {
    const message = {
      id: crypto.randomUUID(),
      seq: ++room.lastSeq,
      senderName: buyer.name,
      botId: buyer.id,
      createdAt: "",
      mentions: [],
      ...body,
    };
    room.messages.push(message);
    return { room, message, duplicate: false };
  });
  const unmountBots = appAtomRegistry.mount(yotileBotsAtom);
  appAtomRegistry.set(yotileBotsAtom, bots);
  const shells = environmentThreadShells.threadShellsAtom as Atom.Writable<
    ReadonlyArray<EnvironmentThreadShell>
  >;
  const stop = startRoomLaneWatcher();
  vi.mocked(request).mockRejectedValue(new BotRequestError("Unknown route", 404));
  const stopEvents = observeDaemonRoom(room.id, room.memberBotIds);
  await vi.waitFor(() => expect(roomEventStream).toHaveBeenCalled());
  async function complete(text: string) {
    const runId = crypto.randomUUID() as RunId;
    const message = { id: crypto.randomUUID(), runId, role: "assistant", text, streaming: false };
    vi.mocked(runAtomCommand).mockResolvedValueOnce(
      AsyncResult.success({ messages: [message], turnItems: [] }),
    );
    vi.mocked(notifyRoomRoundFinished).mockClear();
    appAtomRegistry.set(shells, [
      {
        id: roomLaneThreadId(room.id, buyer.id),
        environmentId,
        projectId,
        latestRun: { runId, completedAt: new Date().toISOString(), status: "completed" },
      } as EnvironmentThreadShell,
    ]);
    await vi.waitFor(() => expect(runAtomCommand).toHaveBeenCalled());
    expect(postRoomMessage).not.toHaveBeenCalledWith(room.id, expect.objectContaining({ text }));
    expect(notifyRoomRoundFinished).not.toHaveBeenCalled();
  }
  try {
    await complete("@设计 请确认排期");
    expect(getRoomRuntimeSnapshot(room.id)).toMatchObject({
      paused: false,
      pendingHandoffBotIds: [],
    });

    vi.mocked(postRoomMessage).mockRejectedValueOnce(new Error("offline"));
    await expect(sendHumanRoomMessage({ room, text: "补充说明" })).rejects.toThrow("offline");
    expect(getRoomRuntimeSnapshot(room.id).activeRuns).toEqual({});
    await sendHumanRoomMessage({ room, text: "开始下一轮" });
    expect(getRoomRuntimeSnapshot(room.id)).toMatchObject({
      paused: false,
      pendingHandoffBotIds: [],
    });
  } finally {
    stopEvents();
    stop();
    unmountBots();
  }
});
