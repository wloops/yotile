import { rememberInChat } from "./chatRemember";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { appendContextChunks, consumePreparedRoomMessage, prepareDelivery } from "./contextRuntime";
import type { TurnSnapshot } from "./contextDelivery";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import {
  BotRequestError,
  botRequest,
  recoverDeviceForTurn,
  findBotById,
  catalogLoaded,
  findBot,
  findBotByProject,
  isBotProject,
  isBotThread,
  requiresRemoteTurnContext,
} from "./client";
import { collectBotMentionIds } from "./mentions";
import { isRoomLaneThread } from "./rooms";
import {
  hasRetiredProjectChatId,
  isRetiredProjectChatThread,
  getRetiredProjectChatMessage,
} from "./retiredProjectChat";
import { resolveThreadLaunchOrigin } from "./threadLaunchOrigins";
import { pickLocale } from "./i18n";

function isRemoteEnvironment(
  environmentId: EnvironmentId,
  botEnvironmentId?: EnvironmentId | null,
) {
  const localEnvId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvId) return environmentId !== localEnvId;
  return Boolean(botEnvironmentId && environmentId !== botEnvironmentId);
}

const HIDDEN_BOT_CONTEXT_KINDS = new Set([
  "yotile-instructions",
  "yotile-bot-mention",
  "yotile-memory-recall",
  "yotile-room-context",
]);
const HIDDEN_BOT_CONTEXT_REF =
  /\s*\[[^\]]*\]\(t3-context:\/\/v1\/yotile-(?:instructions|bot-mention|memory-recall|room-context)\/[^)]+\)/g;

/** Strips injected Bot context references for clean user-bubble rendering without mutating stored messages. */
export function stripHiddenBotContext<
  T extends { text: string; context?: OrchestrationMessageContext | undefined },
>(message: T): T {
  const nextText = message.text.replace(HIDDEN_BOT_CONTEXT_REF, "").replace(/\n+$/, "");
  const records = message.context?.records;
  const hasHiddenRecord = records?.some((record) => HIDDEN_BOT_CONTEXT_KINDS.has(record.kind));
  if (nextText === message.text && !hasHiddenRecord) return message;
  return {
    ...message,
    text: nextText,
    ...(message.context
      ? {
          context: {
            ...message.context,
            records: hasHiddenRecord
              ? records!.filter((record) => !HIDDEN_BOT_CONTEXT_KINDS.has(record.kind))
              : message.context.records,
          },
        }
      : {}),
  };
}

function appendMentionedBotsContext(
  message: { text: string; context?: OrchestrationMessageContext },
  environmentId: EnvironmentId,
  currentBotId?: string,
) {
  const records = [...(message.context?.records ?? [])];
  const links: string[] = [];
  const currentBot = currentBotId ? findBotById(currentBotId) : undefined;
  for (const id of collectBotMentionIds(message.text)) {
    const bot = findBotById(id);
    // A mention names a catalog entry; it never authorizes reading that Bot’s files or thread.
    if (
      !bot ||
      id === currentBotId ||
      bot.environmentId !== environmentId ||
      (bot.spaceId ?? null) !== (currentBot?.spaceId ?? null)
    )
      continue;
    appendContextChunks(
      records,
      links,
      "yotile-bot-mention",
      `@${bot.name}`,
      `@${bot.name} (id=${id})`,
    );
  }
  if (!links.length) return message;
  return {
    ...message,
    text: message.text + "\n\n" + links.join(" "),
    context: { ...message.context, version: 1 as const, records },
  };
}

