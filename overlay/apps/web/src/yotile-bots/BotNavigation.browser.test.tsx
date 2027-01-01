import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";
import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { act, render, stubGlobal } from "../../test/render";
import { daemonOrigin } from "./deviceIdentity";
import { SidebarContent, SidebarGroup } from "~/components/ui/sidebar";
import appStyles from "~/index.css?inline";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadProjection } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { WorkspaceTilesSection } from "./WorkspaceTilesSection";
import { resolveThreadActivity } from "./ActivityRing";
import type { EnvironmentPresentation } from "~/state/environments";
import { BotHeader, UNTITLED_SESSION_TITLE } from "./BotHeader";
import { refreshThreadFocus, type FocusSelection, type ThreadFocus } from "./threadFocus";
import { BotPage } from "./BotPage";
import { Avatar, type BotStatusKind } from "./BotIdentity";
import { CreateBot } from "./CreateBot";
import { Editor } from "./Editor";
import type { AvatarAppearance } from "./avatarAppearance";
import { ProjectPicker } from "./SettingsPanel";
import { matchFromInstructions, resolveDeviceProject } from "./ProjectDeviceMatches";
import { RoomPage } from "./RoomPage";
import { dismissRoomHandoffPause, reconcileRoomLanes } from "./roomRuntime";
import { YotileBotsSidebarSection } from "./SidebarSection";
import {
  BotRequestError,
  botProjectId,
  botThreadId,
  type AvatarImage,
  type Bot,
  type Space,
  type SpaceSummary,
  type SyncStatus,
} from "./client";
import { SharedMemoryDialog } from "./SharedMemoryDialog";
import { sidebarPreferenceKey } from "./sidebarPreferences";
import {
  isSubordinateBotSession,
  lastSessionTarget,
  rememberSession,
  useBotsStatusSummary,
} from "./sessions";
import {
  isRoomLaneThread,
  isSilentRoomReply,
  parseRoomMentions,
  roomLaneThreadId,
  type RoomDetail,
} from "./rooms";

import { setYotileLocaleOverrideForTests } from "./i18n";

// Keep the navigation fixtures in Chinese and exercise both locales in the switch test.
beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

vi.mock(import("./roomRuntime"), async (original) => {
  const actual = await original();
  return { ...actual, reconcileRoomLanes: vi.fn(actual.reconcileRoomLanes) };
});
const readRoom = vi.fn(async (_url: string): Promise<RoomDetail> => demoRoom);
let focusEnabled = false;
const readFocus = vi.fn();
const env = EnvironmentId.make("local");
const laptop = EnvironmentId.make("offline-laptop");
const linkedProject = {
  key: "example.com/team/collector",
  id: "repo",
  name: "采集服务",
  path: "/srv/collector",
};
const project = ProjectId.make("project");
const main = ThreadId.make("main");
const bot: Bot = {
  id: "demo",
  name: "Demo Bot",
  icon: "🧭",
  color: "#6366f1",
  environmentId: env,
  projectId: project,
  threadId: main,
  dir: "/fixture/demo",
  projects: [linkedProject],
  instructions: "",
  memory: "## Pinned\n\n## Learned\n",
  revision: "1",
};
const modelSettingsConfig = Atom.make({
  settings: DEFAULT_SERVER_SETTINGS,
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      status: "ready",
      models: [
        {
          slug: "fixture-reasoning-model",
          name: "Fixture Reasoning Model",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                label: "Reasoning effort",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    },
  ],
});
const modelSettingsEnv = EnvironmentId.make("bot-model-settings");
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((id: EnvironmentId) =>
        id === modelSettingsEnv
          ? modelSettingsConfig
          : actual.serverEnvironment.configValueAtom(
              id,
            )) as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});
const shell = (id: ThreadId, title: string) =>
  ({
    id,
    title,
    environmentId: env,
    projectId: project,
    updatedAt: "2026-01-01T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    latestRun: null,
    runtime: null,
  }) as EnvironmentThreadShell;
const roomId = "11111111-1111-4111-8111-111111111111";
const demoRoom: RoomDetail = {
  id: roomId,
  name: "示例接口联调",
  description: "核对同步状态字段与界面显示",
  memberBotIds: [bot.id],
  mode: "smart",
  leadBotId: null,
  maxAutoHandoffs: 4,
  pinned: false,
  archived: false,
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:05:00.000Z",
  revision: "room-rev-1",
  messageCount: 1,
  lastSeq: 1,
  lastMessage: {
    id: "m1",
    seq: 1,
    senderType: "human",
    botId: null,
    senderName: "主人",
    text: "@Demo Bot 查下接口字段",
    mentions: [bot.id],
    createdAt: "2026-12-26T10:05:00.000Z",
  },
  lanes: {},
  messages: [
    {
      id: "m1",
      seq: 1,
      senderType: "human",
      botId: null,
      senderName: "主人",
      text: "@Demo Bot 查下接口字段",
      mentions: [bot.id],
      createdAt: "2026-12-26T10:05:00.000Z",
    },
  ],
};
const workSpace: Space = {
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  name: "研发交付",
  color: "#469cf0",
  order: 0,
  path: "/fixture/_spaces/work/SHARED.md",
  content: "跨机交付规则",
  revision: "work-rev",
  botCount: 1,
  roomCount: 1,
};
const personalSpace: SpaceSummary = {
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  name: "旅行规划",
  color: "#8365aa",
  order: 1,
};
const personalDoc: Space = {
  ...personalSpace,
  path: "/fixture/_spaces/travel/SHARED.md",
  content: "出行规则",
  revision: "travel-rev",
  botCount: 0,
  roomCount: 0,
};
let sidebarSpaces: SpaceSummary[] = [];
let sidebarBots: Bot[] = [bot];
let sidebarRooms: RoomDetail[] = [demoRoom];
const disabledSync: SyncStatus = {
  enabled: false,
  autoSync: false,
  remote: "",
  state: "idle",
  lastError: null,
  lastSyncAt: null,
};
let sidebarSync = disabledSync;
const quickSync = vi.fn<() => Promise<SyncStatus>>();
const configureSync = vi.fn(() => {
  throw new Error("Unexpected sync configuration write");
});
const globalDoc = { path: "/fixture/SHARED.md", content: "全局规则", revision: "global-rev" };
const saveGlobalDoc = vi.fn(async (body: { content: string; revision?: string }) => ({
  ...globalDoc,
  content: body.content,
  revision: "global-rev-2",
}));
const saveBotProfile = vi.fn(async (body: Partial<Bot> & { avatarImage?: AvatarImage }) => ({
  ...bot,
  ...body,
  revision: "avatar-rev-2",
}));
const getSpaceDoc = vi.fn(async (id: string) =>
  id === personalSpace.id ? personalDoc : workSpace,
);
const saveSpaceDoc = vi.fn(
  async (_id: string, body: Pick<Space, "name" | "color" | "order" | "content" | "revision">) => ({
    ...workSpace,
    ...body,
    revision: "work-rev-2",
  }),
);
const deleteSpaceDoc = vi.fn(async (_id: string, _revision: string) => {});
const createSpaceDoc = vi.fn(
  async (body: Pick<Space, "name" | "color" | "content"> & { order?: number }) => ({
    ...workSpace,
    ...body,
  }),
);
const sessions = [
  shell(main, "Demo Bot"),
  shell(ThreadId.make("second"), "文档"),
  shell(roomLaneThreadId(roomId, "22222222-2222-4222-8222-222222222222"), "[群聊] 示例接口联调"),
];
const delegatedUnderParent = new Set<string>();
const bind = vi.fn(async (profile: Bot) => ({ ...profile, environmentId: env, projectId: project, threadId: main }));
const launch = vi.fn(
  async (_bot: Bot, envId: EnvironmentId, projectId: ProjectId, id: ThreadId, title: string) => {
    expect(envId).toBe(env);
    expect(projectId).toBe(project);
    expect(title).toBe(UNTITLED_SESSION_TITLE);
    sessions.push(shell(id, title));
    return { threadId: id };
  },
);
vi.mock(import("~/state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellsAtom: Atom.make(() => [...sessions]),
      delegatedUnderParentAtom: Atom.make(() => delegatedUnderParent),
    },
    threadFamilies: { ...actual.threadFamilies, mount: () => () => {} },
  };
});
vi.mock(import("./native"), async (original) => ({
  ...(await original()),
  useLaunchSession: () => launch as never,
  useBindBot: () => bind as never,
}));
vi.mock(import("./client"), async (original) => ({
  ...(await original()),
  roomEventStream: vi.fn(async () => new Response(null, { status: 404 })),
  useBots: () => ({ root: "/fixture", bots: sidebarBots, spaces: sidebarSpaces, error: null,
    ...(focusEnabled && { storageMode: "agent" as const }) }),
  botRequest: async (...args: Parameters<typeof import("./client").botRequest>) =>
    args[1].includes("/thread-focus") || (focusEnabled && args[1] === "/projects?includeArchived=1")
      ? readFocus(...args) : (await original()).botRequest(...args),
  getSharedMemory: async () => globalDoc,
  saveSharedMemory: (...args: Parameters<typeof saveGlobalDoc>) => saveGlobalDoc(...args),
  getSpace: (id: string) => getSpaceDoc(id),
  saveSpace: (...args: Parameters<typeof saveSpaceDoc>) => saveSpaceDoc(...args),
  deleteSpace: (...args: Parameters<typeof deleteSpaceDoc>) => deleteSpaceDoc(...args),
  createSpace: (...args: Parameters<typeof createSpaceDoc>) => createSpaceDoc(...args),
  getSyncStatus: async () => sidebarSync,
  triggerSync: () => quickSync(),
  configureSync: () => configureSync(),
  refreshBots: async () => {},
  refreshDeviceIdentity: async () => {},
  getMemoryOverview: async () => ({
    dir: bot.dir,
    memory: bot.memory,
    memoryHash: "hash1",
    revision: bot.revision,
    today: "2026-12-25",
    yesterday: "2026-12-24",
    state: {
      relPath: "STATE.md",
      content: "- 正在跟进打样进度",
      revision: "state-rev-1",
      size: 26,
      exists: true,
    },
    notes: [{ date: "2026-12-25", relPath: "memory/2026-12-25.md", size: 128 }],
    people: [{ name: "Fixture Contact", relPath: "people/Fixture Contact.md", size: 64 }],
    archiveCount: 0,
    sleep: {
      sleeping: false,
      config: {
        enabled: true,
        dailyTime: "03:00",
        temporaryTtlDays: 30,
        archiveRetentionDays: 30,
        semantic: {
          enabled: false,
          provider: "none",
          baseUrl: "",
          embeddingModel: "",
          toolModel: "",
        },
      },
      lastRun: null,
      runs: [],
      nextRunDate: "2026-12-26",
    },
  }),
  getRoutines: async () => ({ deviceId: "local", projects: [], precheckModules: [], routines: [] }),
  request: async (url: string, method?: string, body?: unknown) => {
    if (
      body &&
      ((url === "" && method === "POST") || (url === "/" + bot.id && method === "PATCH"))
    ) {
      return (await saveBotProfile(body as Parameters<typeof saveBotProfile>[0])) as never;
    }
    if (url.includes("/files")) return { entries: [] } as never;
    if (url.includes("/memory/search")) {
      return {
        query: "Fixture Contact",
        mode: "lexical",
        results: [
          {
            source: "person",
            relPath: "people/Fixture Contact.md",
            name: "Fixture Contact",
            line: 1,
            text: "Fixture Contact：测试项目联系人",
            score: 0.9,
          },
        ],
      } as never;
    }
    if (url.startsWith("/search?")) {
      return {
        hits: [
          {
            kind: "shared_memory",
            spaceId: workSpace.id,
            spaceName: workSpace.name,
            title: workSpace.name + " · 领域共享记忆 (SHARED.md)",
            snippet: workSpace.content,
            score: 1,
            line: 1,
          },
        ],
      } as never;
    }
    if (url === "/rooms") {
      return { rooms: sidebarRooms } as never;
    }
    if (url === `/rooms/${roomId}` && method === "PATCH") {
      const patch = body as Pick<RoomDetail, "archived" | "pinned">;
      sidebarRooms = sidebarRooms.map((room) =>
        room.id === roomId ? { ...room, ...patch } : room,
      );
      return sidebarRooms.find((room) => room.id === roomId) as never;
    }
    if (url.startsWith(`/rooms/${roomId}`)) {
      return readRoom(url) as never;
    }
    if (url.includes("/memory/archive")) {
      return { total: 0, offset: 0, limit: 10, entries: [] } as never;
    }
    return bot as never;
  },
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useThreadProjection: vi.fn(() => null),
  useThreadShell: (ref) => sessions.find((t) => t.id === ref?.threadId) ?? null,
  readThreadShell: (ref) => sessions.find((t) => t.id === ref.threadId) ?? null,
  waitForThreadShell: async () => true,
}));
let connectedIds: readonly EnvironmentId[] = [env, laptop];
const connectedIdsAtom = Atom.make(() => connectedIds);
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => useAtomValue(connectedIdsAtom),
  useEnvironmentConnectedWithConfig: () => true,
  useEnvironmentIdentities: () => [
    { environmentId: env, label: "Fedora" },
    { environmentId: laptop, label: "Laptop" },
  ],
  useEnvironment: (id) =>
    id === laptop ? ({ connection: { phase: "offline" } } as EnvironmentPresentation) : null,
}));
vi.mock(import("~/state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  localEnvironmentIdAtom: Atom.make(EnvironmentId.make("local")),
}));
vi.mock(import("~/state/olderSettledShelf"), async (original) => ({
  ...(await original()),
  useOlderSettledShelf: () => ({}) as never,
  useOlderSettledShelfGrowth: () => false,
}));

it("updates sidebar labels when the UI locale changes", async () => {
  setYotileLocaleOverrideForTests("en");
  localStorage.removeItem(sidebarPreferenceKey);
  const root = createRootRoute({ component: () => <YotileBotsSidebarSection /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("group", { name: "Bots & Rooms" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Demo Bot · Idle" })).toBeVisible();
  await screen.getByRole("button", { name: "More Bots & Rooms actions" }).click();
  await expect.element(page.getByRole("menuitemradio", { name: "Tile View" })).toBeVisible();

  setYotileLocaleOverrideForTests("zh");
  window.dispatchEvent(new Event("languagechange"));
  await expect.element(screen.getByRole("group", { name: "Bots 与群聊" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Demo Bot · 空闲" })).toBeVisible();
  await expect.element(page.getByRole("menuitemradio", { name: "磁贴" })).toBeVisible();
});

it("opens Bot and room cards, creates a native session, and returns from all management tabs", async () => {
  const nativeFetch = globalThis.fetch;
  const fetchFixture: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), window.location.href);
    return url.origin === daemonOrigin()
      ? Promise.resolve(Response.json({ pipelines: [] }))
      : nativeFetch(input, init);
  };
  using _fetch = stubGlobal("fetch", fetchFixture);
  localStorage.removeItem("yotile-bots.sidebar.v2");
  const root = createRootRoute({
    component: () => (
      <>
        <YotileBotsSidebarSection />
        <Outlet />
      </>
    ),
  });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => {
      const { threadId } = useParams({ strict: false });
      return (
        <BotHeader
          key={threadId}
          bot={bot}
          threadId={ThreadId.make(threadId!)}
          title={sessions.find((t) => t.id === threadId)?.title ?? ""}
        />
      );
    },
  });
  const manage = createRoute({
    getParentRoute: () => root,
    path: "/yotile-bot/$botId",
    component: () => <BotPage botId={useParams({ strict: false }).botId!} />,
  });
  const roomRoute = createRoute({
    getParentRoute: () => root,
    path: "/yotile-room/$roomId",
    component: () => <RoomPage roomId={useParams({ strict: false }).roomId!} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat, manage, roomRoute]),
    history: createMemoryHistory({ initialEntries: ["/local/main"] }),
  });
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("group", { name: "Bots 与群聊" })).toBeVisible();
  const sidebarHeader = screen.container.querySelector("[data-bots-sidebar-header]")!;
  await expect
    .element(page.elementLocator(sidebarHeader).getByText("Bots", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByRole("group", { name: "领域筛选" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("tablist", { name: "Bots 与群聊" }))
    .not.toBeInTheDocument();
  const botCard = screen.getByRole("button", { name: /^Demo Bot ·/ });
  await expect.element(botCard).toHaveAttribute("aria-current", "page");
  expect(botCard.element().closest("[data-bots-sidebar-card]")?.classList).toContain(
    "ring-sidebar-border",
  );
  await screen.getByRole("button", { name: "Main chat" }).click();
  await page.getByText("文档", { exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "文档" })).toBeVisible();
  await screen.getByRole("button", { name: "更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建会话", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "新会话", exact: true })).toBeVisible();
  expect(launch).toHaveBeenCalledTimes(1);
  const created = router.state.location.pathname;
  await screen.getByRole("button", { name: "更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "管理", exact: true }).click();
  await expect
    .element(screen.getByRole("tab", { name: "设置" }))
    .toHaveAttribute("aria-selected", "true");
  for (const name of ["记忆", "项目", "规则", "诊断", "技能", "文件", "定时", "设置"]) {
    const tab = screen.getByRole("tab", { name, exact: true });
    await tab.click();
    await expect.element(tab).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByRole("tabpanel", { name, exact: true })).toBeVisible();
    if (name === "定时") {
      await expect.element(screen.getByRole("region", { name: "Bot 受控定时任务" })).toBeVisible();
      await expect.element(screen.getByText(/启用中的任务由 T3 独立调度/)).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "在聊天中创建" })).not.toBeInTheDocument();
    }
    if (name === "记忆") {
      await expect.element(screen.getByLabelText("搜索本 Bot 记忆")).toBeVisible();
      await expect.element(screen.getByText("当前工作态 · STATE.md")).toBeVisible();
      await expect.element(screen.getByText("每日笔记")).toBeVisible();
      await expect.element(screen.getByText("人物 / 对象档案")).toBeVisible();
      await expect.element(screen.getByText("睡眠整理 · Memory Sleep")).toBeVisible();
      await expect.element(screen.getByText("Fixture Contact")).toBeVisible();
    }
  }
  await screen.getByRole("button", { name: "返回对话" }).click();
  await expect.element(screen.getByRole("button", { name: "新会话", exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe(created);
  await screen.getByRole("button", { name: "更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "管理", exact: true }).click();
  await screen.getByRole("button", { name: /Demo Bot ·/ }).click();
  await expect.element(screen.getByRole("button", { name: "新会话", exact: true })).toBeVisible();

  const grid = screen.getByRole("group", { name: "Bots 与群聊" });
  const more = screen.getByRole("button", { name: "更多 Bot 与群聊操作" });
  const roomCard = grid.getByRole("button", { name: "群聊 示例接口联调" });
  await roomCard.click();
  await more.click();
  await expect
    .element(page.getByRole("menuitemradio", { name: "磁贴" }))
    .toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "列表" }).click();
  await expect.element(roomCard).toHaveAttribute("aria-current", "page");
  await expect
    .element(page.elementLocator(roomCard.element().closest("[data-bots-sidebar-card]")!))
    .toHaveClass("bg-sidebar-row-active");
  await botCard.click();
  await expect.element(screen.getByRole("button", { name: "新会话", exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "折叠 Bots 与群聊" }).click();
  await expect.element(grid).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "展开 Bots 与群聊" }).click();
  await roomCard.click();
  await expect.element(roomCard).toHaveAttribute("aria-current", "page");
  expect(roomCard.element().closest("[data-bots-sidebar-card]")?.classList).toContain(
    "bg-sidebar-row-active",
  );
  await expect.element(botCard).not.toHaveAttribute("aria-current");
  await expect.element(screen.getByRole("heading", { name: "示例接口联调" })).toBeVisible();
  await expect.element(screen.getByText("@Demo Bot 查下接口字段")).toBeVisible();
  await screen.getByRole("textbox").fill("确认出库排期");
  await expect.element(screen.getByText("1 位成员将判断是否回复")).toBeVisible();
  localStorage.removeItem(sidebarPreferenceKey);
});

