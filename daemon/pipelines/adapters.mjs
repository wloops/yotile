import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertTrackerAdapter } from './tracker.mjs';
import { makeRedactor, PipelineError, plainObject } from './core.mjs';
import { validSourceId } from './state.mjs';

async function adapterUrl(home, module) {
  if (!/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.mjs$/.test(module)) {
    throw new PipelineError('自定义适配器必须为受控目录内显式指定的 .mjs 相对路径');
  }
  try {
    const localRoot = join(await realpath(home), '.yotile');
    const root = join(localRoot, 'pipeline-adapters');
    const file = join(root, module);
    const actualRoot = await realpath(root);
    const actualFile = await realpath(file);
    const pathFromRoot = relative(actualRoot, actualFile);
    if (actualRoot !== root || actualFile !== file || !pathFromRoot || pathFromRoot === '..' || pathFromRoot.startsWith('..' + sep)) throw Error();
    const uid = process.getuid?.();
    for (let path = file; ; path = dirname(path)) {
      const stat = await lstat(path);
      if (!(path === file ? stat.isFile() : stat.isDirectory()) || (stat.mode & 0o022) ||
          (uid !== undefined && stat.uid !== uid)) throw Error();
      if (path === localRoot) return pathToFileURL(file);
    }
  } catch {
    throw new PipelineError('自定义适配器路径、所有者或写权限无效');
  }
}

const normalizedKey = (key) => key.toLowerCase().replace(/[^a-z0-9]/g, '');
const bindingKeys = new Set(['origin', 'workspaceid', 'projectid', 'uploadorigins']);
const endpointKey = (key) => /url|uri$|origin|host|endpoint|domain|proxy|server|address|webhook|destination/.test(normalizedKey(key));
const containsDestination = (value) => Array.isArray(value) ? value.some(containsDestination) :
  typeof value === 'string' && (/https?:/i.test(value) || value.trimStart().replaceAll('\\', '/').startsWith('//'));

export function mayEditAdapterOption(pipeline, field, value) {
  return !bindingKeys.has(normalizedKey(field.key)) && !field.affectsIdentity && !endpointKey(field.key) &&
    !containsDestination(pipeline.options[field.key]) && !containsDestination(value) &&
    !field.options?.some((item) => containsDestination(item.value));
}

function credentialOrigins(pipeline, fields) {
  const allowed = new Set();
  const add = (value) => {
    if (Array.isArray(value)) return value.forEach(add);
    if (typeof value !== 'string') return;
    const url = URL.parse(value);
    if (url && ['http:', 'https:'].includes(url.protocol) && url.href.startsWith(url.origin + '/')) allowed.add(url.origin);
  };
  add(pipeline.credentialOrigins);
  for (const field of fields) add(pipeline.options[field.key]);
  for (const [key, value] of Object.entries(pipeline.options)) {
    if (!sensitiveKey(key) && endpointKey(key)) add(value);
  }
  return [...allowed];
}
const sensitiveKey = (key) => /credential|secret|pass(?:word|wd)|cookie|token|authorization|apikey|accesskey|privatekey|clientkey|bearer|headers?|^auth$|^key$/.test(normalizedKey(key));
const privateFields = new Set(['module', 'statedir', 'gateway', 'executable', 'basedir', 'checkcommands', 'memoryfiles', 'projectmemorydirs']);
const optionKey = (key) => typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) &&
  !['constructor', 'prototype'].includes(key) && !privateFields.has(normalizedKey(key)) && !sensitiveKey(key);
const text = (value, max = 1024) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const label = (value) => text(value, 128) && Boolean(value.trim());
const optionTypes = ['string', 'select', 'stringList', 'keywordGroups'];
const stringList = (value) => Array.isArray(value) && value.length <= 100 && value.every((item) => text(item) && item.trim());

export function validOptionValue(field, value) {
  switch (field.type) {
    case 'string': return text(value);
    case 'select': return field.options.some((item) => item.value === value);
    case 'stringList': return stringList(value);
    case 'keywordGroups': return Array.isArray(value) && value.length <= 100 &&
      value.every((group) => stringList(group) && group.length >= 2);
    default: return false;
  }
}

export function configRedactor(pipeline, gateway, env) {
  const secrets = [];
  const visit = (value, sensitive = false) => {
    if (typeof value === 'string' && sensitive && value) secrets.push(value, value.replace(/^Bearer\s+/i, ''));
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (sensitive && key === 'env') {
        for (const name of [child].flat()) if (typeof name === 'string') visit(env[name], true);
      } else if (!sensitive || key !== 'file') visit(child, sensitive || sensitiveKey(key));
    }
  };
  visit(pipeline.options);
  visit(gateway);
  return makeRedactor(secrets);
}

function publicOptions(value) {
  if (Array.isArray(value)) return value.map(publicOptions);
  if (!plainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => optionKey(key)).map(([key, item]) => [key, publicOptions(item)]));
}

