import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fail, readWorkingState, scoreText, sha256, tokenizeQuery } from "./memory-store.mjs";
import { createContextRules } from "./context-rules.mjs";
import { isId } from "./project-documents.mjs";
import { decisionText, legacySourceIds, migratedSourceIds, projectDirectory, projectFacts, recallContext, section, taskText } from "./context-recall.mjs";

const MAX_THREADS = 256;
const MAX_RECALL = 64;
const projectPermissions = ["read", "contribute", "owner"];
const projectStatuses = ["active", "paused", "archived"];
export const scheduleDeferred = "请通过 Bot 定时任务运行受控任务";
const hash = (value) => sha256(JSON.stringify(value));
const followUp = /^(?:继续|再来|再改|再试|这个|这次|它|刚才|上次|接着|现在怎么做|当时为什么)|再.{0,8}(?:一点|一些|点儿)/u;
const affirmative = /^(?:好[的吧]?|行|可以|确认|没问题|ok|yes)[\s。！!]*$/i;
const historical = /回溯|当时|历史|来龙去脉|曾经|旧决定|原来为什么|为什么改|归档|superseded|history/i;
const guard = `## 工作约定
先处理本轮明确要求，不被旧工作态带偏。当前要求 > 已启用 Skill / INSTRUCTIONS.md > 适用的 Pinned > Learned、STATE 和历史材料；均不得突破安全与授权范围。缺失或冲突的必要规范先核实，不放行高风险操作。
焦点不是授权。先核实操作者、设备、项目、工作区、分支和接收范围；私人资料不得发到群里，参考项目只读。改权限、发布、改写数据及跨域共享另核授权。安全、权限、数据、同步、迁移或上线等高风险改动须独立评审。
通过 Bot「定时」页配置受控任务。Bot 项目与群聊 lane 的 T3 原生定时任务无法获得受控上下文。
同任务追改先核实并续原线程，只传增量；新任务按已授权路由派发。简单改动针对性验证，不跳过仓库必跑项。只给子任务必要摘录，子任务只回报、不直接修改权威记忆。阶段交付保留工作区，最终验收才结单，结单不授权删除。
先明确归属再按版本写入，只有用户明确要求才可改对应 Pinned；决定须有依据，不猜写。资料不足就说明缺口。仅在上下文缺失、版本不确定或核对原文时按权限补读，手册使用前核对版本。`;

function isReceiverId(value) {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 512 && !value.includes("\0");
}

function nonEmpty(value, field) {
  if (!isReceiverId(value)) fail(400, `无效字段 ${field}`);
  return value;
}

function receiver(input) {
  const { channel, environmentId, threadId, botId, roomId } = input;
  if (channel === "schedule") fail(403, scheduleDeferred);
  if (!["private", "room"].includes(channel)) fail(400, "未知会话类型");
  return {
    environmentId: nonEmpty(environmentId, "environmentId"), threadId: nonEmpty(threadId, "threadId"),
    botId: nonEmpty(botId, "botId"), channel, roomId: channel === "room" ? nonEmpty(roomId, "roomId") : null,
    authenticated: input.authenticated === true, remote: input.remote === true,
    projectId: input.projectId == null ? null : nonEmpty(input.projectId, "projectId"),
  };
}

function scopeHash({ channel, roomId, botId, remote, projectId, privateAccess, accessScope, spaceId, visibleSpaces, projects }) {
  // Keep the V1 hash layout for existing private ledgers and room replies.
  return hash([channel, roomId, botId, remote, projectId, privateAccess, accessScope, spaceId, visibleSpaces[0], [...projects].sort()]);
}

