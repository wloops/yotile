import { BotRequestError, botRequest } from "./client";
import { pickLocale } from "./i18n";

export interface DeliveryTracker {
  adapter: string;
  workspaceId?: string | undefined;
  projectId?: string | undefined;
  repo?: string | undefined;
  stageStatusMap?: Partial<
    Record<
      "triaged" | "investigated" | "needs_info" | "in_progress" | "in_review" | "completed",
      string
    >
  >;
}

export interface DeliveryEnvironment {
  id: string;
  name: string;
  hostId?: string | undefined;
  deployCommand?: string | undefined;
  verifyCommands?: string[] | undefined;
  runbook?: string | undefined;
  requiresReleaseApproval?: boolean;
}

export interface DeliveryPolicy {
  enabled: boolean;
  tracker?: DeliveryTracker | undefined;
  baseRef: string;
  checkCommands: string[];
  reviewPolicy: "always" | "risk_based" | "none";
  environments: DeliveryEnvironment[];
}

export interface DeliveryProject {
  id: string;
  name: string;
  ownerBotId: string;
  revision: string;
  permission: "owner" | "read" | "contribute";
  status: "active" | "paused" | "archived";
  delivery?: DeliveryPolicy;
}

interface DeliveryProjectList {
  projects: DeliveryProject[];
  writesEnabled: boolean;
  sync: { paused?: boolean; conflict?: boolean };
}

export type DeliveryStage =
  | "draft"
  | "fix_approved"
  | "in_review"
  | "release_approved"
  | "completed"
  | "canceled"
  | "frozen";

type DeliveryScope = { scopeSummary?: string; acceptanceCriteria?: string | string[] };
type Issue = DeliveryScope & {
  issueRef: string;
  issueTitle: string;
  sourceKind: "manual" | "group" | "direct";
  highRisk?: boolean;
};
export type CreateDeliveryInput = Issue & { issueUrl?: string };

interface Audit {
  actor: string;
  botId: string;
  at: number;
  hubDeviceId?: string;
}
interface Checks {
  commitSha: string;
  passed: boolean;
  commands: string[];
  summary?: string;
}
interface Review {
  commitSha: string;
  verdict: "GO" | "NO-GO" | "skipped";
  rounds: number;
  summary?: string;
}
interface ReleaseApproval extends Audit {
  confirmed: true;
  projectRevision?: string;
  boundCommitSha: string;
  targetEnvironmentId: string;
  policy: Pick<DeliveryPolicy, "baseRef" | "checkCommands" | "reviewPolicy"> & {
    target: DeliveryEnvironment;
  };
  highRisk: boolean;
  checks: Checks | null;
  review: Review | null;
  overrideReviewReason?: string;
  invalidatedReason?: "commit_changed" | "evidence_changed" | "review_requested";
  invalidatedAt?: number;
  invalidatedBy?: string;
}
interface TrackerReceipt {
  status: "pending" | "error" | "synced";
  idempotencyKey: string;
  commentSynced: boolean;
  transitionSynced: boolean;
  lastError?: string | null;
  syncedAt?: number;
}

export interface DeliveryRun extends Issue {
  id: string;
  version: number;
  stage: DeliveryStage;
  projectId: string;
  ownerBotId: string;
  trackerAdapter: string;
  issueUrl: string | null;
  highRisk: boolean;
  branch: string | null;
  worktreePath: string | null;
  headCommitSha: string | null;
  checks: Checks | null;
  review: Review | null;
  fixApproval: (Audit & { confirmed: true }) | null;
  releaseApproval: ReleaseApproval | null;
  completion:
    | (Audit & {
        commitSha: string;
        targetEnvironmentId: string;
        mergeEvidence: string;
        deployEvidence: string;
        verificationEvidence: string;
      })
    | null;
  cancellation: (Audit & { reason: string }) | null;
  writebacks: Partial<Record<"fix_approved" | "completed", TrackerReceipt>>;
  createdAt: number;
  updatedAt: number;
}

