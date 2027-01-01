import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { page } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../test/render";
import { SidebarContent, SidebarGroup } from "~/components/ui/sidebar";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import appStyles from "~/index.css?inline";
import { EnginesPage, systemSettingsSearch } from "./EnginesPage";
import { Editor } from "./Editor";
import { Routines } from "./Routines";
import { YotileBotsSidebarSection } from "./SidebarSection";
import { autoPairLocalDevice, type EnginesStatus, type PipelineRunResult } from "./client";
import type { Routine } from "./routineTypes";
import { setYotileLocaleOverrideForTests } from "./i18n";

beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

beforeEach(() => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = appStyles;
  return () => style.remove();
});

const botId = "11111111-1111-4111-8111-111111111111";
const otherBot = "22222222-2222-4222-8222-222222222222";
const at = "2026-12-27T04:00:00.000Z";
const refreshedAt = "2026-12-27T05:00:00.000Z";
const sleepPath = "/bots/engines/memory-sleep";
const freezeId = "33333333-3333-4333-8333-333333333333";
const globalPath = "/bots/engines/pipelines/global";
const origin = "http://127.0.0.1:" + (import.meta.env.VITE_YOTILE_BOTS_PORT || "28426");
const report = [
  "# Yotile 磁盘巡检与待确认清单",
  "本机可用空间 40 GiB",
  "<em>原始报告文本</em>",
].join("\n");
const overview: EnginesStatus = {
  deviceId: "fixture-host",
  canManageHost: true,
  pipelinesEnabled: true,
  pipelinesGlobal: {
    enabled: true,
    intervalSeconds: 300,
    schedulerDeviceId: "other-fixture-host",
    isSchedulerHost: false,
    revision: "global-fixture-revision",
  },
  pipelines: [
    {
      botId,
      botName: "Planner",
      id: "feedback",
      projectName: "采集服务",
      adapter: "fixture-adapter",
      adapterLabel: "自定义反馈适配器",
      revision: "initial-revision",
      t3: { model: "fixture-model", baseRef: "main" },
      targets: [
        { role: "source", label: "来源", value: "示例反馈入口" },
        { role: "source", label: "来源", value: "示例补充入口" },
        { role: "destination", label: "外部目标", value: "tracker.example.invalid / demo" },
        { role: "scope", label: "绑定项目", value: "demo-repository" },
      ],
      bindings: [
        { label: "外部源地址", value: "https://feedback.example.invalid" },
        { label: "外部工作区 ID", value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        { label: "外部项目 ID", value: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      ],
      optionSchema: [
        { key: "source", label: "来源名称", type: "string", affectsIdentity: true },
        {
          key: "route",
          label: "路由",
          type: "select",
          options: [
            { value: "manual", label: "手动" },
            { value: "review", label: "复核" },
          ],
        },
        { key: "groupNames", label: "反馈来源", type: "stringList", affectsIdentity: true },
        { key: "keywords", label: "查重关键词组", type: "keywordGroups" },
      ],
      optionValues: {
        source: "示例反馈入口",
        route: "manual",
        groupNames: ["示例反馈入口", "示例补充入口"],
        keywords: [],
      },
      enabled: true,
      schedulerDeviceId: "fixture-host",
      isSchedulerHost: true,
      intervalSeconds: 300,
      running: false,
      stateOwnerMismatch: false,
      seenCount: 4,
      issueCount: 1,
      threadCount: 1,
      pendingCount: 0,
      lastRunAt: null,
      lastSeenAt: at,
      lastDryRunAt: refreshedAt,
      lastError: null,
    },
  ],
  diskCheck: {
    enabled: true,
    running: false,
    nextRunAt: at,
    schedule: { type: "weekly", weekday: 0, hour: 4, minute: 0 },
    cleanClosedRotatedLogs: false,
    canCleanLogs: true,
    reportScan: null,
    settings: {
      enabled: true,
      schedule: { type: "weekly", weekday: 0, hour: 4, minute: 0 },
      cleanClosedRotatedLogs: false,
      defaultCaches: true,
      thresholdGiB: 30,
      hysteresisGiB: 2,
      logRetentionDays: 7,
      duTimeoutSec: 15,
      extraWorktreeDirs: [],
      extraCachePaths: {},
    },
    lastReportAt: at,
    lastRun: null,
    lastScan: {
      startedAt: at,
      dryRun: false,
      availKib: 41_943_040,
      capacity: "60%",
      lowSpace: false,
      thresholdGiB: 30,
      cleanableLogs: { count: 2, bytes: 8192 },
      logOccupancyVerified: true,
      advisory: {
        worktrees: [
          {
            number: 1,
            path: "/Users/fixture/plain-value-unrelated-to-security-patterns",
            kib: 2048,
            branch: "feature/private-branch-example",
            dirtyCount: 2,
            ahead: 1,
            behind: 0,
            hasUpstream: true,
            upstreamGone: false,
            busy: true,
            locked: false,
            orphan: false,
            kind: "worktree",
          },
          {
            number: 2,
            path: "~/.t3/worktrees/demo/smaller",
            kib: 512,
            branch: "main",
            dirtyCount: 0,
            ahead: 0,
            behind: 0,
            hasUpstream: true,
            upstreamGone: false,
            busy: false,
            locked: false,
            orphan: false,
            kind: "worktree",
          },
        ],
        worktreeCount: 2,
        caches: [{ number: 1, key: "private-cache-example", path: "~/demo-cache", kib: 1024 }],
        cacheCount: 1,
      },
    },
  },
  memorySleep: {
    enabled: true,
    dailyTime: "03:00",
    sleeping: false,
    isPrimaryHost: true,
    primaryDeviceId: "fixture-host",
    batches: [
      {
        id: "batch-1",
        startedAt: at,
        finishedAt: refreshedAt,
        trigger: "scheduled",
        totalTargets: 2,
        succeededCount: 1,
        failedCount: 1,
        archivedTotal: 3,
        items: [
          {
            id: "sleep-1",
            botId,
            botName: "Planner",
            projectId: null,
            projectName: null,
            status: "succeeded",
            examined: 5,
            archivedCount: 3,
            error: null,
          },
          {
            id: "sleep-2",
            botId: otherBot,
            botName: "风帆",
            projectId: "fixture-project",
            projectName: "样例项目",
            status: "failed",
            examined: 2,
            archivedCount: 0,
            error: "示例整理错误",
          },
        ],
      },
    ],
    recentRuns: [
      {
        id: "sleep-1",
        botId,
        botName: "Planner",
        projectId: null,
        startedAt: at,
        status: "succeeded",
        trigger: "scheduled",
        archivedCount: 3,
      },
    ],
  },
};
const base = "/bots/maintenance/disk-check";
const pipeline = "/bots/" + botId + "/pipelines/feedback";
const routinePath = "/bots/" + botId + "/routines";
const routineId = "33333333-3333-4333-8333-333333333333";
const routineItem = routinePath + "/" + routineId;

function fixture(data = structuredClone(overview)) {
  let routine: Routine | undefined;
  const control: {
    status?: () => Response | Promise<Response>;
    storageConnection?: { sseOnline: boolean; degraded: boolean; readOnly: boolean };
    storageMode?: "hub";
    reportVersion?: string;
    interruptRun?: boolean;
    pairedId?: string;
  } = {};
  const requests: Array<{
    method: string;
    path: string;
    body: unknown;
    authorization: string | null;
  }> = [];
  const native = globalThis.fetch;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
      window.location.href,
    );
    if (url.origin !== origin) return native(input, init);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const authorization = new Headers(init?.headers).get("Authorization");
    const path = url.pathname;
    requests.push({ method, path, body, authorization });
    switch (method + " " + path) {
      case "POST /bots/device/auto-pair":
        return Response.json({
          id: control.pairedId ?? "paired-fixture",
          botIds: [botId, otherBot],
        });
      case "GET /bots/device/challenge":
        return Response.json({ nonce: "fixture-nonce" });
      case "GET /bots/device/session":
        return Response.json({ botIds: [botId, otherBot] });
      case "GET /bots":
        return Response.json({ root: "/fixture", bots: [], spaces: [] });
      case "GET /bots/storage/overview":
        return Response.json({ mode: control.storageMode ?? "agent", hubDeviceId: "mac-mini", hubUrl: "http://fixture",
          counts: { active_bots: 6, projects: 16, memory_entries: 474, active_hub_devices: 1 },
          sqliteVersion: "3.54", fts5: true, sseOnline: true, degraded: false, readOnly: false, ...control.storageConnection });
      case "GET /bots/storage/devices":
        return Response.json({ devices: [{ id: "review-laptop", label: "Review laptop", version: 1, can_write: 1, revoked_at: null }] });
      case "POST /bots/storage/snapshot":
        return Response.json({ ok: true });
      case "GET /bots/maintenance/cleanup":
        return Response.json({ host: data.deviceId, available: true, canManageHost: data.canManageHost,
          settings: { enabled: true, projects: [], batchLimit: 5 }, projects: [], candidates: [], items: [],
          estimatedBytes: 0, recovery: null, issues: [],
        });
      case "GET /bots/projects":
        return Response.json({ projects: [], writesEnabled: true, sync: {} });
      case "GET /bots/revisions":
        return Response.json({ revisions: [], nextBefore: null });
      case "GET /bots/rooms":
        return Response.json({ rooms: [] });
      case "GET /bots/sync":
        return Response.json({ enabled: false, state: "idle" });
      case "GET /bots/kernel/freezes":
        return data.freezes ? Response.json({ freezes: data.freezes }) : Response.json({}, { status: 404 });
      case "POST /bots/kernel/freezes/" + freezeId + "/resolve": {
        const freeze = data.freezes?.[0];
        data.freezes = [];
        return Response.json(freeze);
      }
      case "GET /bots/engines/status":
        data.routines = routine
          ? [
              {
                ...routine,
                botId,
                botName: "Planner",
                isSchedulerHost: routine.schedulerDeviceId === data.deviceId,
                hasPrecheck: Boolean(routine.precheck),
              },
            ]
          : [];
        return authorization
          ? (control.status?.() ?? Response.json(data))
          : Response.json({ error: "请先配对本机客户端" }, { status: 401 });
      case "GET " + routinePath:
        return Response.json({
          deviceId: data.deviceId,
          projects: [],
          precheckModules: ["fixture.mjs"],
          routines: routine ? [routine] : [],
        });
      case "POST " + routinePath:
        routine = {
          ...body,
          id: routineId,
          running: false,
          projectName: null,
          lastRun: null,
          recentRuns: [],
        };
        return Response.json(routine, { status: 201 });
      case "PATCH " + routineItem:
        routine = { ...routine!, ...body };
        return Response.json(routine);
      case "POST " + routineItem + "/run": {
        const lastRun = {
          id: "routine-run",
          startedAt: at,
          finishedAt: refreshedAt,
          status: "succeeded",
          summary: "巡检已完成",
          trigger: "manual",
          threadId: null,
          error: null,
        } as const;
        routine = { ...routine!, lastRun, recentRuns: [lastRun] };
        return Response.json({ runId: lastRun.id }, { status: 202 });
      }
      case "DELETE " + routineItem:
        routine = undefined;
        return new Response(null, { status: 204 });
      case "PATCH " + globalPath: {
        const schedule = data.pipelinesGlobal!;
        if (typeof body.intervalSeconds === "number")
          schedule.intervalSeconds = body.intervalSeconds;
        if (typeof body.schedulerToThisHost === "boolean") {
          schedule.isSchedulerHost = body.schedulerToThisHost;
          schedule.schedulerDeviceId = body.schedulerToThisHost ? data.deviceId : null;
        }
        const { enabled: _enabled, ...saved } = schedule;
        return Response.json({ ok: true, ...saved });
      }
      case "PATCH " + pipeline: {
        const item = data.pipelines[0]!;
        if (typeof body.enabled === "boolean") item.enabled = body.enabled;
        if (typeof body.intervalSeconds === "number") item.intervalSeconds = body.intervalSeconds;
        if (typeof body.projectName === "string") item.projectName = body.projectName;
        if (body.t3) Object.assign(item.t3, body.t3);
        if (body.options) {
          Object.assign(item.optionValues, body.options);
          if (body.options.source) item.targets[0]!.value = body.options.source;
        }
        return Response.json({ enabled: item.enabled });
      }
      case "POST " + pipeline + "/run":
        return Response.json({
          dryRun: body.dryRun,
          results: [
            {
              pipelineId: "feedback",
              observed: 4,
              batches: 2,
              issueCreations: 1,
              issueComments: 1,
              threads: 1,
              heldBatches: 0,
              skippedSeen: 0,
              truncated: false,
              recovered: false,
            },
          ],
        } satisfies PipelineRunResult);
      case "PATCH " + base: {
        const disk = data.diskCheck!;
        const { confirmed: _confirmed, ...settings } = body;
        Object.assign(disk.settings, settings);
        disk.enabled = disk.settings.enabled;
        disk.schedule = disk.settings.schedule;
        disk.cleanClosedRotatedLogs = disk.settings.cleanClosedRotatedLogs;
        disk.nextRunAt = disk.enabled ? at : null;
        return Response.json({ enabled: disk.enabled });
      }
      case "POST " + base + "/run": {
        const disk = data.diskCheck!;
        const clean = body.mode === "clean-logs";
        const startedAt = clean ? "2026-12-27T06:00:00.000Z" : refreshedAt;
        const runId = clean ? "fixture-clean-run" : "fixture-report-run";
        if (control.interruptRun) return Response.json({ accepted: true, runId, mode: body.mode });
        disk.lastRun = {
          runId,
          startedAt,
          finishedAt: startedAt,
          dryRun: false,
          mode: body.mode,
          outcome: "completed",
          deletedLogs: clean ? 2 : 0,
        };
        disk.lastScan = {
          ...structuredClone(overview.diskCheck!.lastScan!),
          startedAt,
          availKib: 12_582_912,
          capacity: "88%",
          lowSpace: true,
          cleanableLogs: clean ? { count: 0, bytes: 0 } : { count: 2, bytes: 8192 },
        };
        disk.lastReportAt = startedAt;
        disk.reportVersion = runId;
        disk.reportScan = { ...disk.lastScan, reportReference: "default" };
        return Response.json({ accepted: true, runId, mode: body.mode }, { status: 202 });
      }
      case "GET " + base + "/report":
        return Response.json({
          report: data.diskCheck?.reportVersion ? report : null,
          reportVersion: control.reportVersion ?? data.diskCheck?.reportVersion,
          generatedAt: data.diskCheck?.lastReportAt,
          reportScan: data.diskCheck?.reportScan,
        });
      case "PATCH " + sleepPath:
        data.memorySleep.dailyTime = body.dailyTime;
        return Response.json({ dailyTime: body.dailyTime });
      default:
        throw new Error("Unexpected fixture request " + method + " " + url.pathname);
    }
  };
  return { fetchStub: stubGlobal("fetch", mock), requests, control };
}