it("binds a detached workspace and then opens the new session from the header plus", async () => {
  const detached = { ...bot, environmentId: null, threadId: null, projectId: null };
  const root = createRootRoute();
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => {
      const { threadId } = useParams({ strict: false });
      return <BotHeader bot={detached} threadId={ThreadId.make(threadId!)} title="New thread" />;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([chat]),
    history: createMemoryHistory({ initialEntries: ["/local/detached"] }),
  });
  const originalSessions = [...sessions];
  sessions.splice(0);
  bind.mockClear();
  launch.mockClear();
  try {
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await screen.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect.poll(() => launch.mock.calls.length).toBe(1);
    expect(bind).toHaveBeenCalledExactlyOnceWith(detached, env);
    expect(launch).toHaveBeenCalledExactlyOnceWith(detached, env, project, expect.any(String), UNTITLED_SESSION_TITLE);
    const newThreadId = launch.mock.calls[0]?.[3];
    expect(newThreadId).not.toBe(main);
    await expect.poll(() => router.state.location.pathname).toBe("/local/" + newThreadId);
  } finally {
    sessions.splice(0, sessions.length, ...originalSessions);
    bind.mockClear();
    launch.mockClear();
  }
});

it("reconciles on re-entry with runtime activity and keeps paged topics through stale refreshes", async () => {
  const message = demoRoom.messages[0]!;
  const divider = { ...message, senderType: "system" as const, kind: "divider" as const, text: "新话题" };
  const messages = [
    { ...message, id: "first", text: "最早的议题" },
    { ...message, id: "answer", text: "需要定位的回复" },
    { ...divider, id: "empty" },
    { ...divider, id: "second" },
    { ...message, id: "plan", text: "设计排期" },
    { ...message, id: "date", text: "周五联调" },
    { ...divider, id: "current" },
    { ...message, id: "latest", text: "当前讨论" },
  ].map((row, index) => ({ ...row, seq: index + 1 }));
  const full = { ...demoRoom, messages, messageCount: messages.length, lastSeq: messages.length,
    lastMessage: messages.at(-1)!, topicDivider: { id: "current", seq: 7 } };
  const partial = { ...full, messages: messages.slice(3) };
  const stale = Promise.withResolvers<RoomDetail>();
  const reconcile = vi.mocked(reconcileRoomLanes);
  reconcile.mockClear();
  let delayRefresh = false;
  readRoom.mockClear().mockImplementation(async (url) => {
    if (delayRefresh) return stale.promise;
    return url.includes("limit=300") ? partial : full;
  });
  sidebarRooms = [full];
  dismissRoomHandoffPause(roomId);
  try {
    await using screen = await render(<RoomPage roomId={roomId} />);
    await expect.element(screen.getByText("当前讨论")).toBeVisible();
    await expect.poll(() => reconcile.mock.calls).toEqual([[partial]]);
    const plan = screen.getByRole("button", { name: /设计排期/ });
    await plan.click();
    await expect.element(screen.getByText("周五联调")).toBeVisible();
    delayRefresh = true;
    window.dispatchEvent(new Event("focus"));
    delayRefresh = false;
    await screen.getByRole("button", { name: "加载更早的消息" }).click();
    const first = screen.getByRole("button", { name: /最早的议题/ });
    await expect.element(first).toHaveAttribute("aria-expanded", "false");
    await act(async () => stale.resolve(partial));
    await expect.element(first).toBeVisible();
    await expect.element(plan).toHaveAttribute("aria-expanded", "true");
    await screen.router!.navigate({ hash: "message-answer" });
    await expect.element(screen.getByText("需要定位的回复")).toBeVisible();
    await first.click();
    await expect.element(first).toHaveAttribute("aria-expanded", "false");
    await screen.router!.navigate({ hash: "message-empty" });
    await plan.click();
    await expect.element(screen.getByText("周五联调")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "更多操作" }).click();
    await expect.element(page.getByRole("menuitem", { name: "沉淀记忆" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "管理" })).toBeVisible();
    expect(reconcile).toHaveBeenCalledOnce();
    await screen.unmount();
    await using reopened = await render(<RoomPage roomId={roomId} />);
    await expect.element(reopened.getByText("当前讨论")).toBeVisible();
    expect(reconcile).toHaveBeenCalledTimes(2);
  } finally {
    stale.resolve(partial);
    readRoom.mockResolvedValue(demoRoom);
    sidebarRooms = [demoRoom];
  }
});

it("parses Chinese/ASCII room mentions and detects silent sentinel replies", () => {
  const roster = [
    { id: "b1", name: "测试接口" },
    { id: "b2", name: "测试接口负责人" },
    { id: "b3", name: "QA.Bot" },
  ];
  const r1 = parseRoomMentions(
    "请 @测试接口负责人 和 @QA.Bot 看下，邮箱 test@测试接口.com 别误触",
    roster,
  );
  expect(r1.all).toBe(false);
  expect(r1.botIds).toEqual(["b2", "b3"]);

  const r2 = parseRoomMentions("@全员 一起排查下", roster);
  expect(r2.all).toBe(true);

  expect(isSilentRoomReply("(no output)")).toBe(true);
  expect(isSilentRoomReply("`（无输出）`")).toBe(true);
  expect(isSilentRoomReply("   ")).toBe(true);
  expect(isSilentRoomReply("字段已确认是 sync_status")).toBe(false);
  expect(isRoomLaneThread(roomLaneThreadId(roomId, "22222222-2222-4222-8222-222222222222"))).toBe(
    true,
  );
  expect(isRoomLaneThread("yotile-bot-thread-123")).toBe(false);
});

it("shows each device for a saved project without changing the selection", async () => {
  const change = vi.fn();
  await using screen = await render(
    <ProjectPicker
      botId={bot.id}
      environmentId={env}
      root="/fixture"
      projects={bot.projects}
      change={change}
    />,
  );
  const details = screen.getByRole("button", { name: "采集服务的设备匹配" });
  await details.click();
  const matches = screen.getByRole("list", { name: "采集服务的设备匹配" });
  await expect.element(matches.getByText("本机 · Fedora")).toBeVisible();
  await expect.element(matches.getByText("/srv/collector")).toBeVisible();
  await expect.element(matches.getByText("已匹配")).toBeVisible();
  await expect.element(matches.getByText("Laptop")).toBeVisible();
  await expect.element(matches.getByText("设备离线")).toBeVisible();
  await details.click();
  await expect.element(matches).not.toBeInTheDocument();
  expect(change).not.toHaveBeenCalled();
});

it("uses the target device's mapping and distinguishes absent data from an unmatched project", () => {
  const file = (value: unknown) => ({
    relativePath: "file",
    contents: JSON.stringify(value),
    byteLength: 0,
    truncated: false,
  });
  const config = file({ id: bot.id, projects: [{ key: linkedProject.key, name: "另一个名字" }] });
  const paths = file({ [linkedProject.key]: "/fixture/renamed-checkout" });
  const absent = { ...paths, exists: false };
  const resolve = (botFile = config, pathsFile = paths) =>
    resolveDeviceProject(botFile, pathsFile, bot.id, linkedProject.key);
  expect(resolve()).toEqual({ label: "已匹配", path: "/fixture/renamed-checkout" });
  expect(resolve(config, file({}))).toEqual({ label: "未匹配" });
  expect(resolve(config, absent)).toEqual({ label: "设备未提供映射" });
  const instructions = (entry: string) => ({
    ...paths,
    contents: "# Bot\n\n## 关联项目\n\n" + entry + "\n\n## 工作约定\n\n正文",
  });
  expect(
    matchFromInstructions(
      config,
      instructions("- 另一个名字 (mcp:remote): /fixture/renamed-checkout"),
      linkedProject.key,
    ),
  ).toEqual(resolve());
  expect(
    matchFromInstructions(config, instructions("- 另一个名字（本机未检出）"), linkedProject.key),
  ).toEqual({ label: "未匹配" });
  expect(
    matchFromInstructions(
      config,
      instructions("- 其他名字 (mcp:remote): /other"),
      linkedProject.key,
    ),
  ).toBeNull();
  expect(resolve(absent)).toEqual({ label: "Bot 未同步" });
  expect(resolve(file({ id: bot.id, projects: [] }))).toEqual({ label: "关联未同步" });
  expect(() => resolve(config, { ...paths, truncated: true })).toThrow();
});

function workspaceThread(
  id: string,
  patch: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    ...shell(ThreadId.make(id), id),
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    pendingBackgroundTasks: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...patch,
  };
}

function workspaceGroup(name: string, pinned = false, id = ProjectId.make(name)) {
  return {
    id,
    environmentId: env,
    title: name,
    displayName: "/work/" + name,
    projectKey: name,
    memberProjectRefs: [{ environmentId: env, projectId: id }],
    workspaceRoot: "/work/" + name,
    pinned,
  } as unknown as SidebarProjectSnapshot;
}

const workspaceProps = {
  scopeGroups: [workspaceGroup("collector", false, project)],
  projectScopeKeys: [],
  delegatedUnderParent: new Set<string>(),
  projectIconFallbacksByKey: new Map(),
  onSetProjectScopeKeys: () => {},
  onToggleProjectScopeKey: () => {},
  onOpenAddProject: () => {},
  hidden: false,
};
const workspacePreferences = "yotile-bots.workspace-tiles.v1";
const completedAt = "2026-01-01T00:01:00Z";

function finishedWorkspaceThread(id: string, status: "completed" | "failed" = "completed") {
  return workspaceThread(id, {
    lastVisitedAt: "2026-01-01T00:00:00Z",
    latestRun: {
      runId: RunId.make(id),
      status,
      requestedAt: null,
      startedAt: null,
      completedAt,
      assistantMessageId: null,
    },
  });
}

it("counts only listed awake workspace threads and subscribes only while a tile is active", async () => {
  const thread = workspaceThread;
  const running = {
    runtime: { status: "running", activeRunId: null },
  } as Partial<EnvironmentThreadShell>;
  const working = thread("workspace-working", running);
  const attention = thread("workspace-attention", { hasPendingApprovals: true });
  const idle = thread("workspace-idle");
  const settled = thread("workspace-settled", { ...running, settledOverride: "settled" });
  const snoozed = thread("workspace-snoozed", { ...running, snoozedUntil: "2099-01-01T00:00:00Z" });
  const archived = thread("workspace-archived", { ...running, archivedAt: "2026-01-01T00:00:00Z" });
  const delegated = thread("workspace-child", running);
  const props = {
    ...workspaceProps,
    delegatedUnderParent: new Set([env + ":" + delegated.id]),
  };
  localStorage.removeItem(workspacePreferences);
  vi.mocked(useThreadProjection).mockClear();
  await using screen = await render(
    <WorkspaceTilesSection
      {...props}
      threads={[working, attention, idle, settled, snoozed, archived, delegated]}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: /^All/ }).getByText("5 tabs · 2", { exact: true }))
    .toBeVisible();
  await expect
    .element(
      screen
        .getByTitle("/work/collector", { exact: true })
        .getByText("5 tabs · 2", { exact: true }),
    )
    .toBeVisible();
  expect(
    vi.mocked(useThreadProjection).mock.calls.every(([ref]) => ref?.threadId === attention.id),
  ).toBe(true);
  await expect
    .element(screen.getByTitle("/work/collector").getByRole("img", { name: "等待审批" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^All/ }).getByRole("img"))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "折叠 Workspaces" }).click();
  vi.mocked(useThreadProjection).mockClear();
  await screen.rerender(<WorkspaceTilesSection {...props} threads={[idle, settled, snoozed]} />);
  expect(useThreadProjection).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "展开 Workspaces" }).click();
  await expect
    .element(screen.getByRole("button", { name: /^All/ }).getByText("3 tabs", { exact: true }))
    .toBeVisible();
  expect(useThreadProjection).not.toHaveBeenCalled();
  expect(screen.container.querySelectorAll(".yotile-workspace-flow").length).toBe(0);
});

it("reserves the outer workspace flow for attention while retaining running activity", async () => {
  localStorage.removeItem(workspacePreferences);
  const working = workspaceThread("running", { remoteWorking: true });
  const waiting = workspaceThread("waiting", { hasPendingApprovals: true });
  const props = { ...workspaceProps, projectScopeKeys: ["collector"] };
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  await using screen = await render(<WorkspaceTilesSection {...props} threads={[working]} />);
  const tile = screen.getByTitle("/work/collector");
  const flow = () => tile.element().querySelector(".yotile-workspace-flow");
  const motion = (value: string) =>
    cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  await motion("no-preference");
  try {
    await expect.element(tile).toHaveAttribute("aria-pressed", "true");
    await expect.element(tile.getByText("1 tab · 1", { exact: true })).toBeVisible();
    await expect.element(tile.getByRole("img", { name: "正在思考与生成" })).toBeVisible();
    expect(flow()).toBeNull();

    for (const threads of [[waiting], [working, waiting]]) {
      await screen.rerender(<WorkspaceTilesSection {...props} threads={threads} />);
      await expect.element(tile.getByRole("img", { name: "等待审批" })).toBeVisible();
      expect(getComputedStyle(flow()!).animationName).toBe("yotile-border-flow");
      expect(getComputedStyle(flow()!).animationDuration).toBe("3.2s");
    }
    await expect.element(tile.getByText("2 tabs · 2", { exact: true })).toBeVisible();
    await motion("reduce");
    await expect.poll(() => getComputedStyle(flow()!).animationName).toBe("none");
    expect(getComputedStyle(flow()!).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

    await screen.rerender(<WorkspaceTilesSection {...props} threads={[working]} />);
    expect(flow()).toBeNull();
    await expect.element(tile).toHaveAttribute("aria-pressed", "true");
  } finally {
    await motion("no-preference");
  }
});

it("shows an unseen completion without animation or projection and clears it when visited", async () => {
  const completed = finishedWorkspaceThread("completed");
  localStorage.removeItem(workspacePreferences);
  vi.mocked(useThreadProjection).mockClear();
  await using screen = await render(
    <WorkspaceTilesSection {...workspaceProps} threads={[completed]} />,
  );
  const workspace = screen.getByTitle("/work/collector");
  const all = screen.getByRole("button", { name: /^All/ });
  const badge = workspace.getByRole("img", { name: "1 个会话已完成未读" });
  await expect.element(badge).toHaveClass("bg-emerald-500/12");
  await expect.element(workspace.getByText("✓ 1")).toHaveClass("text-emerald-600");
  await expect.element(all.getByText("1 tab · ✓ 1", { exact: true })).toBeVisible();
  await expect.element(all.getByRole("img")).not.toBeInTheDocument();
  expect(screen.container.querySelector(".yotile-workspace-flow")).toBeNull();

  await screen.rerender(
    <WorkspaceTilesSection
      {...workspaceProps}
      threads={[{ ...completed, lastVisitedAt: completedAt }]}
    />,
  );
  await expect.element(badge).not.toBeInTheDocument();
  await expect.element(workspace.getByText("1 tab", { exact: true })).toBeVisible();
  await expect.element(all.getByText("1 tab", { exact: true })).toBeVisible();
  expect(useThreadProjection).not.toHaveBeenCalled();
});

it("shows failure ahead of completions and counts a failed run only once", async () => {
  const completed = finishedWorkspaceThread("completed");
  const failed = finishedWorkspaceThread("failed", "failed");
  localStorage.removeItem(workspacePreferences);
  vi.mocked(useThreadProjection).mockClear();
  await using screen = await render(
    <WorkspaceTilesSection {...workspaceProps} threads={[completed, failed]} />,
  );
  const workspace = screen.getByTitle("/work/collector");
  const all = screen.getByRole("button", { name: /^All/ });
  await expect
    .element(workspace.getByRole("img", { name: "1 个会话失败未读，1 个会话已完成未读" }))
    .toHaveClass("bg-red-500/12");
  await expect.element(workspace.getByText("! 1")).toHaveClass("text-red-600");
  await expect.element(all.getByText("2 tabs · ! 1", { exact: true })).toBeVisible();
  await expect.element(all.getByRole("img")).not.toBeInTheDocument();
  expect(screen.container.querySelector(".yotile-workspace-flow")).toBeNull();
  expect(useThreadProjection).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "折叠 Workspaces" }).click();
  const header = screen.getByRole("button", { name: /^Workspaces/ });
  await expect.element(header.getByText("1 failed")).toBeVisible();
  await expect
    .element(header.getByRole("img", { name: "1 失败，1 已完成" }))
    .toHaveClass("bg-red-500");

  await screen.rerender(
    <WorkspaceTilesSection
      {...workspaceProps}
      threads={[completed, { ...failed, lastVisitedAt: completedAt }]}
    />,
  );
  await expect.element(header.getByText("1 done")).toBeVisible();
  await expect.element(header.getByRole("img", { name: "1 已完成" })).toHaveClass("bg-emerald-500");
});