export async function botTurnContext(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  id: string,
  projectId: ProjectId | undefined,
  message: { text: string; messageId?: string; context?: OrchestrationMessageContext },
  options?: {
    isRemote?: boolean;
    workspaceRoot?: string | undefined;
    freshContext?: boolean;
    provider?: string | undefined;
  },
) {
  message = stripHiddenBotContext(message);
  const isRemote = Boolean(options?.isRemote);
  const isSlash = /^\s*\/[a-z][\w-]*(?:\s|$)/i.test(message.text);
  async function prepare() {
    const delivery = await prepareDelivery(
      { environmentId, threadId, botId: id, remote: isRemote },
      options?.provider,
      options?.freshContext || isSlash,
    );
    const snapshot = await botRequest<TurnSnapshot>(
      id,
      "/" + encodeURIComponent(id) + "/turn",
      "POST",
      {
        environmentId,
        threadId,
        projectId,
        workspaceRoot: options?.workspaceRoot,
        contextVersion: 1,
        contextEpoch: delivery.contextEpoch,
        messageId: message.messageId,
        ...(options?.freshContext ? { freshContext: true } : {}),
        ...(isRemote ? { remote: true } : {}),
        query: isSlash ? "" : message.text.slice(0, 2000),
        ...(options?.freshContext ? { signals: { newTopic: true } } : {}),
      },
    );
    return { delivery, snapshot };
  }
  let prepared: Awaited<ReturnType<typeof prepare>>;
  try {
    prepared = await prepare();
  } catch (error) {
    // The first attempt never reached native send. Rebuild the whole delivery after refreshing
    // its identity; retrying only the HTTP request would leave the assembled delivery revoked.
    if (!(error instanceof BotRequestError) || error.status !== 401 || !(await recoverDeviceForTurn()))
      throw error;
    prepared = await prepare();
  }
  const { delivery, snapshot } = prepared;
  if (
    isRemote &&
    requiresRemoteTurnContext() &&
    (!snapshot.context || snapshot.threadHostVerified !== true)
  )
    throw new Error(
      pickLocale(
        "Could not verify focus and permissions for the remote chat. Sending stopped.",
        "无法核验远端会话的项目焦点与授权，发送已停止",
      ),
    );
  const withMentions =
    isSlash && !options?.freshContext
      ? message
      : appendMentionedBotsContext(message, environmentId, id);
  const records = [...(withMentions.context?.records ?? [])];
  const links: string[] = [];
  const markSent = delivery.assemble(snapshot, records, links, isSlash && !options?.freshContext);
  return {
    message: links.length
      ? {
          ...withMentions,
          text: withMentions.text + "\n\n" + links.join(" "),
          context: { ...withMentions.context, version: 1 as const, records },
        }
      : withMentions,
    markSent,
    observe: delivery.observe,
  };
}

type TurnThread = Parameters<typeof isRetiredProjectChatThread>[0] & { projectId: ProjectId };
type ReadTurnThread = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => TurnThread | null | undefined;
type WithThreadFamily = <A>(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  read: () => A,
) => Promise<A>;

