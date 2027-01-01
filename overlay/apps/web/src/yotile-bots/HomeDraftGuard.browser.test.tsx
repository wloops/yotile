import type * as Context from "effect/Context";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { stubGlobal } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const home = vi.hoisted(() => ({ attempts: [] as string[], rejected: new Set<string>() }));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNewThreadHandler: (): ReturnType<typeof actual.useNewThreadHandler> => {
      const start = actual.useNewThreadHandler();
      return (ref, options) => {
        if (options?.replace) {
          home.attempts.push(ref.projectId);
          if (home.rejected.has(ref.projectId)) return Promise.resolve(null);
        }
        return start(ref, options);
      };
    },
  };
});

const editor = () => page.getByTestId("composer-editor");

function environment(
  includeDefaultProject = true,
  extraProjects: ReadonlyArray<{ id: ProjectId; title: string }> = [],
) {
  const fake = installFakeEnvironment([], {
    includeDefaultProject,
    extraProjects,
  });
  const fetch = globalThis.fetch;
  const stub = stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    return url.pathname.startsWith("/bots")
      ? Response.json({ bots: [], rooms: [] })
      : fetch(input, init);
  });
  return {
    [Symbol.dispose]: () => {
      stub[Symbol.dispose]();
      fake[Symbol.dispose]();
    },
  };
}

afterEach(() => {
  home.attempts.length = 0;
  home.rejected.clear();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
});

it("offers the empty workspace actions without attempting to start a draft", async () => {
  using _environment = environment(false);
  await using app = await openApp("/");
  await expect
    .element(page.getByRole("button", { name: "Add project", exact: true }))
    .toBeVisible();
  expect(app.router.state.location.pathname).toBe("/");
  expect(home.attempts).toEqual([]);
});

it("tries another eligible project once when the first target returns null", async () => {
  const fallback = { id: ProjectId.make("fallback"), title: "z fallback" };
  using _environment = environment(true, [fallback]);
  home.rejected.add(PROJECT_ID);
  await using _app = await openApp("/");
  await expect.element(editor()).toBeVisible();
  expect(home.attempts).toEqual([PROJECT_ID, fallback.id]);
});

it("opens a Bot private workspace through the normal new-thread handler", async () => {
  const bot = {
    id: ProjectId.make("yotile-bot-project-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
    title: "Bot private workspace",
  };
  using _environment = environment(false, [bot]);
  await using _app = await openApp("/");
  await expect.element(editor()).toBeVisible();
  expect(home.attempts).toEqual([bot.id]);
});

it("stops after a null result until the user explicitly retries", async () => {
  using _environment = environment();
  home.rejected.add(PROJECT_ID);
  await using _app = await openApp("/");
  const retry = page.getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeVisible();
  expect(home.attempts).toEqual([PROJECT_ID]);
  home.rejected.clear();
  await retry.click();
  await expect.element(editor()).toBeVisible();
  expect(home.attempts).toEqual([PROJECT_ID, PROJECT_ID]);
});
