// Shared primitives for the optional feedback pipelines. Node built-ins only.
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const safeId = /^[a-zA-Z0-9_-]{1,128}$/;
export const feedbackActions = ['bug', 'requirement', 'question'];
export const fingerprint = (value) => createHash('sha256').update(value).digest('hex');

// Messages of PipelineError are written for operators and must never contain credential values.
export class PipelineError extends Error {}
export class HttpError extends PipelineError {
  constructor(label, status) {
    super(label + ' 返回 HTTP ' + status);
    this.status = status;
  }
}

export function expandPath(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return join(home, value.slice(2));
  return resolve(value);
}

export function makeRedactor(secrets) {
  const values = [...new Set([...secrets].filter((value) => typeof value === 'string' && value.length > 0))]
    .sort((a, b) => b.length - a.length);
  function redactString(value) {
    for (const secret of values) value = value.replaceAll(secret, '[已脱敏]');
    return value
      .replace(/\bBearer\s+[\w.+/~=-]+/gi, 'Bearer [已脱敏]')
      .replace(/\bsk[_-][A-Za-z0-9_-]{12,}\b/g, '[已脱敏]')
      .replace(/((?:api[_ -]?key|access[_ -]?token|authorization|secret|token)["']?\s*[:=]\s*["']?)[\w.+/~=-]+/gi, '$1[已脱敏]')
      .replace(/\b((?:set-)?cookie)["']?\s*[:=]\s*[^\r\n]*/gi, '$1=[已脱敏]')
      .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, '$1[已脱敏]@')
      .replace(/\/assets\/[a-z0-9_-]{16,}/gi, '/assets/[已脱敏]');
  }
  return function redact(value) {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactString(key),
      /^(?:replyTarget|nextCursor|assetUrl|authorization|.*apiKey|.*token)$/i.test(key) && item
        ? '[已脱敏]' : redact(item)]));
  };
}

function bearer(value) {
  const result = value.trim().replace(/^Bearer\s+/i, '');
  if (!/^[!-~]+$/.test(result)) throw new PipelineError('Bearer 凭据格式无效');
  return result;
}

/**
 * Resolves one credential without ever echoing it. Order: environment variables, inline value,
 * then an external JSON credential file (for example an MCP client library such as Magpie's
 * library.json with `mcp: [{ name, headers }]`, or a flat `{ "<key>": "<value>" }` object).
 */
export async function resolveCredential(spec = {}, { env = {}, home, label = '凭据' } = {}) {
  if (!plainObject(spec) || (spec.optional !== undefined && typeof spec.optional !== 'boolean') ||
      (spec.env !== undefined && ![spec.env].flat().every((name) => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) ||
      (spec.value !== undefined && typeof spec.value !== 'string') ||
      (spec.file !== undefined && (!plainObject(spec.file) || typeof spec.file.path !== 'string' || !spec.file.path.trim() ||
        ![spec.file.key, spec.file.mcpServer, spec.file.header].every((value) => value === undefined || (typeof value === 'string' && value.trim())) ||
        Boolean(spec.file.key) === Boolean(spec.file.mcpServer)))) {
    throw new PipelineError(label + '配置无效');
  }
  for (const name of [spec.env].flat()) {
    if (typeof name === 'string' && typeof env[name] === 'string' && env[name].trim()) return bearer(env[name]);
  }
  if (typeof spec.value === 'string' && spec.value.trim()) return bearer(spec.value);
  if (spec.file) {
    const path = expandPath(spec.file.path, home);
    let data;
    try {
      if (!(await lstat(path)).isFile()) throw Error();
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw new PipelineError(label + '：外部凭据文件不存在或无法解析');
    }
    let found;
    if (spec.file.mcpServer) {
      const entry = Array.isArray(data?.mcp) ? data.mcp.find((item) => item?.name === spec.file.mcpServer) : undefined;
      const headerName = String(spec.file.header ?? 'authorization').toLowerCase();
      const header = Object.entries(entry?.headers ?? {}).find(([name]) => name.toLowerCase() === headerName)?.[1];
      found = typeof header === 'string' ? (header.match(/^Bearer\s+(\S+)$/i)?.[1] ?? (/^\S+$/.test(header) ? header : undefined)) : undefined;
    } else if (spec.file.key) {
      found = typeof data?.[spec.file.key] === 'string' ? data[spec.file.key] : undefined;
    }
    if (typeof found === 'string' && found.trim()) return bearer(found);
    if (!spec.optional) throw new PipelineError(label + '：外部凭据文件缺少指定条目');
  }
  if (spec.optional) return undefined;
  throw new PipelineError(label + '：未找到凭据，请配置环境变量或外部凭据文件');
}

export function stringArray(value) {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim()));
}

export function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
