import fs from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { decisionText, legacySourceIds, projectDirectory, projectFacts, taskText } from '../context-recall.mjs';
import { readText } from '../project-documents.mjs';
import { createProjectsStore } from '../projects-store.mjs';
import { createSpacesStore } from '../spaces-store.mjs';
import { formatWorkingStateForContext, loadRecentDailyNotesForContext, readDailyNote, readWorkingState } from '../memory-store.mjs';
import { expandPath, PipelineError } from './core.mjs';

function contains(root, path) {
  const delta = relative(root, path);
  return delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta);
}

function removeMigrated(botId, file, content, hidden) {
  if (!hidden.size) return content;
  const ids = legacySourceIds(botId, file, content);
  return content.split(/\r?\n/).filter((_, index) => !hidden.has(ids[index])).join('\n');
}

function readBot(root, botId) {
  const dir = join(root, botId);
  if (!fs.lstatSync(dir).isDirectory()) throw Error();
  const bot = JSON.parse(readText(join(dir, 'bot.json'), 2_000_000));
  if (bot?.id !== botId) throw Error();
  return { bot, dir };
}

// Synced project memory must belong to the target repository and remain visible to the Bot.
function readProjectMemory(root, id, botId, t3, store) {
  const project = store.allowed(id, botId);
  if (project.status !== 'active' || (t3.projectKey === undefined ? t3.yotileProjectId !== id :
    !project.resources.some((resource) => resource.type === 'git' && resource.key === t3.projectKey))) throw Error();
  const facts = projectFacts(projectDirectory(root, id));
  return [
    { source: '项目 PROJECT.md', text: facts.card },
    { source: '项目 Pinned 与决策', text: [facts.pinned, ...facts.decisions.filter(({ active }) => active).map(decisionText)].join('\n') },
    { source: '项目当前任务', text: facts.tasks.filter(({ status }) => status === 'active').map(taskText).join('\n') },
  ];
}

function extraMemory({ home, root, dir, pipeline, store, dataRoot = root }) {
  const { t3, botId } = pipeline;
  const memory = [], memoryFiles = [], projectMemoryDirs = [];
  const projectIds = new Set(t3.yotileProjectId ? [t3.yotileProjectId] : []);
  for (const [paths, external, directories] of [[t3.memoryFiles, memoryFiles, false], [t3.projectMemoryDirs, projectMemoryDirs, true]]) {
    for (const configured of paths ?? []) {
      const requested = expandPath(configured, home);
      const path = fs.lstatSync(requested, { throwIfNoEntry: false }) ? fs.realpathSync(requested) : requested;
      if (!contains(root, path)) {
        if (contains(path, root)) throw Error();
        external.push(path);
        continue;
      }
      if (!directories && [join(dir, 'MEMORY.md'), join(dir, 'INSTRUCTIONS.md')].includes(path)) continue;
      const parts = relative(root, path).split(sep);
      if (!directories || parts[0] !== '_projects' || parts.length !== 2) throw Error();
      projectIds.add(parts[1]);
    }
  }
  for (const id of projectIds) memory.push(...readProjectMemory(dataRoot, id, botId, t3, store));
  return { memory, memoryFiles, projectMemoryDirs };
}

