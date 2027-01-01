import {
  autoPairDeviceKey,
  daemonOrigin,
  deviceProof,
  forgetDeviceKey,
  loadDeviceKey,
  pairDeviceKey,
} from "./deviceIdentity";
import { readDeviceRevocation, writeDeviceRevocation } from "./deviceRevocation";
import type { AvatarAppearance } from "./avatarAppearance";
import type { Routine, RoutineInput, RoutineList, RoutineOverview } from "./routineTypes";
import { forgetContext, requireBlocks } from "./contextDelivery";
import { useSyncExternalStore } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import { pickLocale } from "./i18n";

export interface AvatarImage {
  mime: "image/png" | "image/svg+xml";
  data: string;
}
export interface SharedMemory {
  path: string;
  content: string;
  revision: string;
}
export interface SpaceSummary {
  id: string;
  name: string;
  color: string;
  order: number;
}
export interface Space extends SpaceSummary, SharedMemory {
  botCount: number;
  roomCount: number;
}
type SpaceFields = Pick<SpaceSummary, "name" | "color" | "order"> & { content: string };

export interface SyncStatus {
  enabled: boolean;
  degraded?: boolean;
  state: "idle" | "syncing";
  lastSyncAt: string | null;
  lastError: string | null;
}
export interface LinkedProject {
  key?: string;
  missing?: boolean;
  id: string;
  name: string;
  path: string;
}
export interface SleepNotice {
  id: string;
  endedAt: string;
  archivedTotal: number;
  purgedArchive: number;
}
export interface BotSummary {
  id: string;
  spaceId?: string | null;
  name: string;
  color: string;
  icon?: string;
  avatarAppearance?: AvatarAppearance;
  pinned?: boolean;
  dir: string;
  projects: LinkedProject[];
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
  revision?: string;
  memoryHash?: string;
  latestLearned?: string | null;
  latestSleepNotice?: SleepNotice | null;
  defaultModel?: ModelSelection | null;
  defaultRuntimeMode?: RuntimeMode | null;
}
export interface Bot extends BotSummary {
  privateContentAvailable?: false;
  instructions: string;
  memory: string;
  workingState?: string;
  revision: string;
}
export interface DailyNoteSummary {
  date: string;
  relPath: string;
  size: number;
  updatedAt?: string;
}
export interface DailyNoteDoc {
  date: string;
  relPath: string;
  content: string;
  revision: string | null;
  size: number;
  exists: boolean;
  updatedAt?: string;
}
export interface PersonSummary {
  name: string;
  relPath: string;
  size: number;
  updatedAt?: string;
}
export interface PersonDoc {
  name: string;
  relPath: string;
  content: string;
  revision: string | null;
  size: number;
  exists: boolean;
  updatedAt?: string;
}
export interface WorkingStateDoc {
  relPath: string;
  content: string;
  revision: string | null;
  size: number;
  exists: boolean;
  updatedAt?: string;
}
export interface MemorySearchHit {
  source: "state" | "memory" | "note" | "person" | "archive";
  relPath: string;
  line?: number;
  date?: string;
  name?: string;
  id?: string;
  reason?: string;
  archivedAt?: string;
  text: string;
  score: number;
}
export interface MemorySearchResponse {
  query: string;
  results: MemorySearchHit[];
  mode: "lexical" | "hybrid";
  degradedReason?: string;
}
export interface MemoryArchiveEntry {
  id: string;
  content: string;
  rawLine: string;
  section: "Pinned" | "Learned";
  archivedAt: string;
  reason: string;
  mergedInto: string | null;
  sourceDate: string | null;
}
export interface MemoryArchivePage {
  total: number;
  offset: number;
  limit: number;
  entries: MemoryArchiveEntry[];
}
export interface MemorySleepConfig {
  enabled: boolean;
  dailyTime: string;
  temporaryTtlDays: number;
  archiveRetentionDays: number;
  semantic: {
    enabled: boolean;
    provider: "none" | "openai-compatible" | "ollama";
    baseUrl: string;
    embeddingModel: string;
    toolModel: string;
    hasApiKey?: boolean;
  };
}

export type PipelineOptionValue = string | string[] | string[][];
export interface PipelineOptionField {
  key: string;
  label: string;
  type: "string" | "select" | "stringList" | "keywordGroups";
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
  affectsIdentity?: boolean;
}

export interface PipelineSettingsPatch {
  enabled?: boolean;
  projectName?: string;
  t3?: Partial<PipelineStatus["t3"]>;
  options?: Record<string, PipelineOptionValue>;
  confirmIdentityChange?: boolean;
  revision?: string;
}

