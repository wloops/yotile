import fs from "node:fs";
import path from "node:path";
import { atomicWrite, fail, sha256 } from "./memory-store.mjs";
import { readText } from "./project-documents.mjs";

// Built-in, read-only defaults, not an implicit migration of a user's sync tree.
// An override replaces the entire Markdown document, including its fixed header.
const defaults = {
  dispatch: `---
id: dispatch
name: Dispatch and recovery
trigger: Starting, resuming, or handing off work
---
Confirm the task, repository, workspace, and execution host.
Resume the existing session when it owns the relevant work.
When handing off, share the minimum authorized context, constraints, and acceptance criteria.
Check the result against the original request.
`,
  quality: `---
id: quality
name: Verification and review
trigger: Delivering changes or modifying sensitive boundaries
---
Identify acceptance criteria and required repository checks.
Exercise the changed behavior through its normal entry point.
For high-risk changes, verify authorization and recovery steps and arrange independent review.
Report observed results and any remaining verification gaps.
`,
  memory: `---
id: memory
name: Memory and consolidation
trigger: Recording decisions, recalling context, or consolidating memory
---
Confirm who owns the memory and who can access it.
Record durable decisions and lessons with their source and date.
Keep active work separate from durable memory and change Pinned only on explicit request.
Verify the archive before replacing consolidated Learned content.
`,
  cleanup: `---
id: cleanup
name: Handoff and cleanup
trigger: Finishing a task or removing temporary resources
---
Report the outcome and any outstanding work in the originating session.
Stop temporary processes started for the task when they are no longer needed.
Preserve work in progress and obtain explicit approval before destructive cleanup.
`,
  schedule: `---
id: schedule
name: Scheduled work
trigger: Creating, changing, or running scheduled tasks
---
Confirm the schedule, time zone, execution host, and authorized scope.
Use the scheduler that owns the task and check for overlapping schedules.
Verify the execution receipt and investigate ambiguous outcomes before retrying.
`,
};
const ids = Object.keys(defaults);
export const MAX_RULE_CHARS = 256_000;

function parse(id, content) {
  if (typeof content !== "string" || !content.isWellFormed() || content.includes("\0") || content.length > MAX_RULE_CHARS ||
      /^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(content)) fail(400, "规则正文无效或存在冲突");
  const revision = sha256(content);
  if (id === "shared") return { id, content, revision };
  const header = /^---\nid: ([a-z]+)\nname: ([^\n]{1,80})\ntrigger: ([^\n]{1,160})\n---\n([\s\S]+)$/.exec(content.replaceAll("\r\n", "\n"));
  if (!header || header[1] !== id || !header[2].trim() || !header[3].trim() || !header[4].trim()) {
    fail(400, "手册必须保留对应 id、名称、触发说明与非空正文");
  }
  return { id, name: header[2].trim(), trigger: header[3].trim(), content, revision };
}

export function createContextRules(root) {
  const cache = new Map(); // at most six files; never cache a user's turn
  function file(id) {
    if (id === "shared") return path.join(root, "SHARED.md");
    if (!ids.includes(id)) fail(404, "未知手册");
    const folder = path.join(root, "_playbooks");
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) fail(409, "需要普通目录 _playbooks");
    return path.join(folder, id + ".md");
  }
  function read(id) {
    const target = file(id);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
    if (stat && (!stat.isFile() || stat.size > 1_024_000n)) fail(409, "需要普通规则文件");
    const key = stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "default";
    if (cache.get(id)?.key !== key) {
      const text = stat ? readText(target, 1_024_000) : defaults[id] ?? "";
      cache.set(id, { key, doc: Object.freeze(parse(id, text)) });
    }
    return cache.get(id).doc;
  }
  function list() {
    return ids.map((id) => {
      const { name, trigger, revision } = read(id);
      return { id, name, trigger, revision, entry: `/bots/playbooks/${id}` };
    });
  }
  // HTTP caller must additionally verify operator and sync/write permissions.
  function write(id, { content, confirmed, expectedRevision }) {
    if (confirmed !== true) fail(403, "请明确确认修改共享规则");
    const current = read(id);
    if (expectedRevision !== current.revision) fail(409, "规则已更新，请重新打开");
    parse(id, content);
    if (current.content !== content) {
      atomicWrite(file(id), content);
      cache.delete(id);
    }
    return read(id);
  }
  return { list, read, write };
}
