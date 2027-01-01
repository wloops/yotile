import { CommandId, type EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { decodeUnknownSync } from "effect/Schema";
import {
  atomCommandFailureMessage,
  createEnvironmentRpcCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readProjects } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { useMessages } from "gt-react";
import { type Bot, type BotSummary, botProjectId, botThreadId, request } from "./client";
import { pickLocale } from "./i18n";

const launch = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "yotile-bots:launch",
  tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
});
export function unwrap<A, E>(
  result: AtomCommandResult<A, E>,
  messages: ReturnType<typeof useMessages>,
) {
  if (result._tag === "Failure") throw new Error(atomCommandFailureMessage(result, messages));
  return result.value;
}
export function useLaunchSession() {
  const run = useAtomCommand(launch);
  const messages = useMessages();
  return async (
    bot: BotSummary,
    ...args: [ProjectId, ThreadId, string] | [EnvironmentId, ProjectId, ThreadId, string]
  ) => {
    const [environmentId, projectId, threadId, title] =
      args.length === 4 ? args : ([bot.environmentId, ...args] as const);
    if (!environmentId)
      throw new Error(pickLocale("Connect the local T3 environment", "请连接本机 T3 环境"));
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (!config)
      throw new Error(pickLocale("Connect the local T3 environment", "请连接本机 T3 环境"));
    const modelSelection = bot.defaultModel
      ? decodeUnknownSync(ModelSelection)(bot.defaultModel)
      : (config.settings.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(config.providers, config.settings, projectId));
    if (!modelSelection)
      throw new Error(
        pickLocale("Select a default model in T3 settings first", "请先在 T3 设置中选择默认模型"),
      );
    return unwrap(
      await run({
        environmentId,
        input: {
          commandId: CommandId.make(threadId),
          threadId,
          projectId,
          title,
          generateTitle: false,
          modelSelection,
          runtimeMode: bot.defaultRuntimeMode ?? config.settings.defaultRuntimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          workspaceStrategy: { type: "root" },
        },
      }),
      messages,
    );
  };
}
export function useBindBot() {
  const create = useAtomCommand(projectEnvironment.create);
  const launchSession = useLaunchSession();
  const messages = useMessages();
  return async (bot: BotSummary, targetEnvironmentId?: EnvironmentId) => {
    const environmentId = bot.environmentId ?? targetEnvironmentId;
    if (!environmentId)
      throw new Error(pickLocale("Connect the local T3 environment", "请连接本机 T3 环境"));
    const defaultProjectId = ProjectId.make(botProjectId(bot.id));
    const threadId = ThreadId.make(botThreadId(bot.id));

    const existingById = readProject({ environmentId, projectId: defaultProjectId });
    if (existingById && existingById.workspaceRoot !== bot.dir)
      throw new Error(
        pickLocale(
          "The native project directory differs from the Bot home directory",
          "原生项目目录与 Bot 家目录不一致",
        ),
      );
    const existingByDir =
      existingById ??
      readProjects().find(
        (p) => p.environmentId === environmentId && !p.archivedAt && p.workspaceRoot === bot.dir,
      );
    const projectId = existingByDir?.id ?? defaultProjectId;
    if (!existingByDir)
      unwrap(
        await create({
          environmentId,
          input: {
            projectId,
            commandId: CommandId.make(projectId),
            title: bot.name,
            workspaceRoot: bot.dir,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: null,
          },
        }),
        messages,
      );
    const result = await launchSession(bot, environmentId, projectId, threadId, bot.name);
    const current = await request<Bot>("/" + bot.id);
    if (
      current.environmentId === environmentId &&
      current.projectId === projectId &&
      current.threadId === result.threadId
    )
      return current;
    return request<Bot>("/" + bot.id, "PATCH", {
      revision: current.revision,
      environmentId,
      projectId,
      threadId: result.threadId,
    });
  };
}

export function useSyncNativeBotTitle() {
  const silent = { reportFailure: false, reportDefect: false };
  const updateProject = useOrchestrationCommand(projectEnvironment.update, silent);
  const updateThread = useOrchestrationCommand(threadEnvironment.updateMetadata, silent);
  return async (bot: BotSummary, title = bot.name) => {
    const { environmentId, projectId, threadId } = bot;
    if (!environmentId) return;
    await Promise.allSettled([
      projectId && updateProject({ environmentId, input: { projectId, title } }),
      threadId && updateThread({ environmentId, input: { threadId, title } }),
    ]);
  };
}