export interface PipelineStatus {
  botId: string;
  botName: string;
  id: string;
  projectName: string;
  adapter: string;
  adapterLabel: string;
  targets: Array<{ role: "source" | "destination" | "scope"; label: string; value: string }>;
  bindings?: Array<{ label: string; value: string }>;
  optionSchema: PipelineOptionField[];
  optionValues: Record<string, PipelineOptionValue>;
  revision: string;
  t3: { model: string; baseRef: string };
  enabled: boolean;
  schedulerDeviceId: string | null;
  isSchedulerHost: boolean;
  intervalSeconds: number;
  running: boolean;
  stateOwnerMismatch: boolean;
  seenCount: number | null;
  issueCount: number | null;
  threadCount: number | null;
  pendingCount: number | null;
  lastRunAt: string | null;
  lastRunOk?: boolean | null;
  lastDryRunAt?: string | null;
  lastSeenAt?: string | null;
  sourceStatuses?: Array<{
    name: string;
    resolvedId: string | null;
    lastSeenAt: string | null;
    seenCount: number;
  }>;
  lastError: string | null;
}

export interface PipelineRunResult {
  dryRun: boolean;
  results: Array<
    {
      pipelineId: string;
    } & (
      | { error: string }
      | {
          observed: number;
          batches: number;
          issueCreations: number;
          issueComments: number;
          threads: number;
          heldBatches: number;
          skippedSeen: number;
          truncated: boolean;
          recovered: boolean;
        }
    )
  >;
}

export type DiskCheckMode = "dry-run" | "report" | "clean-logs";
export interface DiskCheckSettings {
  enabled: boolean;
  schedule:
    | { type: "weekly"; weekday: number; hour: number; minute: number }
    | { type: "interval"; intervalHours: number };
  cleanClosedRotatedLogs: boolean;
  defaultCaches: boolean;
  thresholdGiB: number;
  hysteresisGiB: number;
  logRetentionDays: number;
  duTimeoutSec: number;
  extraWorktreeDirs: string[];
  extraCachePaths: Record<string, string>;
}

export interface DiskWorktree {
  number: number | null;
  path: string;
  kib: number | null;
  branch: string | null;
  dirtyCount: number | null;
  ahead: number | null;
  behind: number | null;
  hasUpstream: boolean;
  upstreamGone: boolean;
  busy: boolean;
  locked: boolean;
  orphan: boolean;
  kind: "repo" | "worktree";
}

export interface DiskScan {
  startedAt: string;
  dryRun: boolean;
  availKib: number | null;
  capacity: string | null;
  lowSpace: boolean;
  thresholdGiB: number | null;
  cleanableLogs: { count: number; bytes: number } | null;
  logOccupancyVerified: boolean | null;
  advisory: {
    worktrees: DiskWorktree[];
    caches: Array<{ number: number | null; key: string | null; path: string; kib: number | null }>;
    worktreeCount: number;
    cacheCount: number;
  } | null;
}

export interface DiskCheckStatus extends Pick<
  DiskCheckSettings,
  "enabled" | "schedule" | "cleanClosedRotatedLogs"
> {
  running: boolean;
  nextRunAt: string | null;
  settings: DiskCheckSettings;
  canCleanLogs: boolean;
  activeRunId?: string | null;
  reportVersion?: string | null;
  stateError?: string | null;
  lastReportAt: string | null;
  reportScan: (DiskScan & { reportReference: "default" | "configured" | null }) | null;
  lastRun: {
    runId?: string;
    startedAt: string;
    finishedAt?: string;
    error?: string | null;
    dryRun: boolean;
    mode?: DiskCheckMode;
    deletedLogs?: number;
    outcome: "completed" | "locked" | "failed";
  } | null;
  lastScan: DiskScan | null;
}

export interface PipelinesGlobalPatch {
  intervalSeconds?: number;
  schedulerToThisHost?: boolean;
  revision?: string;
  confirmed: true;
}

export interface MemorySleepBatch {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  trigger: "scheduled" | "manual";
  totalTargets: number;
  succeededCount: number;
  failedCount: number;
  archivedTotal: number;
  items: Array<{
    id: string;
    botId: string | null;
    botName: string | null;
    projectId: string | null;
    projectName: string | null;
    status: "succeeded" | "failed";
    examined: number;
    archivedCount: number;
    error: string | null;
  }>;
}

export interface KernelFreeze {
  id: string;
  code: string;
  detail: string;
  job: { kind: string; ownerId: string; id: string };
  lastState: string;
  terminationPending?: boolean;
  at: number;
}
export type FreezeAction = "skip_slot" | "retry_once";
export const getKernelFreezes = () => request<{ freezes: KernelFreeze[] }>("/kernel/freezes");
export const resolveKernelFreeze = (id: string, action: FreezeAction) =>
  request<KernelFreeze>("/kernel/freezes/" + encodeURIComponent(id) + "/resolve", "POST", {
    confirmed: true,
    action,
  });

