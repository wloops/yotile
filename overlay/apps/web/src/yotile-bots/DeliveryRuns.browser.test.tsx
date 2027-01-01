import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import appStyles from "~/index.css?inline";
import { render, stubGlobal } from "../../test/render";
import { connectIdentity, disconnectIdentity } from "./client";
import { DeliveryRunsPanel } from "./DeliveryRunsPanel";
import { ProjectsPanel } from "./ProjectsPanel";
import type { DeliveryPolicy, DeliveryRun } from "./delivery";
import { setYotileLocaleOverrideForTests } from "./i18n";

const botId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const sha = "0123456789abcdef".repeat(2) + "12345678";
const policy: DeliveryPolicy = {
  enabled: true,
  tracker: { adapter: "sample-tracker", workspaceId: "workspace", projectId: "pilot" },
  baseRef: "origin/main",
  reviewPolicy: "always",
  checkCommands: ["pnpm test"],
  environments: [
    { id: "staging", name: "验收环境", hostId: "host-a", deployCommand: "./deploy staging" },
  ],
};
const project = {
  id: projectId,
  name: "数据采集",
  ownerBotId: botId,
  permission: "owner",
  status: "active",
  revision: "r1",
  aliases: [],
  slug: "collector",
  description: "",
  resources: [],
  collaborators: [],
  spaceId: null,
};
const issue = {
  issueRef: "DATA-17",
  issueTitle: "处理重复记录",
  issueUrl: "https://tracker.example.invalid/17",
  sourceKind: "manual" as const,
  highRisk: true,
  scopeSummary: "只改采集器",
  acceptanceCriteria: "重复记录归零",
};
const run: DeliveryRun = {
  ...issue,
  id: runId,
  projectId,
  ownerBotId: botId,
  trackerAdapter: "sample-tracker",
  version: 1,
  stage: "draft",
  branch: null,
  worktreePath: null,
  headCommitSha: null,
  checks: null,
  review: null,
  fixApproval: null,
  releaseApproval: null,
  completion: null,
  cancellation: null,
  writebacks: {},
  createdAt: 1,
  updatedAt: 1,
};
const projectPath = "/bots/projects/" + projectId;
const runPath = "/bots/delivery-runs/" + runId;
const token = "fixture-authorization-only-for-delivery";

beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

beforeEach(() => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = appStyles;
  return () => style.remove();
});

afterEach(() => disconnectIdentity(botId));

function fixture({
  owner = true,
  delivery = policy,
  initial,
}: { owner?: boolean; delivery?: DeliveryPolicy; initial?: DeliveryRun } = {}) {
  let currentProject = {
    ...project,
    delivery,
    ...(owner
      ? {}
      : { permission: "contribute", ownerBotId: "44444444-4444-4444-8444-444444444444" }),
  };
  let current = initial;
  const writes: { path: string; body: unknown }[] = [];
  const nativeFetch = globalThis.fetch;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input), location.href);
    const path = url.pathname;
    if (path === "/bots")
      return Response.json({ root: "/fixture", bots: [], spaces: [], storageMode: "hub" });
    if (!path.startsWith("/bots/")) return nativeFetch(input, init);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
    if (path === "/bots/projects")
      return Response.json({ projects: [currentProject], writesEnabled: true, sync: {} });
    if (path === "/bots/delivery-runs") return Response.json({ runs: current ? [current] : [] });
    if (path === projectPath && init?.method === "GET") return Response.json(currentProject);
    if (path.endsWith("/documents/project")) return Response.json({ content: "", revision: "d1" });
    const body = JSON.parse(String(init?.body));
    writes.push({ path, body });
    if (path === projectPath) {
      currentProject = { ...currentProject, revision: "r2", delivery: body.project.delivery };
      return Response.json(currentProject);
    }
    if (path === projectPath + "/delivery-runs") {
      current = run;
      return Response.json(current, { status: 201 });
    }
    if (path === runPath + "/approve-fix") {
      current = {
        ...run,
        stage: "fix_approved",
        version: 3,
        writebacks: {
          fix_approved: {
            status: "error",
            lastError: "Tracker 同步失败（HTTP 502）",
            idempotencyKey: "key",
            commentSynced: true,
            transitionSynced: false,
          },
        },
      };
      return Response.json(current);
    }
    if (path === runPath + "/sync-tracker") {
      current = {
        ...run,
        stage: "in_review",
        version: 6,
        branch: "fix/data-17",
        headCommitSha: sha,
        checks: { commitSha: sha, passed: true, commands: ["pnpm test"] },
        review: { commitSha: sha, verdict: "NO-GO", rounds: 1 },
        writebacks: {
          fix_approved: {
            status: "synced",
            idempotencyKey: "key",
            commentSynced: true,
            transitionSynced: true,
          },
        },
      };
      return Response.json(current);
    }
    if (
      path === runPath + "/approve-release" &&
      body.expectedProjectRevision !== currentProject.revision
    ) {
      return Response.json(
        { code: "VERSION_CONFLICT", error: "项目交付配置已变更" },
        { status: 409 },
      );
    }
    if (path === runPath + "/approve-release" && !body.overrideReviewReason) {
      return Response.json(
        {
          code: "DELIVERY_GATE_BLOCKED",
          error: "当前 Commit 缺少 GO 评审结论或明确的评审覆盖理由",
        },
        { status: 409 },
      );
    }
    if (path === runPath + "/approve-release")
      return Response.json({ ...current, stage: "release_approved", version: 7 });
    if (path === runPath + "/cancel")
      return Response.json({
        ...current,
        stage: "canceled",
        version: 2,
        cancellation: { reason: body.reason },
      });
    throw Error("Unexpected fixture request " + path);
  };
  return {
    fetchStub: stubGlobal("fetch", mock),
    writes,
    changeEnvironment() {
      currentProject = {
        ...currentProject,
        revision: "r2",
        delivery: {
          ...policy,
          environments: [
            { id: "staging", name: "验收环境", hostId: "host-b", runbook: "核对部署" },
          ],
        },
      };
    },
  };
}

