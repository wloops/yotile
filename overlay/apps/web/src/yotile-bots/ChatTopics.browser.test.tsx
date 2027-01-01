import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import "~/components/ChatView";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { stubGlobal } from "../../test/render";
import { botTurnContext } from "./turn";
import { assistantCitationNavigation } from "~/lib/assistantCitationNavigation";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { refreshBots } from "./client";
import appStyles from "~/index.css?inline";
import { applyThemePalette } from "~/themePalette";
import { refreshTheme } from "~/hooks/useTheme";

// Use T3's app fixture at the transport boundary, including the actual composer,
// Bot interceptor, atom command and message.dispatch serialization.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const history = threadWithHistory("topic-chat", 3);
const other = { ...threadWithHistory("topic-empty", 0), title: "空白会话" };
const thread = {
  ...history,
  runs: history.runs.map((run) => ({ ...run, freshContext: run.ordinal > 1 })),
  items: history.items.map((item) =>
    item.type === "user_message" && item.ordinal > 0 ? { ...item, freshContext: true } : item,
  ),
};
const bot = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Fixture Bot",
  icon: "🧭",
  color: "#6366f1",
  environmentId: ENVIRONMENT_ID,
  projectId: PROJECT_ID,
  threadId: thread.id,
  dir: "/fixture",
  projects: [],
};
const instructions = "测试人设 · 长期记忆 · 当前工作态";
function serveBot(enabled = true) {
  const native = globalThis.fetch;
  const fetch: typeof native = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.startsWith("/bots")) return native(input, init);
    if (url.pathname === "/bots")
      return Response.json({ root: "/fixture", bots: enabled ? [bot] : [] });
    if (url.pathname.endsWith("/turn")) {
      return Response.json({ instructions, revision: "same-revision", recall: "按需召回" });
    }
    return Response.json({ rooms: [], enabled: false });
  };
  return stubGlobal("fetch", fetch);
}
const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });

it("keeps themed topic actions aligned with the native panel toggles", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _bot = serveBot();
  await refreshBots();
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  const { innerWidth, innerHeight } = window;
  try {
    await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + thread.id);
    await expect.element(button("New Topic")).toBeEnabled();
    applyThemePalette("ocean", "light");
    for (const width of [1440, 390, 320]) {
      await page.viewport(width, 820);
      await vi.waitFor(() => {
        const native = button("Toggle terminal drawer").element();
        const panel = button("Toggle thread details panel").element().getBoundingClientRect();
        const reference = native.getBoundingClientRect();
        const gap = reference.left - panel.right;
        let next = panel;
        for (const name of ["More actions", "New Topic"]) {
          const action = button(name).element();
          const box = action.getBoundingClientRect();
          expect(next.left - box.right).toBe(gap);
          expect(box.width).toBe(reference.width);
          expect(box.height).toBe(reference.height);
          expect(box.top).toBe(reference.top);
          expect(action.querySelector("svg")!.getBoundingClientRect().width).toBe(16);
          for (const key of ["backgroundColor", "borderColor", "color"] as const) {
            expect(getComputedStyle(action)[key]).toBe(getComputedStyle(native)[key]);
          }
          next = box;
        }
      });
    }
  } finally {
    style.remove();
    refreshTheme();
    await page.viewport(innerWidth, innerHeight);
  }
});

