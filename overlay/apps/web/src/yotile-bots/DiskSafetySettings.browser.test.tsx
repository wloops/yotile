import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import appStyles from "~/index.css?inline";
import { render, stubGlobal } from "../../test/render";
import { ToastProvider } from "~/components/ui/toast";
import { CleanupNotifications } from "./CleanupNotifications";
import { DiskSafetySettings } from "./DiskSafetySettings";
import type { CleanupCandidate, CleanupItem, CleanupStatus } from "./diskSafetyClient";
import { setYotileLocaleOverrideForTests } from "./i18n";

beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

const endpoint = "/bots/maintenance/cleanup";
const projectId = "fixture-project";
const host = "fixture-host";

function asset(name: string) {
  const path = "/fixture/worktrees/sample/" + name;
  return {
    path,
    projectId,
    kind: "worktree" as const,
    identity: { host, path, dev: "1", ino: name, head: "fixture-head", digest: "fixture-" + name },
  };
}

function candidate(
  name: string,
  grade: CleanupCandidate["grade"],
  approvable: boolean,
): CleanupCandidate {
  return {
    ...asset(name),
    grade,
    approvable,
    bytes: 1024,
    reasons:
      grade === "green"
        ? []
        : [{ code: grade === "red" ? "uncommitted" : "settled_too_recently", grade }],
    evidence: {
      git: { merged: true },
      nested: [],
      threads: [{ settled: true }],
      reverseDependencies: [],
      recovery: { schema: "v5" },
    },
  };
}

function quarantined(id: string): CleanupItem {
  return {
    id,
    asset: asset(id),
    state: "quarantined",
    noticePending: true,
    expiresAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
    reason: null,
  };
}

function fixture(patch?: Partial<CleanupStatus>): CleanupStatus {
  return {
    host,
    available: true,
    canManageHost: true,
    settings: { enabled: false, projects: [], batchLimit: 5 },
    projects: [{ projectId, path: "/fixture/sample", eligible: true }],
    candidates: [],
    items: [],
    estimatedBytes: 2 ** 30,
    recovery: { count: 14, keep: 14, usableCount: 14 },
    issues: [],
    ...patch,
  };
}

function transport(status: () => unknown, mutate: (path: string, body: unknown) => Response) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname.startsWith(endpoint)).toBe(true);
    if (init?.method === "POST")
      return mutate(url.pathname.slice(endpoint.length), JSON.parse(String(init.body)));
    return Response.json(status());
  });
}

it("reads project and switch state back, reveals evidence, and submits only selected eligible assets", async () => {
  const green = { ...candidate("green", "green", false), bytes: 2 ** 29 };
  const yellow = candidate("yellow", "yellow", true);
  const other = { ...candidate("other-yellow", "yellow", true), bytes: null };
  const red = candidate("red", "red", true);
  const blocked = candidate("blocked", "yellow", false);
  let status = fixture({
    candidates: [other, yellow, red, blocked, green],
    issues: ["project path unavailable: /fixture/missing"],
  });
  const writes = vi.fn((path: string, body: unknown) => {
    if (path === "/settings") status = { ...status, settings: body as CleanupStatus["settings"] };
    if (path === "/approve") {
      const { identity } = body as CleanupCandidate;
      if (identity.path === yellow.path)
        return Response.json({ error: "执行时证据已变化" }, { status: 409 });
      status = {
        ...status,
        candidates: status.candidates.filter((row) => row.path !== identity.path),
      };
    }
    return Response.json({ ok: true });
  });
  using _fetch = stubGlobal(
    "fetch",
    transport(() => status, writes),
  );
  await using view = await render(
    <>
      <style>{appStyles}</style>
      <DiskSafetySettings />
    </>,
  );

  await expect.element(view.getByText(/可选项目预计可释放 1.00 GiB/)).toBeVisible();
  await expect.element(view.getByText(/现有热备 14 份/)).toBeVisible();
  await expect.element(view.getByText("注册项目路径不可用 · /fixture/missing")).toBeVisible();
  await expect.element(view.getByText(red.path, { exact: true })).not.toBeInTheDocument();
  await expect.element(view.getByLabelText("批复 " + green.path)).toBeVisible();
  await expect.element(view.getByLabelText("批复 " + blocked.path)).not.toBeInTheDocument();
  expect(
    view
      .getByRole("checkbox")
      .elements()
      .map((element) => element.getAttribute("aria-label")),
  ).toEqual([green, yellow, other].map(({ path }) => "批复 " + path));
  await view.getByText("展开证据", { exact: true }).first().click();
  await expect.element(view.getByText(/"schema": "v5"/).first()).toBeVisible();

  const project = view.getByRole("switch", { name: "/fixture/sample" });
  await project.click();
  await expect.element(project).toBeChecked();
  const global = view.getByRole("switch", { name: "自动回收总开关" });
  await global.click();
  await expect.element(global).toBeChecked();
  expect(writes).toHaveBeenCalledWith("/settings", {
    enabled: true,
    projects: [projectId],
    batchLimit: 5,
    confirmed: true,
  });

  await view.getByLabelText("批复 " + green.path).click();
  await view.getByLabelText("批复 " + yellow.path).click();
  await expect.element(view.getByText(/所选项目预计可释放 · 512.00 MiB/)).toBeVisible();
  await view.getByRole("button", { name: "批复所选项目（2）" }).click();
  await expect.element(view.getByText(/执行时证据已变化/)).toBeVisible();
  await expect.element(view.getByText("守护进程已确认 1 / 2 项批复")).toBeVisible();
  expect(writes.mock.calls.filter(([path]) => path === "/approve")).toEqual([
    ["/approve", { identity: green.identity, kind: green.kind, projectId }],
    ["/approve", { identity: yellow.identity, kind: yellow.kind, projectId }],
  ]);
});

