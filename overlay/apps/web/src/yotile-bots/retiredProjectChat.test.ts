import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { setYotileLocaleOverrideForTests } from "./i18n";
import { withBotTurns } from "./turn";

const resolveOrigin = vi.hoisted(() => vi.fn());
vi.mock("./threadLaunchOrigins", () => ({ resolveThreadLaunchOrigin: resolveOrigin }));
vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));

const environmentId = EnvironmentId.make("fixture");
const retired = ThreadId.make("yotile-project-chat-old");
const projectId = ProjectId.make("ordinary");
const oldProject = ProjectId.make("yotile-project-chat-workspace");
const input: StartThreadTurnInput = {
  threadId: ThreadId.make("ordinary-thread"),
  interactionMode: "default",
  runtimeMode: "approval-required",
  message: { role: "user", text: "hello", messageId: MessageId.make("message"), attachments: [] },
};

function dispatch(thread: ReturnType<Parameters<typeof withBotTurns>[1]>, change: Partial<StartThreadTurnInput> = {}) {
  const run = vi.fn(() => Effect.succeed("native"));
  const command = withBotTurns({ label: "start", run }, () => thread, async (_env, _id, read) => read());
  const result = Effect.runPromise(command.run(AtomRegistry.make(), { environmentId, input: { ...input, ...change } }));
  return { result, run };
}

it("checks both bootstrap projects, the active thread and each source before dispatch", async () => {
  const shell = { projectId };
  const createThread = {
    projectId: oldProject, title: "draft", modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
    runtimeMode: input.runtimeMode, interactionMode: input.interactionMode, branch: null,
    worktreePath: null, createdAt: new Date().toISOString(),
  };
  for (const attempt of [
    dispatch(shell, { threadId: retired }),
    dispatch(shell, { bootstrap: { createThread } }),
    dispatch(shell, { bootstrap: { existingThread: { projectId: oldProject, title: "existing" } } }),
    dispatch({ projectId: oldProject }),
    dispatch({ ...shell, lineage: { rootThreadId: input.threadId, parentThreadId: retired } }),
    dispatch({ ...shell, lineage: { rootThreadId: retired, parentThreadId: input.threadId } }),
    dispatch({ ...shell, forkedFrom: { type: "run", threadId: retired } }),
    dispatch({ ...shell, launchedFrom: { threadId: retired } }),
  ]) {
    await expect(attempt.result).rejects.toThrow("This legacy project chat is read-only");
    expect(attempt.run).not.toHaveBeenCalled();
  }
});

it("checks the launch origin when only the shell is available and stops on an unresolved origin", async () => {
  resolveOrigin.mockResolvedValueOnce({ threadId: retired }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
  const shell = { projectId };
  const blocked = dispatch(shell);
  await expect(blocked.result).rejects.toThrow("This legacy project chat is read-only");
  expect(blocked.run).not.toHaveBeenCalled();
  const unknown = dispatch(shell);
  await expect(unknown.result).rejects.toThrow("Could not verify the chat origin");
  expect(unknown.run).not.toHaveBeenCalled();
  await expect(dispatch(shell).result).resolves.toBe("native");
  await expect(dispatch({ projectId, launchedFrom: null }).result).resolves.toBe("native");
});

it("localizes the read-only error for Chinese users", async () => {
  setYotileLocaleOverrideForTests("zh");
  try {
    const attempt = dispatch({ projectId }, { threadId: retired });
    await expect(attempt.result).rejects.toThrow("旧项目主聊已退役，仅可查看");
    expect(attempt.run).not.toHaveBeenCalled();
  } finally {
    setYotileLocaleOverrideForTests();
  }
});
