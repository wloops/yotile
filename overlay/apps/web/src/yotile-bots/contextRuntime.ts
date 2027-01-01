import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { botRequest } from "./client";
import {
  beginDelivery,
  blockNames,
  checkContext,
  continuity,
  deliveryOutcome,
  trackDelivery,
  usesLegacySnapshot,
  type Receiver,
  type TurnSnapshot,
} from "./contextDelivery";
import { pickLocale } from "./i18n";

export function appendContextChunks(
  records: ComposerContextRecord[],
  links: string[],
  kind: string,
  label: string,
  content: string,
) {
  for (let offset = 0; offset < content.length; offset += 8000) {
    const record = {
      version: 1 as const,
      kind,
      contextId: ComposerContextId.make(crypto.randomUUID()),
      label,
      payload: content.slice(offset, offset + 8000),
    };
    records.push(record);
    links.push(formatComposerContextReference(record));
  }
}

type Target = Receiver & { environmentId: EnvironmentId; threadId: ThreadId };
const preparedRoomMessages = new WeakSet<object>();

export function authorizePreparedRoomMessage(message: object) {
  preparedRoomMessages.add(message);
}

export function consumePreparedRoomMessage(message: object) {
  return preparedRoomMessages.delete(message);
}

export async function prepareDelivery(receiver: Target, provider?: string, fresh = false) {
  const { environmentThreadDetails, environmentThreadShells } = await import("~/state/threads");
  const ref = { environmentId: receiver.environmentId, threadId: receiver.threadId };
  const atom = environmentThreadDetails.stateAtom(ref);
  const state = appAtomRegistry.get(atom);
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const projection = state.status === "live" ? Option.getOrUndefined(state.data) : undefined;
  const observed = continuity(projection, shell?.latestRun?.runId);
  const providerInstance = provider ?? shell?.modelSelection.instanceId;
  const delivery = beginDelivery(receiver, providerInstance, fresh, {
    ...observed,
    boundary: JSON.stringify([observed.boundary, shell?.activeProviderThreadId]),
    uncertain:
      observed.uncertain || Boolean(shell?.latestRun && shell.latestRun.status !== "completed"),
  });
  return {
    observe: (messageId: string, settle: (runId?: string) => void) =>
      observeDelivery(atom, messageId, settle),
    contextEpoch: delivery.contextEpoch,
    assemble(
      snapshot: TurnSnapshot,
      records: ComposerContextRecord[],
      links: string[],
      slash = false,
    ) {
      if (!delivery.current())
        throw new Error(pickLocale("Context changed. Send again.", "上下文已变化，请重新发送"));
      const { botId } = receiver;
      const { context, instructions, revision, recall } = snapshot;
      if (usesLegacySnapshot(receiver, context, snapshot.snapshotScope)) {
        if (!instructions?.trim() || (receiver.roomId && recall))
          throw new Error(
            pickLocale(
              "No safe context snapshot available. Sending stopped.",
              "未获得安全的上下文快照，发送已停止",
            ),
          );
        if (fresh || (!slash && (!revision || revision !== delivery.legacyRevision)))
          appendContextChunks(records, links, "yotile-instructions", "AGENTS.md", instructions);
        if (!slash && recall?.trim())
          appendContextChunks(
            records,
            links,
            "yotile-memory-recall",
            pickLocale("Memory recall", "按需召回记忆"),
            recall,
          );
        return (runId?: string) => {
          if (runId && !slash) delivery.confirm(runId, revision);
        };
      }
      checkContext(context);
      for (const block of context.blocks) {
        if (!slash && block.text?.trim())
          appendContextChunks(
            records,
            links,
            block.kind === "recall" ? "yotile-memory-recall" : "yotile-instructions",
            blockNames[block.kind],
            block.text,
          );
      }
      const deliveryId = context.deliveryId;
      const settle = trackDelivery(receiver, context, delivery, async () => {
        if (context.daemonReceipt) return;
        const result = await botRequest<{ acknowledged: boolean }>(botId, "/context/ack", "POST", {
          deliveryId,
          ...(snapshot.threadHostVerified && {
            environmentId: receiver.environmentId,
            threadId: receiver.threadId,
            remote: true,
          }),
        });
        if (result?.acknowledged !== true)
          throw new Error(
            pickLocale("No valid context receipt received", "未收到有效的上下文回执"),
          );
      });
      // A provider command consumes the literal command, not a decorated message.
      if (slash) {
        void settle();
        return undefined;
      }
      return settle;
    },
  };
}

// A successful dispatch may be queued. Only the matching completed run proves receipt.
function observeDelivery(
  atom: import("effect/reactivity/Atom").Atom<EnvironmentThreadState>,
  messageId: string,
  settle: (runId?: string) => void,
) {
  const unmount = appAtomRegistry.mount(atom);
  let unsubscribe = () => {};
  let done = false;
  const finish = (runId?: string) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unsubscribe();
    unmount();
    settle(runId);
  };
  const timer = setTimeout(() => finish(), 30 * 60_000);
  const inspect = (state: EnvironmentThreadState) => {
    if (state.status === "deleted") return finish();
    const thread = Option.getOrUndefined(state.data);
    if (!thread || state.status !== "live") return;
    const outcome = deliveryOutcome(thread, messageId);
    if (outcome === "completed") finish(thread.runs.find((r) => r.userMessageId === messageId)?.id);
    else if (outcome === "failed") finish();
  };
  unsubscribe = appAtomRegistry.subscribe(atom, inspect);
  inspect(appAtomRegistry.get(atom));
  return () => finish();
}
