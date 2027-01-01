import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { type AgentToolsList } from "@t3tools/contracts/agentTools";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import appStyles from "~/index.css?inline";
import { BotRequestError } from "./client";
import { Skills } from "./Skills";

const bot = { id: "bot", dir: "/fixture/bot", projectId: ProjectId.make("bot-project") };
const environmentId = EnvironmentId.make("local");
const original =
  '---\nname: bot-chat-healthcheck\ndescription: "检查对话轨迹"\n---\n\n# 对话体检\n';
const initialSettings = () => ({
  ...DEFAULT_SERVER_SETTINGS,
  disabledSkills: ["openai-docs"],
  projectSettingsOverrides: {
    [bot.projectId]: { defaultAutoPull: true, disabledSkills: { "openai-docs": false } },
  },
});
const fixtures = vi.hoisted(() => ({
  request: vi.fn(),
  write: vi.fn(),
  scan: vi.fn(),
  doc: { content: "", revision: "r1" },
}));
const settingsAtom = Atom.make<ServerSettings>(initialSettings());
vi.mock(import("./client"), async (load) => ({ ...(await load()), request: fixtures.request }));
vi.mock(import("~/state/server"), async (load) => ({
  ...(await load()),
  serverEnvironment: {
    toolsList: () => toolsAtom,
    settingsValueAtom: () => settingsAtom,
    providersValueAtom: () => providerAtom,
    updateSettings: { permissionAtom: () => permissionAtom },
    refreshProviders: {},
  } as unknown as typeof import("~/state/server").serverEnvironment,
}));
vi.mock(import("~/state/use-atom-command"), () => ({ useAtomCommand: () => fixtures.write }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (load) => ({
  ...(await load()),
  runAtomCommand: async <A,>(_registry: unknown, _command: unknown, target: unknown) =>
    AsyncResult.success((await fixtures.scan(target)) as A),
}));
const skillPath = ".agents/skills/bot-chat-healthcheck/SKILL.md";
const workspaceSkills = [
  { name: "bot-chat-healthcheck", path: bot.dir + "/" + skillPath, enabled: true },
  { name: "openai-docs", path: "/fixture/global/openai-docs/SKILL.md", enabled: true },
  { name: "agently-mail", path: "/fixture/global/agently-mail/SKILL.md", enabled: true },
];
const providerAtom = Atom.make([
  {
    instanceId: "codex",
    enabled: true,
    installed: true,
    skills: [],
    workspaceSnapshots: [
      {
        cwd: bot.dir,
        skills: [],
      },
    ],
  },
  {
    instanceId: "another-provider",
    enabled: true,
    installed: true,
    skills: [],
    workspaceSnapshots: [],
  },
]);
const permissionAtom = Atom.make(true);
const tools: AgentToolsList = {
  mcpServers: [],
  skills: [
    {
      name: "bot-chat-healthcheck",
      description: "检查对话轨迹",
      providers: [],
      settingsEnabled: true,
      enabled: true,
    },
    {
      name: "openai-docs",
      description: "查询开发文档",
      providers: [],
      settingsEnabled: true,
      enabled: true,
    },
    {
      name: "agently-mail",
      description: "查询邮件",
      providers: [],
      settingsEnabled: true,
      enabled: true,
    },
  ],
};
const toolsAtom = Atom.make(AsyncResult.success(tools));

beforeEach(() => {
  appAtomRegistry.set(settingsAtom, initialSettings());
  fixtures.scan
    .mockReset()
    .mockImplementation(async ({ input }: { input: { instanceId: string; cwd: string } }) => ({
      providers: [
        {
          instanceId: input.instanceId,
          workspaceSnapshots: [
            { cwd: input.cwd, skills: input.instanceId === "codex" ? workspaceSkills : [] },
          ],
        },
      ],
    }));
  fixtures.doc = { content: original, revision: "r1" };
  fixtures.request
    .mockReset()
    .mockImplementation(async (url: string, method?: string, body?: typeof fixtures.doc) => {
      const { pathname, searchParams } = new URL(url, "http://fixture");
      if (pathname.endsWith("/files"))
        return {
          entries: [
            { name: "bot-chat-healthcheck", kind: "directory" },
            { name: "support-folder", kind: "directory" },
            { name: "linked-folder", kind: "link" },
          ],
        };
      if (searchParams.get("path") !== skillPath) throw new BotRequestError("路径不存在", 404);
      if (method === "PUT" && body) {
        if (body.revision !== fixtures.doc.revision)
          throw new BotRequestError("文件已改变，请重新打开", 409);
        fixtures.doc = { content: body.content, revision: "r2" };
      }
      return fixtures.doc;
    });
  fixtures.write
    .mockReset()
    .mockImplementation(
      async (value: { input: { patch: Pick<ServerSettings, "projectSettingsOverrides"> } }) => {
        appAtomRegistry.set(settingsAtom, { ...initialSettings(), ...value.input.patch });
        return { _tag: "Success", value: {} };
      },
    );
});

async function mountSkills() {
  const container = document.createElement("div");
  container.style.cssText = "max-width: 768px; margin: 0 auto; padding: 24px 20px;";
  return render(
    <AppAtomRegistryProvider>
      <style>{appStyles}</style>
      <Skills bot={bot} environmentId={environmentId} />
    </AppAtomRegistryProvider>,
    { container },
  );
}

it("keeps the list in place and saves an existing skill from a modal", async () => {
  await using screen = await mountSkills();
  const details = screen.getByRole("button", { name: "Details for bot-chat-healthcheck" });
  await expect.element(details).toBeVisible();
  await expect.element(screen.getByText("Detected on this device")).toBeVisible();
  expect(fixtures.scan.mock.calls.map(([target]) => target.input.instanceId).sort()).toEqual([
    "another-provider",
    "codex",
  ]);
  const device = screen.getByRole("button", { name: /Inherited from device/ });
  await expect.element(device).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("support-folder")).not.toBeInTheDocument();
  const search = screen.getByRole("searchbox", { name: "Search skills" });
  await search.fill("对话轨迹");
  await expect.element(details).toBeVisible();
  await details.click();
  const dialog = page.getByRole("dialog", { name: "bot-chat-healthcheck" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/# 对话体检/)).toBeVisible();
  expect(screen.container.contains(dialog.element())).toBe(false);
  await dialog.getByRole("button", { name: "Edit skill" }).click();
  const edited = original + "\n回归验收\n";
  await dialog.getByRole("textbox", { name: "SKILL.md contents" }).fill(edited);
  await dialog.getByRole("button", { name: "Save skill" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(search).toHaveValue("对话轨迹");
  await expect.element(details).toHaveFocus();
  expect(fixtures.doc.content).toBe(edited);
  expect(fixtures.request).toHaveBeenCalledWith(expect.stringContaining("/file?"), "PUT", {
    revision: "r1",
    content: edited,
  });
});

it("reports missing scan results as unavailable and puts the search icon inside the control", async () => {
  fixtures.scan.mockResolvedValue({ providers: [] });
  await using screen = await mountSkills();
  await expect.element(screen.getByText("Detection status unavailable")).toBeVisible();
  await expect.element(screen.getByText("Undetected on this device")).not.toBeInTheDocument();
  const search = screen.getByRole("searchbox", { name: "Search skills" });
  const group = search.element().closest('[data-slot="input-group"]');
  const icon = group?.querySelector('[data-slot="input-group-addon"] svg');
  expect(icon).toBeInstanceOf(SVGElement);
  const box = icon!.getBoundingClientRect();
  expect(box.width).toBeGreaterThan(0);
  expect(
    group?.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
  ).toBe(true);
});

it("filters device overrides, preserves unrelated settings and closes a device detail in place", async () => {
  await using screen = await mountSkills();
  const device = screen.getByRole("button", { name: /Inherited from device/ });
  await expect.element(device).toHaveAttribute("aria-expanded", "false");
  const owned = screen.getByRole("button", { name: "Details for bot-chat-healthcheck" });
  await expect.element(owned).toBeVisible();
  await device.click();
  await expect.element(screen.getByText("agently-mail")).toBeVisible();
  await screen.getByRole("button", { name: "Show overrides only" }).click();
  await expect.element(device).toHaveAttribute("aria-expanded", "true");
  await expect.element(owned).toBeVisible();
  await expect.element(screen.getByText("agently-mail")).not.toBeInTheDocument();
  const details = screen.getByRole("button", { name: "Details for openai-docs" });
  await details.click();
  const dialog = page.getByRole("dialog", { name: "openai-docs" });
  await expect.element(dialog.getByText("查询开发文档")).toBeVisible();
  await dialog.getByRole("combobox", { name: "openai-docs on this device" }).click();
  await page.getByRole("option", { name: /Inherit default/ }).click();
  expect(fixtures.write).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        projectSettingsOverrides: {
          [bot.projectId]: { defaultAutoPull: true, disabledSkills: {} },
        },
      },
    },
  });
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByText("No device overrides")).toBeVisible();
  await expect.element(owned).toBeVisible();
});

it("keeps the draft after a concurrent file edit and confirms discarding it", async () => {
  await using screen = await mountSkills();
  await screen.getByRole("button", { name: "Details for bot-chat-healthcheck" }).click();
  const dialog = page.getByRole("dialog", { name: "bot-chat-healthcheck" });
  await dialog.getByRole("button", { name: "Edit skill" }).click();
  await dialog.getByRole("textbox", { name: "SKILL.md contents" }).fill("本地草稿");
  fixtures.doc = { content: original + "另一端的更新", revision: "remote" };
  await dialog.getByRole("button", { name: "Save skill" }).click();
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("文件已改变，请重新打开");
  await expect
    .element(dialog.getByRole("textbox", { name: "SKILL.md contents" }))
    .toHaveValue("本地草稿");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog.getByText("Discard unsaved changes?")).toBeVisible();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(fixtures.doc.content).toContain("另一端的更新");
});