// The registry projection must already enforce recipient intersection, domain,
// cross-domain transfers and sync validity; this is an extra membership check.
function accessFor(authorize, who) {
  if (who.channel === "schedule") fail(403, scheduleDeferred);
  const access = authorize(who);
  if (!access || access.bot?.id !== who.botId || typeof access.accessScope !== "string" || !access.accessScope.trim()) fail(403, "未验证会话范围");
  const excluded = new Set();
  if (access.conflict) {
    const file = access.conflict.file;
    const match = typeof file === "string" && !file.includes("..") && !file.includes("\\") &&
      /^(_projects|_spaces|_rooms)\/([a-f0-9-]{36})\/(.+)$/.exec(file);
    if (match && match[1] === "_projects") excluded.add(match[2]);
    else if (match && match[1] === "_spaces" && match[2] !== access.bot.spaceId && match[2] !== access.space?.id) {
      for (const p of access.projects ?? []) if (p.spaceId === match[2] || p.ownerSpaceId === match[2]) excluded.add(p.id);
    } else if (match && match[1] === "_rooms" && match[2] !== who.roomId) {
      // A different room is never a data source for this turn.
    } else if (typeof file !== "string" || !/^[a-f0-9-]{36}\//.test(file) || file.startsWith(who.botId + "/") || file.includes("..")) {
      fail(409, "同步冲突待确认");
    }
  }
  const allowed = (access.projects ?? []).filter((p) =>
    projectStatuses.includes(p.status) && (p.ownerBotId === who.botId ||
      p.collaborators?.some((c) => c.botId === who.botId && ["read", "contribute"].includes(c.permission))));
  const privateAccess = who.channel === "private" && access.privateAccess === true;
  const projects = allowed.filter((p) => !excluded.has(p.id));
  const grants = {
    channel: who.channel, roomId: who.roomId, botId: who.botId, remote: who.remote, projectId: who.projectId,
    spaceId: access.bot.spaceId ?? null, authenticated: who.authenticated, privateAccess, accessScope: access.accessScope,
    visibleSpaces: access.space?.id ? [access.space.id] : [],
    projects: projects.map((p) => [p.id, p.permission, p.status, p.spaceId ?? null, p.ownerBotId]).sort(),
  };
  const scopeMeta = privateAccess && who.authenticated && !access.publicSnapshot ? grants : undefined;
  const scope = scopeHash(grants);
  return { ...access, privateAccess, projects, scope, scopeMeta, focusVersion: access.threadFocus?.version ?? 0,
    visibility: hash(projects.map((p) => p.id).sort()),
    conflictFiltered: projects.length !== allowed.length };
}

function validPrivateScopeMeta(meta, scope) {
  if (!meta || meta.channel !== "private" || meta.roomId !== null || meta.authenticated !== true || meta.privateAccess !== true ||
      !isId(meta.botId) || typeof meta.remote !== "boolean" || (meta.projectId !== null && !isReceiverId(meta.projectId)) ||
      (meta.spaceId !== null && !isId(meta.spaceId)) || typeof meta.accessScope !== "string" || !meta.accessScope.trim() ||
      !Array.isArray(meta.visibleSpaces) || meta.visibleSpaces.length > 1 ||
      !meta.visibleSpaces.every((id) => isId(id) && id === meta.spaceId) || !Array.isArray(meta.projects)) return false;
  const ids = new Set();
  for (const grant of meta.projects) {
    if (!Array.isArray(grant) || grant.length !== 5) return false;
    const [id, permission, status, spaceId, ownerBotId] = grant;
    if (!isId(id) || ids.has(id) || !projectPermissions.includes(permission) || !projectStatuses.includes(status) ||
        (spaceId !== null && !isId(spaceId)) || !isId(ownerBotId) || (permission === "owner") !== (ownerBotId === meta.botId)) return false;
    ids.add(id);
  }
  return scopeHash(meta) === scope;
}

function expandsPrivateScope({ scope, scopeMeta: previous }, current) {
  if (!current || !validPrivateScopeMeta(previous, scope)) return false;
  for (const field of ["botId", "remote", "projectId", "spaceId", "accessScope"]) {
    if (previous[field] !== current[field]) return false;
  }
  if (!previous.visibleSpaces.every((id) => current.visibleSpaces.includes(id))) return false;
  const byId = new Map(current.projects.map((grant) => [grant[0], grant]));
  return previous.projects.every((grant) => {
    const [id, permission, status, spaceId, ownerBotId] = grant;
    const next = byId.get(id);
    if (!next || next[3] !== spaceId || next[4] !== ownerBotId) return false;
    const rank = projectPermissions.indexOf(permission);
    const nextRank = projectPermissions.indexOf(next[1]);
    return nextRank >= rank && (next[2] === status || (next[2] === "active" && nextRank > rank));
  });
}