export interface EnginesStatus {
  freezes?: KernelFreeze[];
  deviceId: string | null;
  canManageHost: boolean;
  pipelinesEnabled: boolean;
  pipelinesGlobal: {
    enabled: boolean;
    intervalSeconds: number;
    schedulerDeviceId: string | null;
    isSchedulerHost: boolean;
    revision: string;
  } | null;
  pipelines: PipelineStatus[];
  routines?: RoutineOverview[];
  routinesError?: string | null;
  diskCheck: DiskCheckStatus | null;
  memorySleep: {
    enabled: boolean;
    dailyTime: string;
    sleeping: boolean;
    isPrimaryHost: boolean;
    primaryDeviceId: string | null;
    batches?: MemorySleepBatch[];
    recentRuns?: Array<{
      id: string;
      botId: string | null;
      botName: string | null;
      projectId: string | null;
      startedAt: string;
      status: "succeeded" | "failed";
      trigger: "scheduled" | "manual";
      archivedCount: number;
    }>;
  };
}
export interface MemorySleepConfigPatch extends Partial<Omit<MemorySleepConfig, "semantic">> {
  semantic?: Partial<Omit<MemorySleepConfig["semantic"], "hasApiKey">> & { apiKey?: string };
}
interface MemorySleepSemanticResult {
  archivedSemantic: number;
  semanticStatus: "ok" | "skipped" | "error";
  semanticError: string | null;
}
export interface MemorySleepRun extends MemorySleepSemanticResult {
  id: string;
  botId: string;
  startedAt: string;
  endedAt: string;
  date: string;
  status: "succeeded" | "failed";
  trigger: "manual" | "scheduled";
  examined: number;
  archivedExact: number;
  archivedPinnedDup: number;
  archivedExpired: number;
  purgedArchive: number;
  changed: boolean;
  error: string | null;
}
export interface MemorySleepStatus {
  sleeping: boolean;
  config: MemorySleepConfig;
  lastRun: MemorySleepRun | null;
  runs: MemorySleepRun[];
  nextRunDate: string;
}
export interface MemorySleepPreview extends MemorySleepSemanticResult {
  dryRun: true;
  botId: string;
  today: string;
  examined: number;
  pinnedProtected: number;
  archiveProposed: Array<{
    id: string;
    content: string;
    reason: string;
    mergedInto: string | null;
    sourceDate: string | null;
  }>;
  archivedExact: number;
  archivedPinnedDup: number;
  archivedExpired: number;
  purgedArchive: number;
  changed: boolean;
}
export interface MemoryOverview {
  dir: string;
  memory: string;
  memoryHash: string;
  revision: string;
  today: string;
  yesterday: string;
  state?: WorkingStateDoc;
  notes: DailyNoteSummary[];
  people: PersonSummary[];
  archiveCount: number;
  sleep: MemorySleepStatus;
}
interface Catalog {
  root: string;
  storageMode?: "standalone" | "hub" | "agent" | "snapshot-follower";
  bots: BotSummary[];
  spaces: SpaceSummary[];
}
let state: Catalog & { error: string | null } = { root: "", bots: [], spaces: [], error: null };
const listeners = new Set<() => void>();
let generation = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export const yotileBotsAtom = Atom.make<ReadonlyArray<BotSummary>>([]).pipe(
  Atom.withLabel("yotile-bots:catalog"),
);

const suppressedMemoryHashes = new Map<string, string>();
export function markMemorySaved(botId: string, memoryHash?: string) {
  if (memoryHash) suppressedMemoryHashes.set(botId, memoryHash);
}
export function consumeSuppressedMemory(botId: string, memoryHash?: string): boolean {
  if (!memoryHash || suppressedMemoryHashes.get(botId) !== memoryHash) return false;
  suppressedMemoryHashes.delete(botId);
  return true;
}

const pinnedDrafts = new Map<string, string>();
export function stagePinnedDraft(id: string, fact: string) {
  pinnedDrafts.set(id, fact);
}
export function takePinnedDraft(id: string) {
  const fact = pinnedDrafts.get(id) ?? "";
  pinnedDrafts.delete(id);
  return fact;
}
let pendingBotTab: string | null = null;
export function setPendingBotTab(tab: string | null) {
  pendingBotTab = tab;
}
export function consumePendingBotTab(): string | null {
  const next = pendingBotTab;
  pendingBotTab = null;
  return next;
}

const BOT_WORKSPACE_PATTERN =
  /(?:^|[\\/])\.yotile[\\/]bots[\\/]([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})[\\/]?$/i;

export function botIdFromWorkspaceRoot(workspaceRoot?: string | null): string | null {
  if (!workspaceRoot) return null;
  return BOT_WORKSPACE_PATTERN.exec(workspaceRoot)?.[1]?.toLowerCase() ?? null;
}

