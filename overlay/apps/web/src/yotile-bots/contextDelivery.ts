import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { pickLocale } from "./localeText.ts";

export interface Receiver {
  botId: string;
  environmentId: string;
  threadId: string;
  roomId?: string;
  remote: boolean;
}
export interface TurnContext {
  version: 1;
  deliveryId: string;
  daemonReceipt?: boolean;
  blocks: Array<{
    kind: "core" | "project" | "working" | "recall" | "runtime";
    action: "replace" | "clear" | "reuse" | "append";
    revision: string | null;
    reason: string;
    text?: string | null;
  }>;
  diagnostics?: {
    focus?: { primaryProjectId?: string | null; relatedProjectIds?: string[]; reason?: string };
    recall?: {
      hits?: Array<{ relPath: string; line?: number; chars: number; scopeId?: string }>;
      chars?: number;
      mode?: string;
      degradedReason?: string | null;
    };
    playbooks?: string[] | null;
    providerCache?: "hit" | "miss" | null;
  };
}

export interface TurnSnapshot {
  snapshotScope?: "room-public-v1";
  threadHostVerified?: boolean;
  instructions: string;
  revision?: string;
  recall?: string | null;
  context?: TurnContext;
}

export const blockNames = {
  get core() {
    return pickLocale("Core rules", "核心规则");
  },
  get project() {
    return pickLocale("Project", "项目");
  },
  get working() {
    return pickLocale("Working state", "工作态");
  },
  get recall() {
    return pickLocale("Memory recall", "按需召回记忆");
  },
  get runtime() {
    return pickLocale("Runtime", "执行环境");
  },
};
export const actionLabels = {
  get replace() {
    return pickLocale("Replace", "替换");
  },
  get reuse() {
    return pickLocale("Reuse", "沿用");
  },
  get clear() {
    return pickLocale("Clear", "清空");
  },
  get append() {
    return pickLocale("Append", "追加");
  },
};

export function checkContext(context: TurnContext | undefined): asserts context is TurnContext {
  if (
    !context ||
    context.version !== 1 ||
    typeof context.deliveryId !== "string" ||
    !context.deliveryId.trim() ||
    !Array.isArray(context.blocks) ||
    context.blocks.length !== Object.keys(blockNames).length ||
    new Set(context.blocks.map((b) => b?.kind)).size !== context.blocks.length ||
    context.blocks.some(
      (b) =>
        !b ||
        !Object.hasOwn(blockNames, b.kind) ||
        !Object.hasOwn(actionLabels, b.action) ||
        typeof b.reason !== "string" ||
        (b.text != null && typeof b.text !== "string") ||
        (b.action === "reuse" ? Boolean(b.text?.trim()) : !b.text?.trim()),
    )
  ) {
    throw new Error(
      pickLocale(
        "Could not verify context scope. Sending stopped. Upgrade the local Bot daemon.",
        "无法确认上下文范围，已停止发送。请升级本机 Bot 守护进程。",
      ),
    );
  }
}

export function usesLegacySnapshot(
  receiver: Receiver,
  context: TurnContext | undefined,
  scope?: string,
) {
  return (
    context === undefined &&
    !requiresBlocks(receiver.botId) &&
    (!receiver.roomId || scope === "room-public-v1")
  );
}

export type Projection = Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">;
export function deliveryOutcome(projection: Projection, messageId: string) {
  const run = projection.runs.find((r) => r.userMessageId === messageId);
  if (!run) return "pending";
  if (run.status === "completed") return "completed";
  if (run.completedAt || ["failed", "rolled_back", "cancelled", "interrupted"].includes(run.status))
    return "failed";
  return "pending";
}

interface ObservedContext {
  latestRunId: string | undefined;
  boundary: string | undefined;
  uncertain: boolean;
}

export function continuity(
  projection: Projection | undefined,
  latestRunId?: string | null,
): ObservedContext {
  const latest = projection?.runs.reduce<Projection["runs"][number] | undefined>(
    (current, run) => (!current || run.ordinal > current.ordinal ? run : current),
    undefined,
  );
  const boundary = projection?.turnItems.findLast(
    (item) => item.type === "compaction" || item.type === "handoff",
  );
  return {
    latestRunId: latestRunId ?? latest?.id,
    boundary: boundary?.id,
    uncertain:
      !projection ||
      Boolean(latest && latest.status !== "completed") ||
      Boolean(latestRunId && latestRunId !== latest?.id),
  };
}