it("waits for background work before showing unseen completion", async () => {
  const completed = finishedWorkspaceThread("completed");
  localStorage.removeItem(workspacePreferences);
  await using screen = await render(
    <WorkspaceTilesSection
      {...workspaceProps}
      threads={[
        {
          ...completed,
          pendingBackgroundTasks: [{ taskId: "background", kind: "command", awaited: true }],
        },
      ]}
    />,
  );
  const workspace = screen.getByTitle("/work/collector");
  await expect.element(workspace.getByText("1 tab", { exact: true })).toBeVisible();
  await expect.element(workspace.getByRole("img")).not.toBeInTheDocument();
  await screen.rerender(<WorkspaceTilesSection {...workspaceProps} threads={[completed]} />);
  await expect.element(workspace.getByText("✓ 1")).toBeVisible();
});

it("prioritizes urgent workspaces, keeps selected tiles, and marks activity hidden under more", async () => {
  const groups = [
    ...Array.from({ length: 5 }, (_, index) => workspaceGroup("pinned-" + index, true)),
    workspaceGroup("unpinned"),
  ];
  const props = { ...workspaceProps, scopeGroups: groups };
  const unread = groups.map((group) => ({
    ...finishedWorkspaceThread(group.projectKey),
    projectId: group.id,
  }));
  localStorage.removeItem(workspacePreferences);
  await using screen = await render(<WorkspaceTilesSection {...props} threads={[]} />);
  const unpinned = screen.getByTitle("/work/unpinned");
  const more = screen.getByRole("button", { name: /^1 more/ });
  await expect.element(unpinned).not.toBeInTheDocument();
  await screen.rerender(<WorkspaceTilesSection {...props} threads={unread.slice(-1)} />);
  await expect.element(unpinned.getByText("✓ 1")).toBeVisible();
  await expect.element(screen.getByTitle("/work/pinned-4")).not.toBeInTheDocument();
  await expect.element(more.getByRole("img")).not.toBeInTheDocument();

  await screen.rerender(<WorkspaceTilesSection {...props} threads={unread} />);
  await expect.element(unpinned).not.toBeInTheDocument();
  await expect.element(more.getByTitle("1 已完成")).toHaveClass("bg-emerald-500");

  await screen.rerender(
    <WorkspaceTilesSection {...props} projectScopeKeys={["unpinned"]} threads={unread} />,
  );
  await expect.element(unpinned).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByTitle("/work/pinned-4")).not.toBeInTheDocument();
  await more.click();
  await expect.element(screen.getByTitle("/work/pinned-4")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "收起" }).getByRole("img"))
    .not.toBeInTheDocument();
});

it("compacts workspace More from deep selections without losing the visible conversations or focus", async () => {
  const groups = Array.from({ length: 36 }, (_, i) =>
    workspaceGroup(`repo-${String(i).padStart(2, "0")}`),
  );
  const threads = groups.map((group) =>
    workspaceThread(`Conversation ${group.projectKey}`, { projectId: group.id }),
  );
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  localStorage.removeItem(workspacePreferences);

  function Fixture() {
    const [keys, setKeys] = useState<readonly string[]>([]);
    return (
      <div className="flex h-[360px] w-[200px] flex-col">
        <SidebarContent>
          <SidebarGroup className="min-h-48">Bots</SidebarGroup>
          <WorkspaceTilesSection
            {...workspaceProps}
            scopeGroups={groups}
            projectScopeKeys={keys}
            threads={threads}
            onSetProjectScopeKeys={setKeys}
            onToggleProjectScopeKey={(key) =>
              setKeys((old) =>
                old.includes(key) ? old.filter((item) => item !== key) : [...old, key],
              )
            }
          />
          <SidebarGroup>
            {threads
              .filter((thread) => !keys.length || keys.includes(thread.projectId))
              .map((thread) => (
                <button key={thread.id} type="button" className="h-10 shrink-0">
                  {thread.title}
                </button>
              ))}
          </SidebarGroup>
        </SidebarContent>
      </div>
    );
  }

  await using screen = await render(<Fixture />);
  const viewport = screen.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )!;
  const more = screen.getByRole("button", { name: /^31 more/ });
  const all = screen.getByRole("button", { name: /^All/ });
  const late = screen.getByTitle("/work/repo-35");
  const next = screen.getByTitle("/work/repo-34");
  const topCollapse = screen.getByTitle("收起更多项目");
  const bottomCollapse = screen.getByRole("button", { name: "收起", exact: true }).last();
  const conversations = screen.getByRole("button", { name: "Conversation repo-35" });
  const expectInViewport = (element: Element) => {
    const bounds = element.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(visible.top - 1);
    expect(bounds.bottom).toBeLessThanOrEqual(visible.bottom + 1);
  };

  await more.click();
  expect(topCollapse.element().textContent).toBe("收起");
  expect(topCollapse.element().getBoundingClientRect().right).toBeLessThan(
    viewport.getBoundingClientRect().right,
  );
  late.element().scrollIntoView({ block: "center" });
  const deep = viewport.scrollTop;
  expect(deep).toBeGreaterThan(600);
  await late.click();
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  await expect.element(late).toHaveAttribute("aria-pressed", "true");
  await expect.element(next).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Conversation repo-34" }))
    .not.toBeInTheDocument();
  expectInViewport(late.element());
  expectInViewport(conversations.element());
  expect(viewport.scrollTop).toBeLessThan(deep);
  await expect.element(late).toHaveFocus();

  await more.click();
  (late.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(late).not.toBeInTheDocument();
  await expect.element(all).toHaveAttribute("aria-pressed", "true");
  await expect.element(all).toHaveFocus();

  await more.click();
  await late.click({ modifiers: ["Meta"] });
  await expect.element(late).toHaveAttribute("aria-pressed", "true");
  await next.click({ modifiers: ["Shift"] });
  await expect.element(next).toHaveAttribute("aria-pressed", "true");
  // macOS interprets a physical Ctrl-click as a context-menu gesture.
  await act(() =>
    late.element().dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })),
  );
  await expect.element(next).toHaveAttribute("aria-pressed", "true");
  await expect.element(late).toHaveAttribute("aria-pressed", "false");
  await expect.element(bottomCollapse).toHaveAttribute("aria-expanded", "true");
  await all.click();
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  await expect.element(all).toHaveAttribute("aria-pressed", "true");

  await more.click();
  await topCollapse.click();
  await expect.element(more).toHaveFocus();
  await expect
    .element(screen.getByRole("button", { name: "折叠 Workspaces" }))
    .toHaveAttribute("aria-expanded", "true");
  await more.click();
  await bottomCollapse.click();
  await expect.element(more).toHaveFocus();

  viewport.scrollTop = 100;
  await all.click();
  expect(viewport.scrollTop).toBe(100);
});

it("resolves current-run activity, specific tool names, and shell fallbacks", () => {
  const thread = {
    ...shell(ThreadId.make("activity"), "activity"),
    runtime: { activeRunId: "current" },
    pendingBackgroundTasks: [],
  } as unknown as EnvironmentThreadShell;
  const item = (type: string, title = "", runId = "current") => ({
    type,
    title,
    runId,
    status: "running",
  });
  expect(
    resolveThreadActivity(thread, [item("command_execution"), item("reasoning", "", "old")]),
  ).toBe("command");
  expect(resolveThreadActivity(thread, [item("dynamic_tool", "preview_search")])).toBe("web");
  expect(resolveThreadActivity(thread, [item("collab_agent_tool_call", "delegate_task")])).toBe(
    "subagent",
  );
  expect(resolveThreadActivity(thread, [item("tool_call", "apply_patch")])).toBe("edit");
  expect(resolveThreadActivity(thread, [item("mcp_tool_call", "read_file")])).toBe("search");
  expect(
    resolveThreadActivity({ ...thread, hasPendingApprovals: true }, [item("command_execution")]),
  ).toBe("approval");
  expect(resolveThreadActivity({ ...thread, hasPendingUserInput: true })).toBe("input");
  expect(resolveThreadActivity({ ...thread, runningSubagentCount: 1 })).toBe("subagent");
  expect(resolveThreadActivity({ ...thread, blockedOnThreadWait: true })).toBe("waiting");
  expect(resolveThreadActivity(thread)).toBe("thinking");
});

function subordinateSessions() {
  return [
    {
      ...shell(ThreadId.make("child-agent"), "子代理"),
      lineage: { relationshipToParent: "subagent" },
    },
    { ...shell(ThreadId.make("child-side"), "旁聊"), lineage: { sideChat: true } },
    { ...shell(ThreadId.make("child-workflow"), "工作流步骤"), lineage: { workflowStep: true } },
    shell(ThreadId.make("child-delegated"), "委派任务"),
  ] as EnvironmentThreadShell[];
}

function botNavigationRouter(threadId: ThreadId, headerBot = bot) {
  const root = createRootRoute({
    component: () => (
      <>
        <YotileBotsSidebarSection />
        <Outlet />
      </>
    ),
  });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => {
      const { environmentId, threadId } = useParams({ strict: false });
      return (
        <BotHeader
          bot={headerBot}
          environmentId={EnvironmentId.make(environmentId!)}
          threadId={ThreadId.make(threadId!)}
          title={
            sessions.find((t) => t.environmentId === environmentId && t.id === threadId)?.title ??
            ""
          }
        />
      );
    },
  });
  return createRouter({
    routeTree: root.addChildren([chat]),
    history: createMemoryHistory({ initialEntries: ["/local/" + threadId] }),
  });
}