export const botProjectId = (id: string) => "yotile-bot-project-" + id;
export const botThreadId = (id: string) => "yotile-bot-thread-" + id;
export const catalogLoaded = () => !!state.root;
export const requiresRemoteTurnContext = () => !catalogLoaded() || Boolean(state.storageMode);
export const findBot = (environmentId: EnvironmentId, projectId?: ProjectId | null) => {
  if (projectId == null) return undefined;
  const direct = state.bots.find(
    (b) => b.environmentId === environmentId && b.projectId === projectId,
  );
  if (direct) return direct;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId }),
  );
  const wsBotId = botIdFromWorkspaceRoot(project?.workspaceRoot);
  if (wsBotId) return state.bots.find((b) => b.id === wsBotId);
  return undefined;
};
export const findBotByProject = (
  projectId?: ProjectId | null,
  environmentId?: EnvironmentId | null,
) => {
  if (projectId == null) return undefined;
  const direct = state.bots.find(
    (b) =>
      botProjectId(b.id) === projectId ||
      (environmentId && b.environmentId === environmentId && b.projectId === projectId),
  );
  if (direct) return direct;
  if (environmentId) {
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId }),
    );
    const wsBotId = botIdFromWorkspaceRoot(project?.workspaceRoot);
    if (wsBotId) return state.bots.find((b) => b.id === wsBotId);
  }
  return undefined;
};
export const findBotById = (id: string) => state.bots.find((b) => b.id === id);
export function useBotProjects() {
  const { bots } = useBots();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const botIds = new Set(bots.map((b) => b.id.toLowerCase()));
  const projectIds = new Set(bots.map((b) => botProjectId(b.id)));
  const matchedProjectKeys = new Set<string>();
  for (const b of bots) {
    if (b.environmentId && b.projectId) matchedProjectKeys.add(b.environmentId + ":" + b.projectId);
  }
  for (const p of projects) {
    const wsBotId = botIdFromWorkspaceRoot(p.workspaceRoot);
    if (wsBotId && (botIds.has(wsBotId) || !state.root)) {
      matchedProjectKeys.add(`${p.environmentId}:${p.id}`);
    }
  }
  // Sidebar ownership also includes Bot workspaces, which support ordinary draft creation.
  return (env: EnvironmentId, project: ProjectId) =>
    projectIds.has(project) ||
    matchedProjectKeys.has(`${env}:${project}`) ||
    (!state.root && isBotProject(project));
}
export const isBotProject = (id: string) => /^yotile-bot-project-[0-9a-f-]{36}$/.test(id);
export const isBotThread = (id: string) => /^yotile-bot-thread-[0-9a-f-]{36}$/.test(id);
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class BotRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly isolationRequired = false,
    readonly code?: string,
  ) {
    super(message);
  }
}

const identities = new Map<string, string>();
let deviceKey = loadDeviceKey().catch(() => undefined);
let deviceIdentityRevision = 0;
let deviceBots: string[] = [];
let pairedDevice = false;
let manuallyRevoked = readDeviceRevocation();
let deviceRevocationRevision = 0;
function setManuallyRevoked(revoked: boolean) {
  manuallyRevoked = revoked;
  deviceRevocationRevision++;
  writeDeviceRevocation(revoked);
}
let autoPairing: Promise<unknown> | null = null;
function applyDeviceBots(
  botIds: string[],
  paired: boolean,
  retiredBotIds: string[] = [],
  keyReplaced = false,
) {
  const old = deviceBots ?? [];
  if (
    !keyReplaced &&
    !retiredBotIds.length &&
    paired === pairedDevice &&
    JSON.stringify(old) === JSON.stringify(botIds)
  )
    return;
  deviceBots = botIds;
  pairedDevice = paired;
  deviceIdentityRevision++;
  for (const id of new Set([...old, ...botIds, ...retiredBotIds])) {
    if (!retiredBotIds.includes(id) && old.includes(id) === botIds.includes(id)) continue;
    forgetContext(id);
    identityGeneration.set(id, (identityGeneration.get(id) ?? 0) + 1);
    if (botIds.includes(id)) requireBlocks(id);
  }
  for (const listener of identityChanges) listener();
}
async function installAutomaticPair(explicit: boolean) {
  const revision = deviceRevocationRevision;
  const { record, botIds } = await autoPairDeviceKey(
    () => revision === deviceRevocationRevision && (explicit || !manuallyRevoked),
    explicit,
  );
  if (revision !== deviceRevocationRevision || (!explicit && manuallyRevoked)) return false;
  const retiredBotIds = [...identities.keys()];
  identities.clear();
  if (explicit) setManuallyRevoked(false);
  deviceKey = Promise.resolve(record);
  applyDeviceBots(botIds, true, retiredBotIds, true);
  return true;
}
export async function autoPairLocalDevice() {
  await installAutomaticPair(true);
}
export async function refreshDeviceIdentity() {
  if (manuallyRevoked) return;
  const revision = deviceRevocationRevision;
  const current = deviceKey;
  const existing = await current;
  if (existing) {
    try {
      const { botIds } = await localRequest<{ botIds: string[] }>(
        "/device/session",
        "GET",
        undefined,
        5000,
      );
      if (
        Array.isArray(botIds) &&
        botIds.every((id) => typeof id === "string") &&
        current === deviceKey &&
        revision === deviceRevocationRevision &&
        !manuallyRevoked
      )
        applyDeviceBots(botIds, true);
      return;
    } catch (error) {
      if (current !== deviceKey || !(error instanceof BotRequestError && error.status === 401)) {
        /* Offline: signed requests remain fail closed and can be retried. */
        return;
      }
      await forgetDeviceKey().catch(() => {});
      deviceKey = Promise.resolve(undefined);
      applyDeviceBots([], false);
    }
  }
  if (manuallyRevoked || identities.size > 0) return;
  if (!autoPairing) {
    autoPairing = installAutomaticPair(false)
      .catch(() => {
        /* Daemon may require manual pairing code or be offline; keep manual fallback available. */
      })
      .finally(() => {
        autoPairing = null;
      });
  }
  await autoPairing;
}
export async function recoverDeviceForTurn() {
  if (manuallyRevoked || !(await deviceKey)) return false;
  const revision = deviceRevocationRevision;
  await refreshDeviceIdentity();
  return revision === deviceRevocationRevision && !manuallyRevoked && pairedDevice;
}
export async function pairLocalDevice(code: string) {
  const revision = deviceRevocationRevision;
  const { record, botIds } = await pairDeviceKey(code, () => revision === deviceRevocationRevision);
  if (revision !== deviceRevocationRevision)
    throw new Error(pickLocale("Local identity changed. Try again.", "本机身份已变化，请重新操作"));
  const retiredBotIds = [...identities.keys()];
  identities.clear();
  setManuallyRevoked(false);
  deviceKey = Promise.resolve(record);
  applyDeviceBots(botIds, true, retiredBotIds, true);
}
export async function revokeLocalDevice() {
  setManuallyRevoked(true);
  const revision = deviceRevocationRevision;
  const current = deviceKey;
  try {
    await localRequest("/device/session", "DELETE", undefined, 5000);
  } finally {
    await forgetDeviceKey();
    if (current === deviceKey && revision === deviceRevocationRevision) {
      deviceKey = Promise.resolve(undefined);
      applyDeviceBots([], false);
    }
  }
}
export const hasDeviceIdentity = () => pairedDevice;