it("folds actual /clear history and arms one fresh turn in the same Bot thread across session switches", async () => {
  using _environment = installFakeEnvironment([thread, other], { acceptCommands: true });
  using _bot = serveBot();
  await refreshBots();
  await using app = await openApp("/" + ENVIRONMENT_ID + "/" + thread.id);
  const first = button(/topic-chat: question 0/);
  const second = button(/topic-chat: question 1/);
  await expect.element(first).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText("Answer 2 for topic-chat.")).toBeVisible();
  await first.click();
  await second.click();
  await expect.element(page.getByText("Answer 0 for topic-chat.")).toBeVisible();
  await first.click();
  await expect.element(page.getByText("Answer 0 for topic-chat.")).not.toBeInTheDocument();
  await expect.element(second).toHaveAttribute("aria-expanded", "true");
  await second.click();
  const quote = "Answer 0 for topic-chat.";
  await app.router.navigate(
    assistantCitationNavigation(
      {
        version: 1,
        environmentId: ENVIRONMENT_ID,
        threadId: thread.id,
        messageId: MessageId.make("topic-chat-assistant-0"),
        text: quote,
        start: 0,
        end: quote.length,
        prefix: "",
        suffix: "",
      },
      null,
    ),
  );
  await expect.element(first).toHaveAttribute("aria-expanded", "true");
  await vi.waitFor(() =>
    expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(quote),
  );
  await first.click();
  await expect.element(first).toHaveAttribute("aria-expanded", "false");
  const prepare = () =>
    botTurnContext(ENVIRONMENT_ID, thread.id, bot.id, PROJECT_ID, { text: "旧话题" });
  (await prepare()).markSent?.(thread.runs.at(-1)!.id);
  expect(
    (await prepare()).message.context?.records?.some((r) => r.kind === "yotile-instructions"),
  ).toBe(false);
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await cdp().send("Input.insertText", { text: "新草稿" });
  await button("New Topic").click();
  await button("More actions").click();
  await expect
    .element(page.getByRole("menuitem", { name: "Save to memory" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await button("Cancel new topic").click();
  await expect.element(editor).toHaveTextContent("新草稿");
  await button("New Topic").click();
  await button("Main chat").click();
  await page.getByText("空白会话", { exact: true }).click();
  await expect.element(button("New Topic")).toBeDisabled();
  await expect.element(button("Cancel new topic")).not.toBeInTheDocument();
  await app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
  });
  await expect.element(button("Cancel new topic")).toBeVisible();
  await expect.element(editor).toHaveTextContent("新草稿");
  expect(sent()).toHaveLength(0);
  await editor.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toMatchObject({ threadId: thread.id, freshContext: true });
  expect(sent()[0]?.text).toContain("新草稿");
  expect(sent()[0]?.context?.records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "yotile-instructions", payload: instructions }),
      expect.objectContaining({ kind: "yotile-memory-recall", payload: "按需召回" }),
    ]),
  );
  await expect.element(button("Cancel new topic")).not.toBeInTheDocument();
  expect(dispatchedCommands().some((cmd) => cmd.type === "thread.create")).toBe(false);
});

it("leaves native fresh-session history alone outside Bot projects", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _bot = serveBot(false);
  await refreshBots();
  await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + thread.id);
  await expect.element(page.getByText("Answer 0 for topic-chat.")).toBeVisible();
  await expect.element(button("New Topic")).not.toBeInTheDocument();
  await expect.element(button(/topic-chat: question 0/)).not.toBeInTheDocument();
});

it("distills only on request without sending the draft or clearing context", async () => {
  const distill = threadWithHistory("distill", 1);
  using _environment = installFakeEnvironment([distill], { acceptCommands: true });
  using _bot = serveBot();
  await refreshBots();
  await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + distill.id);
  await expect.element(button("New Topic")).toBeEnabled();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await cdp().send("Input.insertText", { text: "草稿保留" });
  await button("More actions").click();
  await page.getByRole("menuitem", { name: "Save to memory" }).click();
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]?.text).toContain("## Learned");
  expect(sent()[0]?.text).not.toContain("草稿保留");
  expect(sent()[0]?.freshContext).toBeUndefined();
  await expect.element(editor).toHaveTextContent("草稿保留");
});

it("stops native dispatch on isolation and refuses an old snapshot on retry", async () => {
  const isolated = threadWithHistory("isolation-fixture", 1);
  using _environment = installFakeEnvironment([isolated], { acceptCommands: true });
  const native = globalThis.fetch;
  const isolationBot = {
    ...bot,
    id: "22222222-2222-4222-8222-222222222222",
    threadId: isolated.id,
  };
  let attempts = 0;
  using _bot = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.startsWith("/bots")) return native(input, init);
    if (url.pathname === "/bots") return Response.json({ root: "/fixture", bots: [isolationBot] });
    if (url.pathname.endsWith("/turn")) {
      attempts++;
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({
        contextVersion: 1,
        environmentId: ENVIRONMENT_ID,
        threadId: isolated.id,
      });
      expect(body.contextEpoch).toEqual(expect.any(String));
      return attempts === 1
        ? Response.json({ error: "CONTEXT_ISOLATION_REQUIRED" }, { status: 409 })
        : Response.json({ instructions: "旧版私有上下文", revision: "legacy" });
    }
    return Response.json({ rooms: [], enabled: false });
  });
  await refreshBots();
  await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + isolated.id);
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await cdp().send("Input.insertText", { text: "继续任务" });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/Access changed\. Sending stopped/)).toBeVisible();
  expect(attempts).toBe(1);
  expect(sent()).toHaveLength(0);
  await expect(
    botTurnContext(ENVIRONMENT_ID, isolated.id, isolationBot.id, PROJECT_ID, { text: "重试" }),
  ).rejects.toThrow("Could not verify context scope");
  expect(attempts).toBe(2);
  expect(sent()).toHaveLength(0);
});