it("restores unread, remembered, and recent conversations before the main chat", async () => {
  const original = [...sessions];
  const storageKey = "yotile-bots.session.v2." + bot.id;
  const previous = localStorage.getItem(storageKey);
  const mainShell = shell(main, "Demo Bot");
  const remembered = { ...shell(ThreadId.make("remembered"), "上次打开"), latestUserMessageAt: "2026-01-01T01:00:00Z" };
  const recent = { ...shell(ThreadId.make("recent"), "近期会话"), latestUserMessageAt: "2026-01-01T06:00:00Z" };
  const replyTo = (thread: EnvironmentThreadShell, at: string) => ({
    ...thread, lastVisitedAt: "2026-01-01T00:30:00Z",
    latestRun: { ...finishedWorkspaceThread(thread.id).latestRun!, completedAt: at },
  });
  try {
    localStorage.setItem(storageKey, JSON.stringify({ environmentId: env, threadId: remembered.id }));
    await replaceShells([mainShell, replyTo(remembered, "2026-01-01T04:00:00Z"), replyTo(recent, "2026-01-01T03:00:00Z")]);
    const activityTarget = () => lastSessionTarget(bot, { includeMainFallback: false });
    expect(await activityTarget()).toEqual({ environmentId: env, threadId: remembered.id });
    await replaceShells([mainShell, remembered, replyTo(recent, "2026-01-01T07:00:00Z")]);
    expect(await activityTarget()).toEqual({ environmentId: env, threadId: recent.id });
    await replaceShells([mainShell, remembered, recent]);
    expect(await activityTarget()).toEqual({ environmentId: env, threadId: remembered.id });
    localStorage.setItem(storageKey, JSON.stringify({ environmentId: env, threadId: main }));
    expect(await activityTarget()).toEqual({ environmentId: env, threadId: recent.id });
    expect(await lastSessionTarget(bot)).toEqual({ environmentId: env, threadId: recent.id });
    await replaceShells([mainShell, { ...recent, settledAt: "2026-01-01T08:00:00Z" }]);
    expect(await activityTarget()).toBeNull();
    expect(await lastSessionTarget(bot)).toEqual({ environmentId: env, threadId: main });
  } finally {
    if (previous == null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
    await replaceShells(original);
  }
});

it("lists only top-level Bot sessions while preserving a child's breadcrumb, selection and remembered parent", async () => {
  const original = [...sessions];
  const children = subordinateSessions();
  delegatedUnderParent.add(scopedThreadKey(scopeThreadRef(env, children[3]!.id)));
  await replaceShells([
    shell(main, "Demo Bot"),
    shell(ThreadId.make("parent"), "顶层讨论"),
    ...children,
  ]);
  localStorage.removeItem("yotile-bots.sidebar.v2");
  rememberSession(bot, main, env);
  const remembered = localStorage.getItem("yotile-bots.session.v2.demo");
  try {
    for (const child of children) {
      expect(isSubordinateBotSession(child, delegatedUnderParent)).toBe(true);
      rememberSession(bot, child.id, env);
      expect(localStorage.getItem("yotile-bots.session.v2.demo")).toBe(remembered);
    }
    expect(isSubordinateBotSession(shell(main, "Demo Bot"))).toBe(false);
    const router = botNavigationRouter(children[0]!.id);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>,
      { router: false },
    );
    await expect.element(screen.getByRole("button", { name: "子代理", exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Demo Bot · 空闲" }))
      .toHaveAttribute("aria-current", "page");
    await screen.getByRole("button", { name: "子代理", exact: true }).click();
    await expect.element(page.getByText("顶层讨论", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Main chat", { exact: true })).toBeVisible();
    for (const child of children) {
      await expect
        .element(page.getByRole("dialog").getByText(child.title, { exact: true }))
        .not.toBeInTheDocument();
    }
    expect(localStorage.getItem("yotile-bots.session.v2.demo")).toBe(remembered);
  } finally {
    await replaceShells(original);
    delegatedUnderParent.clear();
  }
});

function BotSummaryProbe() {
  const { attention, running, unread } = useBotsStatusSummary([bot]);
  return <output aria-label="Bot summary">{JSON.stringify({ attention, running, unread })}</output>;
}

it.each(["running", "approval", "input", "completed"] as const)(
  "aggregates subordinate %s state without child unread or navigation targets",
  async (state) => {
    const original = [...sessions];
    const children = subordinateSessions().map((child) => ({
      ...child,
      lastVisitedAt: "2026-01-01T00:00:00Z",
      latestRun: {
        runId: RunId.make(child.id),
        status: "completed" as const,
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-01-01T00:01:00Z",
        assistantMessageId: null,
      },
    }));
    const active = children[0]!;
    if (state === "running")
      Object.assign(active, { runtime: { status: "running", activeRunId: null } });
    if (state === "approval") active.hasPendingApprovals = true;
    if (state === "input") active.hasPendingUserInput = true;
    delegatedUnderParent.add(scopedThreadKey(scopeThreadRef(env, children[3]!.id)));
    await replaceShells([shell(main, "Demo Bot"), ...children]);
    localStorage.removeItem("yotile-bots.sidebar.v2");
    try {
      for (const child of children) {
        localStorage.setItem(
          "yotile-bots.session.v2.demo",
          JSON.stringify({ environmentId: env, threadId: child.id }),
        );
        expect(await lastSessionTarget(bot)).toEqual({ environmentId: env, threadId: main });
      }
      const router = botNavigationRouter(main);
      await using screen = await render(
        <AppAtomRegistryProvider>
          <RouterProvider router={router} />
          <BotSummaryProbe />
        </AppAtomRegistryProvider>,
        { router: false },
      );
      const label = {
        running: "运行中",
        approval: "等待审批",
        input: "等待回复",
        completed: "空闲",
      }[state];
      await expect.element(screen.getByRole("button", { name: "Demo Bot · " + label })).toBeVisible();
      await expect.element(screen.getByLabelText("Bot summary")).toHaveTextContent(
        JSON.stringify({
          attention: state === "approval" || state === "input" ? 1 : 0,
          running: state === "running" ? 1 : 0,
          unread: 0,
        }),
      );
      if (state === "completed") {
        expect(children.every((child) => hasUnseenCompletion(child))).toBe(true);
        await expect
          .element(screen.getByLabelText("已完成", { exact: true }))
          .not.toBeInTheDocument();
      }
    } finally {
      await replaceShells(original);
      delegatedUnderParent.clear();
    }
  },
);

// The browser harness omits the application stylesheet. Include the layout rules needed
// for the activity dots and the modal portal's pointer guards.
function spaceTestStyles() {
  const style = document.createElement("style");
  style.textContent =
    ".size-1\\.5 { display: inline-block; width: 6px; height: 6px } [data-slot=dialog-popup], [data-slot=alert-dialog-popup] { position:relative; z-index:50; background:white }";
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

const readOrigin = vi.hoisted(() => vi.fn());
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  const runAtomCommand: typeof runtime.runAtomCommand = (registry, command, write, options, reporter) =>
    command.label === "yotile-bots:launch-origin"
      ? readOrigin(registry, command, write, options)
      : runtime.runAtomCommand(registry, command, write, options, reporter);
  return { ...runtime, runAtomCommand };
});

const launchGroup = { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "开发任务" };
const externalLaunch = {
  ...shell(ThreadId.make("external-work"), "外部代码仓"),
  projectId: ProjectId.make("external-repo"),
  group: null,
  source: { createdBy: "agent", creationSource: "mcp" } as EnvironmentThreadShell["source"],
};
const launchParent = { ...shell(main, bot.name), group: launchGroup };
const runningRuntime: NonNullable<EnvironmentThreadShell["runtime"]> = {
  status: "running",
  activeRunId: null,
  providerInstanceId: externalLaunch.providerInstanceId,
  providerName: null,
  lastError: null,
  updatedAt: externalLaunch.updatedAt,
};

async function replaceShells(threads: readonly EnvironmentThreadShell[]) {
  await act(() => {
    sessions.splice(0, sessions.length, ...threads);
    appAtomRegistry.refresh(environmentThreadShells.threadShellsAtom);
  });
}

it("shows scoped background work in the session dropdown and keeps the existing row indicators", async () => {
  const original = [...sessions];
  const originalConnectedIds = connectedIds;
  const botId = "dropdown-activity";
  const mainId = ThreadId.make(botThreadId(botId));
  const projectId = ProjectId.make(botProjectId(botId));
  const headerBot = { ...bot, id: botId, threadId: mainId, projectId };
  const localMain = { ...shell(mainId, bot.name), projectId };
  const remoteMain = {
    ...localMain,
    environmentId: laptop,
    lastVisitedAt: "2026-01-01T00:00:00Z",
    latestRun: finishedWorkspaceThread("dropdown-read").latestRun,
  };
  const unrelated = { ...localMain, id: ThreadId.make("dropdown-unrelated"), title: "无关会话" };
  const localTask = {
    ...externalLaunch,
    id: ThreadId.make("dropdown-launch"),
    projectId: headerBot.projectId,
    runtime: runningRuntime,
  };
  const remoteTask = {
    ...externalLaunch,
    id: ThreadId.make("dropdown-delegate"),
    environmentId: laptop,
    runtime: runningRuntime,
    delegatedFrom: { environmentId: env, threadId: mainId, title: bot.name },
  };
  const nextStep = { ...localTask, id: ThreadId.make("dropdown-step"), environmentId: laptop };
  const connect = (ids: readonly EnvironmentId[]) => act(() => {
    connectedIds = ids;
    appAtomRegistry.refresh(connectedIdsAtom);
  });
  const focus = (owner: EnvironmentId, mode: ThreadFocus["mode"]): ThreadFocus => ({
    botId: headerBot.id, hostId: owner, environmentId: owner, threadId: mainId, mode,
    projectId: mode === "project" ? linkedProject.id : null,
    ...(mode === "project" ? { projectName: linkedProject.name } : {}),
    accessible: true, version: 1, updatedAt: 0, updatedBy: "fixture",
  });
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = appStyles;
  focusEnabled = true;
  readFocus.mockImplementation((_id: string, path: string) => {
    if (path === "/projects?includeArchived=1") return { projects: [] };
    const owner = path.endsWith(laptop) ? laptop : env;
    return { hostId: owner, focuses: [focus(owner, owner === env ? "project" : "none")] };
  });
  readOrigin.mockReset();
  readOrigin.mockImplementation(async (_registry, _command, write) => ({
    _tag: "Success",
    value: { thread: { launchedFrom: {
      threadId: write.input.threadId === nextStep.id ? remoteTask.id : mainId,
    } } },
  }));

  try {
    await replaceShells([localMain, remoteMain, unrelated, localTask]);
    const router = botNavigationRouter(mainId, headerBot);
    await using screen = await render(
      <AppAtomRegistryProvider><RouterProvider router={router} /></AppAtomRegistryProvider>,
      { router: false },
    );
    await screen.getByRole("button", { name: "主对话", exact: true }).click();
    const menu = page.getByRole("dialog");
    const localRow = menu.getByRole("button", { name: /主对话 默认 采集服务/ });
    const remoteRow = menu.getByRole("button", { name: /主对话 默认 不关联项目/ });
    const unrelatedRow = menu.getByRole("button", { name: "无关会话", exact: true });
    const background = (row: typeof localRow) => row.getByText("后台任务运行中", { exact: true });
    const blueDot = (row: typeof localRow) => row.getByTitle("运行中", { exact: true });

    await expect.element(background(localRow)).toBeVisible();
    await expect.element(blueDot(localRow)).not.toBeInTheDocument();
    await expect.element(background(remoteRow)).not.toBeInTheDocument();
    await expect.element(background(unrelatedRow)).not.toBeInTheDocument();
    await expect.element(localRow).toHaveAttribute("aria-current", "page");
    expect(localRow.element().parentElement?.querySelector("svg.lucide-check")).not.toBeNull();
    expect(localRow.element().querySelector("svg.lucide-folder")).not.toBeNull();
    await expect.element(remoteRow.getByTitle("已完成", { exact: true })).toHaveClass("bg-emerald-500");

    const rolledUp = { ...localMain, remoteWorking: true };
    await replaceShells([rolledUp, remoteMain, unrelated, remoteTask]);
    await expect.element(background(localRow)).toBeVisible();
    await expect.element(blueDot(localRow)).not.toBeInTheDocument();
    await expect.element(background(remoteRow)).not.toBeInTheDocument();

    await replaceShells([{ ...localMain, runtime: runningRuntime }, remoteMain, unrelated, localTask, remoteTask]);
    await expect.element(blueDot(localRow)).toHaveClass("bg-sky-500");
    await expect.element(background(localRow)).not.toBeInTheDocument();

    const completedTask = { ...remoteTask, runtime: null, settledAt: completedAt };
    await replaceShells([
      { ...localMain, pendingSubagentRequest: "approval" }, remoteMain, unrelated, completedTask, nextStep,
    ]);
    await expect.element(background(localRow)).toBeVisible();
    await expect.element(localRow.getByTitle("等待审批", { exact: true })).toHaveClass("bg-amber-500");
    await connect([env]);
    await expect.element(background(localRow)).not.toBeInTheDocument();
    await connect([env, laptop]);
    await expect.element(background(localRow)).toBeVisible();

    await replaceShells([localMain, remoteMain, unrelated, completedTask, { ...nextStep, runtime: null }]);
    await expect.element(background(localRow)).not.toBeInTheDocument();
    await expect.element(blueDot(localRow)).not.toBeInTheDocument();

    await replaceShells([localMain, { ...remoteMain, remoteWorking: true }, unrelated, {
      ...remoteTask, environmentId: env,
      delegatedFrom: { ...remoteTask.delegatedFrom, environmentId: laptop },
    }]);
    await expect.element(background(remoteRow)).toBeVisible();
    await expect.element(blueDot(remoteRow)).not.toBeInTheDocument();
    await expect.element(remoteRow.getByTitle("已完成", { exact: true })).toHaveClass("bg-emerald-500");
    await expect.element(background(localRow)).not.toBeInTheDocument();
    await expect.element(background(unrelatedRow)).not.toBeInTheDocument();
  } finally {
    style.remove();
    focusEnabled = false;
    readFocus.mockReset();
    readOrigin.mockReset();
    await replaceShells(original);
    await connect(originalConnectedIds);
  }
});

it("edits remote focus and keeps local and remote session badges independent", async () => {
  const original = [...sessions];
  const remote = { ...shell(ThreadId.make(botThreadId(bot.id)), "远端主对话"), environmentId: laptop,
    projectId: ProjectId.make(botProjectId(bot.id)) };
  const general = { ...remote, id: main, title: "远端讨论" };
  const automatic = { ...remote, id: ThreadId.make("remote-auto"), title: "远端自动" };
  const inaccessible = { ...remote, id: ThreadId.make("remote-inaccessible"), title: "远端旧会话" };
  const remoteProjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const row = (environmentId: EnvironmentId, threadId: ThreadId, mode: ThreadFocus["mode"], projectName?: string): ThreadFocus => ({
    botId: bot.id, hostId: environmentId, environmentId, threadId, mode, ...(projectName && { projectName }),
    projectId: mode === "project" ? remoteProjectId : null, accessible: mode === "project" && threadId !== inaccessible.id,
    version: 1, updatedAt: 0, updatedBy: "fixture",
  });
  const local = row(env, main, "project", "本机项目");
  let current = row(laptop, general.id, "project", "远端项目");
  let readError: BotRequestError | undefined;
  let writeError: BotRequestError | undefined;
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = appStyles;
  focusEnabled = true;
  readFocus.mockImplementation((_botId: string, path: string, method?: string, body?: FocusSelection & {
    environmentId: EnvironmentId; threadId: ThreadId; expectedVersion: number;
  }) => {
    if (path === "/projects?includeArchived=1") return { projects: [{ id: remoteProjectId, name: "远端项目", status: "active" }] };
    if (method === "PUT") {
      if (writeError) throw writeError;
      if (!body) throw new Error("missing focus request");
      expect(body.expectedVersion).toBe(current.version);
      current = { ...row(body.environmentId, body.threadId, body.mode, body.mode === "project" ? "远端项目" : undefined),
        version: current.version + 1 };
      return current;
    }
    if (path.endsWith(laptop)) {
      if (readError) throw readError;
      return { hostId: laptop, focuses: [current, row(laptop, inaccessible.id, "project", "已撤权的名称")] };
    }
    return { hostId: env, focuses: [local] };
  });
  try {
    await replaceShells([shell(main, bot.name), remote, general, automatic, inaccessible]);
    const router = botNavigationRouter(main);
    await using screen = await render(
      <AppAtomRegistryProvider><RouterProvider router={router} /></AppAtomRegistryProvider>, { router: false },
    );
    const button = (name: string) => screen.getByRole("button", { name, exact: true });
    const menu = page.getByRole("dialog");
    const popup = page.getByRole("dialog", { name: "项目焦点" });
    const remoteRow = menu.getByRole("button", { name: /^远端讨论/ });
    await expect.element(button("本机项目")).toBeVisible();
    await button("主对话").click();
    await expect.element(remoteRow.getByText("远端项目", { exact: true })).toBeVisible();
    await expect.element(menu.getByRole("button", { name: /主对话 默认 本机项目/ })).toBeVisible();
    await expect.element(menu.getByRole("button", { name: "主对话 默认", exact: true })).toBeVisible();
    await expect.element(menu.getByRole("button", { name: "远端自动", exact: true })).toBeVisible();
    await expect.element(menu.getByText("项目已失权", { exact: true })).toBeVisible();
    await expect.element(menu.getByText("已撤权的名称", { exact: true })).not.toBeInTheDocument();
    await expect.element(menu.getByText(/综合主聊|纯综合聊|锁定到指定项目/)).not.toBeInTheDocument();
    await remoteRow.click();
    await button("远端项目").click();
    await expect.element(popup.getByRole("region", { name: "指定项目" })).toBeVisible();
    await expect.element(popup.getByText(/综合主聊|纯综合聊|锁定到指定项目/)).not.toBeInTheDocument();
    const none = popup.getByRole("button", { name: /不关联项目/ });
    await expect.element(popup.getByText("不注入任何项目上下文", { exact: true })).toBeVisible();
    await none.click();
    await expect.element(button("不关联项目")).toBeVisible();
    await button("远端讨论").click();
    await expect.element(remoteRow).toHaveAttribute("aria-current", "page");
    await expect.element(remoteRow.getByText("不关联项目", { exact: true })).toBeVisible();
    await expect.element(menu.getByText("本机项目", { exact: true })).toBeVisible();
    await remoteRow.click();
    await button("不关联项目").click();
    await popup.getByRole("button", { name: /自动识别/ }).click();
    await expect.element(button("自动")).toBeVisible();
    await button("远端讨论").click();
    await expect.element(menu.getByRole("button", { name: "远端讨论", exact: true })).toBeVisible();
    await remoteRow.click();
    await button("自动").click();
    await popup.getByRole("button", { name: "远端项目", exact: true }).click();
    await expect.element(button("远端项目")).toBeVisible();

    const target = { environmentId: laptop, threadId: general.id };
    const writes = () => readFocus.mock.calls.filter(([, , method]) => method === "PUT").map(([, , , body]) => body);
    expect(writes()).toEqual([
      { ...target, mode: "none", expectedVersion: 1 }, { ...target, mode: "auto", expectedVersion: 2 },
      { ...target, mode: "project", projectId: remoteProjectId, expectedVersion: 3 },
    ]);
    await button("远端项目").click();
    writeError = new BotRequestError("未获项目授权", 403);
    await none.click();
    await expect.element(popup.getByRole("alert").filter({ hasText: "没有权限" })).toBeVisible();
    writeError = new BotRequestError("version conflict", 409, false, "VERSION_CONFLICT");
    await none.click();
    await expect.element(popup.getByRole("alert").filter({ hasText: "状态已变化" })).toBeVisible();
    await expect.element(button("远端项目")).toBeVisible();
    await expect.element(none).not.toBeInTheDocument();
    await popup.getByRole("button", { name: "刷新项目焦点" }).click();
    writeError = new BotRequestError("offline", 503, false, "HUB_OFFLINE_READ_ONLY");
    await none.click();
    await expect.element(popup.getByRole("alert").filter({ hasText: "Hub 离线" })).toBeVisible();
    await expect.element(button("远端项目")).toBeVisible();
    expect(writes().slice(3)).toEqual(Array.from({ length: 3 }, () => ({ ...target, mode: "none", expectedVersion: 4 })));
    readError = new BotRequestError("revoked", 503, false, "THREAD_FOCUS_HOST_REVOKED");
    await popup.getByRole("button", { name: "刷新项目焦点" }).click();
    await expect.element(popup.getByRole("alert").filter({ hasText: "会话所属设备已撤销" })).toBeVisible();
    await expect.element(button("已锁定项目")).toBeVisible();
    await expect.element(button("远端项目")).not.toBeInTheDocument();
    await expect.element(none).not.toBeInTheDocument();
    readError = undefined;
    writeError = undefined;
    await popup.getByRole("button", { name: "刷新项目焦点" }).click();
    await expect.element(screen.getByLabelText("远端项目", { exact: true })).toBeVisible();
    await expect.element(none).toBeEnabled();

    const put = Promise.withResolvers<ThreadFocus>();
    const retry = Promise.withResolvers<{ hostId: string; focuses: ThreadFocus[] }>();
    const delayed = current;
    const revoked = { ...delayed, accessible: false, projectName: null };
    readFocus.mockImplementationOnce(() => put.promise);
    await popup.getByRole("button", { name: "远端项目", exact: true }).click();
    expect(readFocus).toHaveBeenLastCalledWith(bot.id, "/" + bot.id + "/thread-focus", "PUT", {
      ...target, mode: "project", projectId: remoteProjectId, expectedVersion: current.version,
    });
    current = revoked;
    await act(() => refreshThreadFocus(bot.id, laptop));
    await expect.element(button("项目已失权")).toBeVisible();
    readFocus.mockImplementationOnce(() => retry.promise);
    const readCount = readFocus.mock.calls.length;
    await act(async () => { put.resolve(delayed); });
    await expect.element(popup).not.toBeInTheDocument();
    expect(readFocus).toHaveBeenCalledTimes(readCount + 1);
    expect(readFocus).toHaveBeenLastCalledWith(bot.id, "/" + bot.id + "/thread-focus?environmentId=" + laptop);
    await expect.element(button("项目已失权")).toBeVisible();
    await expect.element(button("远端项目")).not.toBeInTheDocument();
    await button("远端讨论").click();
    await expect.element(remoteRow.getByText("项目已失权", { exact: true })).toBeVisible();
    await expect.element(remoteRow.getByText("远端项目", { exact: true })).not.toBeInTheDocument();
    await act(async () => {
      retry.resolve({ hostId: laptop, focuses: [revoked] });
      await refreshThreadFocus(bot.id, laptop);
    });
    await expect.element(remoteRow.getByText("项目已失权", { exact: true })).toBeVisible();
  } finally {
    style.remove();
    focusEnabled = false;
    readFocus.mockReset();
    await replaceShells(original);
  }
});

it("marks the switcher only for another reachable running Bot session", async () => {
  const original = [...sessions];
  const originalConnectedIds = connectedIds;
  const active = { ...shell(main, bot.name), runtime: runningRuntime };
  const other = shell(ThreadId.make("header-other"), "顶层讨论");
  const remote = {
    ...other,
    runtime: runningRuntime,
    environmentId: laptop,
    projectId: ProjectId.make(botProjectId(bot.id)),
    title: "远端会话",
  };
  const children = subordinateSessions().map((child) => ({ ...child, runtime: runningRuntime }));
  delegatedUnderParent.add(scopedThreadKey(scopeThreadRef(env, children[3]!.id)));
  const excluded = [
    ...children,
    {
      ...shell(ThreadId.make("archived"), "归档"),
      runtime: runningRuntime,
      archivedAt: active.updatedAt,
    },
    {
      ...shell(ThreadId.make("deleted"), "删除"),
      runtime: runningRuntime,
      deletedAt: active.updatedAt,
    },
    { ...shell(roomLaneThreadId(roomId, bot.id), "群聊"), runtime: runningRuntime },
    { ...externalLaunch, runtime: runningRuntime },
  ];
  const setConnected = (ids: typeof connectedIds) =>
    act(() => {
      connectedIds = ids;
      appAtomRegistry.refresh(connectedIdsAtom);
    });
  const description = "有其他会话正在运行";
  const tooltip = page.getByText(description, { exact: true });

  try {
    await replaceShells([active, other, ...excluded]);
    const router = botNavigationRouter(main);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>,
      { router: false },
    );
    const trigger = screen.getByRole("button", { name: "Main chat", exact: true });
    await expect.element(trigger).toHaveAttribute("title", "Main chat");
    await expect.element(trigger).not.toHaveAttribute("aria-description");
    expect(trigger.element().querySelector("[data-session-chevron]")).toHaveClass("opacity-65");

    await replaceShells([active, { ...other, runtime: runningRuntime }]);
    await expect.element(trigger).toHaveAccessibleDescription(description);
    await expect.element(trigger).not.toHaveAttribute("title");
    expect(trigger.element().querySelector("[data-session-chevron]")).toHaveClass("bg-sky-500/15");
    await trigger.hover();
    await expect.element(tooltip).toBeVisible();
    await commands.resetPointer();
    await expect.element(tooltip).not.toBeInTheDocument();
    const botLink = screen.getByRole("button", { name: bot.name, exact: true });
    (botLink.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(trigger).toHaveFocus();
    await expect.element(tooltip).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(tooltip).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: /Main chat$/ }))
      .toHaveAttribute("aria-current", "page");
    await page.getByRole("dialog").getByText(other.title, { exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: other.title, exact: true }))
      .toHaveAccessibleDescription(description);
    expect(router.state.location.pathname).toBe(`/local/${other.id}`);
    const selected = screen.getByRole("button", { name: other.title, exact: true });

    const completed = {
      ...active,
      runtime: null,
      latestRun: {
        runId: RunId.make(main),
        status: "completed" as const,
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-01-01T00:01:00Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-01-01T00:00:00Z",
    };
    expect(hasUnseenCompletion(completed)).toBe(true);
    const current = { ...other, runtime: runningRuntime };
    for (const resting of [
      completed,
      { ...active, hasPendingApprovals: true },
      { ...active, hasPendingUserInput: true },
      { ...active, blockedOnThreadWait: true },
      { ...active, runtime: { ...runningRuntime, status: "waiting" as const } },
    ]) {
      await replaceShells([current, resting]);
      await expect.element(selected).not.toHaveAttribute("aria-description");
    }

    // The same thread ID on another device is not the selected thread.
    await setConnected([env]);
    await replaceShells([current, remote]);
    await expect.element(selected).not.toHaveAttribute("aria-description");
    await setConnected([env, laptop]);
    await expect.element(selected).toHaveAccessibleDescription(description);
    await selected.click();
    await page.getByRole("dialog").getByText(remote.title, { exact: true }).click();
    const remoteTrigger = screen.getByRole("button", { name: remote.title, exact: true });
    await expect.element(remoteTrigger).toHaveAccessibleDescription(description);
    expect(router.state.location.pathname).toBe(`/${laptop}/${other.id}`);
    await replaceShells([remote]);
    await expect.element(remoteTrigger).not.toHaveAttribute("aria-description");
    await expect.element(remoteTrigger).toHaveAttribute("title", remote.title);
  } finally {
    delegatedUnderParent.clear();
    await replaceShells(original);
    await setConnected(originalConnectedIds);
  }
});

it("updates the card, plush state and Space activity from a local launch without unread completion", async () => {
  using styles = spaceTestStyles();
  const original = [...sessions];
  const prefsKey = "yotile-bots.sidebar.v2";
  localStorage.setItem(prefsKey, JSON.stringify({ activeSpaceId: workSpace.id }));
  sidebarSpaces = [workSpace, personalSpace];
  sidebarBots = [{ ...bot, spaceId: workSpace.id, icon: "plush:nuage" }];
  sidebarRooms = [];
  const projection = { _tag: "Success", value: { thread: { launchedFrom: { threadId: main } } } };
  const { promise, resolve } = Promise.withResolvers<typeof projection>();
  readOrigin.mockClear();
  readOrigin.mockResolvedValue(projection).mockReturnValueOnce(promise);
  await replaceShells([launchParent, { ...externalLaunch, runtime: runningRuntime }]);
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <YotileBotsSidebarSection />
      </AppAtomRegistryProvider>,
    );
    const filter = screen.getByRole("button", { name: workSpace.name, exact: true });
    const personal = screen.getByRole("button", { name: personalSpace.name, exact: true });
    const card = screen.getByRole("button", { name: /^Demo Bot ·/ });
    const expectCard = async (label: string, plushState: string, color: string) => {
      await expect.element(card).toHaveAccessibleName(bot.name + " · " + label);
      expect(
        card.element().querySelector("[data-plush-state]")?.getAttribute("data-plush-state"),
      ).toBe(plushState);
      const badge = card.element().querySelector('[aria-label="' + label + '"]')!;
      expect(badge.classList.contains(color)).toBe(true);
      expect(badge.classList.contains("motion-safe:animate-pulse")).toBe(label === "运行中");
      const tile = card.element().closest("[data-bots-sidebar-card]")!;
      expect(tile.classList.contains("ring-1")).toBe(false);
    };
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    await expect.poll(() => readOrigin.mock.calls.length).toBe(1);
    expect(readOrigin.mock.calls[0]?.[2]).toEqual({
      environmentId: env,
      input: { threadId: externalLaunch.id, fields: [] },
    });
    resolve(projection);
    await expectCard("运行中", "thinking", "bg-sky-500");
    await personal.click();
    await expect.element(filter.getByRole("img", { name: "1 运行中" })).toHaveClass("bg-sky-500");
    await screen.getByRole("button", { name: "折叠 Bots 与群聊" }).click();
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("img", { name: "1 运行中" })).toBeInTheDocument();
    await screen.getByRole("button", { name: "展开 Bots 与群聊" }).click();

    const completed = {
      ...externalLaunch,
      lastVisitedAt: "2026-01-01T00:00:00Z",
      latestRun: {
        runId: RunId.make("external-run"),
        status: "completed" as const,
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-01-01T00:01:00Z",
        assistantMessageId: null,
      },
    };
    expect(hasUnseenCompletion(completed)).toBe(true);
    await replaceShells([launchParent, completed]);
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await filter.click();
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    expect(card.element().querySelector('[aria-label="已完成"]')).toBeNull();

    const waiting = { ...externalLaunch, hasPendingUserInput: true };
    const approving = {
      ...externalLaunch,
      id: ThreadId.make("approving"),
      hasPendingApprovals: true,
    };
    const running = { ...externalLaunch, id: ThreadId.make("running"), runtime: runningRuntime };
    await replaceShells([launchParent, running, waiting, approving]);
    await expectCard("等待审批", "notify", "bg-amber-500");
    await personal.click();
    await expect.element(filter.getByRole("img", { name: "1 等待审批或回复" })).toHaveClass("bg-amber-500");
    await replaceShells([
      launchParent,
      running,
      waiting,
      { ...approving, settledAt: approving.updatedAt },
    ]);
    await filter.click();
    await expectCard("等待回复", "notify", "bg-amber-500");
    await personal.click();
    await expect.element(filter.getByRole("img", { name: "1 等待审批或回复" })).toBeInTheDocument();
    await replaceShells([launchParent, externalLaunch]);
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await filter.click();
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");

    await replaceShells([
      { ...launchParent, lastVisitedAt: completed.lastVisitedAt, latestRun: completed.latestRun },
      externalLaunch,
    ]);
    await expectCard("已完成", "idle", "bg-emerald-500");
    await personal.click();
    await expect.element(filter.getByRole("img", { name: "1 未读" })).toHaveClass("bg-emerald-500");
    expect(readOrigin).toHaveBeenCalledTimes(3);
  } finally {
    resolve(projection);
    readOrigin.mockReset();
    await replaceShells(original);
    sidebarSpaces = [];
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    localStorage.removeItem(prefsKey);
  }
});