export function withBotTurns<A, E>(
  native: AtomCommand<{ environmentId: EnvironmentId; input: StartThreadTurnInput }, A, E>,
  threadOf: ReadTurnThread,
  withThreadFamily: WithThreadFamily,
): typeof native {
  return {
    ...native,
    run(registry, target) {
      const { environmentId, input } = target;
      const createdIn = input.bootstrap?.createThread?.projectId;
      const resumedIn = input.bootstrap?.existingThread?.projectId;
      if (
        hasRetiredProjectChatId(
          input.threadId,
          createdIn,
          resumedIn,
          input.sourceProposedPlan?.threadId,
        )
      ) {
        return failSend(getRetiredProjectChatMessage());
      }
      const thread = threadOf(environmentId, input.threadId);
      if (
        !thread &&
        !createdIn &&
        !isBotThread(input.threadId) &&
        !isRoomLaneThread(input.threadId)
      ) {
        return Effect.promise(() =>
          withThreadFamily(environmentId, input.threadId, () =>
            threadOf(environmentId, input.threadId),
          ),
        ).pipe(
          Effect.flatMap((loaded) =>
            loaded
              ? checkOriginAndSend(loaded)
              : failSend(
                  pickLocale(
                    "Could not verify the local thread owner. Reopen the chat and try again.",
                    "无法核对本机线程归属，请重新打开会话后再发送。",
                  ),
                ),
          ),
        );
      }
      return checkOriginAndSend(thread);

      function checkOriginAndSend(thread: ReturnType<ReadTurnThread>) {
        if (thread && isRetiredProjectChatThread(thread))
          return failSend(getRetiredProjectChatMessage());
        if (createdIn || thread?.launchedFrom !== undefined) return send(thread);
        return Effect.promise(() =>
          resolveThreadLaunchOrigin({ environmentId, threadId: input.threadId }),
        ).pipe(
          Effect.flatMap((launchedFrom) => {
            if (launchedFrom === undefined)
              return failSend(
                pickLocale(
                  "Could not verify the chat origin. Reopen the chat and try again.",
                  "无法核对会话来源，请重新打开会话后再发送。",
                ),
              );
            return isRetiredProjectChatThread({ launchedFrom })
              ? failSend(getRetiredProjectChatMessage())
              : send(thread);
          }),
        );
      }

      function send(thread: ReturnType<ReadTurnThread>) {
        const projectId = thread?.projectId ?? createdIn ?? resumedIn;
        if (isRoomLaneThread(input.threadId)) {
          if (consumePreparedRoomMessage(input.message)) return native.run(registry, target);
          return Effect.die(
            new Error(
              pickLocale(
                "Send from the room to verify the recipients.",
                "请从群聊发送消息，以便核对接收范围。",
              ),
            ),
          );
        }
        const matchedBot =
          findBot(environmentId, projectId) ?? findBotByProject(projectId, environmentId);
        const id =
          matchedBot?.id ??
          (!catalogLoaded() && projectId && isBotProject(projectId)
            ? projectId.slice("yotile-bot-project-".length)
            : !projectId && isBotThread(input.threadId)
              ? input.threadId.slice("yotile-bot-thread-".length)
              : undefined);
        const isRemote = isRemoteEnvironment(environmentId, matchedBot?.environmentId);
        if (!id) {
          const message = stripHiddenBotContext(input.message);
          const decorated = appendMentionedBotsContext(message, environmentId);
          return native.run(registry, {
            environmentId,
            input: { ...input, message: { ...message, ...decorated } },
          });
        }
        const remember = /^\s*(?:Ultrathink:\s*)?(?:Remember|记住)\s*[:：]([\s\S]*)$/i.exec(
          stripHiddenBotContext(input.message).text,
        );
        if (remember) {
          const fact = remember[1]?.trim();
          if (!fact || input.bootstrap || input.message.attachments.length) {
            return Effect.die(
              new Error(
                pickLocale(
                  "Send plain text memory in a direct chat with a bound Bot.",
                  "请在已绑定的 Bot 私聊中发送纯文本记忆内容",
                ),
              ),
            );
          }
          return Effect.promise(async () => {
            await rememberInChat(id, {
              fact,
              environmentId,
              projectId,
              threadId: input.threadId,
              remote: isRemote,
              requestId: input.message.messageId,
            });
            input.onSent?.();
            // This action is handled locally. No T3 message or run is created.
            return { sequence: 0 } as A;
          });
        }
        const workspaceRoot = projectId
          ? appAtomRegistry.get(environmentProjects.projectAtom({ environmentId, projectId }))
              ?.workspaceRoot
          : undefined;
        return sendWithContext(() =>
          botTurnContext(environmentId, input.threadId, id, projectId, input.message, {
            isRemote,
            workspaceRoot,
            freshContext: input.freshContext === true,
            provider: input.modelSelection?.instanceId,
          }),
        );
      }

      function sendWithContext(prepare: () => ReturnType<typeof botTurnContext>) {
        return Effect.promise(() =>
          prepare().catch((error) => {
            showSendError(
              error instanceof Error
                ? error.message
                : pickLocale("Check the local connection", "请检查本机连接"),
            );
            throw error;
          }),
        ).pipe(
          Effect.flatMap(({ message, markSent, observe }) => {
            const send = native.run(registry, {
              environmentId,
              input: { ...input, message: { ...input.message, ...message } },
            });
            if (!markSent) return send;
            const stop = observe(input.message.messageId, markSent);
            return send.pipe(
              Effect.onError((cause) =>
                // The composer can interrupt dispatch once it observes the ended run itself.
                Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(stop),
              ),
            );
          }),
        );
      }
    },
  };
}

function showSendError(description: string) {
  toastManager.add({
    type: "error",
    title: pickLocale("Bot message not sent", "Bot 消息未发送"),
    description,
  });
}

function failSend(description: string) {
  return Effect.sync(() => showSendError(description)).pipe(
    Effect.andThen(Effect.die(new Error(description))),
  );
}
