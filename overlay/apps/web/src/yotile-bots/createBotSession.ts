import { ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, waitForThreadShell } from "~/state/entities";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { botIdFromWorkspaceRoot, botProjectId, refreshBots, type BotSummary } from "./client";
import { useBindBot, useLaunchSession } from "./native";
import { threadFocusError, updateThreadFocus } from "./threadFocus";
import { pickLocale } from "./i18n";

// Preserve native first-message title generation (see PM-007).
export const UNTITLED_SESSION_TITLE = "New thread";

export function useCreateBotSession() {
  const bind = useBindBot();
  const launch = useLaunchSession();
  const navigate = useNavigate();
  return async (
    bot: BotSummary,
    environmentId: EnvironmentId,
    workspaceId?: ProjectId | null,
    focusProjectId?: string,
  ) => {
    const local = appAtomRegistry.get(localEnvironmentIdAtom);
    const canonicalId = botProjectId(bot.id);
    let projectId =
      workspaceId ??
      (environmentId === bot.environmentId ? bot.projectId : null) ??
      readProjects().find(
        (project) =>
          project.environmentId === environmentId &&
          !project.archivedAt &&
          (project.id === canonicalId || botIdFromWorkspaceRoot(project.workspaceRoot) === bot.id),
      )?.id;
    if (!projectId) {
      if (environmentId !== local)
        throw new Error(
          pickLocale(
            "Bind a Bot workspace on this device first.",
            "请在该设备上先绑定 Bot 工作区。",
          ),
        );
      const ready = await bind(bot, environmentId);
      projectId = ready.projectId ?? undefined;
      void refreshBots();
    }
    if (!projectId) throw new Error(pickLocale("No Bot workspace bound", "尚未绑定 Bot 工作区"));
    const { threadId } = await launch(
      bot,
      environmentId,
      projectId,
      ThreadId.make(crypto.randomUUID()),
      UNTITLED_SESSION_TITLE,
    );
    const target = { environmentId, threadId };
    await waitForThreadShell(target);
    if (focusProjectId) {
      try {
        await updateThreadFocus(bot.id, target, { mode: "project", projectId: focusProjectId }, 0);
      } catch (error) {
        throw new Error(
          pickLocale(
            "Chat created. Could not save thread focus. ",
            "会话已创建，项目焦点未保存。",
          ) + threadFocusError(error),
        );
      }
    }
    await navigate({ to: "/$environmentId/$threadId", params: target });
  };
}