function mount(initialPath = "/", testEditor = false) {
  const root = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <div className="flex">
          <SidebarContent>
            <SidebarGroup>
              <YotileBotsSidebarSection />
            </SidebarGroup>
          </SidebarContent>
          <Outlet />
        </div>
      </AppAtomRegistryProvider>
    ),
  });
  const home = createRoute({ getParentRoute: () => root, path: "/", component: () => null });
  const engines = createRoute({
    getParentRoute: () => root,
    path: "/yotile-bots/engines",
    validateSearch: systemSettingsSearch,
    component: EnginesPage,
  });
  const routines = createRoute({
    getParentRoute: () => root,
    path: "/yotile-bot/$botId",
    validateSearch: (value: Record<string, unknown>): { routine?: string } =>
      typeof value.routine === "string" ? { routine: value.routine } : {},
    component: function RoutineRoute() {
      const search = useSearch({ strict: false });
      const navigate = routines.useNavigate();
      const id = useParams({ strict: false }).botId!;
      const props = {
        routineId: search.routine,
        clearRoutine: () => void navigate({ search: {}, replace: true }),
      };
      if (!testEditor)
        return (
          <Routines botId={id} thread={null} projectId={null} sessionIds={new Set()} {...props} />
        );
      return (
        <Editor
          bot={{
            id,
            name: "Planner",
            color: "#445566",
            dir: "/fixture",
            projects: [],
            environmentId: null,
            projectId: null,
            threadId: null,
            instructions: "",
            memory: "# Memory\n\n## Pinned\n\n## Learned\n",
            revision: "fixture",
          }}
          root="/fixture"
          spaces={[]}
          environmentId={EnvironmentId.make("local")}
          close={() => {}}
          deleted={() => {}}
          {...props}
        />
      );
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([home, engines, routines]),
    disableGlobalCatchBoundary: true,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  return { router, screen: render(<RouterProvider router={router} />, { router: false }) };
}

async function confirm(name: string) {
  await page
    .getByRole("alertdialog", { name })
    .getByRole("button", { name: "确认", exact: true })
    .click();
}

const enginesPath = "/yotile-bots/engines";
const diskPath = enginesPath + "?tab=disk";
const pipelinesPath = enginesPath + "?tab=pipelines";
const scanSettings = "排程与扫描设置";
it("reports live, polling and disconnected storage connections in the engines tab", async () => {
  const { fetchStub, control } = fixture();
  using _fetch = fetchStub;
  const mounted = mount(enginesPath);
  await using screen = await mounted.screen;
  await screen.getByRole("tab", { name: "存储与同步" }).click();
  const status = screen.getByRole("region", { name: "存储与连接总览" }).getByRole("status");
  await expect.element(status).toHaveTextContent("已实时连接到主库（mac-mini） · 读写正常");
  control.storageConnection = { sseOnline: false, degraded: false, readOnly: false };
  await screen.getByRole("button", { name: "刷新状态" }).click();
  await expect.element(status).toHaveTextContent("已连接到主库（mac-mini） · 轮询同步中 · 读写正常");
  control.storageConnection = { sseOnline: false, degraded: true, readOnly: true };
  await screen.getByRole("button", { name: "刷新状态" }).click();
  await expect.element(status).toHaveTextContent("与主库断连 · 本机只读缓存");
});

it("opens storage by URL and reveals backup and revision controls in English", async () => {
  setYotileLocaleOverrideForTests("en");
  const { fetchStub, control, requests } = fixture();
  control.storageMode = "hub";
  using _fetch = fetchStub;
  await using screen = await mount(enginesPath + "?tab=storage").screen;
  await expect.element(screen.getByRole("tab", { name: "Storage & Sync" })).toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByText("Review laptop")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Legacy Git Sync" })).not.toBeInTheDocument();
  const backup = screen.getByRole("button", { name: "Back Up and Push Read-Only Snapshot" });
  await expect.element(backup).not.toBeInTheDocument();
  await screen.getByText("Hot Backups & Snapshots").click();
  await backup.click();
  const dialog = page.getByRole("alertdialog", { name: "Back up and push a read-only snapshot now?" });
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect.poll(() => requests.find(({ path }) => path === "/bots/storage/snapshot")?.body).toEqual({ confirmed: true });
  await expect.element(screen.getByText("No revisions yet.")).not.toBeVisible();
  await screen.getByText("Revision History & Rollback").click();
  await expect.element(screen.getByText("No revisions yet.")).toBeVisible();
});

it("keeps Bot profile settings available with the avatar tools collapsed in English", async () => {
  setYotileLocaleOverrideForTests("en");
  const { fetchStub } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount("/yotile-bot/" + botId, true).screen;
  const customize = screen.getByRole("button", { name: "Customize Avatar" });
  await expect.element(customize).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("textbox", { name: "Instructions" })).toBeVisible();
  await expect.element(screen.getByText("Default model and permissions", { exact: true })).toBeVisible();
  await customize.click();
  await expect.element(screen.getByRole("button", { name: "Sticker", exact: true })).toBeVisible();
  await customize.click();
  await expect.element(customize).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("button", { name: "Delete Bot" })).toBeVisible();
});

