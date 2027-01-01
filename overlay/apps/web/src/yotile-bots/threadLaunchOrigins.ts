import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const projectionRpc = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "yotile-bots:launch-origin",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

async function readLaunchOrigin({ environmentId, threadId }: ScopedThreadRef) {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectionRpc,
    { environmentId, input: { threadId, fields: [] } },
    { reportFailure: false, reportDefect: false, signal: AbortSignal.timeout(5000) },
  );
  return result._tag === "Success" ? (result.value.thread.launchedFrom ?? null) : undefined;
}

export const launchOriginRetryDelayMs = 1000;
let origins: ReadonlyMap<string, OrchestrationV2ThreadReference | null> = new Map();
const loading = new Map<string, Promise<boolean>>();
const retryAfter = new Map<string, number>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLaunchOrigins() {
  return useSyncExternalStore(subscribe, () => origins);
}

export function useEnsureThreadLaunchOrigins(
  missingOrigins: ReadonlyMap<string, ScopedThreadRef> | undefined,
  connectedIds: readonly EnvironmentId[],
) {
  useEffect(() => {
    const connected = new Set(connectedIds);
    const refs = [...(missingOrigins?.values() ?? [])].filter((ref) =>
      connected.has(ref.environmentId),
    );
    if (!refs.length) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void ensureThreadLaunchOrigins(refs).then((shouldRetry) => {
      if (cancelled || !shouldRetry) return;
      timer = setTimeout(() => void ensureThreadLaunchOrigins(refs), launchOriginRetryDelayMs);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connectedIds, missingOrigins]);
}

// Returns true when at least one origin still needs a retry.
export async function ensureThreadLaunchOrigins(refs: Iterable<ScopedThreadRef>) {
  const retry = await Promise.all(
    Array.from(refs, (ref) => {
      const key = scopedThreadKey(ref);
      if (origins.has(key)) return false;
      const pending = loading.get(key);
      if (pending) return pending;
      if (Date.now() < (retryAfter.get(key) ?? 0)) return true;
      retryAfter.delete(key);
      const request = readLaunchOrigin(ref)
        .catch(() => undefined)
        .then((origin) => {
          if (origin === undefined) {
            retryAfter.set(key, Date.now() + launchOriginRetryDelayMs);
            return true;
          }
          origins = new Map(origins).set(key, origin);
          for (const listener of listeners) listener();
          return false;
        })
        .finally(() => loading.delete(key));
      loading.set(key, request);
      return request;
    }),
  );
  return retry.some(Boolean);
}

export async function resolveThreadLaunchOrigin(ref: ScopedThreadRef) {
  await ensureThreadLaunchOrigins([ref]);
  return origins.get(scopedThreadKey(ref));
}