export async function describeAdapter(pipeline, home, redact) {
  const fallback = { adapterLabel: redact(pipeline.adapter), bindings: [], targets: [], optionSchema: [], optionValues: {}, destinationFields: [] };
  try {
    const { describeConfig } = await import(await adapterUrl(home, pipeline.module));
    if (typeof describeConfig !== 'function') return fallback;
    const description = describeConfig(publicOptions(pipeline.options));
    if (!plainObject(description)) return fallback;
    const keys = new Set();
    const optionSchema = (Array.isArray(description.optionSchema) ? description.optionSchema : []).slice(0, 50).flatMap((field) => {
      if (!optionKey(field?.key) || redact(field.key) !== field.key || keys.has(field.key) ||
          !label(field.label) || !optionTypes.includes(field.type)) return [];
      const options = field.type === 'select' && Array.isArray(field.options) ? field.options.slice(0, 100)
        .filter((item) => label(item?.label) && text(item.value) && redact(item.value) === item.value)
        .map(({ value, label }) => ({ value, label: redact(label) })) : [];
      if (field.type === 'select' && !options.length) return [];
      keys.add(field.key);
      return [{ key: field.key, label: redact(field.label), type: field.type,
        ...(options.length && { options }),
        ...(text(field.placeholder) && { placeholder: redact(field.placeholder) }),
        ...(text(field.help) && { help: redact(field.help) }),
        affectsIdentity: field.affectsIdentity === true }];
    });
    const optionValues = Object.fromEntries(optionSchema.flatMap((field) => {
      const value = description.optionValues?.[field.key];
      return validOptionValue(field, value) ? [[field.key, redact(value)]] : [];
    }));
    const bindings = (Array.isArray(description.bindings) ? description.bindings : []).slice(0, 50)
      .filter((item) => label(item?.label) && text(item.value))
      .map(({ label, value }) => ({ label: redact(label), value: redact(value) }));
    const targets = (Array.isArray(description.targets) ? description.targets : []).slice(0, 150)
      .filter((item) => ['source', 'destination', 'scope'].includes(item?.role) && label(item.label) && text(item.value))
      .map(({ role, label, value }) => ({ role, label: redact(label), value: redact(value) }));
    const editableSchema = optionSchema.filter((field) => mayEditAdapterOption(pipeline, field, optionValues[field.key]));
    return { adapterLabel: label(description.adapterLabel) ? redact(description.adapterLabel) : fallback.adapterLabel,
      bindings, targets, optionSchema: editableSchema, optionValues: Object.fromEntries(editableSchema.flatMap(({ key }) =>
        Object.hasOwn(optionValues, key) ? [[key, optionValues[key]]] : [])),
      destinationFields: optionSchema.filter((field) => !editableSchema.includes(field)) };
  } catch {
    return fallback;
  }
}

export async function prepareAdapterSettings(pipeline, previous, home, destinationFields) {
  const { validateConfig } = await import(await adapterUrl(home, pipeline.module));
  if (typeof validateConfig === 'function') validateConfig(publicOptions(pipeline.options));
  // Freeze locally configured origins before allowing any HTTP option edits.
  pipeline.httpCredentialOrigins = previous.httpCredentialOrigins ?? credentialOrigins(previous, destinationFields);
}

export function assertAdapterCredentialOrigin(pipeline, input) {
  if (pipeline.httpCredentialOrigins === undefined) return;
  const url = URL.parse(input instanceof Request ? input.url : input);
  if (!url || !pipeline.httpCredentialOrigins.includes(url.origin))
    throw new PipelineError('自定义适配器的凭据请求超出本机授权的目标');
}

export async function loadAdapter(pipeline, { home, ...context }) {
  const url = await adapterUrl(home, pipeline.module);
  let adapter;
  try {
    const { createAdapter } = await import(url);
    adapter = await createAdapter(pipeline.options, context);
  } catch {
    throw new PipelineError('适配器加载或初始化失败');
  }
  if (!adapter || typeof adapter.identity !== 'string' || !adapter.identity.trim() ||
      (typeof adapter.poll !== 'function' && typeof adapter.pollSources !== 'function' && !adapter.directSources?.length) ||
      (adapter.source !== undefined && typeof adapter.source !== 'string') ||
      ['poll', 'pollSources', 'pollDirect', 'resolveSource', 'planIssue', 'applyIssue', 'readAttachment', 'validateState'].some((name) =>
        adapter[name] !== undefined && typeof adapter[name] !== 'function') ||
      (adapter.sourceNames !== undefined && (!stringList(adapter.sourceNames) ||
        (adapter.sourceNames.length && (typeof adapter.resolveSource !== 'function' || typeof adapter.poll !== 'function')) ||
        adapter.pollSources !== undefined)) ||
      (adapter.directSources !== undefined && (!Array.isArray(adapter.directSources) ||
        (adapter.directSources.length && typeof adapter.pollDirect !== 'function'))) ||
      (adapter.legacySourceId !== undefined && !validSourceId(adapter.legacySourceId))) {
    throw new PipelineError('适配器接口无效');
  }
  if (adapter.tracker !== undefined) assertTrackerAdapter(adapter.tracker);
  return adapter;
}