// Exact label mentions only. A shared alias or a question that names two
// projects without indicating their roles is not a license to choose either.
function mentions(projects, input, fields) {
  const q = input.toLowerCase();
  return projects.filter((p) => fields(p).some((label) => {
    if (!label) return false;
    const word = label.toLowerCase();
    if (/^[a-z0-9_.-]+$/.test(word)) return q.split(/[^a-z0-9_.-]+/).includes(word);
    return q.includes(word);
  }));
}

export function resolveFocus(projects, query, signals = {}, previous = null) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const refs = new Set((signals.relatedProjectIds ?? []).filter((id) => byId.has(id)));
  const focus = (id, reason, taskId = null) => {
    const found = byId.get(id);
    return { primaryProjectId: found?.id ?? null,
      relatedProjectIds: found ? [...refs].filter((v) => v !== id) : [],
      reason: id && !found ? "unavailable" : reason, taskId: found ? taskId : null };
  };
  const ambiguous = () => focus(null, "ambiguous");
  if (signals.primaryProjectId) return focus(signals.primaryProjectId, "explicit", signals.taskId);
  const [subject, ...reference] = query.split(/参考|借鉴|对照/);
  const labels = (p) => [p.name, p.slug, ...(p.aliases ?? [])];
  if (reference.length) {
    const namedRefs = mentions(projects, reference.join(" "), labels);
    if (namedRefs.length > 1) return ambiguous();
    for (const p of namedRefs) refs.add(p.id);
  }
  const named = mentions(projects, subject, (p) => [p.name]);
  if (named.length > 1) return ambiguous();
  if (named.length === 1) return focus(named[0].id, "named", signals.taskId);
  if (signals.referencedProjectId) return focus(signals.referencedProjectId, "reference", signals.taskId);
  if (affirmative.test(query)) {
    const pending = signals.pending ?? [];
    if (pending.length !== 1 || pending[0].scopeClear !== true || !pending[0].action?.trim()) return ambiguous();
    return focus(pending[0].projectId, "confirmation", pending[0].taskId);
  }
  const aliases = mentions(projects, subject, labels);
  if (aliases.length > 1) return ambiguous();
  if (!signals.newTopic && (signals.continuation || followUp.test(query)) && previous?.primaryProjectId &&
      (!aliases.length || aliases[0].id === previous.primaryProjectId)) {
    return focus(previous.primaryProjectId, "continuation", signals.taskId ?? previous.taskId);
  }
  return aliases.length ? focus(aliases[0].id, "alias", signals.taskId) : focus(null, "none");
}

function stableText({ bot, publicInstructions, shared, space, projects = [] }, index) {
  const visible = projects.filter((p) => p.status !== "archived").map((p) => `- ${p.name} (${p.id}) ${p.status}`);
  return [
    `# ${bot.name} (${bot.id})`, publicInstructions?.trim(), guard,
    shared.trim() && `## 全局规则\n${shared.trim()}`,
    space?.content?.trim() && `## 领域规则（${space.name}）\n${space.content.trim()}`,
    "## 操作手册\n" + index.map((p) => `- ${p.id} ${p.name}：${p.trigger} → ${p.entry}`).join("\n"),
    visible.length && `## 可见项目（暂停项不主动推进）\n${visible.sort().join("\n")}`,
  ].filter(Boolean).join("\n\n") + "\n";
}