it("edits the GitHub binding without losing the project draft or delivery policy", async () => {
  const tracker = {
    adapter: "github",
    repo: "example-owner/example-repo",
    stageStatusMap: { completed: "done" },
  };
  const delivery = { ...policy, tracker, baseRef: "origin/stable" };
  const { fetchStub, writes } = fixture({ delivery });
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<ProjectsPanel botId={botId} />);
  await screen.getByRole("button", { name: /数据采集/ }).click();
  await screen.getByRole("button", { name: "项目设置" }).click();
  const name = screen.getByRole("textbox", { name: "名称", exact: true });
  await name.fill("采集项目草稿");
  const settings = screen.getByRole("form", { name: "工单平台绑定" });
  const platform = settings.getByRole("combobox", { name: "工单平台" });
  const repo = settings.getByRole("textbox", { name: "GitHub 仓库（owner/repo）" });
  const save = settings.getByRole("button", { name: "保存绑定" });
  await expect.element(platform).toHaveValue("github");
  await expect.element(repo).toHaveValue(tracker.repo);
  await expect.element(save).toBeDisabled();
  expect(settings.getByRole("textbox").elements()).toHaveLength(1);
  expect(settings.getByRole("combobox").elements()).toHaveLength(1);
  expect(settings.getByText(/必跑检查命令|目标环境|评审策略|基准分支/).elements()).toHaveLength(0);
  await repo.fill("invalid");
  await expect.element(save).toBeDisabled();
  await repo.fill(" example-owner/collector ");
  await save.click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toEqual({
    path: projectPath,
    body: {
      botId,
      confirmed: true,
      revision: "r1",
      project: { delivery: { ...delivery, tracker: { ...tracker, repo: "example-owner/collector" } } },
    },
  });
  await expect.element(repo).toHaveValue("example-owner/collector");
  await expect.element(name).toHaveValue("采集项目草稿");
});