it("recovers a cached running launch after connection and a transient projection failure", async () => {
  using styles = spaceTestStyles();
  const original = [...sessions];
  const child = { ...externalLaunch, id: ThreadId.make("refresh-launch"), runtime: runningRuntime };
  sidebarSpaces = [workSpace, personalSpace];
  sidebarBots = [{ ...bot, spaceId: workSpace.id, icon: "plush:nuage" }];
  sidebarRooms = [];
  const connect = (ids: readonly EnvironmentId[]) => act(() => {
    connectedIds = ids;
    appAtomRegistry.refresh(connectedIdsAtom);
  });
  readOrigin.mockReset();
  readOrigin.mockResolvedValueOnce({ _tag: "Failure" }).mockResolvedValueOnce({
    _tag: "Success",
    value: { thread: { launchedFrom: { threadId: main } } },
  });
  await connect([laptop]);
  await replaceShells([launchParent, child]);
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <YotileBotsSidebarSection />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("button", { name: /^Demo Bot ·/ });
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    expect(readOrigin).not.toHaveBeenCalled();
    await connect([env]);
    await expect.poll(() => readOrigin.mock.calls.length).toBe(1);
    await connect([]);
    await connect([env]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 运行中");
    expect(readOrigin).toHaveBeenCalledTimes(2);
    expect(readOrigin.mock.calls.map((call) => call[2].input.threadId)).toEqual([child.id, child.id]);
    await screen.getByRole("button", { name: personalSpace.name, exact: true }).click();
    const work = screen.getByRole("button", { name: workSpace.name, exact: true });
    await expect.element(work.getByRole("img", { name: "1 运行中" })).toHaveClass("bg-sky-500");
  } finally {
    readOrigin.mockReset();
    await connect([env, laptop]);
    await replaceShells(original);
    sidebarSpaces = [];
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    localStorage.removeItem("yotile-bots.sidebar.v2");
  }
});

it("traces cross-machine delegation while keeping hidden Bot activity and colliding project IDs scoped", async () => {
  using styles = spaceTestStyles();
  const original = [...sessions];
  const prefsKey = "yotile-bots.sidebar.v2";
  const otherBot = {
    ...bot,
    environmentId: laptop,
    id: "other",
    projectId: ProjectId.make("other-project"),
  };
  const otherSession = { ...launchParent, environmentId: laptop, projectId: otherBot.projectId };
  const remoteChild = {
    ...externalLaunch,
    environmentId: laptop,
    group: null,
    delegatedFrom: { environmentId: env, threadId: main, title: bot.name },
  };
  localStorage.setItem(prefsKey, JSON.stringify({ hidden: [otherBot.id] }));
  sidebarSpaces = [workSpace];
  sidebarBots = [{ ...bot, spaceId: workSpace.id }, otherBot];
  sidebarRooms = [];
  readOrigin.mockClear();
  readOrigin.mockResolvedValueOnce({ _tag: "Success", value: { thread: {} } });
  const dragged = {
    ...externalLaunch,
    id: ThreadId.make("dragged"),
    group: launchGroup,
    runtime: runningRuntime,
  };
  await replaceShells([launchParent, otherSession, dragged]);
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <YotileBotsSidebarSection />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("button", { name: /^Demo Bot ·/ });
    const filter = screen.getByRole("button", { name: workSpace.name, exact: true });
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await expect.poll(() => readOrigin.mock.calls.length).toBe(1);
    await replaceShells([launchParent, otherSession, { ...remoteChild, runtime: runningRuntime }]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 运行中");
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await replaceShells([
      launchParent,
      otherSession,
      { ...remoteChild, pendingSubagentRequest: "approval" },
    ]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 等待审批");
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    const mirrored = { ...launchParent, pendingSubagentRequest: "approval" as const };
    const foreignRequest = {
      ...otherSession,
      delegatedFrom: remoteChild.delegatedFrom,
      hasPendingApprovals: true,
    };
    await replaceShells([mirrored, foreignRequest]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    await replaceShells([mirrored, foreignRequest, { ...remoteChild, hasPendingUserInput: true }]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 等待回复");
    await replaceShells([
      launchParent,
      { ...remoteChild, id: roomLaneThreadId(roomId, bot.id), hasPendingApprovals: true },
      {
        ...launchParent,
        id: ThreadId.make("collision"),
        environmentId: laptop,
        latestRun: {
          runId: RunId.make("collision-run"),
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-01-01T00:01:00Z",
          assistantMessageId: null,
        },
        lastVisitedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 空闲");
    await expect.element(filter.getByRole("img")).not.toBeInTheDocument();
    const descendant = {
      ...externalLaunch,
      environmentId: laptop,
      id: ThreadId.make("descendant"),
      runtime: runningRuntime,
    };
    readOrigin.mockResolvedValueOnce({
      _tag: "Success",
      value: { thread: { launchedFrom: { threadId: remoteChild.id } } },
    });
    await replaceShells([
      launchParent,
      { ...remoteChild, settledAt: remoteChild.updatedAt },
      descendant,
      dragged,
    ]);
    await expect.element(card).toHaveAccessibleName("Demo Bot · 运行中");
    expect(readOrigin).toHaveBeenCalledTimes(2);
  } finally {
    readOrigin.mockReset();
    await replaceShells(original);
    sidebarSpaces = [];
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    localStorage.removeItem(prefsKey);
  }
});

it("shows unassigned Bot and room approvals on 全部 while a Space is selected", async () => {
  using styles = spaceTestStyles();
  const original = [...sessions];
  const key = "yotile-bots.sidebar.v2";
  localStorage.removeItem(key);
  sidebarSpaces = [workSpace];
  sidebarBots = [{ ...bot, spaceId: null }];
  sidebarRooms = [{ ...demoRoom, spaceId: null }];
  sessions.splice(
    0,
    sessions.length,
    { ...shell(main, bot.name), hasPendingApprovals: true },
    { ...shell(roomLaneThreadId(roomId, bot.id), demoRoom.name), hasPendingApprovals: true },
  );
  try {
    await using screen = await render(<YotileBotsSidebarSection />);
    const all = screen.getByRole("button", { name: "全部", exact: true });
    const room = screen.getByRole("button", { name: "群聊 " + demoRoom.name });
    expect(room.element().querySelector('[aria-label="等待审批"]')?.classList).toContain(
      "bg-amber-500",
    );
    expect(room.element().closest("[data-bots-sidebar-card]")?.classList).not.toContain("ring-1");
    await expect
      .element(screen.getByRole("button", { name: "群聊 " + demoRoom.name }))
      .toBeVisible();
    await screen.getByRole("button", { name: workSpace.name, exact: true }).click();
    await expect.element(all.getByRole("img", { name: "2 等待审批或回复" })).toBeInTheDocument();
    await all.click();
    await expect.element(all.getByRole("img")).not.toBeInTheDocument();
  } finally {
    sessions.splice(0, sessions.length, ...original);
    sidebarSpaces = [];
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    localStorage.removeItem(key);
  }
});

it("keeps legacy hidden Bots out of cards and activity until restored from the overflow menu", async () => {
  using styles = spaceTestStyles();
  const key = "yotile-bots.sidebar.v2";
  const hidden = [bot.id, "offline-bot"];
  localStorage.setItem(key, JSON.stringify({ activeTab: "bots", hidden }));
  const original = [...sessions];
  sessions.splice(0, sessions.length, { ...shell(main, bot.name), hasPendingApprovals: true });
  sidebarSpaces = [workSpace];
  sidebarRooms = [];
  try {
    await using screen = await render(<YotileBotsSidebarSection />);
    const card = screen.getByRole("button", { name: /^Demo Bot ·/ });
    await expect.element(screen.getByRole("group", { name: "Bots 与群聊" })).toBeEmptyDOMElement();
    await expect.element(card).not.toBeInTheDocument();
    await screen.getByRole("button", { name: workSpace.name, exact: true }).click();
    await screen.getByRole("button", { name: "折叠 Bots 与群聊" }).click();
    expect(JSON.parse(localStorage.getItem(key)!).hidden).toEqual(hidden);
    expect(screen.container.querySelector("[data-bots-sidebar-header] [role=img]")).toBeNull();
    await screen.getByRole("button", { name: "展开 Bots 与群聊" }).click();
    await screen.getByRole("button", { name: "全部", exact: true }).click();
    const more = screen.getByRole("button", { name: "更多 Bot 与群聊操作" });
    await more.click();
    const toggle = page.getByRole("menuitemcheckbox", { name: bot.name });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect.element(card).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key)!).hidden).toEqual(["offline-bot"]);
    await toggle.click();
    await expect.element(card).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key)!).hidden).toEqual(["offline-bot", bot.id]);
  } finally {
    sessions.splice(0, sessions.length, ...original);
    sidebarSpaces = [];
    sidebarRooms = [demoRoom];
    localStorage.removeItem(key);
  }
});