function assemble(root, access, query, signals, focus, history, focusChanged) {
  const scopes = [];
  const project = [];
  const working = [];
  const tokens = tokenizeQuery(query.slice(0, 1024));
  const related = (text) => scoreText(text, tokens) >= 0.35;
  const follow = !focusChanged && (followUp.test(query) || signals.continuation || focus.reason === "confirmation");
  if (focus.reason === "ambiguous" || focus.reason === "unavailable") working.push("归属或待确认动作不唯一、不可见或不明确，先询问；不要猜写或扩大授权。");
  for (const id of [focus.primaryProjectId, ...focus.relatedProjectIds].filter(Boolean)) {
    const p = access.projects.find((row) => row.id === id);
    const dir = projectDirectory(root, id);
    const facts = projectFacts(dir);
    const provided = new Set();
    const primary = id === focus.primaryProjectId;
    scopes.push({ id, dir, facts, provided, role: primary ? "primary" : "reference" });
    if (!primary) {
      project.push(`仅供本轮参考（只读）：${p.name} (${id})`);
      continue;
    }
    project.push(`主项目：${p.name} (${id})，${p.status}，${p.ownerBotId === access.bot.id ? "主责" : "协作者"}`,
      p.description, facts.card, facts.pinned && `项目 Pinned：\n${facts.pinned}`);
    for (const r of p.resources ?? []) project.push(`资源 ${r.id} (${r.type}) ${r.purpose}`);
    const current = facts.decisions.filter((r) => r.active);
    for (const r of current) {
      if (!related(decisionText(r)) && !(current.length === 1 && (history || /决定|方案|怎么做/.test(query)))) continue;
      provided.add(r.id);
      project.push(`[DECISIONS.md:${r.line} ${r.id} ${r.date} 有效] ${decisionText(r)}`);
    }
    const active = facts.tasks.filter((r) => r.status === "active");
    let selected = active.filter((r) => focus.taskId ? r.id === focus.taskId : related(taskText(r)));
    if (follow && !focus.taskId && !selected.length) selected = active;
    if (follow && selected.length > 1) {
      working.push("多个活跃任务可能匹配，请确认任务后再执行。");
      selected = [];
    } else if (selected.length === 1) focus.taskId = selected[0].id;
    for (const r of selected) {
      provided.add(r.id);
      working.push(`[${p.id} STATE.md:${r.line} ${r.id} ${r.date} 进行中] ${taskText(r)}`);
    }
    if (focus.reason === "confirmation") {
      working.push(`仅确认以下明确范围，不额外授权发布或写入：${signals.pending[0].action}`);
    }
  }
  if (access.privateAccess) {
    const { bot } = access;
    const dir = path.join(root, bot.id);
    if (path.basename(bot.id) !== bot.id || bot.id === ".." || bot.id === "." || bot.id.startsWith("_") ||
        !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(409, "无效 Bot 目录");
    const suppressed = migratedSourceIds(scopes, access.projects, access.legacyLedger);
    scopes.push({ id: bot.id, role: "bot", dir, suppressed });
    const state = readWorkingState(dir).content;
    if (state.trim() && !focus.primaryProjectId && focus.reason === "none") {
      const source = state.split(/\r?\n/);
      const ids = legacySourceIds(bot.id, "STATE.md", state, Boolean(suppressed.size));
      const lines = source.filter((line, i) => ids[i] && !line.startsWith("#") && !suppressed.has(ids[i]));
      const relevant = lines.filter(related);
      if (relevant.length) working.push(...relevant);
      else if (follow && lines.length === 1) working.push(lines[0]);
      else if (follow && lines.length > 1) working.push("请先确认要接续的任务。");
    }
  }
  return { scopes, project: project.filter(Boolean).join("\n"), working: working.join("\n") };
}

function block(kind, body, old, restore) {
  const revision = sha256(body);
  if (!restore && old === revision) return { kind, revision, action: "reuse", reason: "unchanged", text: "" };
  const action = body ? "replace" : "clear";
  const text = body ? `## [${kind}] 替换该块的此前内容\n${body}` : `## [${kind}] 清空该块，不再沿用旧内容。`;
  return { kind, revision, action, text, reason: restore || (body ? "changed" : "removed") };
}

// load/save synchronously read/replace ONLY local.json.contextV1. authorize is
// a synchronous daemon callback, never a browser projection. See smoke-context-v1
// for the adapter contract. Only metadata survives; no prompts, paths or queries.
export function createContextV1({ root, authorize, load, save, semanticProvider, timeoutMs, onScopeChange, candidateFiles, canObserveDelivery = () => false }) {
  const rules = createContextRules(root);
  let memory;
  const read = () => load ? load() : memory;
  const persist = (next) => { if (save) save(next); else memory = next; };
  if (Boolean(load) !== Boolean(save)) fail(500, "load/save 必须成对提供");
  const threads = () => read()?.threads ?? {};
  const scopeHistory = () => read()?.scopes ?? {};
  function boundaryFor(key, ledger = read()) {
    const saved = ledger?.scopes?.[key];
    const row = ledger?.threads?.[key];
    if (saved === null || row?.blocked) return { scope: null };
    if (saved && typeof saved === "object") return { scope: saved.scope ?? null, scopeMeta: saved.scopeMeta };
    return { scope: saved ?? row?.scope };
  }
  function saveBoundary(key, boundary, rows = threads()) {
    if (boundary !== null && boundaryFor(key).scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    // Delivery metadata may be evicted. The last authorization boundary must survive eviction.
    persist({ version: 1, threads: rows, scopes: { ...scopeHistory(), [key]: boundary } });
  }
  function put(key, row, boundary) {
    const next = { ...threads() };
    delete next[key];
    next[key] = row;
    while (Object.keys(next).length > MAX_THREADS) delete next[Object.keys(next)[0]];
    saveBoundary(key, boundary, next);
  }
  const stableCore = (data) => stableText({ ...data, shared: data.shared ?? rules.read("shared").content }, rules.list());
  function requireIsolation(key) {
    put(key, { blocked: true }, null);
    fail(409, "CONTEXT_ISOLATION_REQUIRED");
  }
  function rejectRoomScope(who, key) {
    onScopeChange?.(who);
    if (who.authenticated) requireIsolation(key);
    fail(409, "CONTEXT_ISOLATION_REQUIRED");
  }
  function rejectScopeChange(who, key, previous, current) {
    if (who.channel === "room") rejectRoomScope(who, key);
    // Public snapshots must never mutate the authenticated ledger or its confirmations.
    if (!current.publicSnapshot) {
      onScopeChange?.(who);
      if (previous.scope !== current.scope && !expandsPrivateScope(previous, current.scopeMeta)) requireIsolation(key);
      const row = threads()[key];
      if ((row?.pending || row?.acknowledged) && row.scope !== current.scope)
        put(key, { scope: row.scope, sequence: row.sequence }, scopeHistory()[key] ?? row.scope);
    }
    fail(409, "CONTEXT_ISOLATION_REQUIRED");
  }
  function recheck(who, key, issued, previous = boundaryFor(key)) {
    if (previous.scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    const current = accessFor((normalized) => authorize(normalized, {
      onRoomLaneMismatch: () => rejectRoomScope(who, key),
    }), who);
    const boundary = previous.scope === undefined ? issued : previous;
    if (current.scope !== issued.scope ||
        (current.scope !== boundary.scope && !expandsPrivateScope(boundary, current.scopeMeta)))
      rejectScopeChange(who, key, boundary, current);
    if (issued.visibility !== undefined && current.visibility !== issued.visibility) fail(409, "CONTEXT_SUPERSEDED");
    if (current.focusVersion !== (issued.focusVersion ?? 0)) fail(409, "CONTEXT_SUPERSEDED");
    return current;
  }
  async function prepare(input, { previousContext } = {}) {
    const who = receiver(input);
    const key = hash([who.environmentId, who.threadId]);
    const access = accessFor(authorize, who);
    const { scope, scopeMeta, visibility, bot, privateAccess, projects, threadFocus, focusVersion } = access;
    const versioned = input.contextVersion === 1 && !access.publicSnapshot;
    const epoch = input.contextEpoch ? hash(nonEmpty(input.contextEpoch, "contextEpoch")) : null;
    const before = threads()[key];
    const previous = boundaryFor(key);
    if (previous.scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    // Before host routing, remote turns recorded their grants on the initiating host.
    // Only inherit the authorization boundary. Receipts and continuation stay host-local.
    if (previousContext) {
      const legacy = boundaryFor(key, previousContext);
      if (legacy.scope === null) requireIsolation(key);
      const remoteScope = scopeMeta && scopeHash({ ...scopeMeta, remote: true });
      if (legacy.scope !== undefined && legacy.scope !== scope && legacy.scope !== remoteScope) {
        if (!validPrivateScopeMeta(legacy.scopeMeta, legacy.scope)) requireIsolation(key);
        const scopeMeta = { ...legacy.scopeMeta, remote: false };
        const normalized = { scope: scopeHash(scopeMeta), scopeMeta };
        if (normalized.scope !== scope && !expandsPrivateScope(normalized, access.scopeMeta)) requireIsolation(key);
      }
    }
    const scopeChanged = previous.scope !== undefined && previous.scope !== scope;
    if (scopeChanged && !expandsPrivateScope(previous, scopeMeta)) rejectScopeChange(who, key, previous, access);
    const prev = previous.scope === scope && before?.scope === scope ? before : null;
    // Focus changes reset continuation and receipts without changing the recipient's grants.
    const focusChanged = (prev?.focusVersion ?? 0) !== focusVersion;
    // A second prepare supersedes any outstanding delivery; never guess which
    // blocks made it into a cancelled/failed/overlapping turn. No short ACK TTL.
    const restore = !versioned ? "snapshot" : !epoch ? "unknown" : !prev ? "new" :
      prev.epoch !== epoch ? "epoch" : prev.pending ? "unconfirmed" : !prev.revisions ? "unknown" : null;
    const query = typeof input.query === "string" ? input.query.trim() : "";
    let signals = input.signals ?? {};
    if (focusChanged) signals = { ...signals, continuation: false, referencedProjectId: null, taskId: null, pending: [] };
    const lockedProject = threadFocus?.project_id;
    if (lockedProject) signals = { ...signals, primaryProjectId: lockedProject,
      relatedProjectIds: [], referencedProjectId: null, pending: [] };
    const history = signals.history === true || historical.test(query);
    const visible = projects.filter((p) => p.status !== "archived" || (history && !threadFocus?.project_id));
    const focus = threadFocus?.mode === "none" ? resolveFocus([], "") :
      resolveFocus(visible, query, signals, !focusChanged && prev?.epoch === epoch ? prev?.focus : null);
    const pinned = privateAccess && section(bot.memory, "Pinned").content.trim();
    const core = [stableCore({ bot, publicInstructions: access.publicInstructions, space: access.space, projects }),
      `会话：${who.channel}；仅使用当前接收范围可见的资料。`,
      access.conflictFiltered && "部分项目同步冲突，相关资料已屏蔽；不要沿用旧结论、推进或写入受影响项目。",
      privateAccess && bot.instructions !== access.publicInstructions && bot.instructions,
      pinned && `Bot Pinned：\n${pinned}`,
    ].filter(Boolean).join("\n");
    const { scopes, project, working } = assemble(root, access, query, signals, focus, history, focusChanged);
    const runtime = typeof input.runtime === "string" ? input.runtime.trim() : "";
    const blocks = Object.entries({ core, project, working }).map(([kind, body]) =>
      block(kind, body, prev?.revisions?.[kind], restore ?? (focusChanged && (kind === "project" || kind === "working") ? "focus-changed" : null)));
    const maxChars = history ? 5000 : followUp.test(query) || affirmative.test(query) ? 500 : 1600;
    const prior = restore || focusChanged ? [] : prev.seen ?? [];
    const recall = await recallContext({ scopes, query, history, previous: prior, semanticProvider, timeoutMs, candidateFiles,
      resident: [core, project, working, runtime, signals.providedText].join("\n"), maxChars });
    const boundary = boundaryFor(key);
    if (boundary.scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    // A stale delivery may have been cleared while this prepare was waiting. Recheck the live grants before returning superseded.
    if (boundary.scope !== previous.scope) fail(409, "CONTEXT_SUPERSEDED");
    recheck(who, key, access, boundary);
    const latest = threads()[key];
    if (latest?.sequence !== before?.sequence || (prev && (prev.pending || prev.acknowledged) && !(latest?.pending || latest?.acknowledged)))
      fail(409, "CONTEXT_SUPERSEDED");
    blocks.push({ kind: "recall", action: recall.text ? "append" : "reuse", text: recall.text,
      reason: recall.text ? "matches" : "no-new-evidence", revision: sha256(recall.text) });
    blocks.push(block("runtime", runtime, prev?.revisions?.runtime, restore));
    const revisions = Object.fromEntries(blocks.filter((b) => b.kind !== "recall").map((b) => [b.kind, b.revision]));
    const diagnostics = {
      blocks: blocks.map(({ text, ...meta }) => ({ ...meta, chars: text.length })),
      focus, recall: { hits: recall.hits, chars: recall.text.length, mode: recall.mode, degradedReason: recall.degradedReason ?? null },
      playbooks: null, providerCache: null,
    };
    const instructions = blocks.filter((b) => b.kind !== "recall").map((b) => b.text).filter(Boolean).join("\n\n");
    const deliveryId = randomUUID();
    // No sent revision is advanced at prepare time. The scope guard must still
    // survive even if delivery succeeds but the ACK packet never arrives.
    const messageId = input.messageId === undefined ? null : nonEmpty(input.messageId, "messageId");
    const daemonReceipt = Boolean(messageId && who.channel === "private" && input.observeDelivery !== false && canObserveDelivery(who));
    const pending = versioned ? { who, visibility, epoch, revisions, focus, ...(focusVersion && { focusVersion }),
      ...(messageId && { messageId, daemonReceipt }), seen: [...prior, ...recall.fingerprints].slice(-MAX_RECALL) } : null;
    if (!access.publicSnapshot) {
      if (scopeChanged) onScopeChange?.(who);
      put(key, { ...prev, scope, sequence: deliveryId, pending, acknowledged: null,
        ...(versioned ? {} : { revisions: null, seen: [] }) }, scopeMeta ? { scope, scopeMeta } : scope);
    }
    return {
      instructions, revision: hash([scope, revisions]), recall: recall.text || null,
      recallHits: recall.hits.length, recallMode: recall.mode,
      ...(versioned ? { context: { version: 1, deliveryId, blocks, diagnostics, ...(daemonReceipt && { daemonReceipt: true }) } } : {}),
    };
  }
  function observedPolicy(row) {
    // Older SQLite deliveries stored only the message ID. They were prepared
    // for daemon observation before the policy became explicit.
    return Boolean(row?.messageId && (row.daemonReceipt ?? canObserveDelivery(row.who)));
  }
  function pendingDeliveries() {
    return Object.values(threads()).flatMap(({ sequence, pending }) => observedPolicy(pending) && pending.who.channel === "private"
      ? [{ deliveryId: sequence, threadId: pending.who.threadId, projectId: pending.who.projectId, messageId: pending.messageId }] : []);
  }
  function ackObserved({ deliveryId, messageId, threadId }) {
    const row = Object.values(threads()).find(({ sequence }) => sequence === deliveryId);
    const delivery = row?.pending ?? row?.acknowledged;
    if (!observedPolicy(delivery) || delivery.who.channel !== "private" || delivery.who.threadId !== threadId || delivery.messageId !== messageId)
      fail(409, "CONTEXT_SUPERSEDED");
    return ack(deliveryId, delivery.who.botId, { observed: true });
  }
  function ack(deliveryId, botId, { observed = false, target } = {}) {
    nonEmpty(deliveryId, "deliveryId");
    const entry = Object.entries(threads()).find(([, row]) => row.sequence === deliveryId);
    if (!entry) fail(409, "CONTEXT_SUPERSEDED");
    const [key, { scope, pending, acknowledged }] = entry;
    if (boundaryFor(key).scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    if (!pending && acknowledged?.deliveryId !== deliveryId) fail(409, "CONTEXT_SUPERSEDED");
    const delivery = pending ?? acknowledged;
    if (!delivery) fail(409, "CONTEXT_SUPERSEDED");
    if (botId !== undefined && delivery.who.botId !== botId) fail(403, "交付凭据与 Bot 身份不匹配");
    if (target && (delivery.who.channel !== "private" || delivery.who.environmentId !== target.environmentId ||
        delivery.who.threadId !== target.threadId)) fail(409, "CONTEXT_SUPERSEDED");
    if (observedPolicy(pending) && !observed) fail(409, "T3 交付等待本机观察回执");
    recheck(delivery.who, key, { scope, visibility: delivery.visibility, focusVersion: delivery.focusVersion });
    if (!pending) return { acknowledged: true };
    const { epoch, revisions, focus, seen, focusVersion } = pending;
    put(key, { scope, epoch, revisions, focus: { ...focus, updatedAt: new Date().toISOString() }, seen, ...(focusVersion && { focusVersion }),
      sequence: deliveryId, acknowledged: { deliveryId, who: pending.who, visibility: pending.visibility, ...(focusVersion && { focusVersion }),
        ...(pending.messageId && { messageId: pending.messageId, daemonReceipt: observedPolicy(pending) }) } }, scopeHistory()[key] ?? scope);
    return { acknowledged: true };
  }
  function validateAcknowledged(deliveryId, botId, roomScope) {
    const entry = Object.entries(threads()).find(([, row]) => row.sequence === deliveryId);
    if (!entry) fail(409, "CONTEXT_SUPERSEDED");
    const [key, row] = entry;
    if (boundaryFor(key).scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    const delivery = row.pending ?? row.acknowledged;
    // An unacknowledged room delivery can report a mismatch, but can never authorize publication or a write.
    if (!delivery || (row.pending ? delivery.who.channel !== "room" : delivery.deliveryId !== deliveryId))
      fail(409, "CONTEXT_SUPERSEDED");
    if (delivery.who.botId !== botId || !delivery.who.authenticated) fail(403, "交付凭据与 Bot 身份不匹配");
    const current = recheck(delivery.who, key, { scope: row.scope, visibility: delivery.visibility, focusVersion: delivery.focusVersion });
    if (roomScope !== undefined && roomScope !== row.scope) rejectRoomScope(delivery.who, key);
    if (row.pending) fail(409, "CONTEXT_SUPERSEDED");
    return { row, delivery, current };
  }
  function authorizeWrite(deliveryId, botId, projectId = null) {
    const { row, delivery } = validateAcknowledged(deliveryId, botId);
    if (delivery.who.channel === "schedule" || (projectId === null && delivery.who.channel !== "private") ||
        (projectId !== null && row.focus?.primaryProjectId !== projectId)) fail(403, "交付范围不允许写入此目标");
    return delivery.who.channel;
  }
  const currentScope = (who, options) => accessFor((normalized) => authorize(normalized, options), receiver(who)).scope;
  function validateRoomDelivery(input, scope, deliveryId) {
    const who = receiver(input);
    if (deliveryId) {
      validateAcknowledged(deliveryId, who.botId, scope);
    } else {
      const key = hash([who.environmentId, who.threadId]);
      recheck(who, key, { scope });
    }
  }
  function checkScope(input) {
    const who = receiver(input);
    const key = hash([who.environmentId, who.threadId]);
    const previous = boundaryFor(key);
    if (previous.scope === null) fail(409, "CONTEXT_ISOLATION_REQUIRED");
    const access = accessFor(authorize, who);
    if (previous.scope !== undefined && previous.scope !== access.scope) rejectScopeChange(who, key, previous, access);
    return { ...access, recordBoundary() {
      // A memory confirmation can be the first issued authorization in a private thread.
      if (boundaryFor(key).scope === undefined && access.scopeMeta)
        saveBoundary(key, { scope: access.scope, scopeMeta: access.scopeMeta });
    } };
  }
  return { rules, stableCore, prepare, ack, ackObserved, pendingDeliveries, validateAcknowledged, authorizeWrite, validateRoomDelivery, currentScope, checkScope };
}
