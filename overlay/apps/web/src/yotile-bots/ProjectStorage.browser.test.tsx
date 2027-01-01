import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_ID, PROJECT_ID, installFakeEnvironment, threadWithHistory, type FakeDriver } from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { stubGlobal } from "../../test/render";
import { autoPairLocalDevice, refreshBots } from "./client";
import type { FocusSelection, ThreadFocus } from "./threadFocus";
import appStyles from "~/index.css?inline";
import { setYotileLocaleOverrideForTests } from "./i18n";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"), import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

beforeEach(async () => {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1440, 900);
  localStorage.removeItem("chat_thread_sidebar_open");
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = appStyles;
  return async () => { style.remove(); await page.viewport(previous.width, previous.height); };
});

const botId = "11111111-1111-4111-8111-111111111111";
const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const oldId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const deviceId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const revisionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const privateThread = threadWithHistory("storage-private", 1);
const ongoingThread = { ...threadWithHistory("storage-ongoing", 1), title: "正在讨论的旧窗口" };
const project = { id: projectId, name: "项目甲", ownerBotId: botId, permission: "owner", status: "active", botId, spaceId: null,
  description: "项目资料", slug: "alpha", aliases: [], collaborators: [], resources: [] };
const paths = { focus: "/bots/" + botId + "/thread-focus",
  revoke: "/bots/storage/devices/" + deviceId + "/revoke", rollback: "/bots/revisions/" + revisionId + "/rollback" };
const btn = (name: string) => page.getByRole("button", { name, exact: true });
const threadRoute = (id: string) => "/" + ENVIRONMENT_ID + "/" + id;

