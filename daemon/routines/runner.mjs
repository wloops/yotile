import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { runCommand } from "../pipelines/t3.mjs";
import { fail } from "../memory-store.mjs";

const require = createRequire(import.meta.url);
const safeId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value);
// Run IDs are opaque T3 keys, including percent-encoded components. They are only used as SQL parameters.
const runId = (value) => typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value);
const ongoing = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function createT3Runner({ home, env = process.env, exec = runCommand, scopedRpc }) {
  const expand = (value) => path.resolve(value.replace(/^~(?=\/)/, home));
  const base = expand(env.YOTILE_ROUTINES_T3_BASE_DIR || env.T3CODE_HOME || path.join(home, ".t3"));
  const executable = env.YOTILE_ROUTINES_T3_EXECUTABLE ||
    [path.join(home, ".local/bin/t3"), path.join(home, ".t3/bin/t3")].find((file) => fs.existsSync(file)) || "t3";
  const flags = ["--base-dir", base];
  function database(fn) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(env.YOTILE_BOTS_T3_DB_PATH || path.join(base, "userdata/statev2.sqlite"), { readOnly: true });
      try { return fn(db); }
      finally { db.close(); }
    } catch {
      fail(503, "无法读取本机 T3 状态，请检查 T3 服务和数据目录");
    }
  }
  function exactProject(target) {
    const projects = database((db) => db.prepare(
      "SELECT project_id, workspace_root, archived_at FROM projection_projects WHERE deleted_at IS NULL"
    ).all());
    const matches = projects.filter((project) => {
      if (target.projectId && target.projectId !== project.project_id) return false;
      try { return fs.realpathSync(project.workspace_root) === target.workspace; }
      catch { return false; }
    });
    if (matches.length > 1 || matches.some(({ archived_at }) => archived_at !== null))
      fail(409, "T3 工作目录关联到多个项目或已归档项目");
    const id = matches[0]?.project_id;
    if ((!id && target.projectId) || (id && !safeId(id))) fail(409, "T3 项目与本机授权工作目录不一致");
    return id;
  }
  const invoke = (args, target, input) => exec(executable, args, { env, cwd: target.workspace, input });
  async function readJson(args, target, input) {
    const output = await invoke([...args, "--json"], target, input);
    try { return JSON.parse(output); }
    catch { fail(502, "T3 返回格式无效，请检查本机 CLI 版本"); }
  }
  async function deliver({ routine, target, prompt, reusable, authorize, accept }) {
    let project = exactProject(target);
    if (!project) {
      try {
        await authorize(() => invoke(["project", "add", ...flags, target.workspace], target));
      } catch (error) {
        // Another routine may have created this same project while the CLI was running.
        if (!exactProject(target)) throw error;
      }
      project = exactProject(target);
      if (!project) fail(409, "T3 未登记 Bot 工作目录");
    }
    const threadId = reusable?.workspaceFingerprint === target.fingerprint && reusable.projectId === project
      ? reusable.threadId : null;
    const { execution } = routine;
    if (target.scoped?.readOnly && scopedRpc) {
      const threadId = "yotile-routine-" + randomUUID();
      const messageId = randomUUID();
      const modelSelection = { instanceId: execution.provider, model: execution.model,
        ...(execution.reasoningEffort && { options: [{ id: execution.provider === "claude" ? "effort" : "reasoningEffort", value: execution.reasoningEffort }] }) };
      const payload = { commandId: randomUUID(), threadId, projectId: project, title: "[Bot 定时] " + routine.name,
        modelSelection, runtimeMode: target.runtimeMode, interactionMode: "default", workspaceStrategy: { type: "root" },
        initialMessage: { messageId, text: prompt.slice(0, 120_000), attachments: [] } };
      const result = await scopedRpc.call("orchestration.launchThread", payload, (send) => authorize((current) => {
        if (exactProject(target) !== project) fail(409, "T3 工作目录绑定在投递前变化");
        if (current.runtimeMode !== target.runtimeMode) fail(409, "Bot 执行模式在投递前变化");
        accept({ threadId, messageId, projectId: project });
        send();
      }));
      if (result.threadId !== threadId) fail(502, "T3 缺少可核对的运行回执");
      const observed = result.projection?.runs?.find(({ userMessageId }) => userMessageId === messageId)?.id;
      return { threadId, messageId, runId: observed ?? null, projectId: project, workspaceFingerprint: target.fingerprint };
    }
    const options = ["--provider", execution.provider, "--model", execution.model];
    if (execution.reasoningEffort !== null) {
      const name = execution.provider === "claude" ? "effort" : "reasoningEffort";
      options.push("--option", name + "=" + execution.reasoningEffort);
    }
    if (threadId) {
      if (!safeId(threadId)) fail(409, "复用会话 ID 无效");
      const { thread } = await readJson(["thread", "show", ...flags, "--messages", "0", threadId], target);
      assertReusableThread(thread, threadId, project);
      const current = await readJson(["thread", "configure", ...flags, threadId], target);
      const expected = execution.reasoningEffort;
      const effort = current.options?.find(({ id }) => id === "effort" || id === "reasoningEffort")?.value ?? null;
      if (current.instanceId !== execution.provider || current.model !== execution.model || (expected !== null && effort !== expected)) {
        await authorize(() => readJson(["thread", "configure", ...flags, ...options, threadId], target));
      }
    }
    const result = await authorize(() => {
      if (exactProject(target) !== project) fail(409, "T3 工作目录绑定在投递前变化");
      if (threadId) {
        const thread = database((db) => db.prepare(
          "SELECT project_id AS projectId, archived_at AS archived, json_extract(payload_json, '$.worktreePath') AS worktreePath " +
          "FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL"
        ).get(threadId));
        if (!thread || thread.projectId !== project || thread.archived || thread.worktreePath)
          fail(409, "复用会话的工作目录在投递前变化");
      }
      accept();
      return threadId
        ? readJson(["thread", "send", ...flags, threadId, "-"], target, prompt)
        : readJson(["thread", "start", ...flags, "--local", ...options, "--title", "[Bot 定时] " + routine.name, project, "-"], target, prompt);
    });
    if (!safeId(result?.threadId) || !runId(result.runId) ||
        (threadId ? result.threadId !== threadId || !["started", "queued"].includes(result.delivery) : result.projectId !== project))
      fail(502, "T3 缺少可核对的运行回执");
    return { threadId: result.threadId, runId: result.runId, projectId: project, workspaceFingerprint: target.fingerprint };
  }

  function outcome({ threadId, runId }) {
    return database((db) => {
      const run = db.prepare("SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ? AND run_id = ?").get(threadId, runId);
      if (!run || ongoing.has(run.status)) return null;
      if (run.status !== "completed") return { status: "failed", error: "T3 运行结束，状态为 " + run.status };
      const item = db.prepare(
        "SELECT substr(json_extract(payload_json, '$.text'), 1, 4000) AS text FROM orchestration_v2_projection_turn_items " +
        "WHERE thread_id = ? AND run_id = ? AND type = 'assistant_message' ORDER BY " +
        "CASE WHEN json_extract(payload_json, '$.phase') = 'final' THEN 0 ELSE 1 END, ordinal DESC LIMIT 1"
      ).get(threadId, runId);
      return { status: "succeeded", summary: item?.text?.trim() || null };
    });
  }
  return { deliver, outcome };
}

function assertReusableThread(thread, threadId, project) {
  if (thread?.threadId !== threadId || thread.projectId !== project || thread.archived || thread.readOnly || thread.worktreePath)
    fail(409, "无法核对复用会话的项目与工作目录");
  if (thread.pendingRequestCount || thread.activeRunId || ongoing.has(thread.status))
    fail(409, "复用会话仍在运行或等待输入，请先处理该会话");
}