it("binds GitHub and unbinds while preserving checks and environments", async () => {
  setYotileLocaleOverrideForTests("en");
  const { fetchStub, writes } = fixture();
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<ProjectsPanel botId={botId} />);
  await screen.getByRole("button", { name: /数据采集/ }).click();
  await screen.getByRole("button", { name: "Project Settings" }).click();
  const settings = screen.getByRole("form", { name: "Issue Tracker Binding" });
  const platform = settings.getByRole("combobox", { name: "Issue Tracker" });
  const save = settings.getByRole("button", { name: "Save Binding" });
  const select = platform.element() as HTMLSelectElement;
  expect([...select.options].map((option) => option.value)).toEqual(["", "github", "sample-tracker"]);
  await platform.selectOptions("github");
  const repo = settings.getByRole("textbox", { name: "GitHub Repository (owner/repo)" });
  await expect.element(repo).toHaveAttribute("placeholder", "owner/repo");
  await expect.element(save).toBeDisabled();
  await repo.fill(" example-owner/example-repo ");
  setYotileLocaleOverrideForTests("zh");
  window.dispatchEvent(new Event("languagechange"));
  const chineseSettings = screen.getByRole("form", { name: "工单平台绑定" });
  await expect.element(chineseSettings.getByRole("textbox", { name: "GitHub 仓库（owner/repo）" })).toHaveValue(" example-owner/example-repo ");
  setYotileLocaleOverrideForTests("en");
  window.dispatchEvent(new Event("languagechange"));
  await save.click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.body).toMatchObject({
    project: { delivery: { ...policy, tracker: { adapter: "github", repo: "example-owner/example-repo" } } },
  });
  await expect.element(save).toBeDisabled();
  await platform.selectOptions("");
  expect(settings.getByRole("textbox").elements()).toHaveLength(0);
  await save.click();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]?.body).toEqual({
    botId,
    confirmed: true,
    revision: "r2",
    project: { delivery: { ...policy, enabled: false, tracker: undefined } },
  });
  await expect.element(save).toBeDisabled();
  await expect.element(platform).toHaveValue("");
});

it("retains an existing custom adapter and only shows its configured fields", async () => {
  const tracker = { adapter: "custom", projectId: "pilot" };
  const { fetchStub, writes } = fixture({ delivery: { ...policy, tracker } });
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<ProjectsPanel botId={botId} />);
  await screen.getByRole("button", { name: /数据采集/ }).click();
  await screen.getByRole("button", { name: "项目设置" }).click();
  const settings = screen.getByRole("form", { name: "工单平台绑定" });
  const platform = settings.getByRole("combobox", { name: "工单平台" });
  await platform.selectOptions("github");
  await platform.selectOptions("custom");
  expect(settings.getByRole("textbox").elements()).toHaveLength(1);
  await expect.element(settings.getByRole("textbox", { name: "项目 ID" })).toHaveValue("pilot");
  await expect.element(settings.getByRole("button", { name: "保存绑定" })).toBeDisabled();
  expect(writes).toEqual([]);
});

it("shows a collaborator the binding and run without write actions", async () => {
  const { fetchStub, writes } = fixture({ owner: false, initial: run });
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(
    <>
      <ProjectsPanel botId={botId} />
      <DeliveryRunsPanel botId={botId} />
    </>,
  );
  await screen.getByRole("button", { name: /数据采集/ }).click();
  await screen.getByRole("button", { name: "项目设置" }).click();
  const settings = screen.getByRole("form", { name: "工单平台绑定" });
  await expect.element(settings.getByRole("combobox", { name: "工单平台" })).toBeDisabled();
  await expect.element(settings.getByRole("textbox", { name: "项目 ID" })).toBeDisabled();
  expect(settings.getByRole("button").elements()).toHaveLength(0);
  const panel = screen.getByRole("region", { name: "项目交付单" });
  await expect.element(panel.getByText("待批准修复")).toBeVisible();
  expect(
    panel
      .getByRole("button")
      .elements()
      .map((element) => element.textContent),
  ).toEqual(["刷新交付单"]);
  expect(writes).toEqual([]);
});

