import { createHash } from 'node:crypto';
import { storageError } from '../storage/errors.mjs';

const invalid = () => storageError(400, '执行作用域无效');
const denied = () => storageError(409, '执行期间授权被撤回或发生变化', 'AUTH_REVOKED_OR_DRIFTED');
const id = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');

export function executionScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw invalid();
  const type = scope.type ?? 'single_project';
  if (type === 'single_project' && id(scope.yotileProjectId) && (scope.resourceId === null || id(scope.resourceId))) {
    return { ...(scope.type && { type }), yotileProjectId: scope.yotileProjectId, resourceId: scope.resourceId };
  }
  if (type === 'project_set' && Array.isArray(scope.projectIds) && scope.projectIds.length > 0 &&
      scope.projectIds.length <= 50 && scope.projectIds.every(id) && new Set(scope.projectIds).size === scope.projectIds.length) {
    return { type, projectIds: [...scope.projectIds].sort() };
  }
  if (type === 'space_read' && id(scope.spaceId)) return { type, spaceId: scope.spaceId };
  throw invalid();
}

export function resolveScope(projectStore, botId, scope, { botSpace, spaceExists } = {}) {
  if (!scope) return [];
  const normalized = executionScope(scope);
  if (normalized.type === 'space_read') {
    if (botSpace !== normalized.spaceId || !spaceExists?.(normalized.spaceId)) throw denied();
    return projectStore.visible(botId).filter((project) => project.status === 'active' && project.spaceId === normalized.spaceId)
      .sort((a, b) => a.id.localeCompare(b.id)).map((project) => ({ ...project, effectivePermission: 'read' }));
  }
  const projects = (normalized.projectIds ?? [normalized.yotileProjectId]).map((projectId) => projectStore.allowed(projectId, botId));
  if (projects.some(({ status }) => status !== 'active')) throw denied();
  return projects;
}

export function authorizationSnapshot(repo, authorize) {
  const revision = repo.latestAuthorizationRevision();
  const grant = authorize();
  if (grant?.then) throw new TypeError("Authorization snapshots must be synchronous");
  const proof = fingerprint(grant);
  if (repo.latestAuthorizationRevision() !== revision) throw denied();
  return { revision, proof };
}

export function recheckAuthorization(repo, snapshot, authorize) {
  let current;
  try { current = authorizationSnapshot(repo, authorize); }
  catch (cause) { throw Object.assign(denied(), { cause }); }
  if (current.proof !== snapshot.proof) throw denied();
  return current;
}