const identityChanges = new Set<() => void>();
const identityGeneration = new Map<string, number>();
export const identityIds = () => [...new Set([...deviceBots, ...identities.keys()])];
export const identityScopeSnapshot = () =>
  JSON.stringify([
    deviceIdentityRevision,
    identityIds().map((id) => [id, identityGeneration.get(id)]),
  ]);
export function subscribeIdentityChanges(listener: () => void) {
  identityChanges.add(listener);
  return () => {
    identityChanges.delete(listener);
  };
}
export function connectedBotForSearch(preferred?: string) {
  if (preferred && identityIds().includes(preferred)) return preferred;
  return pairedDevice || identityIds().length === 1 ? identityIds()[0] : undefined;
}
export function useLocalIdentity(id: string) {
  const generation = useSyncExternalStore(
    (listener) => {
      identityChanges.add(listener);
      return () => {
        identityChanges.delete(listener);
      };
    },
    () => identityGeneration.get(id) ?? 0,
  );
  const connected = useSyncExternalStore(
    (listener) => {
      identityChanges.add(listener);
      return () => {
        identityChanges.delete(listener);
      };
    },
    () => identities.has(id) || deviceBots.includes(id),
  );
  return { generation, connected };
}
export function disconnectIdentity(id: string) {
  identities.delete(id);
  pinnedDrafts.delete(id);
  forgetContext(id);
  identityGeneration.set(id, (identityGeneration.get(id) ?? 0) + 1);
  for (const listener of identityChanges) listener();
}
export async function connectIdentity(id: string, token: string) {
  const current = deviceKey;
  if (await current)
    throw new Error(
      pickLocale("This client already uses a device identity", "此客户端已使用设备身份"),
    );
  if (!/^[A-Za-z0-9._~-]{32,256}$/.test(token))
    throw new Error(pickLocale("Invalid local credential format", "本机凭据格式无效"));
  const generation = identityGeneration.get(id);
  const list = await localRequest<{ projects: unknown }>(
    "/projects?botId=" + encodeURIComponent(id),
    "GET",
    undefined,
    5000,
    token,
  );
  if (!Array.isArray(list?.projects))
    throw new Error(
      pickLocale(
        "The local daemon did not return registered projects",
        "本机守护进程未返回项目登记列表",
      ),
    );
  if (current !== deviceKey || generation !== identityGeneration.get(id)) return;
  requireBlocks(id);
  identities.set(id, token);
  forgetContext(id);
  identityGeneration.set(id, (generation ?? 0) + 1);
  for (const listener of identityChanges) listener();
}