function serve({ archivedOnly = false, waitForProjects, failProjects = false }: {
  archivedOnly?: boolean;
  waitForProjects?: Promise<void>;
  failProjects?: boolean;
} = {}) {
  const original = globalThis.fetch;
  const calls: { path: string; method: string; body: unknown }[] = [];
  const collaborator = { ...project, id: "99999999-9999-4999-8999-999999999999", name: "项目乙",
    ownerBotId: "88888888-8888-4888-8888-888888888888", permission: "read" };
  const archived = { ...project, id: oldId, name: "项目丙", status: "archived" };
  const projects = archivedOnly ? [archived] : [project, collaborator, archived];
  let revoked = false, rolledBack = false;
  let focusError: { status: number; code?: string } | undefined;
  const focuses = new Map<string, ThreadFocus>();
  function setFocus(threadId: ThreadId, selection: FocusSelection, accessible = true) {
    const focus: ThreadFocus = {
      hostId: deviceId, botId, environmentId: ENVIRONMENT_ID, threadId,
      mode: selection.mode, projectId: selection.mode === "project" ? selection.projectId : null,
      version: (focuses.get(threadId)?.version ?? 0) + 1, updatedAt: Date.now(), updatedBy: deviceId,
      ...(selection.mode === "project" ? { accessible, projectName: accessible ? project.name : null } : {}),
    };
    focuses.set(threadId, focus);
    return focus;
  }
  const bot = () => ({ id: botId, name: "相位三 Bot", dir: "/fixture/bot", color: "#6366f1", icon: "🤖", projects: [],
    environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: privateThread.id,
    instructions: "", memory: "## Pinned\n\n## Learned\n", revision: "bot-v1" });
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const fetch: typeof original = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const path = url.pathname;
    if (!path.startsWith("/bots")) return original(input, init);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    if (path === "/bots") return json({ root: "/fixture", storageMode: "hub", spaces: [], bots: [bot()] });
    if (path === "/bots/device/challenge") return json({ nonce: crypto.randomUUID() });
    if (path === "/bots/device/auto-pair" || path === "/bots/device/session") return json({ id: deviceId, botIds: [botId] });
    if (path === "/bots/" + botId) return json(bot());
    if (path === paths.focus) {
      if (method === "GET") return json({ hostId: deviceId, focuses: [...focuses.values()] });
      if (focusError) return json({ error: "fixture error", code: focusError.code }, focusError.status);
      return json(setFocus(body.threadId, body));
    }
    if (path === "/bots/projects") {
      await waitForProjects;
      if (failProjects) return json({ error: "fixture error" }, 503);
      return json({ projects, writesEnabled: true, sync: { enabled: false } });
    }
    const detail = projects.find(({ id }) => path === "/bots/projects/" + id);
    if (detail) return json(detail);
    if (path === "/bots/storage/overview") return json({ mode: "hub", sqliteVersion: "3.54.0", fts5: true, degraded: false, readOnly: false,
      sseOnline: true, hubUrl: "http://127.0.0.1:28426", hubDeviceId: "test-hub", counts: { bots: 7, active_bots: 6, projects: 16, memory_entries: 474, hub_devices: 3, active_hub_devices: revoked ? 0 : 1 },
      backups: { latestAt: 1_800_000_000_000, count: 2, keep: 14 }, snapshot: { configured: true, remoteState: "pushed", commit: "abc123def4567890abc123def4567890abc123def" } });
    if (path === "/bots/storage/devices") return json({ devices: [
      { id: deviceId, label: "测试设备", can_write: 1, version: revoked ? 8 : 7,
        created_at: 1_800_000_000_000, revoked_at: revoked ? 1_800_000_000_001 : null },
      { id: oldId, label: "旧设备", can_write: 0, version: 2, created_at: 1_800_000_000_000, revoked_at: 1_800_000_000_001 },
    ] });
    if (path === paths.revoke) { revoked = true; return json({ revoked }); }
    if (path === "/bots/storage/snapshot") return json({ ok: true });
    if (path === "/bots/revisions") {
      const older = url.searchParams.has("before");
      const revisions = [{ id: revisionId, transaction_id: "fixture-tx", actor: "device:tester", entity: "documents",
        operation: "update", created_at: 1_800_000_000_000,
        summary: "_projects/" + projectId + (older ? "/memory/older.md" : "/MEMORY.md"), targetName: "项目甲", previewable: !rolledBack }];
      if (!url.searchParams.has("contentOnly")) revisions.unshift({ ...revisions[0]!, id: oldId, entity: "host_bindings", previewable: false });
      return json({ nextBefore: older ? null : 19, revisions });
    }
    if (path === "/bots/revisions/" + revisionId + "/preview") return json({ path: "notes.md", current: "current text", previous: "previous text",
      expectedRevision: 20, canRollback: !rolledBack });
    if (path === paths.rollback) { rolledBack = true; return json({ revision: 21 }); }
    if (path === "/bots/rooms") return json({ rooms: [] });
    if (path === "/bots/sync") return json({ enabled: false });
    return json({ error: "fixture route absent" }, 404);
  };
  return {
    restore: stubGlobal("fetch", fetch), calls, setFocus,
    failFocus: (status: number, code?: string) => { focusError = { status, ...(code ? { code } : {}) }; },
  };
}

