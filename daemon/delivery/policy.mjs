import { fail } from "../memory-store.mjs";
import { fields, text } from "../project-documents.mjs";
import { safeId } from "../pipelines/core.mjs";
import { stageStatusMap } from "../pipelines/tracker.mjs";
import { githubRepo, githubStageStatusMap } from "../pipelines/github-tracker.mjs";
import { validateWritePayload } from "../storage/repository.mjs";

const credentialAssignment = /(?:^|[^\w])(?:[\w-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|private[_-]?key)\s*[:=]\s*["']?[^\s$"']/i;
const credentialQuery = /[?&](?:[^&\s=]+[-_])?(?:token|key|password|secret|signature|sig|credential|code)=[^\s&]+/i;
const credentialText = /(?:\bBearer\s+[\w.+/~=-]+|\bsk[_-][\w-]{12,}\b|\b(?:AKIA[0-9A-Z]{16}|AIza[\w-]{35}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b|[a-z][a-z\d+.-]*:\/\/[^\s/@]+@)/i;
const credentialFlag = /(?:--(?:password|passwd|token|api-key|secret)\s+["']?[^\s$"'-]|(?:^|\s)(?:-u|--user)[=\s]+["']?[^:\s]+:[^\s$"'])/i;

const authorizationHeader = /\b(?:proxy-)?authorization["']?[ \t]*:/gi;
const environmentHeaderValue = /^[ \t]*["']?(?:[\w-]+[ \t]+)?(?:\$\{[a-z_]\w*\}|\$[a-z_]\w*)[ \t]*(?=$|["'\x60\r\n])/i;

function hasInlineAuthorization(value) {
  return [...value.matchAll(authorizationHeader)].some((header) =>
    !environmentHeaderValue.test(value.slice(header.index + header[0].length)));
}

export function deliveryText(value, max = 4096) {
  const input = text(value, max).trim();
  const inspected = input.replace(/%[\da-f]{2}/gi, (byte) => String.fromCharCode(parseInt(byte.slice(1), 16)));
  validateWritePayload([input, inspected]);
  if ([input, inspected].some((value) => credentialText.test(value) || credentialAssignment.test(value) ||
      credentialQuery.test(value) || credentialFlag.test(value) || hasInlineAuthorization(value)))
    fail(400, "交付文本疑似含明文凭据，请使用本机凭据引用");
  return input;
}

export function deliveryCommands(value) {
  if (!Array.isArray(value) || value.length > 32) fail(400, "检查命令必须为数组，最多 32 项");
  return value.map((command) => deliveryText(command, 2048));
}

export function deliveryBoolean(value) {
  if (typeof value !== "boolean") fail(400, "交付开关必须为布尔值");
  return value;
}

export function deliveryId(value) {
  const id = deliveryText(value, 128);
  if (!safeId.test(id)) fail(400, "交付标识符无效");
  return id;
}

function environment(value) {
  fields(value, ["id", "name", "hostId", "deployCommand", "verifyCommands", "runbook", "requiresReleaseApproval"]);
  return { id: deliveryId(value.id), name: deliveryText(value.name, 120),
    ...(value.hostId !== undefined && { hostId: deliveryId(value.hostId) }),
    ...(value.deployCommand !== undefined && { deployCommand: deliveryText(value.deployCommand, 2048) }),
    ...(value.verifyCommands !== undefined && { verifyCommands: deliveryCommands(value.verifyCommands) }),
    ...(value.runbook !== undefined && { runbook: deliveryText(value.runbook, 8192) }),
    ...(value.requiresReleaseApproval !== undefined && { requiresReleaseApproval: deliveryBoolean(value.requiresReleaseApproval) }) };
}

export function normalizeDelivery(value) {
  fields(value, ["enabled", "tracker", "baseRef", "checkCommands", "reviewPolicy", "environments"]);
  const { enabled = false, tracker, baseRef = "origin/main", checkCommands = [], reviewPolicy = "risk_based", environments = [] } = value;
  if (!Array.isArray(environments) || environments.length > 32 || !["always", "risk_based", "none"].includes(reviewPolicy))
    fail(400, "交付环境或评审策略无效");
  const targets = environments.map(environment);
  if (new Set(targets.map(({ id }) => id)).size !== targets.length) fail(400, "交付环境 ID 重复");
  const ref = deliveryText(baseRef, 256);
  if (ref.startsWith("-") || /\s/.test(ref)) fail(400, "交付 baseRef 无效");
  let destination;
  if (tracker !== undefined) {
    fields(tracker, ["adapter", "workspaceId", "projectId", "repo", "stageStatusMap"]);
    destination = { adapter: deliveryId(tracker.adapter),
      ...(tracker.workspaceId !== undefined && { workspaceId: deliveryId(tracker.workspaceId) }),
      ...(tracker.projectId !== undefined && { projectId: deliveryId(tracker.projectId) }),
      ...(tracker.repo !== undefined && { repo: deliveryText(tracker.repo, 256) }) };
    if (destination.adapter === "github") {
      try {
        githubRepo(tracker.repo);
        githubStageStatusMap(tracker.stageStatusMap);
      } catch { fail(400, "GitHub 仓库或 Tracker 阶段映射无效"); }
    } else if (tracker.stageStatusMap !== undefined) {
      try { stageStatusMap({}, tracker.stageStatusMap); }
      catch { fail(400, "Tracker 阶段映射无效"); }
      Object.values(tracker.stageStatusMap).forEach(deliveryId);
    }
    if (tracker.stageStatusMap !== undefined) destination.stageStatusMap = { ...tracker.stageStatusMap };
  }
  if (enabled && !destination) fail(400, "启用交付需要配置 Tracker 适配器");
  return { enabled: deliveryBoolean(enabled), ...(destination && { tracker: destination }), baseRef: ref,
    checkCommands: deliveryCommands(checkCommands), reviewPolicy, environments: targets };
}