export async function memberMedia(
  roomId: string,
  mediaFile: string,
  members: readonly string[],
  signal?: AbortSignal,
) {
  const id = members.find((member) => identities.has(member));
  const generation = id ? identityGeneration.get(id) : undefined;
  const token = id ? identities.get(id) : undefined;
  const key = token ? undefined : await deviceKey;
  const path =
    "/bots/rooms/" + encodeURIComponent(roomId) + "/media/" + encodeURIComponent(mediaFile);
  const deadline = signal ?? AbortSignal.timeout(30_000);
  const proof = key ? await deviceProof(key, "GET", path, "", deadline) : undefined;
  const port = Number(import.meta.env.VITE_YOTILE_BOTS_PORT || 28426);
  const response = await fetch(
    "http://127.0.0.1:" +
      port +
      "/bots/rooms/" +
      encodeURIComponent(roomId) +
      "/media/" +
      encodeURIComponent(mediaFile),
    {
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      headers: token ? { Authorization: "Bearer " + token } : proof ? { Authorization: proof } : {},
      signal: deadline,
    },
  );
  if (!response.ok)
    throw new Error(
      pickLocale("Room attachment unavailable or access denied", "群聊附件不可用或无权读取"),
    );
  const blob = await response.blob();
  if (id && identityGeneration.get(id) !== generation)
    throw new Error(pickLocale("Local identity changed", "本机身份已变化"));
  return blob;
}
export async function roomEventStream(
  roomId: string,
  members: readonly string[],
  signal: AbortSignal,
) {
  const id = members.find((member) => identities.has(member));
  const token = id ? identities.get(id) : undefined;
  const key = token ? undefined : await deviceKey;
  const path = "/bots/rooms/" + encodeURIComponent(roomId) + "/events";
  const proof = key ? await deviceProof(key, "GET", path, "", signal) : undefined;
  const port = Number(import.meta.env.VITE_YOTILE_BOTS_PORT || 28426);
  return fetch("http://127.0.0.1:" + port + path, {
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal,
    headers: {
      Accept: "text/event-stream",
      ...(token ? { Authorization: "Bearer " + token } : proof ? { Authorization: proof } : {}),
    },
  });
}
export async function botRequest<T>(
  id: string,
  suffix: string,
  method = "GET",
  body?: unknown,
  timeoutMs = 10_000,
): Promise<T> {
  const token = (await deviceKey) ? undefined : identities.get(id);
  const generation = identityGeneration.get(id);
  const management = suffix.startsWith("/projects") || suffix.startsWith("/playbooks/");
  const delivery = suffix.startsWith("/delivery-runs");
  if ((management || delivery) && !token && !(await deviceKey))
    throw new Error(
      pickLocale(
        "Connect with a local credential or pair this device first",
        "请先连接本机凭据或配对设备",
      ),
    );
  const path =
    management && method === "GET"
      ? suffix + (suffix.includes("?") ? "&" : "?") + "botId=" + encodeURIComponent(id)
      : suffix;
  try {
    const signedBody =
      !token && suffix === "/context/ack" && (await deviceKey)
        ? { ...(body as object), botId: id }
        : body;
    const scopedPath =
      !token && suffix.startsWith("/search?") ? path + "&botId=" + encodeURIComponent(id) : path;
    const result = await localRequest<T>(scopedPath, method, signedBody, timeoutMs, token);
    if (generation !== identityGeneration.get(id))
      throw new Error(
        pickLocale("Local identity changed. Try again.", "本机身份已变化，请重新操作"),
      );
    return result;
  } catch (e) {
    if (
      generation === identityGeneration.get(id) &&
      e instanceof BotRequestError &&
      [401, 403, 409].includes(e.status)
    ) {
      const turn = /\/(?:turn|prepare-turn|ack|messages)$/.test(suffix);
      if (turn && (e.status !== 409 || e.isolationRequired)) requireBlocks(id);
      if (!management || e.status !== 409) forgetContext(id);
      if (token && e.status === 401) disconnectIdentity(id);
    }
    throw e;
  }
}
export function request<T>(
  suffix: string,
  method = "GET",
  body?: unknown,
  timeoutMs = suffix === "/sync" && method === "POST" ? 300_000 : 5000,
) {
  const id = /^\/([a-f0-9-]{36})(?:\/|$)/.exec(suffix)?.[1];
  return id
    ? botRequest<T>(id, suffix, method, body, timeoutMs)
    : localRequest<T>(suffix, method, body, timeoutMs);
}
async function localRequest<T>(
  suffix: string,
  method: string,
  body: unknown,
  timeoutMs: number,
  token?: string,
): Promise<T> {
  const path = "/bots" + suffix;
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const signal = AbortSignal.timeout(timeoutMs);
  const key = token ? undefined : await deviceKey;
  const proof = key ? await deviceProof(key, method, path, raw ?? "", signal) : undefined;
  const response = await fetch(daemonOrigin() + path, {
    method,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : proof ? { Authorization: proof } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(raw === undefined ? {} : { body: raw }),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (key && response.status === 401 && key === (await deviceKey)) applyDeviceBots([], false);
    const isolation = [data?.code, data?.error].includes("CONTEXT_ISOLATION_REQUIRED");
    const message = isolation
      ? pickLocale(
          "Access changed. Sending stopped. Start a new chat or room topic.",
          "可见范围已变化，已停止发送。请新建空白会话或群聊话题。",
        )
      : typeof data?.error === "string"
        ? data.error
        : response.statusText || pickLocale("Local request failed", "本机请求失败");
    throw new BotRequestError(
      token ? message.replaceAll(token, pickLocale("[Hidden]", "[已隐藏]")) : message,
      response.status,
      isolation,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  if (data === null)
    throw new Error(
      pickLocale("Invalid response from the local daemon", "本机守护进程返回无效响应"),
    );
  return data as T;
}
export const getSharedMemory = () => request<SharedMemory>("/shared");
export const saveSharedMemory = (body: { content: string; revision?: string }) =>
  request<SharedMemory>("/shared", "PUT", { ...body, confirmed: true });
const spaceEndpoint = (id: string) => "/spaces/" + encodeURIComponent(id);
export const getSpace = (id: string) => request<Space>(spaceEndpoint(id));
export const createSpace = (
  body: Pick<SpaceFields, "name" | "color" | "content"> & { order?: number },
) => request<Space>("/spaces", "POST", body);
export const saveSpace = (id: string, body: SpaceFields & { revision: string }) =>
  request<Space>(spaceEndpoint(id), "PATCH", body);
export const deleteSpace = (id: string, revision: string) =>
  request<void>(spaceEndpoint(id), "DELETE", { revision });
export const getSyncStatus = () => request<SyncStatus>("/sync");
export async function triggerSync() {
  await request("/sync", "POST", { confirmed: true });
  return getSyncStatus();
}
export const matchLocalProjects = (projects: ReadonlyArray<LinkedProject>) =>
  request<{ matched: number; updated: number }>("/match-projects", "POST", { projects });

export const getMemoryOverview = (botId: string) =>
  request<MemoryOverview>(`/${encodeURIComponent(botId)}/memory/overview`);
export async function saveBotPinnedFact(botId: string, fact: string) {
  const current = await request<{ memoryRevision: string }>(
    "/" + encodeURIComponent(botId) + "/memory/overview",
  );
  if (!current.memoryRevision)
    throw new Error(pickLocale("Could not verify the Bot memory version", "无法校验 Bot 记忆版本"));
  return botRequest<{ added: boolean }>(
    botId,
    "/" + encodeURIComponent(botId) + "/memory/pinned",
    "PUT",
    {
      fact,
      revision: current.memoryRevision,
      confirmed: true,
      confirmPinned: true,
    },
  );
}
export const getWorkingState = (botId: string) =>
  request<WorkingStateDoc>(`/${encodeURIComponent(botId)}/memory/state`);
export const saveWorkingState = (
  botId: string,
  body: { content: string; revision?: string | null },
) => request<WorkingStateDoc>(`/${encodeURIComponent(botId)}/memory/state`, "PUT", body);
export const deleteWorkingState = (botId: string, revision?: string | null) =>
  request<{ deleted: boolean }>(
    `/${encodeURIComponent(botId)}/memory/state`,
    "DELETE",
    revision === undefined ? undefined : { revision },
  );
export const searchBotMemory = (
  botId: string,
  q: string,
  options?: { limit?: number; archive?: boolean },
) => {
  const params = new URLSearchParams({ q });
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.archive) params.set("archive", "1");
  return request<MemorySearchResponse>(
    `/${encodeURIComponent(botId)}/memory/search?${params.toString()}`,
  );
};
export const getDailyNote = (botId: string, date: string, optional = false) =>
  request<DailyNoteDoc>(
    `/${encodeURIComponent(botId)}/memory/notes/${encodeURIComponent(date)}${optional ? "?optional=1" : ""}`,
  );
export const saveDailyNote = (
  botId: string,
  date: string,
  body: { content: string; revision?: string | null },
) =>
  request<DailyNoteDoc>(
    `/${encodeURIComponent(botId)}/memory/notes/${encodeURIComponent(date)}`,
    "PUT",
    body,
  );
export const deleteDailyNote = (botId: string, date: string, revision?: string | null) =>
  request<{ deleted: boolean; date: string }>(
    `/${encodeURIComponent(botId)}/memory/notes/${encodeURIComponent(date)}`,
    "DELETE",
    revision === undefined ? undefined : { revision },
  );
export const getPersonProfile = (botId: string, name: string, optional = false) =>
  request<PersonDoc>(
    `/${encodeURIComponent(botId)}/memory/people/${encodeURIComponent(name)}${optional ? "?optional=1" : ""}`,
  );
export const savePersonProfile = (
  botId: string,
  name: string,
  body: { content: string; revision?: string | null },
) =>
  request<PersonDoc>(
    `/${encodeURIComponent(botId)}/memory/people/${encodeURIComponent(name)}`,
    "PUT",
    body,
  );
export const deletePersonProfile = (botId: string, name: string, revision?: string | null) =>
  request<{ deleted: boolean; name: string }>(
    `/${encodeURIComponent(botId)}/memory/people/${encodeURIComponent(name)}`,
    "DELETE",
    revision === undefined ? undefined : { revision },
  );
export const getMemoryArchive = (botId: string, offset = 0, limit = 20) =>
  request<MemoryArchivePage>(
    `/${encodeURIComponent(botId)}/memory/archive?offset=${offset}&limit=${limit}`,
  );
export const restoreMemoryArchive = (botId: string, entryId: string) =>
  request<{
    restored: MemoryArchiveEntry;
    inserted: boolean;
    memory: string;
    archiveCount: number;
    bot: Bot;
  }>(`/${encodeURIComponent(botId)}/memory/archive/${encodeURIComponent(entryId)}/restore`, "POST");
const diskCheckPath = "/maintenance/disk-check";
const pipelinePath = (botId: string, pipelineId: string) =>
  "/" + encodeURIComponent(botId) + "/pipelines/" + encodeURIComponent(pipelineId);

export const getEnginesStatus = () =>
  localRequest<EnginesStatus>("/engines/status", "GET", undefined, 10_000);
const routinePath = (botId: string, routineId?: string) =>
  "/" +
  encodeURIComponent(botId) +
  "/routines" +
  (routineId ? "/" + encodeURIComponent(routineId) : "");
export async function getRoutines(botId: string) {
  const data = await request<RoutineList>(routinePath(botId));
  if (
    !Array.isArray(data.routines) ||
    !Array.isArray(data.projects) ||
    !Array.isArray(data.precheckModules)
  ) {
    throw new Error(
      pickLocale(
        "The local daemon did not return the Bot’s scheduled tasks",
        "本机守护进程未返回 Bot 定时任务列表",
      ),
    );
  }
  return data;
}
export const createRoutine = (botId: string, body: RoutineInput) =>
  request<Routine>(routinePath(botId), "POST", body);
export const updateRoutine = (botId: string, id: string, body: Partial<RoutineInput>) =>
  request<Routine>(routinePath(botId, id), "PATCH", body);
export const deleteRoutine = (botId: string, id: string) =>
  request<void>(routinePath(botId, id), "DELETE");
export const runRoutine = (botId: string, id: string) =>
  request<{ runId: string }>(routinePath(botId, id) + "/run", "POST");
export const engineIdentitySnapshot = () => deviceIdentityRevision;
export const patchPipelinesGlobal = (patch: PipelinesGlobalPatch) =>
  localRequest<Omit<NonNullable<EnginesStatus["pipelinesGlobal"]>, "enabled"> & { ok: true }>(
    "/engines/pipelines/global",
    "PATCH",
    patch,
    5000,
  );
export const updatePipelineSettings = (
  botId: string,
  pipelineId: string,
  patch: PipelineSettingsPatch,
) =>
  localRequest<{ enabled: boolean }>(
    pipelinePath(botId, pipelineId),
    "PATCH",
    { ...patch, confirmed: true },
    5000,
  );
export const runPipeline = (botId: string, pipelineId: string, dryRun: boolean) =>
  localRequest<PipelineRunResult>(
    pipelinePath(botId, pipelineId) + "/run",
    "POST",
    { dryRun },
    300_000,
  );
export const updateDiskCheckSettings = (patch: Partial<DiskCheckSettings>) =>
  localRequest<{ enabled: boolean }>(diskCheckPath, "PATCH", { ...patch, confirmed: true }, 5000);
export const scanDisk = (mode: DiskCheckMode) =>
  localRequest<{ accepted: boolean; runId?: string; mode?: DiskCheckMode }>(
    diskCheckPath + "/run",
    "POST",
    { mode, ...(mode === "clean-logs" && { confirmed: true }) },
    5000,
  );
export const getDiskCheckReport = () =>
  localRequest<{
    report: string | null;
    reportVersion?: string | null;
    reportScan?: DiskCheckStatus["reportScan"];
    generatedAt?: string | null;
  }>(diskCheckPath + "/report", "GET", undefined, 5000);
export const updateSleepSchedule = (dailyTime: string) =>
  localRequest<{ dailyTime: string }>(
    "/engines/memory-sleep",
    "PATCH",
    { dailyTime, confirmed: true },
    5000,
  );

export const getMemorySleepStatus = (botId: string) =>
  request<MemorySleepStatus>(`/${encodeURIComponent(botId)}/memory/sleep/status`);
export const updateMemorySleepConfig = (botId: string, patch: MemorySleepConfigPatch) =>
  request<MemorySleepStatus>(`/${encodeURIComponent(botId)}/memory/sleep/config`, "PUT", patch);
export const previewMemorySleep = (botId: string) =>
  request<MemorySleepPreview>(
    `/${encodeURIComponent(botId)}/memory/sleep/preview`,
    "POST",
    undefined,
    35_000,
  );
export const runMemorySleep = (botId: string) =>
  request<{
    run: MemorySleepRun;
    bot: Bot;
    archiveCount: number;
    status: MemorySleepStatus;
  }>(`/${encodeURIComponent(botId)}/memory/sleep/run`, "POST", undefined, 35_000);

export async function refreshBots() {
  await refreshDeviceIdentity();
  const ticket = ++generation;
  let next: typeof state;
  try {
    const catalog = await request<Omit<Catalog, "spaces"> & { spaces?: SpaceSummary[] }>("");
    next = { ...catalog, spaces: catalog.spaces ?? [], error: null };
  } catch (e) {
    next = {
      ...state,
      error:
        pickLocale("Could not connect to the Bot daemon · ", "无法连接 Bot 守护进程 · ") +
        messageOf(e),
    };
  }
  if (ticket !== generation || JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  appAtomRegistry.set(yotileBotsAtom, next.bots);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshBots();
    window.addEventListener("focus", refreshBots);
    timer = setInterval(() => {
      if (!document.hidden) void refreshBots();
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearInterval(timer);
      window.removeEventListener("focus", refreshBots);
    }
  };
}
export const useBots = () => useSyncExternalStore(subscribe, () => state);
