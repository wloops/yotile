import { PipelineError, plainObject, safeId } from './core.mjs';

export const CANONICAL_STAGES = Object.freeze(['triaged', 'investigated', 'needs_info', 'in_progress', 'in_review', 'completed']);

export function stageStatusMap(defaults, overrides = {}, validStatus = (status) => safeId.test(status)) {
  if (!plainObject(overrides) || Object.entries(overrides).some(([stage, status]) =>
    !CANONICAL_STAGES.includes(stage) || typeof status !== 'string' || !validStatus(status))) {
    throw new PipelineError('Tracker 阶段映射无效');
  }
  return Object.freeze({ ...defaults, ...overrides });
}

/** Tracker implementations bind a single destination and return stable item identities.
 * getItem(id) → { item, etag }, createItem(body, key) → item,
 * uploadAttachment({ name, bytes, mimeType }, { idempotencyKey, purpose, taskId }) → { fileId },
 * appendComment(id, body, key) → comment, transitionStage(id, stage, { blockedReason, preserveAdvanced }) → { applied, reason? }.
 * With preserveAdvanced, a later stage satisfies an earlier checkpoint and canceled items stay closed.
 */
export function assertTrackerAdapter(tracker) {
  if (!tracker || ['getItem', 'createItem', 'uploadAttachment', 'appendComment', 'transitionStage']
    .some((name) => typeof tracker[name] !== 'function')) throw new PipelineError('Tracker 适配器接口无效');
  return tracker;
}