it("changes the mixed sidebar view at narrow widths without losing names, filters, or card actions", async () => {
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  const key = sidebarPreferenceKey;
  const section = (
    <AppAtomRegistryProvider>
      <YotileBotsSidebarSection />
    </AppAtomRegistryProvider>
  );
  const original = [...sessions];
  await replaceShells([
    {
      ...shell(main, bot.name),
      hasPendingApprovals: true,
      updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    },
  ]);
  const longBot = {
    ...bot,
    icon: "plush:nuage",
    color: "#8963dc",
    projects: [],
    name: "跨项目库存与交付联调负责人",
    spaceId: workSpace.id,
    pinned: true,
  };
  const longRoom = {
    ...demoRoom,
    lastSeq: 25,
    lastMessage: {
      ...demoRoom.lastMessage!,
      senderType: "bot" as const,
      senderName: "对账助手",
      text: "**已核对**交付记录。",
      botId: bot.id,
    },
    pinned: true,
    memberBotIds: [bot.id, "secondary"],
    name: "自动化交付与跨项目对账协作群",
    spaceId: workSpace.id,
  };
  const hiddenBot = {
    ...bot,
    icon: "plush:cercle",
    color: "#cb536c",
    projects: [],
    id: "secondary",
    projectId: null,
    threadId: null,
    name: "文档 Bot",
    spaceId: workSpace.id,
  };
  const archived = {
    ...demoRoom,
    memberBotIds: [hiddenBot.id],
    id: "archive",
    name: "已完成的示例联调",
    spaceId: workSpace.id,
    archived: true,
  };
  sidebarBots = [hiddenBot, longBot];
  sidebarSync = { ...disabledSync, enabled: true, remote: "fixture-only" };
  sidebarRooms = [longRoom, archived];
  sidebarSpaces = [workSpace, personalSpace];
  localStorage.removeItem(key);
  const container = document.createElement("div");
  container.style.width = "176px";
  container.className = "bg-sidebar text-sidebar-foreground";
  try {
    {
      await using screen = await render(section, { container });
      const more = screen.getByRole("button", { name: "更多 Bot 与群聊操作" });
      const filter = screen.getByRole("button", { name: workSpace.name, exact: true });
      const grid = screen.getByRole("group", { name: "Bots 与群聊" });
      const botButton = grid.getByRole("button", { name: new RegExp("^" + longBot.name + " ·") });
      const roomButton = grid.getByRole("button", { name: "群聊 " + longRoom.name });
      const archiveButton = screen.getByRole("button", { name: "已归档 (1)" });
      const archiveGroup = screen.getByRole("group", { name: "已归档群聊" });
      const nameWidth = () =>
        botButton.getByText(longBot.name, { exact: true }).element().clientWidth;
      await expect.element(roomButton).toBeVisible();
      await filter.click();
      await archiveButton.click();
      const tileNameWidth = nameWidth();
      const columns = (element: Element) =>
        getComputedStyle(element).gridTemplateColumns.split(" ").length;
      expect(columns(grid.element())).toBe(3);
      expect(columns(archiveGroup.element())).toBe(3);
      const orders = () =>
        Array.from(grid.element().querySelectorAll("[data-bots-sidebar-card]"), (card) =>
          card.querySelector("button")?.getAttribute("aria-label"),
        );
      const tileOrder = orders();
      expect(tileOrder[0]).toContain(longBot.name);
      await more.click();
      const names = page.getByRole("menuitemcheckbox", { name: "显示名称" });
      const listChoice = page.getByRole("menuitemradio", { name: "列表" });
      const tilesChoice = page.getByRole("menuitemradio", { name: "磁贴" });
      const visibility = page.getByRole("menuitemcheckbox", { name: hiddenBot.name });
      await expect.element(names).toHaveAttribute("aria-checked", "true");
      await expect.element(listChoice).toHaveAttribute("aria-checked", "false");
      await expect.element(tilesChoice).toHaveAttribute("aria-checked", "true");
      await expect.element(visibility).toHaveAttribute("aria-checked", "true");
      const iconMenuItems = [
        [listChoice, "list"],
        [tilesChoice, "layout-grid"],
        [names, "type"],
        [page.getByRole("menuitem", { name: "立即同步" }), "refresh-cw"],
        [page.getByRole("menuitem", { name: "存储与多设备同步" }), "cloud"],
        [page.getByRole("menuitem", { name: "共享记忆与领域管理" }), "globe"],
      ] as const;
      const box = (element: Element) => element.getBoundingClientRect();
      const icons = iconMenuItems.map(([item, icon]) =>
        item.element().querySelector(`svg.lucide-${icon}`)!,
      );
      // Compare positions relative to the popup so opening transforms don't affect alignment.
      const leftInRow = (glyph: Element) =>
        box(glyph).left - box(glyph.closest('[role^="menuitem"]')!).left;
      await expect
        .poll(() => icons.map((icon) => Math.round(leftInRow(icon))))
        .toEqual(Array(6).fill(9));
      await expect.poll(() => icons.map((icon) => box(icon).width)).toEqual(Array(6).fill(14));
      const checkSlot = (row: Element) =>
        row.querySelector('[data-slot="bots-sidebar-menu-check"]')!;
      const menuRows = [listChoice, tilesChoice, names, visibility].map((item) => item.element());
      const slots = menuRows.map(checkSlot);
      const rightInset = (row: Element) => box(row).right - box(checkSlot(row)).right;
      expect(menuRows.map(rightInset)).toEqual(Array(4).fill(8));
      expect(slots.map((slot) => box(slot).x)).toEqual(Array(4).fill(box(slots[0]!).x));
      expect(slots.map((slot) => [box(slot).width, box(slot).height])).toEqual(
        Array(4).fill([16, 16]),
      );
      const expectCheck = (row: Element, checked: boolean) => {
        const slot = checkSlot(row);
        const glyphs = slot.querySelectorAll("svg");
        expect(row.querySelectorAll("svg.lucide-check")).toHaveLength(Number(checked));
        expect(row.querySelectorAll(":scope > [data-checked] > svg:not(.lucide)")).toHaveLength(0);
        expect(glyphs).toHaveLength(Number(checked));
        if (!checked) return;
        const check = glyphs[0]!;
        expect(check.classList.contains("lucide-check")).toBe(true);
        expect(check.querySelector("path")?.getAttribute("d")).toBe("M20 6 9 17l-5-5");
        expect(check.getAttribute("stroke-width")).toBe("2");
        expect(getComputedStyle(check).stroke).toBe(getComputedStyle(row).color);
        expect(box(check).toJSON()).toEqual(box(slot).toJSON());
        expect(box(slot).top + 8).toBeCloseTo(box(row).top + box(row).height / 2);
      };
      expectCheck(listChoice.element(), false);
      for (const item of [tilesChoice, names, visibility]) expectCheck(item.element(), true);
      const labelLeft = box(names.getByText("显示名称", { exact: true }).element()).left;
      expect(box(visibility.getByText(hiddenBot.name, { exact: true }).element()).left).toBe(
        labelLeft,
      );
      const namesLabel = names.getByText("显示名称", { exact: true }).element().parentElement!;
      const namesWidth = box(namesLabel).width;
      await names.click();
      await expect.element(names).toHaveAttribute("aria-checked", "false");
      expectCheck(names.element(), false);
      expect(rightInset(names.element())).toBe(8);
      expect(box(namesLabel).width).toBe(namesWidth);
      await expect
        .element(botButton.getByText(longBot.name, { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(roomButton.getByText(longRoom.name, { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(roomButton)
        .toHaveAttribute("title", longRoom.name + " · " + longBot.name + "、" + hiddenBot.name);
      await expect.element(botButton).toHaveAttribute("title", longBot.name);
      await expect.element(botButton).toHaveAccessibleName(longBot.name + " · 等待审批");
      await expect.element(roomButton).toHaveAttribute("aria-description", "有未读回复");
      // A checkbox stays open; Escape returns focus to the menu trigger.
      await userEvent.keyboard("{Escape}");
      await expect.element(more).toHaveFocus();
      await userEvent.keyboard("{ArrowDown}");
      await userEvent.keyboard("{Home}");
      await expect.element(listChoice).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect.element(roomButton.getByText(longRoom.name, { exact: true })).toBeVisible();
      expect(columns(grid.element())).toBe(1);
      expect(columns(archiveGroup.element())).toBe(1);
      expect(nameWidth()).toBeGreaterThan(tileNameWidth);
      expect(container.scrollWidth).toBe(container.clientWidth);
      expect(orders()).toEqual(tileOrder);
      const longName = botButton.getByText(longBot.name, { exact: true }).element();
      const time = botButton.getByText(/^\d+分$/).element();
      const status = botButton.getByText("等待审批…", { exact: true }).element();
      const botAction = grid.getByRole("button", { name: `${longBot.name} 操作` });
      const roomSubtitle = roomButton.getByText("对账助手: 已核对交付记录。", { exact: true });
      await expect.element(roomSubtitle).toBeVisible();
      await expect.element(roomButton.getByText("新回复", { exact: true })).toBeVisible();
      await expect.element(roomButton.getByRole("img", { name: "已置顶" })).toBeVisible();
      await expect.element(roomButton).toHaveAccessibleDescription(/有未读回复.*已核对交付记录/);
      await expect.element(botButton.getByRole("img", { name: "已置顶" })).toBeVisible();
      for (const width of [300, 176]) {
        container.style.width = `${width}px`;
        await botButton.hover();
        expect(getComputedStyle(botAction.element()).opacity).toBe("1");
        expect(box(longName).right).toBeLessThan(box(time).left);
        expect(box(time).bottom).toBeLessThan(box(botAction.element()).top);
        expect(box(status).right).toBeLessThan(box(botAction.element()).left);
        expect(box(longName).bottom).toBeLessThan(box(status).top);
        expect(container.scrollWidth).toBe(container.clientWidth);
      }
      await expect.element(filter).toHaveAttribute("aria-pressed", "true");
      await expect.element(archiveButton).toHaveAttribute("aria-expanded", "true");
      (botButton.element() as HTMLButtonElement).focus();
      await userEvent.keyboard("{Shift>}{F10}{/Shift}");
      await expect.element(page.getByRole("menuitem", { name: "取消置顶" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await roomButton.click({ button: "right" });
      await page.getByRole("menuitem", { name: "归档群聊" }).click();
      await expect
        .element(archiveGroup.getByRole("button", { name: "群聊 " + longRoom.name }))
        .toBeVisible();
      await expect.element(roomButton).not.toBeInTheDocument();
      await archiveGroup
        .getByRole("button", { name: "群聊 " + longRoom.name })
        .click({ button: "right" });
      await page.getByRole("menuitem", { name: "取消归档" }).click();
      await expect.element(roomButton).toBeVisible();
      await more.click();
      await expect.element(names).not.toBeInTheDocument();
      await expect.element(listChoice).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => rightInset(listChoice.element())).toBe(8);
      expectCheck(listChoice.element(), true);
      expectCheck(tilesChoice.element(), false);
      expectCheck(visibility.element(), true);
      await userEvent.keyboard("{ArrowDown}{End}");
      await expect.element(visibility).toHaveFocus();
      await userEvent.keyboard(" ");
      await expect.element(visibility).toHaveAttribute("aria-checked", "false");
      expectCheck(visibility.element(), false);
      expect(rightInset(visibility.element())).toBe(8);
      await userEvent.keyboard("{Escape}");
      await expect
        .element(grid.getByRole("button", { name: /文档 Bot ·/ }))
        .not.toBeInTheDocument();
      await screen.getByRole("button", { name: "折叠 Bots 与群聊" }).click();
      await expect.element(grid).not.toBeInTheDocument();
    }
    // Reloading the sidebar creates a new component instance with the saved preferences.
    await using screen = await render(section, { container });
    await screen.getByRole("button", { name: "展开 Bots 与群聊" }).click();
    const more = screen.getByRole("button", { name: "更多 Bot 与群聊操作" });
    const grid = screen.getByRole("group", { name: "Bots 与群聊" });
    await expect
      .element(screen.getByRole("button", { name: workSpace.name, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(grid.getByText(longBot.name, { exact: true })).toBeVisible();
    await expect.element(grid.getByRole("button", { name: /文档 Bot ·/ })).not.toBeInTheDocument();
    await more.click();
    await expect
      .element(page.getByRole("menuitemradio", { name: "列表" }))
      .toHaveAttribute("aria-checked", "true");
    await page.getByRole("menuitemradio", { name: "磁贴" }).click();
    await expect.element(grid.getByText(longBot.name, { exact: true })).not.toBeInTheDocument();
    await more.click();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "显示名称" }))
      .toHaveAttribute("aria-checked", "false");
    await userEvent.keyboard("{Escape}");
  } finally {
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    sidebarSpaces = [];
    sidebarSync = disabledSync;
    localStorage.removeItem(key);
    await replaceShells(original);
  }
});

it("runs sidebar quick sync once without saving configuration and links to the error details", async () => {
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  localStorage.removeItem(sidebarPreferenceKey);
  quickSync.mockReset();
  configureSync.mockClear();
  const enabled: SyncStatus = { ...disabledSync, enabled: true, remote: "fixture-only" };
  const syncInFlight = Promise.withResolvers<SyncStatus>();
  quickSync.mockReturnValue(syncInFlight.promise);
  try {
    await using screen = await render(<YotileBotsSidebarSection />);
    const more = screen.getByRole("button", { name: "更多 Bot 与群聊操作" });
    const direct = page.getByRole("menuitem", { name: "立即同步" });
    const settings = page.getByRole("menuitem", { name: "存储与多设备同步" });
    const dialog = page.getByRole("dialog", { name: "多机自动同步（Git）" });
    const close = () => dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await more.click();
    await expect.element(settings).toBeVisible();
    await expect.element(direct).not.toBeInTheDocument();
    await settings.click();
    await expect.element(dialog.getByText("未启用", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("dialog", { name: "共享记忆与领域" }))
      .not.toBeInTheDocument();
    await close();
    sidebarBots = Array.from({ length: 36 }, (_, i) => ({
      ...bot,
      id: `bot-${i}`,
      name: `导航助理 ${String(i + 1).padStart(2, "0")}`,
    }));
    await screen.rerender(<YotileBotsSidebarSection />);
    sidebarSync = { ...enabled, state: "syncing" };
    await more.click();
    await expect
      .element(page.getByRole("menuitem", { name: "同步中…" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(quickSync).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowDown}{End}");
    const lastBot = page.getByRole("menuitemcheckbox", { name: "导航助理 36", exact: true });
    await expect.element(lastBot).toHaveFocus();
    const scrollArea = page.getByRole("menu").element().firstElementChild!;
    expect(scrollArea.scrollHeight).toBeGreaterThan(scrollArea.clientHeight);
    expect(scrollArea.scrollTop).toBeGreaterThan(0);
    await userEvent.keyboard("{Escape}");
    sidebarSync = enabled;
    await more.click();
    await direct.click();
    expect(quickSync).toHaveBeenCalledTimes(1);
    await more.click();
    await expect
      .element(page.getByRole("menuitem", { name: "同步中…" }))
      .toHaveAttribute("aria-disabled", "true");
    await settings.click();
    await expect.element(dialog.getByRole("button", { name: "同步中…" })).toBeDisabled();
    const failure = "隔离测试：远端不可达";
    sidebarSync = { ...enabled, state: "error", lastError: failure };
    syncInFlight.resolve(sidebarSync);
    await expect.element(dialog.getByRole("alert")).toHaveTextContent(failure);
    await close();
    expect(more.element().querySelector("[title]")?.getAttribute("title")).toBe(failure);
    expect(quickSync).toHaveBeenCalledTimes(1);
    expect(configureSync).not.toHaveBeenCalled();
    // A failed HTTP request must also release the guard and remain diagnosable.
    quickSync.mockRejectedValueOnce(new Error("隔离测试：本机同步服务未响应"));
    await more.click();
    await direct.click();
    await more.click();
    await settings.click();
    await expect
      .element(dialog.getByRole("alert"))
      .toHaveTextContent("隔离测试：本机同步服务未响应");
    await close();
    expect(configureSync).not.toHaveBeenCalled();
    sidebarSync = enabled;
    quickSync.mockResolvedValueOnce(enabled);
    await more.click();
    await direct.click();
    await more.click();
    await expect.element(direct).toBeVisible();
    await settings.click();
    await expect.element(dialog.getByText(/已启用/)).toBeVisible();
    await expect.element(dialog.getByRole("alert")).not.toBeInTheDocument();
    await close();
    expect(quickSync).toHaveBeenCalledTimes(3);
    expect(configureSync).not.toHaveBeenCalled();
  } finally {
    syncInFlight.resolve(enabled);
    sidebarBots = [bot];
    sidebarSync = disabledSync;
    quickSync.mockReset();
    localStorage.removeItem(sidebarPreferenceKey);
  }
});

it("filters a three-column Bot and room grid, preserves preferences, and preselects the creation Space", async () => {
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  const prefsKey = "yotile-bots.sidebar.v2";
  localStorage.setItem(
    prefsKey,
    JSON.stringify({
      activeTab: "rooms",
      collapsedSpaces: [workSpace.id],
    }),
  );
  const work = { ...workSpace, name: "工作" };
  const personal = { ...personalSpace, name: "个人" };
  const secondSpace = { id: "two", name: "测试双卡", color: "#64748b", order: 2 };
  const detachedBot = { ...bot, projectId: null, threadId: null };
  const workBots = [
    {
      ...bot,
      name: "Alpha Bot",
      icon: "plush:cercle",
      color: "#ad3864",
      pinned: true,
      spaceId: work.id,
    },
    ...[
      ["数据采集负责人", "galet", "#259def"],
      ["新品应用负责人", "triangle", "#24bda1"],
      ["测试接口负责人", "hexagone", "#b98b4e"],
      ["摄影负责人", "carre", "#d832aa"],
    ].map(([name, shape, color], index) => ({
      ...detachedBot,
      id: "work-" + index,
      name: name!,
      icon: "plush:" + shape,
      color: color!,
      spaceId: work.id,
    })),
  ];
  const personalBot = {
    ...detachedBot,
    id: "personal-bot",
    name: "Beta Bot",
    icon: "plush:nuage",
    color: "#8652e3",
    spaceId: personal.id,
  };
  const generalBot = {
    ...detachedBot,
    id: "general-bot",
    name: "QA.Bot",
    icon: "plush:carre",
    color: "#eeb510",
    spaceId: null,
  };
  const workRoom: RoomDetail = {
    ...demoRoom,
    id: "development-room",
    name: "新品上线协作群",
    spaceId: work.id,
    memberBotIds: workBots.map(({ id }) => id),
    lastMessage: { ...demoRoom.lastMessage!, senderType: "bot", botId: bot.id },
  };
  const pairBot = { ...detachedBot, id: "pair-bot", name: "测试 Bot", spaceId: secondSpace.id };
  const pairRoom = { ...demoRoom, id: "pair-room", name: "测试群聊", spaceId: secondSpace.id };
  const root = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <YotileBotsSidebarSection />
      </AppAtomRegistryProvider>
    ),
  });
  const makeRouter = () => createRouter({ routeTree: root, history: createMemoryHistory() });
  const original = [...sessions];
  await replaceShells([{ ...shell(main, bot.name), hasPendingApprovals: true }]);
  sidebarBots = [...workBots, personalBot, generalBot, pairBot];
  sidebarSpaces = [secondSpace, personal, work];
  sidebarRooms = [workRoom, pairRoom];
  try {
    {
      const container = document.createElement("div");
      container.style.width = "312px";
      await using screen = await render(<RouterProvider router={makeRouter()} />, {
        router: false,
        container,
      });
      const filters = screen.getByRole("group", { name: "领域筛选" });
      const cards = () => Array.from(container.querySelectorAll("[data-bots-sidebar-card]"));
      const width = (card: Element) => card.getBoundingClientRect().width;
      const height = (card: Element) => card.getBoundingClientRect().height;
      const labels = () =>
        cards().map((card) => card.firstElementChild?.getAttribute("aria-label"));
      const all = filters.getByRole("button", { name: "全部", exact: true });
      const workFilter = filters.getByRole("button", { name: work.name, exact: true });
      const personalFilter = filters.getByRole("button", { name: personal.name, exact: true });
      await expect.element(all).toHaveAttribute("aria-pressed", "true");
      await expect.element(filters.getByRole("img")).not.toBeInTheDocument();
      const roomCard = screen.getByRole("button", { name: "群聊 " + workRoom.name });
      await expect.element(roomCard).toBeVisible();
      expect(
        [...filters.element().querySelectorAll("button")].map((node) => node.textContent),
      ).toEqual(["全部", "工作", "个人", "测试双卡"]);
      expect(filters.element().closest("[data-bots-sidebar-header]")).toBe(
        screen.getByRole("button", { name: "新建", exact: true }).element().parentElement,
      );
      await expect.element(screen.getByRole("button", { name: "Alpha Bot · 等待审批" })).toBeVisible();
      expect(labels()[0]).toBe("Alpha Bot · 等待审批");
      expect(labels().at(-1)).toBe("QA.Bot · 待连接");
      expect(labels().indexOf("群聊 " + workRoom.name)).toBeLessThan(
        labels().findIndex((label) => label?.startsWith("Beta Bot")),
      );
      expect(screen.getByRole("group", { name: work.name, exact: true }).query()).toBeNull();
      const fullRow = cards().slice(0, 3);
      expect(fullRow[0]!.getBoundingClientRect().top).toBe(fullRow[2]!.getBoundingClientRect().top);
      const fullWidth = width(fullRow[0]!);
      const header = filters.element().parentElement!;
      const controls = Array.from(header.querySelectorAll(":scope > button"));
      expect(controls).toHaveLength(3);
      const headerRect = header.getBoundingClientRect();
      expect(headerRect.height).toBe(28);
      for (const button of header.querySelectorAll("button")) {
        const rect = button.getBoundingClientRect();
        expect(rect.top).toBeGreaterThanOrEqual(headerRect.top);
        expect(rect.bottom).toBeLessThanOrEqual(headerRect.bottom);
      }
      const fullHeight = height(fullRow[0]!);
      const left = fullRow[0]!.getBoundingClientRect().left;
      expect(fullWidth).toBeGreaterThan(60);
      expect(fullWidth).toBeLessThan(110);
      expect(new Set(fullRow.map((card) => card.getBoundingClientRect().left)).size).toBe(3);

      container.style.width = "172px";
      const filterRow = filters.element();
      expect(filterRow.scrollWidth).toBeGreaterThan(filterRow.clientWidth);
      expect(getComputedStyle(filterRow).scrollbarWidth).toBe("none");
      expect(header.getBoundingClientRect().height).toBe(28);
      container.style.width = "312px";

      await workFilter.click();
      await expect
        .element(roomCard)
        .toHaveAttribute(
          "title",
          workRoom.name + " · " + workBots.map(({ name }) => name).join("、"),
        );
      expect(cards()).toHaveLength(6);
      expect(labels()[0]).toBe("Alpha Bot · 等待审批");
      expect(labels().at(-1)).toBe("群聊 " + workRoom.name);
      for (const card of cards()) {
        expect(Math.abs(width(card) - fullWidth)).toBeLessThanOrEqual(2);
        expect(Math.abs(height(card) - fullHeight)).toBeLessThanOrEqual(2);
      }
      await expect.element(workFilter.getByRole("img")).not.toBeInTheDocument();
      await roomCard.click({ button: "right" });
      await page.getByRole("menuitem", { name: "群聊设置" }).click();
      const editRoom = page.getByRole("dialog", { name: "群聊设置" });
      await expect
        .element(editRoom.getByRole("button", { name: "删除", exact: true }))
        .toBeVisible();
      await editRoom.getByRole("button", { name: "取消", exact: true }).click();
      await roomCard.click({ button: "right" });
      await page.getByRole("menuitem", { name: "删除群聊…" }).click();
      await expect
        .element(editRoom.getByRole("button", { name: "确认删除", exact: true }))
        .toBeVisible();
      await editRoom.getByRole("button", { name: "取消", exact: true }).click();
      await screen.getByRole("button", { name: "Alpha Bot 操作" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Bot 设置" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "取消置顶" })).toBeVisible();
      await page.getByRole("menuitem", { name: "删除 Bot…" }).click();
      const deleteBot = page.getByRole("alertdialog", { name: "删除「Alpha Bot」？" });
      await expect.element(deleteBot.getByRole("button", { name: "确认删除 Bot" })).toBeVisible();
      await deleteBot.getByRole("button", { name: "取消", exact: true }).click();

      const create = screen.getByRole("button", { name: "新建", exact: true });
      for (const [item, dialog] of [
        ["新建 Bot", "新建 Bot"],
        ["新建群聊", "新建跨项目协作群"],
      ] as const) {
        await create.click();
        await page.getByRole("menuitem", { name: item, exact: true }).click();
        const form = page.getByRole("dialog", { name: dialog, exact: true });
        await expect
          .element(form.getByRole("combobox", { name: "所属领域" }))
          .toHaveTextContent(work.name);
        await form.getByRole("button", { name: "取消", exact: true }).click();
      }
      await screen.getByRole("button", { name: "更多 Bot 与群聊操作" }).click();
      await page.getByRole("menuitem", { name: "共享记忆与领域管理" }).click();
      const shared = page.getByRole("dialog", { name: "共享记忆与领域" });
      await expect.element(shared.getByRole("button", { name: "全局 (SHARED.md)" })).toBeVisible();
      await expect.element(shared.getByRole("button", { name: "新建领域" })).toBeVisible();
      const memory = shared.getByRole("textbox", { name: "全局共享记忆内容" });
      await memory.fill("尚未保存的记忆");
      await shared.getByRole("button", { name: "多机同步设置" }).click();
      const sync = page.getByRole("dialog", { name: "多机自动同步（Git）" });
      await expect.element(sync).toBeVisible();
      await sync.getByRole("button", { name: "关闭", exact: true }).click();
      await expect.element(memory).toHaveValue("尚未保存的记忆");
      await shared.getByRole("button", { name: "关闭", exact: true }).click();

      await personalFilter.click();
      await expect.element(screen.getByRole("button", { name: /^Beta Bot ·/ })).toBeVisible();
      expect(cards()).toHaveLength(1);
      expect(Math.abs(width(cards()[0]!) - fullWidth)).toBeLessThanOrEqual(2);
      expect(cards()[0]!.getBoundingClientRect().left).toBeCloseTo(left, 1);
      const dot = workFilter.getByRole("img", { name: "1 等待审批或回复，1 未读" });
      await expect.element(dot).toBeVisible();
      expect(width(dot.element())).toBe(5);
      await filters.getByRole("button", { name: secondSpace.name }).click();
      expect(cards()).toHaveLength(2);
      for (const card of cards()) expect(Math.abs(width(card) - fullWidth)).toBeLessThanOrEqual(2);
      await screen.getByRole("button", { name: "折叠 Bots 与群聊" }).click();
      expect(cards()).toHaveLength(0);
      expect(container.querySelectorAll("[data-bots-sidebar-header] > [role=img]")).toHaveLength(1);
      await screen.getByRole("button", { name: "展开 Bots 与群聊" }).click();
      await personalFilter.click();
    }
    {
      await using screen = await render(<RouterProvider router={makeRouter()} />, {
        router: false,
      });
      await expect
        .element(screen.getByRole("button", { name: personal.name, exact: true }))
        .toHaveAttribute("aria-pressed", "true");
    }
    sidebarSpaces = [work];
    await using screen = await render(<RouterProvider router={makeRouter()} />, { router: false });
    await expect
      .element(screen.getByRole("button", { name: "全部", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(JSON.parse(localStorage.getItem(prefsKey)!).activeSpaceId).toBeNull();
  } finally {
    style.remove();
    localStorage.removeItem(prefsKey);
    sidebarSpaces = [];
    sidebarBots = [bot];
    sidebarRooms = [demoRoom];
    await replaceShells(original);
  }
});

it("opens a Space memory search result and manages its metadata and Markdown", async () => {
  using styles = spaceTestStyles();
  sidebarSpaces = [workSpace, personalSpace];
  const root = createRootRoute({
    component: () => <YotileBotsSidebarSection searchQuery="跨机交付规则" />,
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  try {
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await screen.getByRole("listitem").filter({ hasText: "领域共享记忆" }).click();
    const dialog = page.getByRole("dialog", { name: "共享记忆与领域" });
    await expect
      .element(dialog.getByRole("button", { name: workSpace.name, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(dialog.getByRole("textbox", { name: "领域共享记忆内容" }))
      .toHaveValue(workSpace.content);
    await dialog.getByRole("textbox", { name: "领域名称" }).fill("发布规划");
    await dialog.getByRole("spinbutton", { name: "顺序" }).fill("4");
    await dialog.getByRole("textbox", { name: "领域共享记忆内容" }).fill("发布前校验");
    await dialog.getByRole("button", { name: "保存领域" }).click();
    expect(saveSpaceDoc).toHaveBeenCalledWith(workSpace.id, {
      name: "发布规划",
      order: 4,
      content: "发布前校验",
      color: workSpace.color,
      revision: workSpace.revision,
    });
    await dialog.getByRole("button", { name: "删除领域" }).click();
    const confirm = page.getByRole("alertdialog", { name: "删除「发布规划」？" });
    await expect.element(confirm.getByText(/不会删除 Bot 和群聊/)).toBeVisible();
    await confirm.getByRole("button", { name: "确认删除" }).click();
    expect(deleteSpaceDoc).toHaveBeenCalledWith(workSpace.id, "work-rev-2");
    await expect
      .element(dialog.getByRole("textbox", { name: "全局共享记忆内容" }))
      .toHaveValue("全局规则");
    await dialog.getByRole("button", { name: "新建领域" }).click();
    await dialog.getByRole("textbox", { name: "领域名称" }).fill("阅读计划");
    await dialog.getByRole("button", { name: "创建领域" }).click();
    expect(createSpaceDoc).toHaveBeenCalledWith({
      name: "阅读计划",
      color: "#6366f1",
      content: "",
    });
  } finally {
    sidebarSpaces = [];
    saveSpaceDoc.mockClear();
    deleteSpaceDoc.mockClear();
    createSpaceDoc.mockClear();
  }
});

it("keeps unsaved shared memory drafts on each tab until the dialog closes", async () => {
  using styles = spaceTestStyles();
  sidebarSpaces = [workSpace, personalSpace];
  const root = createRootRoute({
    component: () => <YotileBotsSidebarSection searchQuery="跨机交付规则" />,
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  try {
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const result = screen.getByRole("listitem").filter({ hasText: "领域共享记忆" });
    await result.click();
    const dialog = page.getByRole("dialog", { name: "共享记忆与领域" });
    const tab = (name: string) => dialog.getByRole("button", { name, exact: true });
    const content = dialog.getByRole("textbox", { name: "领域共享记忆内容" });
    const global = dialog.getByRole("textbox", { name: "全局共享记忆内容" });
    const name = dialog.getByRole("textbox", { name: "领域名称" });
    const color = dialog.getByLabelText("颜色");
    const order = dialog.getByRole("spinbutton", { name: "顺序" });
    await expect.element(content).toHaveValue(workSpace.content);
    await content.fill("交付草稿");
    await name.fill("交付元数据草稿");
    await color.fill("#123456");
    await order.fill("4");

    await tab("全局 (SHARED.md)").click();
    await expect.element(global).toHaveValue("全局规则");
    await global.fill("全局草稿");
    await tab("新建领域").click();
    await name.fill("阅读计划草稿");
    await content.fill("读书清单草稿");
    await color.fill("#aabbcc");
    await order.fill("8");
    await tab(personalSpace.name).click();
    await expect.element(content).toHaveValue(personalDoc.content);

    await tab(workSpace.name).click();
    await expect.element(content).toHaveValue("交付草稿");
    await expect.element(name).toHaveValue("交付元数据草稿");
    await expect.element(color).toHaveValue("#123456");
    await expect.element(order).toHaveValue(4);
    await tab("全局 (SHARED.md)").click();
    await expect.element(global).toHaveValue("全局草稿");
    const saveGlobal = tab("保存并同步全员");
    await saveGlobal.click();
    expect(saveGlobalDoc).toHaveBeenLastCalledWith({ content: "全局草稿", revision: "global-rev" });
    await expect.element(dialog).toBeVisible();
    await expect.element(saveGlobal).toBeDisabled();
    await tab(workSpace.name).click();
    await expect.element(content).toHaveValue("交付草稿");
    await tab("新建领域").click();
    await expect.element(content).toHaveValue("读书清单草稿");
    await expect.element(name).toHaveValue("阅读计划草稿");
    await expect.element(color).toHaveValue("#aabbcc");
    await expect.element(order).toHaveValue(8);

    await tab(workSpace.name).click();
    await content.fill(workSpace.content);
    await name.fill(workSpace.name);
    await color.fill(workSpace.color);
    await order.fill(String(workSpace.order));
    await tab("全局 (SHARED.md)").click();
    await global.fill("全局第二次保存");
    await saveGlobal.click();
    expect(saveGlobalDoc).toHaveBeenLastCalledWith({ content: "全局第二次保存", revision: "global-rev-2" });
    await expect.element(dialog).toBeVisible();
    await tab("新建领域").click();
    await expect.element(content).toHaveValue("读书清单草稿");

    await tab("关闭").click();
    await result.click();
    await expect.element(content).toHaveValue(workSpace.content);
    await expect.element(name).toHaveValue(workSpace.name);
    await tab("新建领域").click();
    await tab("全局 (SHARED.md)").click();
    await expect.element(global).toHaveValue("全局规则");
    await global.fill("仅保存全局草稿");
    await saveGlobal.click();
    await expect.element(dialog).not.toBeInTheDocument();
  } finally {
    sidebarSpaces = [];
    saveGlobalDoc.mockClear();
  }
});

it("reloads the latest Space content and revision after a conflict", async () => {
  using styles = spaceTestStyles();
  sidebarSpaces = [workSpace];
  const latest = { ...workSpace, content: "对端的新内容", revision: "remote-rev" };
  const close = vi.fn();
  try {
    await using _screen = await render(
      <SharedMemoryDialog open onOpenChange={close} initialSpaceId={workSpace.id} />,
    );
    const dialog = page.getByRole("dialog", { name: "共享记忆与领域" });
    const content = dialog.getByRole("textbox", { name: "领域共享记忆内容" });
    const save = dialog.getByRole("button", { name: "保存领域" });
    await expect.element(content).toHaveValue(workSpace.content);
    await content.fill("本机草稿");
    saveSpaceDoc.mockRejectedValueOnce(new BotRequestError("领域已更新", 409));
    await save.click();
    await expect.element(dialog.getByRole("alert")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "重新加载最新版本" })).toBeVisible();
    await expect.element(content).toHaveValue("本机草稿");
    await dialog.getByRole("button", { name: "全局 (SHARED.md)", exact: true }).click();
    await dialog.getByRole("button", { name: workSpace.name, exact: true }).click();

    getSpaceDoc.mockResolvedValueOnce(latest);
    await dialog.getByRole("button", { name: "重新加载最新版本" }).click();
    await expect.element(content).toHaveValue(latest.content);
    await expect.element(save).toBeDisabled();
    await content.fill("基于最新版本的修改");
    await save.click();
    expect(saveSpaceDoc).toHaveBeenLastCalledWith(workSpace.id, expect.objectContaining({
      content: "基于最新版本的修改",
      revision: latest.revision,
    }));
  } finally {
    sidebarSpaces = [];
    getSpaceDoc.mockClear();
    saveSpaceDoc.mockClear();
  }
});

it("keeps a deleted Space's draft copyable after a catalog refresh", async () => {
  using styles = spaceTestStyles();
  sidebarSpaces = [workSpace];
  const editor = () => <SharedMemoryDialog open onOpenChange={() => {}} initialSpaceId={workSpace.id} />;
  try {
    await using screen = await render(editor());
    const dialog = page.getByRole("dialog", { name: "共享记忆与领域" });
    const content = dialog.getByRole("textbox", { name: "领域共享记忆内容" });
    await expect.element(content).toHaveValue(workSpace.content);
    await content.fill("领域被删除之前的草稿");
    sidebarSpaces = [];
    await screen.rerender(editor());

    await expect.element(dialog.getByText(/此领域已不存在/)).toBeVisible();
    await expect.element(dialog.getByRole("textbox", { name: "领域名称" })).not.toBeInTheDocument();
    await expect.element(dialog.getByRole("button", { name: "保存领域" })).not.toBeInTheDocument();
    await expect.element(dialog.getByRole("button", { name: "删除领域" })).not.toBeInTheDocument();
    const draft = dialog.getByRole("textbox", { name: "已删除领域的草稿（可复制）" });
    await expect.element(draft).toHaveValue("领域被删除之前的草稿");
    await expect.element(draft).toHaveAttribute("readonly");
    await dialog.getByRole("button", { name: "全局 (SHARED.md)", exact: true }).click();
    await expect.element(dialog.getByRole("textbox", { name: "全局共享记忆内容" })).toHaveValue(globalDoc.content);
    await dialog.getByRole("button", { name: workSpace.name + "（已删除）", exact: true }).click();
    await expect.element(draft).toHaveValue("领域被删除之前的草稿");
    await dialog.getByRole("button", { name: "新建领域", exact: true }).click();
    await expect.element(dialog.getByRole("button", { name: "创建领域", exact: true })).toBeVisible();
  } finally {
    sidebarSpaces = [];
  }
});

function stickerPixels(canvas: HTMLCanvasElement) {
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
  let mass = 0;
  let x = 0;
  let y = 0;
  const silhouette: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    const col = (i / 4) % width;
    const row = Math.floor(i / 4 / width);
    silhouette.push(data[i + 3]!);
    // Dark sticker ink in the center, excluding the outline and shadow.
    if (col < width * 0.2 || col > width * 0.8 || row < height * 0.24 || row > height * 0.76)
      continue;
    const weight = data[i + 3]! === 255 ? Math.max(0, 75 - data[i]!) : 0;
    mass += weight;
    x += weight * col;
    y += weight * row;
  }
  return { mass, x: x / mass, y: y / mass, silhouette };
}

it.each([false, true])("changes the sticker expression on the real card and header and projects the eyes toward the pointer (list=%s)", async (list) => {
  localStorage.setItem(sidebarPreferenceKey, JSON.stringify({ list }));
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  const stickerBot: Bot = {
    ...bot,
    color: "#8b5cf6",
    icon: "plush:nuage",
    avatarAppearance: { material: "sticker", expression: "smile", view: "side" },
  };
  const originalBots = sidebarBots;
  const originalSessions = [...sessions];
  const pointerAway = () => commands.resetPointer();
  const reducedMotion = (value: "reduce" | "no-preference") =>
    cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  sidebarBots = [stickerBot];
  try {
    await reducedMotion("no-preference");
    await replaceShells([shell(main, bot.name)]);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <RouterProvider router={botNavigationRouter(main, stickerBot)} />
      </AppAtomRegistryProvider>,
      { router: false },
    );
    const card = screen.getByRole("button", { name: /Demo Bot ·/ });
    const header = screen.getByRole("button", { name: "Demo Bot", exact: true });
    await expect.element(card).toBeVisible();
    await expect.element(header).toBeVisible();
    const views = await Promise.all(
      [card, header].map(async (target) => {
        const button = target.element();
        const canvas = button.querySelector("canvas")!;
        await expect.poll(() => stickerPixels(canvas).mass).toBeGreaterThan(0);
        return { target, button, canvas, poster: canvas.toDataURL() };
      }),
    );
    expect(views.map(({ canvas }) => canvas.clientWidth)).toEqual([list ? 38 : 32, 20]);
    const { drawStickerPoster } = await import("./stickerRendering");
    for (const { target, button, canvas, poster } of views) {
      const sibling = views.find((view) => view.canvas !== canvas)!;
      const face = () => stickerPixels(canvas);
      const resting = face();
      const position = canvas.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const x = position.left - rect.left + position.width / 2;
      const y = position.top - rect.top + position.height / 2;
      const reach = position.width * 0.45;
      const hover = (x: number, y: number) => target.hover({ position: { x, y } });

      // Start off-avatar: the sidebar label and the header name both wake up the sticker.
      await hover(
        target === card ? rect.width / 2 : rect.width - 5,
        target === card ? rect.height - 6 : y,
      );
      await expect.poll(() => face().mass).toBeGreaterThan(resting.mass * 1.4);
      await hover(x - reach, y);
      // The list label is far to the right. Compare settled poses, not intermediate frames.
      const settled = async () => {
        await expect
          .poll(async () => {
            const before = canvas.toDataURL();
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            return canvas.toDataURL() === before;
          })
          .toBe(true);
      };
      await expect.poll(() => face().x).toBeLessThan(canvas.width * 0.45);
      await settled();
      const left = face();
      await hover(x + reach, y);
      await expect.poll(() => face().x).toBeGreaterThan(left.x + canvas.width * 0.085);
      const right = face();
      await hover(x, y - reach);
      await expect.poll(() => face().y).toBeLessThan(canvas.height * 0.465);
      await settled();
      const up = face();
      await hover(x, y + reach);
      await expect.poll(() => face().y).toBeGreaterThan(up.y + canvas.height * 0.04);
      // The fold shader makes a small edge correction to keep the paper clear of the eyes.
      const changedEdge = right.silhouette.filter(
        (alpha, i) => Math.abs(alpha - left.silhouette[i]!) > 8,
      );
      expect(changedEdge.length).toBeLessThan(canvas.width);
      expect(getComputedStyle(canvas).transform).toBe("none");
      expect(sibling.canvas.toDataURL()).toBe(sibling.poster);

      await pointerAway();
      expect(canvas.toDataURL()).toBe(poster);
      await hover(x, y);
      await expect.poll(() => face().mass).toBeGreaterThan(resting.mass * 1.4);

      // Replace the active shell without unmounting the focused avatar or moving the pointer.
      await hover(x + reach, y);
      const size = canvas.clientWidth;
      for (const [kind, fields, state, expression] of [
        ["运行中", { remoteWorking: true }, "work", "focus"],
        ["等待审批", { hasPendingApprovals: true }, "listen", "curious"],
        ["等待回复", { hasPendingUserInput: true }, "listen", "curious"],
      ] as const) {
        await replaceShells([{ ...shell(main, bot.name), ...fields }]);
        await expect.element(card).toHaveAccessibleName("Demo Bot · " + kind);
        const expected = drawStickerPoster(
          document,
          {
            shape: "cloud",
            color: "#8b5cf6",
            state,
            expression,
            view: "auto",
          },
          size,
          canvas.width,
        )!.toDataURL();
        await expect.poll(() => canvas.toDataURL()).toBe(expected);
        await hover(x - reach, y);
        expect(canvas.toDataURL()).toBe(expected);
      }
      await replaceShells([shell(main, bot.name)]);
      await expect.poll(() => canvas.toDataURL()).toBe(poster);
      await pointerAway();
      await hover(x, y);
      await expect.poll(() => face().mass).toBeGreaterThan(resting.mass * 1.4);
      await hover(x + reach, y - reach);
      await pointerAway();
      expect(canvas.toDataURL()).toBe(poster);
    }

    const headerView = views[1]!;
    await header.hover();
    await expect.poll(() => headerView.canvas.toDataURL()).not.toBe(headerView.poster);
    await reducedMotion("reduce");
    await expect.poll(() => headerView.canvas.toDataURL()).toBe(headerView.poster);
    for (const { target, canvas, poster } of views) {
      await pointerAway();
      await target.hover();
      expect(canvas.toDataURL()).toBe(poster);
    }
  } finally {
    localStorage.removeItem(sidebarPreferenceKey);
    await pointerAway();
    sidebarBots = originalBots;
    await replaceShells(originalSessions);
    await reducedMotion("no-preference");
  }
});

// Read the centers of the plush eye pads from their projected SVG matrices, not their
// painted area: eyelids change that area during a blink without changing the aim.
function plushEyes(avatar: HTMLElement) {
  const groups = [...avatar.querySelectorAll<SVGGElement>('g[transform^="translate("]')];
  const pads = groups.filter((g) => g.getAttribute("transform")!.includes(" matrix("));
  return pads
    .filter((g) => !g.closest("mask"))
    .map((g) => {
      const m = new DOMMatrix(g.getAttribute("transform")!.match(/matrix\([^)]*\)/)![0]);
      return { x: m.e, y: m.f };
    });
}

it.each([false, true])("follows the real card and title pointer with plush eyes only while the thread is idle (list=%s)", async (list) => {
  localStorage.setItem(sidebarPreferenceKey, JSON.stringify({ list }));
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  // Choose an open-eyed hover face, while the production engine still blinks normally.
  using random = vi.spyOn(Math, "random").mockReturnValue(0.25);
  const originalBots = sidebarBots;
  const originalSessions = [...sessions];
  const pointerAway = () => commands.resetPointer();
  const reducedMotion = (value: "reduce" | "no-preference") =>
    cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  const plushBot: Bot = {
    ...bot,
    icon: "plush:nuage",
    color: "#8b5cf6",
    avatarAppearance: { material: "plush", expression: "smile" },
  };
  sidebarBots = [plushBot];
  try {
    await reducedMotion("no-preference");
    await replaceShells([shell(main, bot.name)]);
    // The fixture supplies a router with the actual sidebar card and title button.
    await using screen = await render(
      <AppAtomRegistryProvider>
        <RouterProvider router={botNavigationRouter(main, plushBot)} />
      </AppAtomRegistryProvider>,
      { router: false },
    );
    const card = screen.getByRole("button", { name: /Demo Bot ·/ });
    const header = screen.getByRole("button", { name: "Demo Bot", exact: true });
    await expect.element(card).toBeVisible();
    await expect.element(header).toBeVisible();
    const views = [card, header].map((target) => ({
      target,
      avatar: target.element().querySelector<HTMLElement>("[data-plush-state]")!,
    }));
    expect(views.map(({ avatar }) => avatar.clientWidth)).toEqual([list ? 38 : 32, 20]);
    for (const { target, avatar } of views) {
      const other = views.find((view) => view.avatar !== avatar)!.avatar;
      await expect.poll(() => plushEyes(avatar).length).toBe(2);
      await expect.poll(() => plushEyes(other).length).toBe(2);
      const rest = plushEyes(avatar);
      const distance = (base: typeof rest, eyes: typeof rest) =>
        Math.max(...base.map(({ x, y }, i) => Math.hypot(x - eyes[i]!.x, y - eyes[i]!.y)));
      const rect = target.element().getBoundingClientRect();
      const bounds = avatar.getBoundingClientRect();
      const x = bounds.left - rect.left + bounds.width / 2;
      const y = bounds.top - rect.top + bounds.height / 2;
      const reach = bounds.width * 0.45;
      const hover = (x: number, y: number) => cdp().send("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: rect.left + x, y: rect.top + y,
      });
      const mid = (axis: "x" | "y") => {
        const eyes = plushEyes(avatar);
        return eyes.length === 2 ? (eyes[0]![axis] + eyes[1]![axis]) / 2 : NaN;
      };
      const expression = () => avatar.dataset.plushExpression;
      const pose = () => avatar.dataset.plushState;
      await pointerAway();
      random.mockReturnValue(0.25);
      await hover(rect.width - 5, target === card ? rect.height - 6 : y);
      await expect.poll(expression).toMatch(/^(surpris|excite|attentif|curieux)$/);
      await hover(x - reach, y);
      await expect.poll(() => mid("x")).toBeLessThan(-10);
      const left = mid("x");
      const still = plushEyes(other);
      await hover(x + reach, y);
      await expect.poll(() => mid("x")).toBeGreaterThan(left + 24);
      await hover(x, y - reach);
      await expect.poll(() => mid("y")).toBeLessThan(-20);
      const up = mid("y");
      await hover(x, y + reach);
      await expect.poll(() => mid("y")).toBeGreaterThan(up + 20);
      // The engine can finish a settling frame after an asset loads, independent of gaze.
      expect(other.dataset.plushExpression).toBe("heureux");
      expect(distance(still, plushEyes(other))).toBeLessThan(4);
      await pointerAway();
      await expect.poll(expression).toBe("heureux");
      await expect.poll(() => distance(rest, plushEyes(avatar))).toBeLessThan(5);
      await hover(x + reach, y);
      await expect.poll(expression).toMatch(/^(surpris|excite|attentif|curieux)$/);
      await expect.poll(() => mid("x")).toBeGreaterThan(12);
      for (const [label, fields, state] of [
        ["运行中", { remoteWorking: true }, "thinking"],
        ["等待审批", { remoteWorking: true, hasPendingApprovals: true }, "notify"],
        ["等待回复", { remoteWorking: true, hasPendingUserInput: true }, "notify"],
      ] as const) {
        await replaceShells([{ ...shell(main, bot.name), ...fields }]);
        await expect.element(card).toHaveAccessibleName("Demo Bot · " + label);
        await expect.poll(pose).toBe(state);
        await hover(x - reach, y);
        expect(pose()).toBe(state);
        expect(expression()).toBe(state === "thinking" ? "attentif" : "curieux");
      }
      await replaceShells([shell(main, bot.name)]);
      await expect.poll(expression).toBe("heureux");
      await pointerAway();
      random.mockReturnValue(0);
      await hover(x + reach, y);
      await expect.poll(pose).toBe("wink");
      await expect.poll(() => mid("x")).toBeGreaterThan(12);
      await pointerAway();
      await expect.poll(pose).toBe("idle");
      random.mockReturnValue(0.25);
      await hover(x + reach, y);
      await expect.poll(expression).not.toBe("heureux");
      await reducedMotion("reduce");
      await expect.poll(expression).toBe("heureux");
      await pointerAway();
      await hover(x - reach, y);
      expect(expression()).toBe("heureux");
      await pointerAway();
      await reducedMotion("no-preference");
    }
    await header.hover();
    const detached = views[1]!.avatar;
    await expect.poll(() => detached.dataset.plushExpression).not.toBe("heureux");
    await screen.unmount();
    expect(detached.querySelector("svg")).toBeNull();
  } finally {
    localStorage.removeItem(sidebarPreferenceKey);
    await pointerAway();
    sidebarBots = originalBots;
    await replaceShells(originalSessions);
    await reducedMotion("no-preference");
  }
}, 30_000);

it("previews the sticker face and view on create and exports the same choices to PNG", async () => {
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  using styles = { [Symbol.dispose]: () => style.remove() };
  const created = vi.fn(async (_bot: Bot) => {});
  await using _screen = await render(
    <CreateBot environmentId={env} close={() => {}} created={created} />,
  );
  const dialog = page.getByRole("dialog", { name: "新建 Bot" });
  await expect
    .element(dialog.getByRole("button", { name: "毛绒" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(dialog.getByRole("group", { name: "待机视线" })).not.toBeInTheDocument();
  const faces = dialog.getByRole("group", { name: "待机表情" });
  const views = dialog.getByRole("group", { name: "待机视线" });
  await expect.element(faces.getByRole("radio", { name: "自动" })).toBeChecked();
  await dialog.getByRole("button", { name: "贴纸" }).click();
  await views.getByRole("radio", { name: "正视" }).click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(views.getByRole("radio", { name: "右上" })).toBeChecked();
  await faces.getByRole("radio", { name: "开心" }).click();
  await expect.element(faces.getByRole("radio", { name: "开心" })).toBeChecked();
  const { drawStickerPoster } = await import("./stickerRendering");
  for (const option of [
    dialog.getByRole("button", { name: /^形象 / }).first(),
    faces.getByRole("radio", { name: "开心" }),
    views.getByRole("radio", { name: "右上" }),
  ]) {
    const preview = option.element().closest("button, label")!.querySelector("canvas")!;
    const size = preview.clientWidth;
    const poster = drawStickerPoster(
      document,
      {
        shape: "circle",
        color: "#d64550",
        expression: "smile",
        view: "up",
        state: "idle",
      },
      size,
      Math.round(size * Math.min(2, devicePixelRatio)),
    )!.toDataURL();
    await expect.poll(() => preview.toDataURL()).toBe(poster);
    await option.hover();
    expect(preview.toDataURL()).toBe(poster);
  }
  const previews = (group: Element, attr: string) =>
    [...group.querySelectorAll("canvas")].map((canvas) => canvas.getAttribute(attr));
  expect(previews(faces.element(), "data-sticker-view")).toEqual(Array(5).fill("up"));
  expect(previews(views.element(), "data-sticker-expression")).toEqual(Array(4).fill("smile"));
  const canvas = dialog
    .getByRole("region", { name: "头像外观" })
    .element()
    .querySelector("canvas")!;
  expect(canvas.dataset.stickerExpression).toBe("smile");
  expect(canvas.dataset.stickerView).toBe("up");
  const context = canvas.getContext("2d")!;
  await expect
    .poll(() => context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3])
    .toBe(255);
  await dialog.getByRole("textbox", { name: "名称" }).fill("贴纸样例");
  await dialog.getByRole("button", { name: "创建 Bot" }).click();
  await expect.poll(() => created.mock.calls.length).toBe(1);
  const saved = created.mock.calls[0]![0] as Bot & { avatarImage: AvatarImage };
  expect(saved.icon).toBe("plush:cercle");
  expect(saved.avatarAppearance).toEqual({ material: "sticker", expression: "smile", view: "up" });
  const exported = saved.avatarImage;
  expect(exported?.mime).toBe("image/png");
  await page.viewport(320, 680);
  for (const group of [faces, views]) {
    const row = group.element();
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(320);
  }
  await expect.element(dialog.getByRole("button", { name: "创建 Bot" })).toBeInViewport();
  await page.viewport(1240, 900);
  const image = new Image();
  image.src = `data:image/png;base64,${exported!.data}`;
  await image.decode();
  expect([image.naturalWidth, image.naturalHeight]).toEqual([256, 256]);
  await dialog.getByRole("button", { name: "毛绒" }).click();
  await expect.element(dialog.getByRole("group", { name: "待机视线" })).not.toBeInTheDocument();
  await expect.element(faces.getByRole("radio", { name: "开心" })).toBeChecked();
});

it("uses a shared sticker device for dense avatars and redraws the selected face after work or approval", async () => {
  const appearance = {
    material: "sticker",
    expression: "smile",
    view: "side",
  } satisfies AvatarAppearance;
  const group = (status: BotStatusKind) => (
    <div>
      {Array.from({ length: 20 }, (_, index) => (
        <Avatar
          key={index}
          icon="plush:nuage"
          appearance={appearance}
          color="#8b5cf6"
          size={28}
          status={status}
        />
      ))}
    </div>
  );
  await using screen = await render(group("idle"));
  const canvas = screen.container.querySelector("canvas")!;
  const ctx = canvas.getContext("2d")!;
  await expect
    .poll(() => ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3])
    .toBe(255);
  const idle = canvas.toDataURL();
  expect(screen.container.querySelectorAll('canvas[data-sticker-view="side"]')).toHaveLength(20);
  await screen.rerender(group("running"));
  await expect.poll(() => canvas.toDataURL()).not.toBe(idle);
  const working = canvas.toDataURL();
  expect(canvas.dataset.stickerState).toBe("work");
  await screen.rerender(group("approval"));
  await expect.poll(() => canvas.toDataURL()).not.toBe(working);
  expect(canvas.dataset.stickerState).toBe("listen");
  await screen.rerender(group("idle"));
  await expect.poll(() => canvas.toDataURL()).toBe(idle);
});

it("renders and saves the default model when an older daemon sends an options map", async () => {
  saveBotProfile.mockClear();
  const legacyModel = {
    instanceId: "codex",
    model: "fixture-reasoning-model",
    options: { reasoningEffort: "high", serviceTier: "priority" },
  };
  await using screen = await render(
    <Editor
      bot={{ ...bot, defaultModel: legacyModel as unknown as NonNullable<Bot["defaultModel"]> }}
      environmentId={modelSettingsEnv}
      root="/fixture"
      spaces={[]}
      close={() => {}}
      deleted={() => {}}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "High", exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "保存", exact: true }).click();
  await expect
    .poll(() => saveBotProfile.mock.calls.at(-1)?.[0].defaultModel)
    .toEqual({
      instanceId: legacyModel.instanceId,
      model: legacyModel.model,
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "priority" },
      ],
    });
});

it("reopens a saved sticker in settings and resets the view when switching back to plush", async () => {
  saveBotProfile.mockClear();
  await using screen = await render(
    <Editor
      bot={{
        ...bot,
        projectId: null,
        threadId: null,
        icon: "plush:nuage",
        avatarAppearance: { material: "sticker", expression: "curious", view: "side" },
      }}
      environmentId={env}
      root="/fixture"
      spaces={[]}
      close={() => {}}
      deleted={() => {}}
    />,
  );
  const picker = screen.getByRole("region", { name: "头像外观" });
  const customize = picker.getByRole("button", { name: "自定义头像" });
  await expect.element(customize).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("textbox", { name: "人设与指令" })).toBeVisible();
  await customize.click();
  const faces = picker.getByRole("group", { name: "待机表情" });
  const views = picker.getByRole("group", { name: "待机视线" });
  await expect.element(faces.getByRole("radio", { name: "好奇" })).toBeChecked();
  await expect.element(views.getByRole("radio", { name: "左侧" })).toBeChecked();
  await screen.getByRole("textbox", { name: "名称" }).fill("改名，不替换导出头像");
  await screen.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => saveBotProfile.mock.calls.length).toBe(1);
  expect(saveBotProfile.mock.calls[0]![0]).not.toHaveProperty("avatarImage");
  await picker.getByRole("button", { name: "毛绒" }).click();
  await expect.element(picker.getByRole("group", { name: "待机视线" })).not.toBeInTheDocument();
  await picker.getByRole("button", { name: "贴纸" }).click();
  await expect.element(views.getByRole("radio", { name: "左侧" })).toBeChecked();
  await picker.getByRole("button", { name: "毛绒" }).click();
  await faces.getByRole("radio", { name: "自动" }).click();
  await screen.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => saveBotProfile.mock.calls.length).toBe(2);
  expect(saveBotProfile.mock.calls[1]![0].avatarAppearance).toBeNull();
  expect(saveBotProfile.mock.calls[1]![0].avatarImage?.mime).toBe("image/png");
});

it("falls back to a plush preview when WebGL2 is blocked", async () => {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  try {
    const owner = iframe.contentDocument!;
    const prototype = (iframe.contentWindow as Window & typeof globalThis).HTMLCanvasElement
      .prototype;
    // The iframe has its own cached device; leave the rest of the browser tests' context untouched.
    const getContext = vi.spyOn(prototype, "getContext").mockReturnValue(null);
    await using screen = await render(
      <Avatar icon="plush:cercle" color="#d64550" appearance={{ material: "sticker" }} size={64} />,
      { container: owner.body.appendChild(owner.createElement("div")), router: false },
    );
    await expect
      .poll(() => screen.container.querySelector("[data-sticker-fallback] svg") !== null)
      .toBe(true);
    expect(getContext).toHaveBeenCalledWith("webgl2", expect.any(Object));
  } finally {
    iframe.remove();
  }
});
