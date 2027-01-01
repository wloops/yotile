import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError, PipelineError, resolveCredential, safeId } from './core.mjs';
import { stageStatusMap } from './tracker.mjs';

const run = promisify(execFile);
const defaultStages = {
  triaged: 'yotile:triaged', investigated: 'yotile:investigated', needs_info: 'yotile:needs-info',
  in_progress: 'yotile:in-progress', in_review: 'yotile:in-review', completed: 'yotile:completed',
};
const terminalLabels = ['closed', 'completed', defaultStages.completed];

export function githubRepo(repo) {
  if (typeof repo !== 'string' || repo.trim() !== repo || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repo) ||
      ['.', '..'].includes(repo.split('/')[1])) throw new PipelineError('GitHub 仓库必须为有效的 owner/repo');
  return repo.toLowerCase();
}

export function githubIssueNumber(repo, issueRef) {
  const match = typeof issueRef === 'string' && issueRef.trim() === issueRef && /^(?:([^#]+)?#)?(\d+)$/.exec(issueRef);
  const number = Number(match?.[2]);
  if (!Number.isSafeInteger(number) || number < 1 || (match[1] && githubRepo(match[1]) !== githubRepo(repo)))
    throw new PipelineError('GitHub Issue 编号无效或与授权仓库不匹配');
  return number;
}

function assertStageLabel(stage, label, completed) {
  if (stage !== 'completed' && [...terminalLabels, completed.toLowerCase()].includes(label.toLowerCase()))
    throw new PipelineError('Tracker 阶段映射无效：非终结阶段不可使用 GitHub 终结标签');
}

export function githubStageStatusMap(overrides) {
  const mapping = stageStatusMap(defaultStages, overrides, (value) =>
    value.length <= 50 && value.trim() === value && value.length > 0 && !['.', '..'].includes(value) &&
    value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value));
  for (const [stage, label] of Object.entries(mapping)) assertStageLabel(stage, label, mapping.completed);
  return mapping;
}

export function githubApiOrigin(value = 'https://api.github.com') {
  const url = typeof value === 'string' && /^https:\/\/[^/?#\\\s]+\/?$/i.test(value) && URL.parse(value);
  if (!url || url.href !== url.origin + '/') throw new PipelineError('GitHub API 需要有效的 HTTPS 源地址');
  return url.origin;
}

const ghDirectories = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

async function trustedGh(executable, directories) {
  const resolved = await realpath(executable);
  const cellar = /^\/(opt\/homebrew|usr\/local)\/Cellar\/gh\/[\w.+-]+\/bin\/gh$/.exec(resolved);
  if (basename(resolved) !== 'gh' || (!directories.includes(dirname(resolved)) &&
      !(cellar && directories.includes('/' + cellar[1] + '/bin'))))
    throw new PipelineError('GitHub CLI 路径不受信任');
  const file = await stat(resolved);
  if (!file.isFile() || (file.mode & 0o002) !== 0) throw new PipelineError('GitHub CLI 文件或权限无效');
  await access(resolved, constants.X_OK);
  return resolved;
}

export async function resolveGithubCredential(spec, { home, apiOrigin, deadline, testGhDirectory }) {
  if (spec.gh === undefined && spec.ghExecutable === undefined)
    return resolveCredential({ ...spec, optional: true }, { home, env: process.env, label: 'GitHub 凭据' });
  if (spec.gh !== true || Object.keys(spec).some((key) => !['gh', 'ghExecutable'].includes(key)) ||
      (spec.ghExecutable !== undefined && (typeof spec.ghExecutable !== 'string' || !isAbsolute(spec.ghExecutable) ||
        basename(spec.ghExecutable) !== 'gh')))
    throw new PipelineError('GitHub CLI 凭据配置无效');
  const hostname = apiOrigin === 'https://api.github.com' ? 'github.com' : new URL(apiOrigin).hostname;
  const directories = testGhDirectory ? [await realpath(testGhDirectory)] : ghDirectories;
  const candidates = spec.ghExecutable ? [spec.ghExecutable] : directories.map((dir) => join(dir, 'gh'));
  for (const candidate of candidates) {
    let stdout;
    try {
      const executable = await trustedGh(candidate, directories);
      ({ stdout } = await run(executable, ['auth', 'token', '--hostname', hostname], {
        env: { HOME: home, PATH: '/usr/bin:/bin', GH_PROMPT_DISABLED: '1',
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR },
        signal: deadline, timeout: 5000, maxBuffer: 8192,
      }));
    } catch (error) {
      if (error instanceof PipelineError) throw error;
      if (!spec.ghExecutable && ['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
      throw new PipelineError('无法从本机 GitHub CLI 读取凭据');
    }
    const token = stdout.trim();
    if (!/^[!-~]+$/.test(token)) throw new PipelineError('GitHub CLI 凭据格式无效');
    return token;
  }
  throw new PipelineError('未找到 GitHub CLI 可执行文件');
}

function labelNames(labels) {
  if (!Array.isArray(labels)) throw new PipelineError('GitHub Issue 标签响应无效');
  const names = labels.map((label) => typeof label === 'string' ? label : label?.name);
  if (names.some((name) => typeof name !== 'string' || !name)) throw new PipelineError('GitHub Issue 标签响应无效');
  return names;
}

function issueItem(value, expectedNumber) {
  if (!Number.isSafeInteger(value?.id) || value.id < 1 || !Number.isSafeInteger(value.number) || value.number < 1 ||
      (expectedNumber !== undefined && value.number !== expectedNumber) || typeof value.title !== 'string' ||
      !['open', 'closed'].includes(value.state) || typeof value.html_url !== 'string')
    throw new PipelineError('GitHub Issue 响应无效');
  return { id: value.id, number: value.number, title: value.title, state: value.state, labels: labelNames(value.labels), url: value.html_url,
    isPullRequest: Object.hasOwn(value, 'pull_request') };
}

const pendingComments = new Map();

export class UncertainCommentError extends PipelineError {
  constructor() {
    super('GitHub 评论送达状态不确定，未找到原标记。确认未送达后，请在 sync-tracker 中传入 forceRetryUncertainComment: true 再重发');
  }
}

export class GitHubTrackerAdapter {
  #repo;
  #origin;
  #credential;
  #fetch;
  #authorizeWrite;
  #deadline;

  constructor({ repo, apiOrigin, stageStatusMap }, { credential, fetch = globalThis.fetch, authorizeWrite, deadline } = {}) {
    this.#repo = githubRepo(repo);
    this.#origin = githubApiOrigin(apiOrigin);
    this.stageStatusMap = githubStageStatusMap(stageStatusMap);
    this.#credential = credential;
    this.#fetch = fetch;
    this.#authorizeWrite = authorizeWrite;
    this.#deadline = deadline;
  }

  async #request(method, suffix, body, beforeSend) {
    const send = async () => {
      if (this.#deadline?.aborted) throw new PipelineError('Tracker 回写超时');
      const timeout = AbortSignal.timeout(25_000);
      const signal = this.#deadline ? AbortSignal.any([this.#deadline, timeout]) : timeout;
      beforeSend?.();
      try {
        return await this.#fetch(this.#origin + '/repos/' + this.#repo + '/issues' + suffix, {
          method, signal, redirect: 'error',
          headers: { Authorization: 'Bearer ' + this.#credential, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new PipelineError('GitHub API 请求失败');
      }
    };
    const response = method !== 'GET' && this.#authorizeWrite ? await this.#authorizeWrite(send) : await send();
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError('GitHub API', response.status);
    }
    if (method === 'DELETE') {
      await response.body?.cancel().catch(() => {});
      return;
    }
    try { return { value: await response.json(), link: response.headers.get('link') }; }
    catch { throw new PipelineError('GitHub API JSON 响应无效'); }
  }

  async #readIssue(number, forWrite = false) {
    const { value } = await this.#request('GET', '/' + number);
    const item = issueItem(value, number);
    if (forWrite && item.isPullRequest) throw new PipelineError('GitHub Tracker 回写仅支持 Issue');
    return { item, stateReason: value.state_reason };
  }

  async getItem(issueRef) {
    const { item } = await this.#readIssue(githubIssueNumber(this.#repo, issueRef));
    return { item };
  }

  async createItem({ title, body, labels }) {
    const { value } = await this.#request('POST', '', { title, body, labels });
    return issueItem(value);
  }

  async uploadAttachment() {
    throw new PipelineError('GitHub Issues REST API 不支持上传附件');
  }

  async appendComment(issueRef, body, idempotencyKey, { lookupOnly = false, beforePost } = {}) {
    const number = githubIssueNumber(this.#repo, issueRef);
    if (typeof body !== 'string' || typeof idempotencyKey !== 'string' || !safeId.test(idempotencyKey))
      throw new PipelineError('GitHub 评论正文或幂等键无效');
    const key = JSON.stringify([this.#origin, this.#repo, number, idempotencyKey]);
    const previous = pendingComments.get(key);
    const operation = (async () => {
      await previous?.catch(() => {});
      await this.#readIssue(number, true);
      const marker = '<!-- yotile-idempotency:' + idempotencyKey + ' -->';
      const hasMarker = (comment) => typeof comment?.body === 'string' && comment.body.trimEnd().split('\n').at(-1).trimEnd() === marker;
      const path = '/' + number + '/comments';
      for (let page = 1; page <= 1000; page++) {
        const { value, link } = await this.#request('GET', path + '?per_page=100&page=' + page);
        if (!Array.isArray(value) || value.some((comment) => typeof comment?.body !== 'string'))
          throw new PipelineError('GitHub 评论列表响应无效');
        const existing = value.find(hasMarker);
        if (existing) return existing;
        // Only use the relation. Build the next URL from the authorized origin and issue.
        if (/<[^>]*>\s*;\s*rel="next"(?:\s*[,;]|\s*$)/i.test(link ?? '')) continue;
        if (lookupOnly) throw new UncertainCommentError();
        const { value: comment } = await this.#request('POST', path, { body: body + '\n\n' + marker }, beforePost);
        if (!hasMarker(comment)) throw new PipelineError('GitHub 未确认评论发送');
        return comment;
      }
      throw new PipelineError('GitHub 评论分页未结束，已暂停发送');
    })();
    pendingComments.set(key, operation);
    try { return await operation; }
    finally { if (pendingComments.get(key) === operation) pendingComments.delete(key); }
  }

  async transitionStage(issueRef, canonicalStage, { preserveAdvanced = false } = {}) {
    const label = Object.hasOwn(this.stageStatusMap, canonicalStage) && this.stageStatusMap[canonicalStage];
    if (!label) throw new PipelineError('Tracker 阶段无效');
    assertStageLabel(canonicalStage, label, this.stageStatusMap.completed);
    const number = githubIssueNumber(this.#repo, issueRef);
    const { item, stateReason } = await this.#readIssue(number, true);
    const current = new Set(item.labels.map((name) => name.toLowerCase()));
    const completing = canonicalStage === 'completed';
    if (preserveAdvanced) {
      if (item.state === 'closed' && stateReason !== 'completed') return { applied: false, reason: '工单已关闭' };
      if (canonicalStage === 'in_progress' && (stateReason === 'completed' ||
          [this.stageStatusMap.in_review, this.stageStatusMap.completed].some((name) => current.has(name.toLowerCase()))))
        return { applied: true };
    }
    const managed = new Set(Object.values(this.stageStatusMap).map((name) => name.toLowerCase()));
    const path = '/' + number + '/labels';
    if (!current.has(label.toLowerCase())) {
      const { value } = await this.#request('POST', path, { labels: [label] });
      const confirmed = new Set(labelNames(value).map((name) => name.toLowerCase()));
      if (!confirmed.has(label.toLowerCase())) throw new PipelineError('GitHub 未确认标签更新');
    }
    for (const name of item.labels) {
      const lower = name.toLowerCase();
      if (lower === label.toLowerCase() || (!lower.startsWith('yotile:') && !managed.has(lower))) continue;
      const segment = encodeURIComponent(name);
      try { await this.#request('DELETE', path + '/' + segment); }
      catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    }
    if (completing && (item.state !== 'closed' || stateReason !== 'completed')) {
      const { value } = await this.#request('PATCH', '/' + number, { state: 'closed', state_reason: 'completed' });
      if (value?.number !== number || value.state !== 'closed' || value.state_reason !== 'completed')
        throw new PipelineError('GitHub 未确认结单');
    }
    return { applied: true };
  }
}