it("switches focus modes and shows project names in the unified session list", async () => {
  using _environment = installFakeEnvironment([privateThread, ongoingThread], { acceptCommands: true });
  const projectsReady = Promise.withResolvers<void>();
  const { calls, restore, failFocus } = serve({ waitForProjects: projectsReady.promise });
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using _app = await openApp(threadRoute(ongoingThread.id));
  const focusDialog = page.getByRole("dialog", { name: "项目焦点" });
  await btn("自动").click();
  const options = focusDialog.getByRole("region", { name: "指定项目" });
  await expect.element(options.getByRole("status")).toHaveTextContent("加载中…");
  projectsReady.resolve();
  await expect.element(options.getByRole("button", { name: "项目甲" })).toBeVisible();
  await expect.element(options.getByRole("status")).not.toBeInTheDocument();
  await expect.element(options.getByRole("button", { name: "项目丙" })).not.toBeInTheDocument();
  await expect.element(focusDialog.getByRole("button", { name: /自动识别/ })).toHaveAttribute("aria-pressed", "true");
  await focusDialog.getByRole("button", { name: /不关联项目/ }).click();
  await btn("不关联项目").click();
  await focusDialog.getByRole("button", { name: "项目甲", exact: true }).click();
  await expect.element(btn("项目甲")).toBeVisible();
  await btn("正在讨论的旧窗口").click();
  const switcher = page.getByRole("dialog");
  const selected = switcher.getByRole("button", { name: /正在讨论的旧窗口/ });
  await expect.element(selected).toHaveAttribute("aria-current", "page");
  await expect.element(selected.getByText("项目甲", { exact: true })).toBeVisible();
  expect(calls.filter(({ path, method }) => path === paths.focus && method === "GET")).toHaveLength(1);
  await selected.click();
  await btn("项目甲").click();
  await expect.element(focusDialog.getByRole("button", { name: "项目甲", exact: true })).toHaveAttribute("aria-pressed", "true");
  await focusDialog.getByRole("button", { name: /自动识别/ }).click();
  await btn("自动").click();
  for (const [status, code, message] of [
    [403, undefined, /没有权限/],
    [503, "HUB_OFFLINE_READ_ONLY", /Hub 离线/],
  ] as const) {
    failFocus(status, code);
    await focusDialog.getByRole("button", { name: /不关联项目/ }).click();
    await expect.element(focusDialog.getByRole("alert").filter({ hasText: message })).toBeVisible();
  }
  expect(calls.filter(({ path }) => path === "/bots/projects")).toHaveLength(1);
  const target = { environmentId: ENVIRONMENT_ID, threadId: ongoingThread.id };
  expect(calls.filter(({ path, method }) => path === paths.focus && method === "PUT").map(({ body }) => body)).toEqual([
    { ...target, mode: "none", expectedVersion: 0 }, { ...target, mode: "project", projectId, expectedVersion: 1 },
    { ...target, mode: "auto", expectedVersion: 2 },
    ...Array.from({ length: 2 }, () => ({ ...target, mode: "none", expectedVersion: 3 })),
  ]);
});

it("clears an inaccessible project focus in the current session", async () => {
  using _environment = installFakeEnvironment([privateThread], { acceptCommands: true });
  const { calls, restore, setFocus } = serve({ archivedOnly: true });
  setFocus(privateThread.id, { mode: "project", projectId }, false);
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using app = await openApp(threadRoute(privateThread.id));
  await btn("项目已失权").click();
  const dialog = page.getByRole("dialog", { name: "项目焦点" });
  await expect.element(dialog.getByRole("region", { name: "指定项目" })).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: /自动识别/ }).click();
  await expect.element(btn("项目已失权")).not.toBeInTheDocument();
  await expect.element(btn("自动")).not.toBeInTheDocument();
  expect(app.router.state.location.pathname).toBe(threadRoute(privateThread.id));
  expect(calls.find(({ path, method }) => path === paths.focus && method === "PUT")?.body).toEqual({
    environmentId: ENVIRONMENT_ID, threadId: privateThread.id, mode: "auto", expectedVersion: 1,
  });
});

it("hides the header focus when there are no active projects or locked focus", async () => {
  using _environment = installFakeEnvironment([privateThread, ongoingThread]);
  const projectsReady = Promise.withResolvers<void>();
  const { restore } = serve({ archivedOnly: true, waitForProjects: projectsReady.promise });
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using _app = await openApp(threadRoute(ongoingThread.id));
  await expect.element(btn("自动")).toBeVisible();
  projectsReady.resolve();
  await expect.element(btn("自动")).not.toBeInTheDocument();
});

it("keeps the focus menu available when the project list fails", async () => {
  using _environment = installFakeEnvironment([privateThread]);
  const { restore } = serve({ failProjects: true });
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using _app = await openApp(threadRoute(privateThread.id));
  await btn("自动").click();
  const options = page.getByRole("region", { name: "指定项目" });
  await expect.element(options.getByRole("status")).toHaveTextContent("无法读取项目列表");
});

it("opens project details from cards without a new-session action", async () => {
  using _environment = installFakeEnvironment([privateThread]);
  const { restore } = serve();
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using app = await openApp("/yotile-bot/" + botId);
  await page.getByRole("tab", { name: "项目", exact: true }).click();
  const list = page.getByRole("list", { name: "项目列表" });
  for (const name of ["项目甲", "项目乙"]) {
    const card = list.getByRole("button", { name: new RegExp(name) });
    await expect.element(card).toBeVisible();
    await expect.element(list.getByRole("button", { name: "新建会话", exact: true })).not.toBeInTheDocument();
    await card.click();
    await expect.element(page.getByRole("heading", { name, exact: true })).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/yotile-bot/" + botId);
    await btn("返回项目列表").click();
  }
});

