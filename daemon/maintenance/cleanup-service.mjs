import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../memory-store.mjs";
import { t3DatabasePath } from "../kernel/t3-receipt-observer.mjs";
import { isInside } from "./disk-check.mjs";
import { canApproveCleanup, cleanupBytes, compareCleanupSize } from "./cleanup-report.mjs";
import { cleanupDefaults, createAssetLifecycle } from "./lifecycle.mjs";

const interval = 5 * 60_000;
const unavailable = "本机资产生命周期证据未就绪";
export const cleanupRoute = /^\/bots\/maintenance\/cleanup(?:\/(settings|approve|restore|release))?$/;

export function localCleanupHost(home, env = process.env) {
  const filename = path.join(path.dirname(t3DatabasePath(home, env)), "environment-id");
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1024 || stat.uid !== process.getuid()) return null;
  const id = fs.readFileSync(filename, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, encoding: "utf8" }).trim();
  return id.length > 0 && id.length <= 256 ? id : null;
}

export function startCleanupService({ home, host, inspect, collect, closeEvidence, authorizeOwner, authorizeAutomation, worktreesRoot, protectedRoots, log = console.warn }) {
  let report;
  let issue;
  let active;
  let actions = 0;
  let timer;
  let closed = false;
  const canCollect = Boolean(host && typeof collect === "function");
  const canExecute = canCollect && typeof inspect === "function";
  const lifecycle = host && createAssetLifecycle({ home, host, inspect: canExecute ? inspect : undefined,
    authorizeOwner: (actor) => !closed && authorizeOwner(actor), authorizeAutomation: () => !closed && authorizeAutomation(), worktreesRoot, protectedRoots,
    eligibleProject: (id) => report?.projects?.find((project) => project.projectId === id)?.eligible === true });

  function refresh() {
    if (!canCollect || closed || !authorizeAutomation()) { report = undefined; return; }
    active ??= Promise.resolve().then(async () => {
      const next = await collect();
      if (closed || !authorizeAutomation()) return;
      if (next?.host !== host || !Array.isArray(next.projects) || !Array.isArray(next.candidates)) throw new Error(unavailable);
      report = next;
      issue = null;
      try { if (canExecute) issue = (await lifecycle.run(next.candidates))?.reason ?? null; }
      catch (error) {
        if (error.status !== 409) throw error;
        issue = error.message;
      }
    }).catch((error) => {
      report = undefined;
      issue = "无法刷新本机清理证据或执行自动回收";
      log("[cleanup]", error.message);
    }).finally(() => { active = null; closeLedger(); });
    return active;
  }

  if (canCollect) {
    timer = setInterval(refresh, interval).unref();
    void refresh();
  }

  function candidates(items) {
    const blocked = items.filter((item) => !["purged", "restored"].includes(item.state));
    return (report?.candidates ?? []).filter(({ grade, identity }) => (grade === "green" || grade === "yellow") &&
      identity && !blocked.some(({ asset }) => isInside(asset.path, identity.path) || isInside(identity.path, asset.path)))
      .sort(compareCleanupSize);
  }

  function closeLedger() {
    if (closed && !active && actions === 0) lifecycle?.close();
  }

  async function action(operation, body, actor) {
    if (closed || authorizeOwner(actor) !== true) fail(403, "此操作需要本机 Owner");
    if (!canExecute && !(operation === "settings" && body.enabled === false && lifecycle)) fail(503, unavailable);
    const fields = {
      settings: ["enabled", "projects", "batchLimit", "confirmed"], approve: ["identity", "kind", "projectId"],
      restore: ["id"], release: ["id", "confirmed"],
    }[operation];
    if (!fields || Object.keys(body).length !== fields.length || fields.some((key) => !Object.hasOwn(body, key)))
      fail(400, "清理请求字段无效");
    if (operation === "settings") {
      if (body.confirmed !== true) fail(400, "保存设置需要明确确认");
      if (body.enabled === true && !report) fail(503, unavailable);
      if (body.enabled === true && !report.projects.some(({ eligible }) => eligible === true))
        fail(400, "没有可清理的本机项目");
      lifecycle.updateSettings(body, actor);
    } else if (operation === "approve") {
      const asset = candidates(lifecycle.status().items).find((candidate) => candidate.kind === body.kind &&
        candidate.projectId === body.projectId && canApproveCleanup(candidate) && isDeepStrictEqual(candidate.identity, body.identity));
      if (!asset) fail(409, "当前没有可批复且证据匹配的资产");
      await lifecycle.approve(asset, actor);
    } else {
      if (typeof body.id !== "string") fail(400, "回收记录 ID 无效");
      if (operation === "restore") {
        await lifecycle.restore(body.id, actor);
        await refresh();
      } else await lifecycle.release(body.id, actor, body.confirmed);
    }
    return { ok: true };
  }

  return {
    status(canManageHost) {
      const defaults = { settings: cleanupDefaults, items: [] };
      if (!canManageHost) return { host: host ?? "", available: false, canManageHost, ...defaults,
        projects: [], estimatedBytes: null, candidates: [], recovery: null, issues: [] };
      const state = lifecycle?.status() ?? defaults;
      const visible = candidates(state.items);
      return { host: host ?? "", available: canExecute && Boolean(report), canManageHost, ...state, projects: report?.projects ?? [],
        estimatedBytes: canExecute && report ? cleanupBytes(visible.filter(canApproveCleanup)) : null, candidates: visible, recovery: report?.recovery ?? null,
        issues: [...(report?.issues ?? []), ...(!canExecute ? [unavailable] : issue ? [issue] : [])] };
    },
    async action(operation, body, actor) {
      actions++;
      try { return await action(operation, body, actor); }
      finally { actions--; closeLedger(); }
    },
    close() { closed = true; clearInterval(timer); closeEvidence?.(); closeLedger(); },
  };
}
