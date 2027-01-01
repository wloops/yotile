import { storageError } from "./storage/errors.mjs";

const invalid = () => storageError(502, "Hub 主机上下文镜像无效");

// Full polling responses and per-request responses travel independently. Merge them by the
// Hub's own revision, while preserving offline changes until a /turn has reconciled them.
export function mergeHostContext(current, snapshot) {
  if (!snapshot || ![true, false].includes(snapshot.complete) || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
      snapshot.contextV1?.version !== 1 || !snapshot.contextV1.threads || !snapshot.contextV1.scopes ||
      Array.isArray(snapshot.contextV1.threads) || Array.isArray(snapshot.contextV1.scopes) || !Array.isArray(snapshot.threadFocuses))
    throw invalid();
  if (Number.isSafeInteger(current.hubContextRevision) && snapshot.revision < current.hubContextRevision) return null;
  const dirty = new Set(current.hubContextDirty ?? []);
  const threads = { ...(snapshot.complete ? snapshot.contextV1.threads : current.contextV1?.threads) };
  const scopes = { ...(snapshot.complete ? snapshot.contextV1.scopes : current.contextV1?.scopes) };
  const incomingBlocked = (key) => snapshot.contextV1.scopes[key] === null || snapshot.contextV1.threads[key]?.blocked === true;
  if (snapshot.complete) {
    for (const key of dirty) {
      if (incomingBlocked(key)) { dirty.delete(key); continue; }
      if (Object.hasOwn(current.contextV1?.threads ?? {}, key)) threads[key] = current.contextV1.threads[key];
      else delete threads[key];
      if (Object.hasOwn(current.contextV1?.scopes ?? {}, key)) scopes[key] = current.contextV1.scopes[key];
      else delete scopes[key];
    }
  } else {
    const key = snapshot.key;
    const target = snapshot.focusTarget;
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || typeof target?.bot_id !== "string" ||
        typeof target?.environment_id !== "string") throw invalid();
    // A Hub-side block is authoritative even when this key has offline changes.
    if (incomingBlocked(key) || !dirty.has(key)) {
      if (Object.hasOwn(snapshot.contextV1.threads, key)) threads[key] = snapshot.contextV1.threads[key];
      else delete threads[key];
      if (Object.hasOwn(snapshot.contextV1.scopes, key)) scopes[key] = snapshot.contextV1.scopes[key];
      else delete scopes[key];
    }
    if (incomingBlocked(key) || snapshot.settled === true) dirty.delete(key);
  }
  const target = snapshot.focusTarget;
  const threadFocuses = snapshot.complete ? snapshot.threadFocuses : [
    ...(current.hubThreadFocuses ?? []).filter((row) => row.bot_id !== target?.bot_id || row.environment_id !== target?.environment_id),
    ...snapshot.threadFocuses,
  ];
  return { ...current, contextV1: { version: 1, threads, scopes }, hubThreadFocuses: threadFocuses,
    hubContextDirty: [...dirty], hubContextRevision: snapshot.revision,
    ...(snapshot.complete && { hubContextReady: true }) };
}