it("opens the storage tab from the sidebar and confirms snapshot, device revocation and document rollback", async () => {
  using _environment = installFakeEnvironment([privateThread]);
  const { calls, restore } = serve();
  using _fetch = restore;
  await autoPairLocalDevice();
  await refreshBots();
  await using app = await openApp(threadRoute(privateThread.id));
  await btn("更多 Bot 与群聊操作").click();
  await page.getByRole("menuitem", { name: "存储与多设备同步" }).click();
  await expect.element(page.getByRole("tab", { name: "存储与同步" })).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("button", { name: "旧版 Git 同步" })).not.toBeInTheDocument();
  expect(app.router.state.location.search).toMatchObject({ tab: "storage" });
  for (const name of ["存储与连接总览", "已接入设备"]) {
    await expect.element(page.getByRole("region", { name })).toBeVisible();
  }
  await expect.element(page.getByText("3.54.0")).toBeVisible();
  const overview = page.getByRole("region", { name: "存储与连接总览" });
  await expect.element(overview.getByRole("status")).toHaveTextContent("本机作为主库运行（test-hub） · 实时同步正常");
  for (const [label, value] of [["活跃助手", "6"], ["项目", "16"], ["记忆条目", "474"], ["有效设备", "1"]]) {
    expect(overview.getByText(label!, { exact: true }).element().nextElementSibling?.textContent).toBe(value);
  }
  await page.getByText("热备与快照").click();
  const clipboard = vi.fn(async (_value: string) => {});
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
  try {
    await expect.element(btn("复制完整快照提交号")).toHaveTextContent("abc123d");
    await btn("复制完整快照提交号").click();
    expect(clipboard).toHaveBeenCalledWith("abc123def4567890abc123def4567890abc123def");
  } finally {
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
  await expect.element(page.getByText("旧设备", { exact: true })).not.toBeVisible();
  await expect.element(page.getByText(/node scripts\/hub-device/)).not.toBeInTheDocument();
  await btn("接入新设备").click();
  await expect.element(page.getByText(/node scripts\/hub-device/)).toBeVisible();
  await btn("接入新设备").click();
  await btn("立即热备并推送只读快照").click();
  await btn("确认").click();
  await expect.poll(() => calls.find((row) => row.path === "/bots/storage/snapshot")?.body).toEqual({ confirmed: true });
  await btn("吊销 测试设备").click();
  expect(calls.some((row) => row.path === paths.revoke)).toBe(false);
  await btn("确认").click();
  await expect.element(page.getByText("当前没有已接入的有效设备。")).toBeVisible();
  await page.getByText("已吊销的历史设备 (2)").click();
  await expect.element(page.getByText("旧设备", { exact: true })).toBeVisible();
  await expect.element(page.getByText("测试设备", { exact: true })).toBeVisible();
  await page.getByText("修订历史与回滚").click();
  await expect.element(page.getByText("更新项目记忆", { exact: true })).toBeVisible();
  await expect.element(page.getByText("项目甲 · MEMORY.md", { exact: true })).toBeVisible();
  await expect.element(page.getByText(/host_bindings/)).not.toBeInTheDocument();
  const internal = page.getByRole("checkbox", { name: "显示系统内部记录" });
  await internal.click();
  await expect.element(page.getByText(/host_bindings/)).toBeVisible();
  await internal.click();
  await expect.element(page.getByText(/host_bindings/)).not.toBeInTheDocument();
  expect(calls.find((row) => row.path === paths.revoke)?.body).toEqual({ version: 7, confirmed: true });
  await btn("下一页").click();
  await expect.element(page.getByText(/older\.md/)).toBeVisible();
  await btn("上一页").click();
  await btn("预览差异").click();
  await expect.element(page.getByText("− current text")).toBeVisible();
  await expect.element(page.getByText("+ previous text")).toBeVisible();
  await btn("回滚此修订").click();
  expect(calls.some((row) => row.path === paths.rollback)).toBe(false);
  await btn("确认").click();
  await expect.poll(() => calls.find((row) => row.path === paths.rollback)?.body).toEqual({ expectedRevision: 20, confirmed: true });
});