type Receipt = {
  receiver: Receiver;
  epoch: string;
  provider: string | undefined;
  boundary: string | undefined;
  runId?: string | undefined;
  legacyRevision?: string | undefined;
  confirmed: boolean;
};
const receivers = new Map<string, Receipt>();
const v1Bots = new Set<string>();
export function requiresBlocks(botId: string) {
  return v1Bots.has(botId);
}
export function requireBlocks(botId: string) {
  v1Bots.add(botId);
}

// A browser restart, unconfirmed send, other writer or changed provider is a cold receiver.
export function beginDelivery(
  receiver: Receiver,
  provider?: string,
  fresh = false,
  observed = continuity(undefined),
) {
  const key = JSON.stringify([
    receiver.botId,
    receiver.environmentId,
    receiver.threadId,
    receiver.roomId,
    receiver.remote,
  ]);
  const previous = receivers.get(key);
  const reuse =
    previous?.confirmed &&
    !fresh &&
    !observed.uncertain &&
    previous.provider === provider &&
    previous.runId === observed.latestRunId &&
    previous.boundary === observed.boundary;
  const receipt: Receipt = {
    receiver,
    provider,
    boundary: observed.boundary,
    confirmed: false,
    epoch: reuse ? previous.epoch : crypto.randomUUID(),
    legacyRevision: reuse ? previous.legacyRevision : undefined,
  };
  receivers.delete(key);
  if (receivers.size >= 256) receivers.delete(receivers.keys().next().value!);
  receivers.set(key, receipt);
  return {
    contextEpoch: receipt.epoch,
    legacyRevision: receipt.legacyRevision,
    current: () => receivers.get(key) === receipt,
    confirm(runId?: string, legacyRevision?: string) {
      if (receivers.get(key) !== receipt) return;
      receipt.confirmed = true;
      receipt.runId = runId;
      receipt.legacyRevision = legacyRevision;
    },
  };
}

export function diagnosticRow(receiver: Receiver, context: TurnContext) {
  const d = context.diagnostics;
  // Never keep the returned object, user query, context text or a full recall hit.
  return {
    ...receiver,
    id: context.deliveryId,
    at: Date.now(),
    blocks: context.blocks.map(({ kind, action, reason, text }) => ({
      kind,
      action,
      reason,
      chars: text?.length ?? 0,
    })),
    primary: d?.focus?.primaryProjectId ?? null,
    related: d?.focus?.relatedProjectIds?.slice() ?? [],
    focusReason: d?.focus?.reason,
    sources:
      d?.recall?.hits?.map(({ relPath, line, chars, scopeId }) => ({
        relPath,
        line,
        chars,
        scopeId,
      })) ?? [],
    recallChars: d?.recall?.chars,
    recallMode: d?.recall?.mode,
    degraded: d?.recall?.degradedReason,
    playbooks: d?.playbooks?.slice(),
    providerCache: d?.providerCache,
  };
}
export const deliveryLabels = {
  get pending() {
    return pickLocale("Awaiting delivery", "等待交付");
  },
  get unconfirmed() {
    return pickLocale("Unconfirmed. Will retry next turn.", "未确认，下轮重发");
  },
  get delivered() {
    return pickLocale("Delivered", "已交付");
  },
  get failed() {
    return pickLocale("Receipt failed. Will retry next turn.", "回执失败，下轮重发");
  },
};
type Row = ReturnType<typeof diagnosticRow> & { status: keyof typeof deliveryLabels };
let rows: Row[] = [];
const listeners = new Set<() => void>();
export const diagnosticRows = () => rows;
export function subscribeDiagnostics(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(next: Row[]) {
  rows = next;
  for (const fn of listeners) fn();
}
export function forgetContext(botId: string) {
  for (const [key, receipt] of receivers)
    if (receipt.receiver.botId === botId) receivers.delete(key);
  publish(rows.filter((r) => r.botId !== botId));
}
export function forgetProjectContext() {
  receivers.clear();
  publish([]);
}
export function trackDelivery(
  receiver: Receiver,
  context: TurnContext,
  delivery: ReturnType<typeof beginDelivery>,
  ack: () => Promise<unknown>,
) {
  requireBlocks(receiver.botId);
  const row: Row = { ...diagnosticRow(receiver, context), status: "pending" };
  publish([row, ...rows.slice(0, 49)]);
  let settled = false;
  return async (runId?: string) => {
    if (settled) return;
    settled = true;
    let status: Row["status"] = "unconfirmed";
    if (runId && delivery.current()) {
      try {
        await ack();
        delivery.confirm(runId);
        status = "delivered";
      } catch {
        status = "failed";
      }
    }
    if (rows.includes(row)) publish(rows.map((r) => (r === row ? { ...row, status } : r)));
  };
}