export function createWorkspaceReader({ root, publicRoot = root, home, getLocal, projectStore, stable = (run) => run(), checkAccess = () => {}, assertFresh = () => {} }) {
  const store = projectStore ?? createProjectsStore({ root, spaceStore: createSpacesStore(root), getLocal, getSyncStatus: () => ({}) });
  return async function workspace(pipeline, { includeMemory = false, expectedTarget, verifyTarget = (resolve) => resolve(), onAuthorized } = {}) {
    // Invoke side effects synchronously after a fresh authorization snapshot, while the sync tree is stable.
    const { target, result } = await stable(() => {
      const resolved = verifyTarget(() => {
        let resolved;
        try { resolved = readTarget(pipeline); }
        catch { throw new PipelineError('无法核对 Bot 与本机业务项目关联或读取 Bot 记忆'); }
        const { target } = resolved;
        if (expectedTarget && (target.projectId !== expectedTarget.projectId || target.workspaceRoot !== expectedTarget.workspaceRoot))
          throw new PipelineError('T3 项目关联在执行期间变化，保留待确认状态');
        assertFresh();
        return resolved;
      });
      let target;
      try { target = includeMemory ? withMemory(pipeline, resolved) : resolved.target; }
      catch { throw new PipelineError('无法核对 Bot 与本机业务项目关联或读取 Bot 记忆'); }
      assertFresh();
      return { target, result: onAuthorized?.(target) };
    });
    return onAuthorized ? result : target;
  };

  function readTarget(pipeline) {
    checkAccess();
    const { botId, t3 } = pipeline;
    const realRoot = fs.realpathSync(root);
    const { bot, dir } = readBot(realRoot, botId);
    const publicData = fs.realpathSync(publicRoot);
    const local = getLocal();
    let target, projectGrant;
    if (t3.projectKey !== undefined) {
      if (!bot.projects?.some(({ key }) => key === t3.projectKey)) throw Error();
      const paths = local.projectPaths;
      const linked = paths && Object.hasOwn(paths, t3.projectKey) && paths[t3.projectKey];
      if (linked) target = { projectId: linked.id, workspaceRoot: linked.path };
    } else {
      const project = store.allowed(t3.yotileProjectId, botId);
      if (project.status !== 'active') throw Error();
      projectGrant = [project.id, project.ownerBotId, project.ownerSpaceId, project.spaceId, project.permission, project.collaborators, t3.resourceId];
      const url = new URL('http://localhost/bots/projects/' + t3.yotileProjectId + '/bindings/' + t3.resourceId);
      url.searchParams.set('botId', botId);
      const { binding } = store.request(botId, 'GET', url);
      if (binding) target = { projectId: binding.t3ProjectId, workspaceRoot: binding.workspaceRoot };
    }
    if (typeof target?.projectId !== 'string' || !target.projectId.trim() || target.projectId.startsWith('-') ||
        target.projectId.startsWith('yotile-bot-project-') || typeof target.workspaceRoot !== 'string' ||
        !isAbsolute(target.workspaceRoot)) throw Error();
    target.workspaceRoot = fs.realpathSync(target.workspaceRoot);
    if (projectGrant) target.projectGrant = projectGrant;
    if ((contains(realRoot, target.workspaceRoot) || contains(publicData, target.workspaceRoot)) || !fs.statSync(target.workspaceRoot).isDirectory()) throw Error();
    return { target, dir, realRoot, publicData, local };
  }

  function withMemory(pipeline, { target, dir, realRoot, publicData, local }) {
    const { botId } = pipeline;
    const hidden = new Set(local.memoryV1?.readMode === 'project' ?
      (local.memoryV1.ledger ?? []).filter((item) => item.sourceFile?.startsWith(botId + '/')).map((item) => item.sourceId) : []);
    const filter = (source, content) => removeMigrated(botId, source, content, hidden);
    const memory = [
      { source: 'INSTRUCTIONS.md', text: readText(join(dir, 'INSTRUCTIONS.md')) ?? '' },
      { source: 'MEMORY.md', text: filter('MEMORY.md', readText(join(dir, 'MEMORY.md')) ?? '') },
    ];
    const extra = extraMemory({ home, root: publicData, dir: join(publicData, botId), pipeline, store, dataRoot: realRoot });
    memory.push(...extra.memory);
    const working = readWorkingState(dir);
    if (working.content) {
      const content = filter(working.relPath, working.content);
      memory.push({ source: working.relPath, text: formatWorkingStateForContext({ ...working, content }, { dir, portable: true }) });
    }
    for (const note of loadRecentDailyNotesForContext(dir, { portable: true }).sections) {
      memory.push({ source: note.relPath, text: hidden.size
        ? filter(note.relPath, readDailyNote(dir, note.date).content) : note.tail });
    }
    return { ...target, ...extra, memory };
  }
}