it("creates a manual issue, confirms both gates, retries Tracker and displays the server's blocking reason", async () => {
  const { fetchStub, writes } = fixture();
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<DeliveryRunsPanel />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await button("新建交付单").click();
  await screen.getByRole("combobox", { name: "项目" }).selectOptions(projectId);
  await screen.getByRole("textbox", { name: "工单号" }).fill(issue.issueRef);
  await screen.getByRole("textbox", { name: "工单标题" }).fill(issue.issueTitle);
  await screen.getByRole("textbox", { name: "工单链接（可选）" }).fill(issue.issueUrl);
  await screen.getByRole("checkbox", { name: "高风险" }).click();
  await screen.getByRole("textbox", { name: "修复范围" }).fill(issue.scopeSummary);
  await screen.getByRole("textbox", { name: "验收条件" }).fill(issue.acceptanceCriteria);
  await button("创建交付单").click();
  await button("批准修复（门禁 1）").click();
  expect(writes).toEqual([{ path: projectPath + "/delivery-runs", body: { ...issue, botId } }]);
  await expect
    .element(screen.getByRole("link", { name: issue.issueRef }))
    .toHaveAttribute("href", issue.issueUrl);
  const fix = screen.getByRole("form", { name: "确认批准修复" });
  await expect.element(fix.getByText(issue.scopeSummary)).toBeVisible();
  await expect.element(fix.getByText(issue.acceptanceCriteria)).toBeVisible();
  await button("确认批准修复").click();
  await expect.element(screen.getByText(/Tracker 同步失败（HTTP 502）/)).toBeVisible();
  await button("补同步工单").click();
  await button("批准合并发布（门禁 2）").click();
  expect(writes.slice(1)).toEqual([
    { path: runPath + "/approve-fix", body: { botId, confirmed: true, expectedVersion: 1 } },
    { path: runPath + "/sync-tracker", body: { botId } },
  ]);
  const release = screen.getByRole("form", { name: "确认批准合并发布" });
  await expect.element(release.getByText(sha, { exact: true })).toBeVisible();
  await expect.element(release.getByText("必跑检查 · 通过")).toBeVisible();
  await expect.element(release.getByText(/独立评审 · NO-GO/)).toBeVisible();
  await expect.element(button("确认批准合并发布")).toBeDisabled();
  await release.getByRole("combobox", { name: "目标环境" }).selectOptions("staging");
  await expect.element(release.getByText("主机 · host-a")).toBeVisible();
  await expect.element(release.getByText("部署命令 · ./deploy staging")).toBeVisible();
  await button("确认批准合并发布").click();
  await expect
    .element(screen.getByRole("alert").getByText(/交付门禁阻塞 · 当前 Commit 缺少 GO 评审结论/))
    .toBeVisible();
  const approval = {
    botId,
    confirmed: true,
    expectedVersion: 6,
    expectedProjectRevision: project.revision,
    commitSha: sha,
    targetEnvironmentId: "staging",
  };
  expect(writes[3]).toEqual({ path: runPath + "/approve-release", body: approval });
  await release.getByRole("textbox", { name: "评审覆盖理由（可选）" }).fill("已人工核对");
  await button("确认批准合并发布").click();
  await expect.element(screen.getByText("已批准发布")).toBeVisible();
  expect(writes[4]).toEqual({
    path: runPath + "/approve-release",
    body: { ...approval, overrideReviewReason: "已人工核对" },
  });
});

it("requires refreshed environment details and a new confirmation after project drift", async () => {
  const { fetchStub, writes, changeEnvironment } = fixture({
    initial: { ...run, stage: "release_approved", headCommitSha: sha },
  });
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<DeliveryRunsPanel />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const release = screen.getByRole("form", { name: "确认批准合并发布" });
  await button("重新批准合并发布").click();
  await release.getByRole("combobox", { name: "目标环境" }).selectOptions("staging");
  await expect.element(release.getByText("主机 · host-a")).toBeVisible();
  changeEnvironment();
  await button("确认批准合并发布").click();
  await expect.element(screen.getByRole("alert").getByText(/请重新读取并确认/)).toBeVisible();
  expect(writes[0]?.body).toMatchObject({ expectedProjectRevision: "r1" });
  await button("刷新交付单").click();
  await button("重新批准合并发布").click();
  await expect.element(button("确认批准合并发布")).toBeDisabled();
  await release.getByRole("combobox", { name: "目标环境" }).selectOptions("staging");
  await expect.element(release.getByText("主机 · host-b")).toBeVisible();
  await expect.element(release.getByText("Runbook · 核对部署")).toBeVisible();
  await release.getByRole("textbox", { name: "评审覆盖理由（可选）" }).fill("已人工核对");
  await button("确认批准合并发布").click();
  await expect.element(release).not.toBeInTheDocument();
  expect(writes[1]?.body).toMatchObject({ expectedProjectRevision: "r2" });
});

it("requires a reason and a second click for cancellation", async () => {
  const { fetchStub, writes } = fixture({ initial: run });
  using _fetch = fetchStub;
  await connectIdentity(botId, token);
  await using screen = await render(<DeliveryRunsPanel botId={botId} />);
  await screen.getByRole("button", { name: "取消交付", exact: true }).click();
  const confirm = screen.getByRole("button", { name: "确认取消交付" });
  await expect.element(confirm).toBeDisabled();
  expect(writes).toEqual([]);
  await screen.getByRole("textbox", { name: "取消原因" }).fill("工单已撤回");
  await confirm.click();
  await expect.element(screen.getByText("已取消")).toBeVisible();
  expect(writes).toEqual([
    {
      path: runPath + "/cancel",
      body: { botId, confirmed: true, expectedVersion: 1, reason: "工单已撤回" },
    },
  ]);
});