it("shows countdowns, confirms permanent release, and reflects restore and release from the ledger", async () => {
  let status = fixture({ items: [quarantined("restore-me"), quarantined("release-me")] });
  const writes = vi.fn((path: string, body: unknown) => {
    const { id } = body as { id: string };
    status = {
      ...status,
      items: status.items.map((item) =>
        item.id === id
          ? { ...item, state: path === "/restore" ? "restored" : "purged", noticePending: false }
          : item,
      ),
    };
    return Response.json({ ok: true });
  });
  using _fetch = stubGlobal(
    "fetch",
    transport(() => status, writes),
  );
  await using view = await render(
    <>
      <style>{appStyles}</style>
      <DiskSafetySettings />
    </>,
  );
  await expect.element(view.getByText(/4[78] 小时/).first()).toBeVisible();
  await view.getByRole("button", { name: "一键恢复" }).first().click();
  await expect.element(view.getByText(/已恢复 · 整棵 Worktree/)).toBeVisible();
  expect(writes).toHaveBeenCalledWith("/restore", { id: "restore-me" });

  await view.getByRole("button", { name: "立即释放" }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  expect(writes).toHaveBeenCalledTimes(1);
  await view.getByRole("button", { name: "立即释放" }).click();
  await page.getByRole("button", { name: "确认永久释放" }).click();
  await expect.element(view.getByText(/已释放 · 整棵 Worktree/)).toBeVisible();
  expect(writes).toHaveBeenCalledWith("/release", { id: "release-me", confirmed: true });
});

it("shows old quarantined assets in diagnosis with guidance and no asset action", async () => {
  const item = quarantined("legacy");
  const status = fixture({ available: false, items: [item] });
  const writes = vi.fn(() => Response.json({ ok: true }));
  using _fetch = stubGlobal(
    "fetch",
    transport(() => status, writes),
  );
  await using view = await render(<DiskSafetySettings />);
  await expect.element(view.getByText(item.asset.path)).toBeVisible();
  await expect.element(view.getByText(/人工核验回收区和原路径/)).toBeVisible();
  await expect.element(view.getByRole("button", { name: "一键恢复" })).not.toBeInTheDocument();
  await expect.element(view.getByRole("button", { name: "立即释放" })).not.toBeInTheDocument();
  expect(writes).not.toHaveBeenCalled();
});

it("closes write controls when the local Owner is unavailable or the backend response is invalid", async () => {
  let reply: unknown = fixture({ canManageHost: false, items: [quarantined("protected")] });
  const writes = vi.fn(() => Response.json({ ok: true }));
  using _fetch = stubGlobal(
    "fetch",
    transport(() => reply, writes),
  );
  await using view = await render(
    <>
      <style>{appStyles}</style>
      <DiskSafetySettings />
    </>,
  );
  await expect.element(view.getByText(/没有本机清理管理权限/)).toBeVisible();
  await expect.element(view.getByRole("button", { name: "一键恢复" })).toBeDisabled();
  await expect.element(view.getByRole("switch", { name: "自动回收总开关" })).toBeDisabled();
  reply = { ok: true };
  await view.getByRole("button", { name: "刷新状态" }).click();
  await expect.element(view.getByText(/状态格式无效/)).toBeVisible();
  await expect.element(view.getByRole("button", { name: "一键恢复" })).not.toBeInTheDocument();
  expect(writes).not.toHaveBeenCalled();
});

it("notifies outside settings when the ledger reports a move and can restore from the toast", async () => {
  let status = fixture({ settings: { enabled: true, projects: [projectId], batchLimit: 5 } });
  const writes = vi.fn(() => {
    status = {
      ...status,
      items: [{ ...quarantined("automatic"), state: "restored", noticePending: false }],
    };
    return Response.json({ ok: true });
  });
  const fetch = transport(() => status, writes);
  using _fetch = stubGlobal("fetch", fetch);
  await using _view = await render(
    <ToastProvider>
      <CleanupNotifications />
    </ToastProvider>,
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  status = { ...status, items: [quarantined("automatic")] };
  window.dispatchEvent(new Event("focus"));
  await expect.element(page.getByText("有资产已移入本机回收区")).toBeVisible();
  await expect.element(page.getByText(/4[78] 小时/)).toBeVisible();
  await page.getByRole("button", { name: "一键恢复" }).click();
  await expect.element(page.getByText("有资产已移入本机回收区")).not.toBeInTheDocument();
  expect(writes).toHaveBeenCalledWith("/restore", { id: "automatic" });
});