const pipelineRegion = "外部反馈流水线";
const diskRegion = "磁盘与 T3 日志巡检";
const sleepRegion = "Memory Sleep 夜间整理";
const saveButton = { name: "保存设置" };
const closeButton = { name: "Close", exact: true };

it("opens the engine route from the sidebar and shows scheduling and separate run times", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  const { router, screen: mounted } = mount();
  await using screen = await mounted;
  await screen.getByRole("button", { name: "更多 Bot 与群聊操作" }).click();
  await page.getByRole("menuitem", { name: "系统设置" }).click();
  await expect.element(screen.getByText("当前主机 · fixture-host")).toBeVisible();
  expect(router.state.location.pathname).toBe(enginesPath);
  await expect.element(screen.getByRole("region", { name: "项目交付单" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("region", { name: sleepRegion }).getByText("本机负责整理")).toBeVisible();
  await expect.element(screen.getByRole("region", { name: pipelineRegion })).not.toBeInTheDocument();
  await screen.getByRole("tab", { name: "流水线" }).click();
  expect(router.state.location.search).toEqual({ tab: "pipelines" });
  const feedback = screen.getByRole("region", { name: pipelineRegion });
  await expect.element(feedback.getByText("采集服务")).toBeVisible();
  await expect.element(feedback.getByText("由其他主机调度")).toBeVisible();
  await expect.element(feedback.getByText(/^最近处理到 /)).toBeVisible();
  await expect.element(feedback.getByText(/^上次演练 /)).toBeVisible();
  await screen.getByRole("tab", { name: "磁盘与清理" }).click();
  expect(router.state.location.search).toEqual({ tab: "disk" });
  const disk = screen.getByRole("region", { name: diskRegion });
  await expect.element(disk.getByText("40.00 GiB / 60%")).toBeVisible();
  await screen.getByText(scanSettings).click();
  await expect.element(screen.getByText("每周日 04:00（主机时间）")).toBeVisible();
  const count = () => requests.filter(({ path }) => path === "/bots/engines/status").length;
  const before = count();
  await screen.getByRole("button", { name: "刷新" }).click();
  await expect.poll(count).toBeGreaterThan(before);
});

it("edits global scheduling through the shared endpoint with a revision", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(pipelinesPath).screen;
  await screen.getByRole("button", { name: "全局调度" }).click();
  const sheet = page.getByRole("dialog", { name: "全局调度" });
  await expect.element(sheet.getByText(/fixture-host.*other-fixture-host/)).toBeVisible();
  await sheet.getByLabelText("调度间隔（秒）", { exact: true }).fill("30");
  await sheet.getByRole("switch", { name: "本机负责定时调度" }).click();
  await sheet.getByRole("button", saveButton).click();
  await expect.element(sheet).not.toBeInTheDocument();
  await expect.element(screen.getByText("本机调度", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("每 30 秒")).toBeVisible();
  expect(
    requests.filter(({ method }) => method === "PATCH").map(({ path, body }) => [path, body]),
  ).toEqual([
    [
      globalPath,
      {
        intervalSeconds: 30,
        schedulerToThisHost: true,
        revision: "global-fixture-revision",
        confirmed: true,
      },
    ],
  ]);
});

it("edits multiple sources and advanced settings while external bindings stay read-only", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(pipelinesPath).screen;
  const feedback = screen.getByRole("region", { name: pipelineRegion });
  await expect.element(feedback.getByText("示例反馈入口")).toBeVisible();
  await expect.element(feedback.getByText("示例补充入口")).toBeVisible();
  await expect.element(feedback.getByText("tracker.example.invalid / demo")).toBeVisible();
  await feedback.getByRole("button", { name: "设置", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "流水线设置" });
  const bindings = sheet.getByRole("region", { name: "外部绑定信息" });
  await expect.element(bindings.getByText("https://feedback.example.invalid")).toBeVisible();
  await expect.element(bindings.getByText("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBeVisible();
  await expect.element(bindings.getByText("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).toBeVisible();
  await expect.element(bindings.getByRole("textbox")).not.toBeInTheDocument();
  await expect.element(sheet.getByLabelText("外部项目 ID")).not.toBeInTheDocument();
  await expect.element(sheet.getByLabelText("调度间隔（秒）")).not.toBeInTheDocument();
  await sheet.getByRole("switch", { name: "启用流水线调度" }).click();
  await sheet.getByRole("button", { name: "删除反馈来源 1" }).click();
  await sheet.getByRole("button", { name: "添加一项" }).click();
  await sheet.getByLabelText("反馈来源 2").fill("新增示例来源");
  await sheet.getByRole("button", { name: "添加关键词组" }).click();
  await sheet.getByLabelText("第 1 组关键词 1").fill("first");
  await sheet.getByRole("button", { name: "添加关键词", exact: true }).click();
  await sheet.getByLabelText("第 1 组关键词 2").fill("second");
  await sheet.getByRole("combobox", { name: "路由" }).click();
  await page.getByRole("option", { name: "复核" }).click();
  await expect.element(sheet.getByLabelText("执行模型")).not.toBeInTheDocument();
  await sheet.getByRole("button", { name: "高级执行设置" }).click();
  await sheet.getByLabelText("执行模型").fill("changed-model");
  await sheet.getByRole("button", saveButton).click();
  await expect.element(page.getByRole("alertdialog").getByText(/历史水位归属/)).toBeVisible();
  expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
  await confirm("确认更改巡检目标");
  await expect.element(sheet).not.toBeInTheDocument();
  await expect.element(feedback.getByText("单条已暂停")).toBeVisible();
  expect(
    requests.find(({ method, path }) => method === "PATCH" && path === pipeline)?.body,
  ).toEqual({
    confirmed: true,
    confirmIdentityChange: true,
    revision: "initial-revision",
    enabled: false,
    t3: { model: "changed-model" },
    options: {
      route: "review",
      groupNames: ["示例补充入口", "新增示例来源"],
      keywords: [["first", "second"]],
    },
  });
});

it("confirms live runs and keeps the dry-run result separate", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(pipelinesPath).screen;
  await screen.getByRole("button", { name: "只读演练" }).click();
  await expect.element(screen.getByText(/演练结果 · 收到 4 条反馈/)).toBeVisible();
  await screen.getByRole("button", { name: "立即运行" }).click();
  await page
    .getByRole("alertdialog", { name: "立即运行流水线" })
    .getByRole("button", { name: "取消" })
    .click();
  expect(requests.filter(({ path }) => path === pipeline + "/run")).toHaveLength(1);
  await screen.getByRole("button", { name: "立即运行" }).click();
  await confirm("立即运行流水线");
  await expect.element(screen.getByText(/运行结果 · 收到 4 条反馈/)).toBeVisible();
  await expect.element(screen.getByText(/演练结果 · 收到 4 条反馈/)).toBeVisible();
  const writes = requests.filter(({ path }) => path === pipeline + "/run");
  expect(writes.map(({ body }) => body)).toEqual([{ dryRun: true }, { dryRun: false }]);
  expect(writes.every(({ authorization }) => authorization?.startsWith("YotileDevice "))).toBe(
    true,
  );
});

it("scans while scheduling is paused, tabs through a single report and copies its versioned prompt", async () => {
  const { fetchStub } = fixture();
  using _fetch = fetchStub;
  const copied: string[] = [];
  using _clipboard = stubGlobal(
    "navigator",
    new Proxy(navigator, {
      get(target, key) {
        return key === "clipboard"
          ? {
              writeText: async (text: string) => {
                copied.push(text);
              },
            }
          : Reflect.get(target, key, target);
      },
    }),
  );
  await using screen = await mount(diskPath).screen;
  await screen.getByText(scanSettings).click();
  const toggle = screen.getByRole("switch", { name: "磁盘巡检排程" });
  await toggle.click();
  await confirm("暂停磁盘巡检");
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByText("磁盘巡检已暂停。", { exact: true })).toBeVisible();
  const sheet = page.getByRole("dialog", { name: "磁盘巡检报告" });
  await screen.getByRole("button", { name: "查看报告" }).click();
  await expect.element(sheet.getByText("暂无已保存的巡检报告。")).toBeVisible();
  await sheet.getByRole("button", closeButton).click();
  await screen.getByRole("button", { name: "立即扫描" }).click();
  await expect
    .element(sheet.getByRole("tab", { name: "Worktree (2)" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(sheet.getByText("未提交改动 2")).toBeVisible();
  await expect.element(sheet.getByText(/原始报告文本/)).not.toBeInTheDocument();
  await sheet.getByRole("tab", { name: "缓存与大目录 (1)" }).click();
  await expect.element(sheet.getByText("~/demo-cache")).toBeVisible();
  await expect.element(sheet.getByText("未提交改动 2")).not.toBeInTheDocument();
  await sheet.getByRole("tab", { name: "原始报告" }).click();
  await expect.element(sheet.getByText(/<em>原始报告文本<\/em>/)).toBeVisible();
  await expect.element(sheet.getByText("~/demo-cache")).not.toBeInTheDocument();
  await sheet.getByRole("button", { name: "复制清理提示词给 Bot / AI" }).click();
  await expect.element(sheet.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
  expect(copied[0]).toContain("报告版本：fixture-report-run");
  expect(copied[0]).toContain("扫描时间：" + refreshedAt);
  expect(copied[0]).toContain("主机 ID：fixture-host");
  expect(copied[0]).toContain("占用率 88%，低空间阈值 30 GiB");
  expect(copied[0]).toContain("~/.local/state/yotile-disk-report.txt");
  expect(copied[0]).toContain("worktree #1 · 2.0 MiB · dirty");
  expect(copied[0]).toContain("worktree #2 · 512 KiB · clean");
  expect(copied[0]).toContain("cache #1 · 1.0 MiB");
  expect(copied[0]).not.toMatch(
    /plain-value-unrelated|private-branch-example|private-cache-example|demo-cache|smaller/,
  );
  expect(copied[0]).toContain("严禁直接删除");
  expect(copied[0]).toContain("等我逐项确认后再执行");
  await sheet.getByRole("button", closeButton).click();
  await expect.element(screen.getByText("12.00 GiB / 88%")).toBeVisible();
});

it("blocks copy when the status and report versions disagree", async () => {
  const data = structuredClone(overview);
  const disk = data.diskCheck!;
  disk.reportVersion = "status-version";
  disk.reportScan = { ...disk.lastScan!, reportReference: "default" };
  const { fetchStub, control } = fixture(data);
  control.reportVersion = "different-report-version";
  using _fetch = fetchStub;
  await using screen = await mount(diskPath).screen;
  await screen.getByRole("button", { name: "查看报告" }).click();
  const sheet = page.getByRole("dialog", { name: "磁盘巡检报告" });
  const copy = sheet.getByRole("button", { name: "复制清理提示词给 Bot / AI" });
  await expect.element(sheet.getByText(/巡检报告已更新/)).toBeVisible();
  await expect.element(copy).toBeDisabled();
  data.diskCheck!.reportVersion = control.reportVersion;
  await sheet.getByRole("button", { name: "重新读取" }).click();
  await expect.element(copy).toBeEnabled();
});

it("confirms cleanup with candidate details and no internal option blocking it", async () => {
  const data = structuredClone(overview);
  Object.assign(data.diskCheck!, { allowHttpApply: false });
  const { fetchStub, requests } = fixture(data);
  using _fetch = fetchStub;
  await using screen = await mount(diskPath).screen;
  await screen.getByText(scanSettings).click();
  const clean = screen.getByRole("button", { name: "清理过期日志" });
  await clean.click();
  const dialog = page.getByRole("alertdialog", { name: "确认清理过期日志" });
  await expect.element(dialog.getByText(/候选文件 2 个，共 8 KiB，保留期 7 天/)).toBeVisible();
  await expect.element(dialog.getByText(/未被进程占用的轮转日志/)).toBeVisible();
  await expect.element(dialog.getByText(/代码与活跃日志会保留/)).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(requests.filter(({ path }) => path === base + "/run")).toHaveLength(0);
  await clean.click();
  await confirm("确认清理过期日志");
  await expect.element(screen.getByText(/上次清理了 2 个/)).toBeVisible();
  await expect.element(screen.getByText("当前没有可清理的过期日志。")).toBeVisible();
  await expect.element(clean).toBeDisabled();
  await expect.element(page.getByText(/allowHttpApply/)).not.toBeInTheDocument();
  expect(requests.filter(({ path }) => path === base + "/run").map(({ body }) => body)).toEqual([
    { mode: "clean-logs", confirmed: true },
  ]);
});

it.each(["canManageHost", "canCleanLogs"] as const)(
  "requires %s to clean logs even when candidates are available",
  async (capability) => {
    const data = structuredClone(overview);
    if (capability === "canManageHost") data.canManageHost = false;
    else data.diskCheck!.canCleanLogs = false;
    const { fetchStub } = fixture(data);
    using _fetch = fetchStub;
    await using screen = await mount(diskPath).screen;
    await screen.getByText(scanSettings).click();
    await expect.element(screen.getByRole("button", { name: "清理过期日志" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "查看报告" })).toBeEnabled();
  },
);

it("clears the running indicator when a requested run vanishes after a daemon restart", async () => {
  const data = structuredClone(overview);
  data.diskCheck!.lastRun = {
    runId: "old-fixture-run",
    startedAt: at,
    dryRun: false,
    outcome: "completed",
  };
  const { fetchStub, control } = fixture(data);
  control.interruptRun = true;
  using _fetch = fetchStub;
  await using screen = await mount(diskPath).screen;
  const scan = screen.getByRole("button", { name: "立即扫描" });
  await scan.click();
  const sheet = page.getByRole("dialog", { name: "磁盘巡检报告" });
  await expect.element(sheet.getByText("巡检已中断，可以重新扫描。")).toBeVisible();
  await sheet.getByRole("button", closeButton).click();
  await expect.element(screen.getByText("巡检已中断，可以重新扫描。")).toBeVisible();
  await expect.element(scan).toBeEnabled();
});

it("saves visual directory rows and a disk schedule", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(diskPath).screen;
  const edit = screen.getByRole("button", { name: "编辑扫描设置" });
  await expect.element(edit).not.toBeInTheDocument();
  await screen.getByText(scanSettings).click();
  await edit.click();
  const sheet = page.getByRole("dialog", { name: "磁盘巡检设置" });
  await sheet.getByRole("combobox", { name: "排程类型" }).click();
  await page.getByRole("option", { name: "固定间隔" }).click();
  await sheet.getByLabelText("间隔（小时）", { exact: true }).fill("6");
  await sheet.getByRole("button", { name: "添加 Worktree 目录" }).click();
  await sheet.getByLabelText("Worktree 目录 1", { exact: true }).fill("~/demo-worktrees");
  await sheet.getByRole("button", { name: "添加缓存目录" }).click();
  await sheet.getByLabelText("缓存名称 1").fill("unused");
  await sheet.getByRole("button", { name: "添加缓存目录" }).click();
  await sheet.getByLabelText("缓存名称 2").fill("demo");
  await sheet.getByLabelText("缓存路径 2").fill("~/cache=demo");
  await sheet.getByRole("button", { name: "删除缓存目录 1" }).click();
  await sheet.getByRole("button", saveButton).click();
  await expect.element(screen.getByText("每 6 小时")).toBeVisible();
  expect(requests.find(({ method, path }) => method === "PATCH" && path === base)?.body).toEqual({
    confirmed: true,
    schedule: { type: "interval", intervalHours: 6 },
    extraCachePaths: { demo: "~/cache=demo" },
    extraWorktreeDirs: ["~/demo-worktrees"],
  });
});

it("expands and collapses Memory Sleep batch details and saves the daily time", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(enginesPath).screen;
  const sleep = screen.getByRole("region", { name: sleepRegion });
  const batch = sleep.getByRole("button", { name: /定时 · 2 个目标 · 归档 3 条.*失败 1/ });
  const details = sleep.getByRole("list", { name: "批次整理明细" });
  await expect.element(details).not.toBeInTheDocument();
  await batch.click();
  await expect.element(details.getByText("Planner")).toBeVisible();
  await expect.element(details.getByText("样例项目")).toBeVisible();
  await expect.element(details.getByText("检查 5 条 · 归档 3 条")).toBeVisible();
  await expect.element(details.getByText("示例整理错误")).toBeVisible();
  await batch.click();
  await expect.element(batch).toHaveAttribute("aria-expanded", "false");
  await expect.element(details).not.toBeInTheDocument();
  await sleep.getByRole("button", { name: "设置" }).click();
  const sheet = page.getByRole("dialog", { name: "夜间整理设置" });
  await sheet.getByLabelText("每日整理时间（本机时间）").fill("04:25");
  await sheet.getByRole("button", saveButton).click();
  await expect.element(sleep.getByText("每天 04:25（主机时间）")).toBeVisible();
  expect(
    requests.find(({ method, path }) => method === "PATCH" && path === sleepPath)?.body,
  ).toEqual({ dailyTime: "04:25", confirmed: true });
});

it("shows configuration guidance and supports legacy Memory Sleep history", async () => {
  const data = structuredClone(overview);
  data.pipelines = [];
  data.pipelinesGlobal = null;
  data.diskCheck = null;
  delete data.memorySleep.batches;
  const { fetchStub } = fixture(data);
  using _fetch = fetchStub;
  await using screen = await mount(enginesPath).screen;
  const sleep = screen.getByRole("region", { name: sleepRegion });
  await sleep.getByRole("button", { name: /定时 · 1 个目标 · 归档 3 条/ }).click();
  await expect.element(sleep.getByText("Planner")).toBeVisible();
  await screen.getByRole("tab", { name: "流水线" }).click();
  await expect.element(screen.getByText("尚未配置流水线。")).toBeVisible();
  await expect.element(screen.getByText("~/.yotile/pipeline-adapters/")).toBeVisible();
  await screen.getByRole("tab", { name: "磁盘与清理" }).click();
  await expect.element(screen.getByText(/请在本机维护配置中启用磁盘巡检/)).toBeVisible();
});

it("keeps the Routines section mounted through loading and a failed refresh", async () => {
  const { fetchStub, control } = fixture();
  using _fetch = fetchStub;
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  control.status = async () => {
    await pending;
    return Response.json({ error: "示例连接中断" }, { status: 503 });
  };
  const { router, screen: mounted } = mount("/yotile-bot/" + otherBot);
  await using screen = await mounted;
  const list = screen.getByRole("region", { name: pipelineRegion });
  await expect.element(list.getByText("正在读取后台引擎…")).toBeVisible();
  release?.();
  await expect.element(list.getByText(/无法读取后台引擎.*示例连接中断/)).toBeVisible();
  delete control.status;
  await list.getByRole("button", { name: "刷新" }).click();
  await expect.element(list.getByText("这个 Bot 暂无绑定流水线。")).toBeVisible();
  await router.navigate({ to: "/yotile-bot/$botId", params: { botId } });
  await expect.element(list.getByText("采集服务")).toBeVisible();
  await expect.element(list.getByRole("button", { name: "设置" })).toBeVisible();
  await list.getByRole("link", { name: "前往系统设置" }).click();
  await expect
    .element(screen.getByRole("heading", { name: "系统设置", exact: true }))
    .toBeVisible();
  expect(router.state.location.pathname).toBe(enginesPath);
});

it("keeps cached cards and an open settings draft when the status refresh fails", async () => {
  const { fetchStub, control, requests } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(pipelinesPath).screen;
  const feedback = screen.getByRole("region", { name: pipelineRegion });
  await expect.element(feedback.getByText("采集服务")).toBeVisible();
  const requestCount = () => requests.filter(({ path }) => path === "/bots/engines/status").length;
  const before = requestCount();
  const failed = Promise.withResolvers<Response>();
  control.status = () => failed.promise;
  await screen.getByRole("button", { name: "刷新" }).click();
  await expect.poll(requestCount).toBeGreaterThan(before);
  await feedback.getByRole("button", { name: "设置", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "流水线设置" });
  await sheet.getByLabelText("项目显示名").fill("示例草稿");
  failed.resolve(Response.json({ error: "示例连接中断" }, { status: 503 }));
  await expect.element(screen.getByText(/刷新失败，当前显示上次缓存数据/)).toBeVisible();
  await expect.element(sheet.getByLabelText("项目显示名")).toHaveValue("示例草稿");
  await sheet.getByRole("button", closeButton).click();
  await expect.element(feedback.getByText("采集服务")).toBeVisible();
  await screen.getByRole("tab", { name: "磁盘与清理" }).click();
  await expect
    .element(screen.getByRole("region", { name: diskRegion }).getByText("40.00 GiB / 60%"))
    .toBeVisible();
  await screen.getByRole("tab", { name: "概览与自动化" }).click();
  await expect.element(screen.getByRole("region", { name: sleepRegion })).toBeVisible();
});

it("discards cached cards and the open draft when pairing replaces the device identity", async () => {
  const { fetchStub, control } = fixture();
  using _fetch = fetchStub;
  await using screen = await mount(pipelinesPath).screen;
  const feedback = screen.getByRole("region", { name: pipelineRegion });
  await feedback.getByRole("button", { name: "设置", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "流水线设置" });
  await sheet.getByLabelText("项目显示名").fill("旧身份草稿");
  control.status = () => Response.json({ error: "示例连接中断" }, { status: 503 });
  control.pairedId = "replaced-paired-fixture";
  await autoPairLocalDevice();
  await expect.element(screen.getByText(/无法读取后台引擎.*示例连接中断/)).toBeVisible();
  await expect.element(sheet).not.toBeInTheDocument();
  await expect.element(feedback).not.toBeInTheDocument();
});

it("creates, edits and runs a Bot routine, then manages it from the engine overview", async () => {
  const { fetchStub, requests } = fixture();
  using _fetch = fetchStub;
  await autoPairLocalDevice();
  const { router, screen: mounted } = mount("/yotile-bot/" + botId, true);
  await using screen = await mounted;
  const scheduledTab = screen.getByRole("tab", { name: "定时" });
  await scheduledTab.click();
  const section = screen.getByRole("region", { name: "Bot 受控定时任务" });
  await expect.element(section).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "项目交付单" })).not.toBeInTheDocument();
  await section.getByRole("button", { name: "新建定时任务" }).click();
  const create = page.getByRole("dialog", { name: "新建定时任务" });
  await create.getByLabelText("名称", { exact: true }).fill("发布巡检");
  await create.getByRole("combobox", { name: "排程" }).click();
  await page.getByRole("option", { name: "间隔分钟" }).click();
  await create.getByLabelText("间隔（分钟）").fill("15");
  await create.getByRole("combobox", { name: "调度主机" }).click();
  await page.getByRole("option", { name: "本机（fixture-host）" }).click();
  await create.getByLabelText("任务指令").fill("检查本周发布记录并总结变化。");
  await create.getByRole("button", { name: "保存任务" }).click();
  await expect.element(section.getByText("每 15 分钟 / 本机（fixture-host）")).toBeVisible();
  await expect.element(section.getByText("Bot 私有记忆")).toBeVisible();
  await section.getByRole("button", { name: "编辑" }).click();
  const edit = page.getByRole("dialog", { name: "编辑定时任务" });
  await edit.getByLabelText("名称", { exact: true }).fill("发布回归巡检");
  await edit.getByRole("button", { name: "保存任务" }).click();
  const task = section.getByRole("article", { name: "发布回归巡检" });
  await task.getByRole("button", { name: "立即运行" }).click();
  await expect.element(task.getByText("巡检已完成")).toBeVisible();

  await router.navigate({ to: enginesPath });
  const all = screen.getByRole("region", { name: "Bot 定时任务", exact: true });
  const card = all.getByRole("article", { name: "发布回归巡检" });
  await expect.element(card.getByText("Planner")).toBeVisible();
  const toggle = card.getByRole("switch", { name: "发布回归巡检 启用" });
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await card.getByRole("button", { name: "立即运行" }).click();
  await expect
    .poll(() => requests.filter(({ path }) => path === routineItem + "/run").length)
    .toBe(2);
  await card.getByRole("link", { name: "编辑" }).click();
  await expect.element(edit.getByLabelText("名称", { exact: true })).toHaveValue("发布回归巡检");
  expect(router.state.location.search).toMatchObject({ routine: routineId });
  await edit.getByRole("button", { name: "取消" }).click();
  await expect.element(scheduledTab).toHaveAttribute("aria-selected", "true");
  await section
    .getByRole("article", { name: "发布回归巡检" })
    .getByRole("button", { name: "删除" })
    .click();
  await page
    .getByRole("alertdialog", { name: "删除定时任务" })
    .getByRole("button", { name: "确认删除" })
    .click();
  await expect.element(section.getByText("还没有 Bot 定时任务")).toBeVisible();
  await router.navigate({ to: enginesPath });
  await expect.element(all.getByText("还没有 Bot 定时任务")).toBeVisible();
  expect(
    requests
      .filter(({ path }) => path.startsWith(routinePath))
      .every(({ authorization }) => authorization?.startsWith("YotileDevice ")),
  ).toBe(true);
});


it("shows a sidebar badge and lets an operator confirm a one-time retry", async () => {
  const data = structuredClone(overview);
  data.freezes = [{ id: freezeId, code: "RECEIPT_UNCONFIRMED", detail: "无法核实 T3 投递回执", lastState: "dispatched", terminationPending: true,
    job: { kind: "routine", ownerId: botId, id: "report" }, at: Date.parse(at) }];
  const { fetchStub, requests } = fixture(data);
  using _fetch = fetchStub;
  const { screen: mounted } = mount();
  await using screen = await mounted;
  await expect.element(screen.getByLabelText("1 项任务已冻结")).toBeVisible();
  await screen.getByRole("button", { name: "更多 Bot 与群聊操作" }).click();
  await page.getByRole("menuitem", { name: /系统设置/ }).click();
  const panel = screen.getByRole("region", { name: "已冻结任务（Fail-Closed）" });
  await expect.element(panel.getByText("RECEIPT_UNCONFIRMED")).toBeVisible();
  const resolve = panel.getByRole("button", { name: "确认已核查并解封" });
  await expect.element(panel.getByText("等待确认旧 T3 运行已终止")).toBeVisible();
  await expect.element(resolve).toBeDisabled();
  data.freezes![0]!.terminationPending = false;
  window.dispatchEvent(new Event("yotile-kernel-freezes"));
  await expect.element(resolve).toBeEnabled();
  await panel.getByRole("combobox", { name: "解封后处理" }).selectOptions("retry_once");
  await resolve.click();
  await expect.element(panel).not.toBeInTheDocument();
  expect(requests.find(({ path }) => path.endsWith("/resolve"))?.body).toEqual({ confirmed: true, action: "retry_once" });
});
