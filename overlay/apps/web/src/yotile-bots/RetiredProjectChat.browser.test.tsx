import type * as Context from "effect/Context";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { setYotileLocaleOverrideForTests } from "./i18n";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadEnvironment } from "~/state/threads";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

afterEach(() => setYotileLocaleOverrideForTests());

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("keeps retired project chats and their forks and launches readable without a composer or new branches", async () => {
  const ordinary = threadWithHistory("ordinary-chat", 1);
  const retired = threadWithHistory("yotile-project-chat-old", 1);
  const fork = { ...threadWithHistory("moved-fork", 1), forkOf: retired.id };
  const launched = { ...threadWithHistory("launched-child", 1), launchedFrom: { threadId: retired.id } };
  using _environment = installFakeEnvironment([retired, fork, launched, ordinary], { acceptCommands: true });
  await using app = await openApp("/" + ENVIRONMENT_ID + "/" + ordinary.id);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const blocked = await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId: ENVIRONMENT_ID,
    input: {
      threadId: launched.id, interactionMode: "default", runtimeMode: "approval-required",
      message: { role: "user", text: "blocked", messageId: MessageId.make("blocked"), attachments: [] },
    },
  }, { reportDefect: false });
  if (blocked._tag !== "Failure") throw new Error("Expected the launch origin to block dispatch");
  expect(squashAtomCommandFailure(blocked)).toMatchObject({ message: "This legacy project chat is read-only" });
  for (const current of [retired, fork, launched]) {
    await app.router.navigate({ to: "/$environmentId/$threadId", params: { environmentId: ENVIRONMENT_ID, threadId: current.id } });
    await expect.element(page.getByText("Answer 0 for " + current.id + ".")).toBeVisible();
    await expect.element(page.getByText("This legacy project chat is read-only")).toBeVisible();
    await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
    await expect.element(button("Fork from this response")).not.toBeInTheDocument();
    await button("Toggle thread details panel").click();
    const addSurface = button("Add panel surface");
    if (addSurface.query() !== null) await addSurface.click();
    await expect.element(page.getByText("Side chat", { exact: true })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await button("Toggle thread details panel").click();
  }
  setYotileLocaleOverrideForTests("zh");
  window.dispatchEvent(new Event("languagechange"));
  await expect.element(page.getByText("旧项目主聊已退役，仅可查看")).toBeVisible();
  expect(dispatchedCommands().filter((cmd) => cmd.type === "thread.fork" || cmd.type === "message.dispatch")).toEqual([]);
  await app.router.navigate({ to: "/$environmentId/$threadId", params: { environmentId: ENVIRONMENT_ID, threadId: ordinary.id } });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});
