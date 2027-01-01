import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { isId as isUuid } from '../project-documents.mjs';
import { expandPath, PipelineError, plainObject, safeId, stringArray } from './core.mjs';

const nonempty = (value) => typeof value === 'string' && Boolean(value.trim());
const id = (value) => typeof value === 'string' && safeId.test(value);
const localPath = (value) => nonempty(value) && (isAbsolute(value) || value.startsWith('~/'));
export const validPipelineInterval = (value) => Number.isInteger(value) && value >= 30 && value <= 86400;
export const defaultStateDir = (home) => join(home, '.local/state/feedback-pipeline');
export const configPath = (home, env) => expandPath(env.YOTILE_BOTS_PIPELINES_CONFIG ?? join(home, '.yotile/pipelines.json'), home);

export async function loadConfig(path, home, { required = false, override, includeDisabled = false } = {}) {
  let raw;
  if (override !== undefined) raw = override;
  else {
    try { raw = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT' && !required) return null;
      throw new PipelineError('流水线配置不存在或无法解析');
    }
  }
  return parsePipelineConfig(raw, home, { includeDisabled });
}

export function parsePipelineConfig(raw, home, { includeDisabled = false } = {}) {
  if (!plainObject(raw)) throw new PipelineError('流水线配置必须为 JSON 对象');
  if (raw.enabled !== true && !includeDisabled) return null;
  if (raw.enabled !== true && raw.pipelines === undefined) return null;
  const intervalSeconds = raw.intervalSeconds === undefined ? 1800 : raw.intervalSeconds;
  if (!validPipelineInterval(intervalSeconds) ||
      (raw.schedulerDeviceId !== undefined && !id(raw.schedulerDeviceId)) ||
      (raw.stateDir !== undefined && !localPath(raw.stateDir)) ||
      !Array.isArray(raw.pipelines) || (raw.enabled === true && !raw.pipelines.length)) {
    throw new PipelineError('流水线调度、状态路径或 pipelines 列表无效');
  }
  const gateway = raw.gateway;
  const url = nonempty(gateway?.url) && URL.parse(gateway.url);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + url.pathname ||
      !(url.hostname === 'localhost' || url.hostname === '[::1]' ||
        (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'))) || !nonempty(gateway.model)) {
    throw new PipelineError('分诊需要回环网关 URL 和模型');
  }
  const ids = new Set();
  for (const pipeline of raw.pipelines) {
    if (!plainObject(pipeline) || !id(pipeline.id) || ids.has(pipeline.id) || !isUuid(pipeline.botId) ||
        !id(pipeline.adapter) || !nonempty(pipeline.projectName) || !plainObject(pipeline.options) ||
        (pipeline.enabled !== undefined && typeof pipeline.enabled !== 'boolean') ||
        !nonempty(pipeline.module)) {
      throw new PipelineError('流水线需要唯一 ID、Bot、项目名称和明确的适配器配置');
    }
    ids.add(pipeline.id);
    if (pipeline.httpCredentialOrigins !== undefined && (!Array.isArray(pipeline.httpCredentialOrigins) ||
        !pipeline.httpCredentialOrigins.every((origin) => typeof origin === 'string' && /^https?:\/\//.test(origin) && URL.parse(origin)?.origin === origin)))
      throw new PipelineError('自定义适配器的本机凭据目标配置无效');
    const t3 = pipeline.t3;
    const binding = isUuid(t3?.yotileProjectId) && isUuid(t3?.resourceId) && t3.projectKey === undefined;
    const link = nonempty(t3?.projectKey) && t3.yotileProjectId === undefined && t3.resourceId === undefined;
    if (!plainObject(t3) || (!binding && !link) || !localPath(t3.executable) || !localPath(t3.baseDir) ||
        ![t3.baseRef, t3.provider, t3.model].every((value) => nonempty(value) && !value.startsWith('-') && !/\s/.test(value) && !value.includes(String.fromCharCode(0))) ||
        !Array.isArray(t3.checkCommands) || !t3.checkCommands.length || !stringArray(t3.checkCommands) ||
        !stringArray(t3.memoryFiles) || !stringArray(t3.projectMemoryDirs) ||
        [...(t3.memoryFiles ?? []), ...(t3.projectMemoryDirs ?? [])].some((value) => !localPath(value))) {
      throw new PipelineError('T3 需要本机项目关联、可执行文件、数据目录、基线、模型和验收命令');
    }
  }
  return { enabled: raw.enabled === true, pipelines: raw.pipelines, intervalSeconds, schedulerDeviceId: raw.schedulerDeviceId,
    stateDir: expandPath(raw.stateDir ?? defaultStateDir(home), home),
    gateway: { url: url.href, model: gateway.model, credential: gateway.credential ?? { optional: true } } };
}

export function validateRunOptions({ dryRun = false, lookbackHours } = {}) {
  if (typeof dryRun !== 'boolean' || (lookbackHours !== undefined &&
      (!Number.isFinite(lookbackHours) || lookbackHours <= 0 || lookbackHours > 24 * 3650))) {
    throw new PipelineError('dryRun 或回看小时数无效');
  }
  return { dryRun, lookbackHours };
}