it("keeps Remember in the chat surface and confirms the selected project without a model turn", async () => {
  const thread = threadWithHistory("remember-fixture", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const native = globalThis.fetch;
  const bodies: Array<{ scope?: string; confirmed?: boolean; fact: string }> = [];
  using _bot = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.startsWith("/bots")) return native(input, init);
    if (url.pathname === "/bots")
      return Response.json({ root: "/fixture", bots: [{ ...bot, threadId: thread.id }] });
    if (url.pathname.endsWith("/memory/remember")) {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return body.scope
        ? Response.json({ status: "saved", name: "库存", path: "MEMORY.md", added: true })
        : Response.json({
            status: "confirm",
            text: "fixture",
            confirmation: "preview-fixture",
            options: [
              {
                id: "project-fixture",
                name: "库存",
                slug: "shared",
                path: "_projects/project-fixture/MEMORY.md",
                readers: [{ id: "reader", name: "协作者" }],
              },
              {
                id: "other-project",
                name: "库存",
                slug: "private",
                path: "_projects/other-project/MEMORY.md",
                readers: [{ id: bot.id, name: bot.name }],
              },
            ],
          });
    }
    return Response.json({ rooms: [] });
  });
  await refreshBots();
  await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + thread.id);
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await cdp().send("Input.insertText", { text: "Remember: fixture" });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Confirm memory scope", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /库存 \(private\).*other-project/ }))
    .toBeVisible();
  await page.getByRole("button", { name: /库存 \(shared\).*project-fixture.*Visible to: 协作者/ }).click();
  await expect.element(page.getByText("Remembered", { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toMatchObject({ fact: "fixture" });
  expect(bodies[1]).toMatchObject({
    fact: "fixture",
    scope: "project-fixture",
    confirmed: true,
    confirmation: "preview-fixture",
  });
  expect(sent()).toHaveLength(0);
});

it("rebuilds an expired device delivery and dispatches the recovered chat only once", async () => {
  const recovered = threadWithHistory("device-recovery-fixture", 1);
  using _environment = installFakeEnvironment([recovered], { acceptCommands: true });
  const { pairLocalDevice, revokeLocalDevice } = await import("./client");
  const oldId = crypto.randomUUID();
  const newId = crypto.randomUUID();
  const recoveryBot = { ...bot, threadId: recovered.id };
  const native = globalThis.fetch;
  const turnIdentities: string[] = [];
  let expired = false;
  let autoPairs = 0;
  using _bot = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.startsWith("/bots")) return native(input, init);
    const path = url.pathname;
    if (path === "/bots") return Response.json({ root: "/fixture", bots: [recoveryBot] });
    if (path.endsWith("/device/challenge")) return Response.json({ nonce: crypto.randomUUID() });
    if (path.endsWith("/device/pair")) return Response.json({ id: oldId, botIds: [bot.id] });
    if (path.endsWith("/device/auto-pair")) {
      autoPairs++;
      return Response.json({ id: newId, botIds: [bot.id] });
    }
    if (path.endsWith("/device/session")) {
      if (init?.method === "DELETE") return Response.json({ revoked: true });
      return expired
        ? Response.json({ error: "expired" }, { status: 401 })
        : Response.json({ botIds: [bot.id] });
    }
    if (path.endsWith("/turn")) {
      const identity = new Headers(init?.headers).get("Authorization")?.split(" ")[1] ?? "";
      turnIdentities.push(identity);
      if (identity !== newId) {
        expired = true;
        return Response.json({ error: "expired" }, { status: 401 });
      }
      return Response.json({
        instructions: "recovered",
        context: {
          version: 1,
          deliveryId: crypto.randomUUID(),
          daemonReceipt: true,
          blocks: ["core", "project", "working", "recall", "runtime"].map((kind) => ({
            kind,
            action: "replace",
            reason: "recovery",
            revision: kind,
            text: "fixture " + kind,
          })),
        },
      });
    }
    return Response.json({ rooms: [], enabled: false });
  });
  try {
    await pairLocalDevice("fixture-pairing-code");
    await refreshBots();
    await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + recovered.id);
    const editor = page.getByTestId("composer-editor");
    await editor.click();
    await cdp().send("Input.insertText", { text: "恢复后只发送一次" });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]?.text).toContain("恢复后只发送一次");
    expect(turnIdentities).toEqual([oldId, newId]);
    expect(autoPairs).toBe(1);
  } finally {
    await revokeLocalDevice();
  }
});