export function deliveryError(error: unknown) {
  if (!(error instanceof BotRequestError)) return error;
  let message = error.message;
  if (error.code === "VERSION_CONFLICT")
    message = pickLocale(
      "The delivery or project has changed. Reload and confirm again.",
      "交付单或项目已更新，请重新读取并确认。",
    );
  else if (error.code === "DELIVERY_GATE_BLOCKED")
    message = pickLocale("Delivery gate blocked · ", "交付门禁阻塞 · ") + error.message;
  else if (error.code === "DELIVERY_ISSUE_ACTIVE")
    message = pickLocale(
      "This issue already has an active delivery.",
      "该工单已有进行中的交付单。",
    );
  else if (error.status === 403)
    message =
      pickLocale(
        "You lack permission to write deliveries or access the project · ",
        "没有交付写入权限或项目访问权限 · ",
      ) + error.message;
  else if (error.status === 503)
    message = pickLocale(
      "The Hub is unavailable. Deliveries are read-only. Reload once the connection is restored.",
      "主库暂不可用，交付暂时只读。连接恢复后请重新读取。",
    );
  return new BotRequestError(message, error.status, error.isolationRequired, error.code);
}

const projectPath = (id: string) => "/projects/" + encodeURIComponent(id);
const runPath = (id: string) => "/delivery-runs/" + encodeURIComponent(id);

function deliveryRequest<T>(botId: string, path: string, method = "GET", body?: unknown) {
  return botRequest<T>(botId, path, method, body, method === "GET" ? 10_000 : 20_000).catch(
    (error: unknown) => {
      throw deliveryError(error);
    },
  );
}

export const listDeliveryProjects = (botId: string) =>
  deliveryRequest<DeliveryProjectList>(botId, "/projects?includeArchived=1");

export const saveProjectDelivery = (
  botId: string,
  project: Pick<DeliveryProject, "id" | "revision">,
  delivery: DeliveryPolicy,
) =>
  deliveryRequest<DeliveryProject>(botId, projectPath(project.id), "PATCH", {
    botId,
    confirmed: true,
    revision: project.revision,
    project: { delivery },
  });

export function listDeliveryRuns(
  botId: string,
  filters: { projectId?: string; botId?: string; stage?: DeliveryStage } = {},
) {
  const query = new URLSearchParams();
  if (filters.projectId) query.set("projectId", filters.projectId);
  if (filters.botId) query.set("botId", filters.botId);
  if (filters.stage) query.set("stage", filters.stage);
  return deliveryRequest<{ runs: DeliveryRun[] }>(
    botId,
    "/delivery-runs" + (query.size ? "?" + query : ""),
  );
}

export const getDeliveryRun = (botId: string, id: string) =>
  deliveryRequest<DeliveryRun>(botId, runPath(id));

export const createDeliveryRun = (botId: string, projectId: string, issue: CreateDeliveryInput) =>
  deliveryRequest<DeliveryRun>(botId, projectPath(projectId) + "/delivery-runs", "POST", {
    ...issue,
    botId,
  });

export const approveDeliveryFix = (botId: string, run: Pick<DeliveryRun, "id" | "version">) =>
  deliveryRequest<DeliveryRun>(botId, runPath(run.id) + "/approve-fix", "POST", {
    botId,
    confirmed: true,
    expectedVersion: run.version,
  });

export const approveDeliveryRelease = (
  botId: string,
  run: Pick<DeliveryRun, "id" | "version">,
  approval: {
    expectedProjectRevision: string;
    commitSha: string;
    targetEnvironmentId: string;
    overrideReviewReason?: string;
  },
) =>
  deliveryRequest<DeliveryRun>(botId, runPath(run.id) + "/approve-release", "POST", {
    botId,
    confirmed: true,
    expectedVersion: run.version,
    ...approval,
  });

export const cancelDeliveryRun = (
  botId: string,
  run: Pick<DeliveryRun, "id" | "version">,
  reason: string,
) =>
  deliveryRequest<DeliveryRun>(botId, runPath(run.id) + "/cancel", "POST", {
    botId,
    confirmed: true,
    expectedVersion: run.version,
    reason,
  });

export const syncDeliveryTracker = (botId: string, id: string) =>
  deliveryRequest<DeliveryRun>(botId, runPath(id) + "/sync-tracker", "POST", { botId });
