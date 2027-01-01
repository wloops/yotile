import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fields, isId } from "../project-documents.mjs";
import { fail } from "../memory-store.mjs";
import { assertCurrentProjectAuthorization } from "../projects-store.mjs";
import { storageError } from "../storage/errors.mjs";
import { githubIssueNumber, githubRepo, githubStageStatusMap, UncertainCommentError } from "../pipelines/github-tracker.mjs";
import { HttpError } from "../pipelines/core.mjs";
import { deliveryBoolean, deliveryCommands, deliveryId, deliveryText } from "./policy.mjs";

export const deliveryStages = ["draft", "fix_approved", "in_review", "release_approved", "completed", "canceled", "frozen"];
const workingStages = ["fix_approved", "in_review", "release_approved"];
const finished = (stage) => stage === "completed" || stage === "canceled";
const missing = (message) => { throw storageError(409, message, "DELIVERY_GATE_BLOCKED"); };
const projectChanged = () => { throw storageError(409, "项目交付配置已变更，请刷新后重新批准发布", "VERSION_CONFLICT"); };
const encode = JSON.stringify;
const decode = (value) => value === null ? null : JSON.parse(value);

function githubIssueMatcher(repo, number) {
  const destination = githubRepo(repo);
  return (row) => {
    if (row.tracker_adapter !== "github") return false;
    try {
      const { config } = decode(row.tracker_json);
      return githubRepo(config.repo) === destination && githubIssueNumber(repo, row.issue_ref) === number;
    } catch { return false; }
  };
}

function runView(row) {
  const { id, version, stage, branch } = row;
  return { id, version, stage, branch, projectId: row.project_id, ownerBotId: row.owner_bot_id,
    trackerAdapter: row.tracker_adapter, issueRef: row.issue_ref, issueUrl: row.issue_url,
    issueTitle: row.issue_title, sourceKind: row.source_kind, worktreePath: row.worktree_path,
    headCommitSha: row.head_commit_sha, highRisk: Boolean(row.high_risk),
    ...decode(row.scope_json), checks: decode(row.checks_json), review: decode(row.review_json),
    fixApproval: decode(row.fix_approval_json), releaseApproval: decode(row.release_approval_json),
    completion: decode(row.completion_json), cancellation: decode(row.cancellation_json),
    writebacks: decode(row.writebacks_json), createdAt: row.created_at, updatedAt: row.updated_at };
}

function commitSha(value) {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) fail(400, "需要完整的 Git Commit SHA");
  return value.toLowerCase();
}

function versionOf(body) {
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) fail(400, "需要有效的 expectedVersion");
  return body.expectedVersion;
}

function checkResult(value) {
  fields(value, ["commitSha", "passed", "commands", "summary"]);
  return { commitSha: commitSha(value.commitSha), passed: deliveryBoolean(value.passed),
    commands: deliveryCommands(value.commands), ...(value.summary !== undefined && { summary: deliveryText(value.summary, 1800) }) };
}

function reviewResult(value) {
  fields(value, ["commitSha", "verdict", "rounds", "summary"]);
  if (!["GO", "NO-GO", "skipped"].includes(value.verdict) || !Number.isSafeInteger(value.rounds) ||
      value.rounds < 0 || value.rounds > 1000 || (value.verdict !== "skipped" && value.rounds === 0))
    fail(400, "评审结论或轮次无效");
  return { commitSha: commitSha(value.commitSha), verdict: value.verdict, rounds: value.rounds,
    ...(value.summary !== undefined && { summary: deliveryText(value.summary, 1800) }) };
}

function releasePolicy(project, targetId) {
  const target = project.delivery.environments.find(({ id }) => id === targetId);
  if (!target) missing("目标环境未配置");
  const { baseRef, checkCommands, reviewPolicy } = project.delivery;
  return { baseRef, checkCommands, reviewPolicy, target };
}

function releaseEvidence(row, policy, sha, override) {
  if (!row.fixApproval) missing("需要先批准修复");
  if (row.headCommitSha !== sha) missing("发布 Commit SHA 必须等于当前上报的 HEAD");
  if (policy.checkCommands.length && !(row.checks?.passed === true && row.checks.commitSha === sha &&
      policy.checkCommands.every((command) => row.checks.commands.includes(command)))) missing("当前 Commit 缺少通过的项目必跑检查");
  const requiresReview = policy.reviewPolicy === "always" || (policy.reviewPolicy === "risk_based" && row.highRisk);
  const reviewed = row.review?.commitSha === sha && row.review.verdict === "GO";
  if (!override && ((requiresReview && !reviewed) || (row.review?.commitSha === sha && row.review.verdict === "NO-GO")))
    missing("当前 Commit 缺少 GO 评审结论或明确的评审覆盖理由");
}

function progress(row, body, audit) {
  if (!workingStages.includes(row.stage)) missing("当前交付阶段不可上报进展");
  const head = body.headCommitSha === undefined ? row.headCommitSha : commitSha(body.headCommitSha);
  const changedHead = head !== row.headCommitSha;
  const checks = body.checks !== undefined ? checkResult(body.checks) : changedHead ? null : row.checks;
  const review = body.review !== undefined ? reviewResult(body.review) : changedHead ? null : row.review;
  if ((body.checks !== undefined && checks.commitSha !== head) || (body.review !== undefined && review.commitSha !== head))
    missing("检查与评审必须绑定当前 Commit SHA");
  const highRisk = body.highRisk === undefined ? row.highRisk : deliveryBoolean(body.highRisk);
  if (row.highRisk && !highRisk) missing("高风险交付只能在发布审批时明确填写评审覆盖理由");
  const ready = body.readyForReview === undefined ? false : deliveryBoolean(body.readyForReview);
  const branch = body.branch === undefined ? row.branch : deliveryText(body.branch, 256);
  const worktreePath = body.worktreePath === undefined ? row.worktreePath : deliveryText(body.worktreePath, 4096);
  let approval = row.releaseApproval;
  let stage = ready && row.stage !== "release_approved" ? "in_review" : row.stage;
  if (stage === "release_approved") {
    const changedEvidence = !isDeepStrictEqual(checks, row.checks) || !isDeepStrictEqual(review, row.review) || highRisk !== row.highRisk;
    const reason = head !== approval.boundCommitSha ? "commit_changed" : changedEvidence ? "evidence_changed" : ready ? "review_requested" : null;
    if (reason) {
      approval = { ...approval, invalidatedReason: reason, invalidatedAt: audit.at, invalidatedBy: audit.actor };
      stage = "in_review";
    }
  }
  return { stage, branch, worktree_path: worktreePath, head_commit_sha: head, high_risk: Number(highRisk),
    checks_json: checks && encode(checks), review_json: review && encode(review), release_approval_json: approval && encode(approval) };
}

function receipt(row, stage) {
  return { status: "pending", idempotencyKey: "delivery-" + row.id + "-" + stage, commentSynced: false, transitionSynced: false,
    ...(row.trackerAdapter === "github" && { commentState: null }) };
}

const actions = {
  "approve-fix": ["confirmed", "expectedVersion"],
  "record-progress": ["expectedVersion", "branch", "worktreePath", "headCommitSha", "highRisk", "checks", "review", "readyForReview"],
  "approve-release": ["confirmed", "expectedVersion", "expectedProjectRevision", "commitSha", "targetEnvironmentId", "overrideReviewReason"],
  complete: ["expectedVersion", "commitSha", "targetEnvironmentId", "mergeEvidence", "deployEvidence", "verificationEvidence"],
  cancel: ["confirmed", "expectedVersion", "reason"],
  "sync-tracker": ["forceRetryUncertainComment"],
};

export function createDeliveryService({ storage, projectStore, getSyncStatus, writesEnabled, resolveTracker }) {
  const { repo } = storage;

  function actor(identity, write = false) {
    storage.assertFreshAuthorization();
    const sync = getSyncStatus();
    if (sync.conflict || write) assertCurrentProjectAuthorization(sync);
    if (write && !writesEnabled) fail(403, "项目写入尚未开启");
    return identity.scope();
  }

  function writable(projectId, identity, row, action) {
    const scope = actor(identity, true);
    const project = projectStore.read(projectId);
    if (!scope.includes(project.ownerBotId)) fail(403, "仅当前项目主责可操作交付单");
    if (row && row.owner_bot_id !== project.ownerBotId && action !== "cancel")
      fail(403, "交付单主责已变更，现任主责可取消旧单并重新创建");
    if (action !== "cancel" && (project.status !== "active" || !project.delivery?.enabled)) missing("项目未启用交付或当前不可写");
    return project;
  }

  function getRow(id) {
    const row = repo.deliveryRun(id);
    if (!row) fail(404, "未知交付单");
    return row;
  }

  function create(projectId, identity, body) {
    const project = writable(projectId, identity);
    fields(body, ["issueRef", "issueTitle", "issueUrl", "sourceKind", "highRisk", "scopeSummary", "acceptanceCriteria"]);
    if (!["group", "direct", "manual"].includes(body.sourceKind)) fail(400, "无效工单来源");
    const tracker = project.delivery.tracker;
    let issueRef = deliveryText(body.issueRef, 256);
    let issueMatches;
    if (tracker.adapter === "github") {
      try {
        const number = githubIssueNumber(tracker.repo, body.issueRef);
        issueRef = githubRepo(tracker.repo) + "#" + number;
        issueMatches = githubIssueMatcher(tracker.repo, number);
      }
      catch { fail(400, "GitHub Issue 编号无效或与授权仓库不匹配"); }
    }
    const issueUrl = body.issueUrl === undefined ? null : deliveryText(body.issueUrl, 2048);
    if (issueUrl) {
      const url = URL.parse(issueUrl);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) fail(400, "无效工单链接");
    }
    const scope = {
      ...(body.scopeSummary !== undefined && { scopeSummary: deliveryText(body.scopeSummary, 4096) }),
      ...(body.acceptanceCriteria !== undefined && { acceptanceCriteria: Array.isArray(body.acceptanceCriteria) ?
        criteria(body.acceptanceCriteria) : deliveryText(body.acceptanceCriteria, 4096) }),
    };
    return runView(repo.createDeliveryRun(randomUUID(), { project_id: projectId, owner_bot_id: project.ownerBotId,
      tracker_adapter: tracker.adapter, tracker_json: encode({ config: tracker }), issue_ref: issueRef, issue_url: issueUrl,
      issue_title: deliveryText(body.issueTitle, 240), source_kind: body.sourceKind, stage: "draft",
      high_risk: Number(deliveryBoolean(body.highRisk === undefined ? false : body.highRisk)), scope_json: encode(scope), writebacks_json: "{}",
    }, { actor: identity.actor, issueMatches, authorize: () => writable(projectId, identity) }));
  }

  function update(id, action, identity, body) {
    actor(identity, true);
    const original = getRow(id);
    writable(original.project_id, identity, original, action);
    if (!Object.hasOwn(actions, action)) fail(404, "未知交付操作");
    fields(body, actions[action]);
    if (action === "sync-tracker") {
      if (Object.hasOwn(body, "forceRetryUncertainComment")) deliveryBoolean(body.forceRetryUncertainComment);
      return runView(original);
    }
    const expectedVersion = versionOf(body);
    if (["approve-fix", "approve-release", "cancel"].includes(action) && body.confirmed !== true) fail(403, "需要明确确认交付操作");
    return runView(repo.updateDeliveryRun(id, { actor: identity.actor, expectedVersion,
      authorize: (row) => writable(row.project_id, identity, row, action),
    }, (record, project) => {
      const row = runView(record);
      const audit = { actor: identity.actor, botId: project.ownerBotId, at: Date.now(),
        ...(identity.hubDeviceId && { hubDeviceId: identity.hubDeviceId }) };
      switch (action) {
        case "approve-fix": {
          if (row.stage !== "draft") missing("仅草稿可批准修复");
          return { stage: "fix_approved", fix_approval_json: encode({ ...audit, confirmed: true }),
            writebacks_json: encode({ fix_approved: receipt(row, "fix_approved") }) };
        }
        case "record-progress": return progress(row, body, audit);
        case "approve-release": {
          if (!workingStages.includes(row.stage)) missing("当前阶段不可批准发布，需先批准修复");
          const expectedProjectRevision = body.expectedProjectRevision;
          if (typeof expectedProjectRevision !== "string" || !expectedProjectRevision.trim())
            fail(400, "需要有效的 expectedProjectRevision");
          if (project.revision !== expectedProjectRevision) projectChanged();
          const sha = commitSha(body.commitSha);
          const target = deliveryId(body.targetEnvironmentId);
          const policy = releasePolicy(project, target);
          const override = body.overrideReviewReason === undefined ? undefined : deliveryText(body.overrideReviewReason, 1800);
          releaseEvidence(row, policy, sha, override);
          return { stage: "release_approved", release_approval_json: encode({ ...audit, confirmed: true, boundCommitSha: sha,
            targetEnvironmentId: target, projectRevision: project.revision, policy, highRisk: row.highRisk, checks: row.checks, review: row.review,
            ...(override && { overrideReviewReason: override }) }) };
        }
        case "complete": {
          const approval = row.releaseApproval;
          if (row.stage !== "release_approved" || !approval || approval.invalidatedAt) missing("需要有效的发布审批才能结单");
          const sha = commitSha(body.commitSha);
          const target = deliveryId(body.targetEnvironmentId);
          if (approval.boundCommitSha !== sha || approval.targetEnvironmentId !== target) missing("结单 SHA 与环境必须匹配发布审批");
          if (!approval.projectRevision || !project.delivery.environments.some(({ id }) => id === target)) projectChanged();
          const policy = releasePolicy(project, target);
          if (!isDeepStrictEqual(policy, approval.policy)) projectChanged();
          releaseEvidence(row, policy, sha, approval.overrideReviewReason);
          const completion = { ...audit, commitSha: sha, targetEnvironmentId: target,
            mergeEvidence: deliveryText(body.mergeEvidence, 1800), deployEvidence: deliveryText(body.deployEvidence, 1800),
            verificationEvidence: deliveryText(body.verificationEvidence, 1800) };
          return { stage: "completed", completion_json: encode(completion),
            writebacks_json: encode({ ...row.writebacks, completed: receipt(row, "completed") }) };
        }
        case "cancel": {
          if (finished(row.stage)) missing("交付单已结束");
          return { stage: "canceled", cancellation_json: encode({ ...audit, reason: deliveryText(body.reason, 1800) }) };
        }
      }
    }));
  }

  function criteria(value) {
    if (!value.length || value.length > 16) fail(400, "验收条件最多 16 项");
    return value.map((item) => deliveryText(item, 240));
  }

  function list(identity, { projectId, botId, stage }) {
    const scope = actor(identity);
    if ((projectId !== null && !isId(projectId)) || (botId !== null && !isId(botId)) ||
        (stage !== null && !deliveryStages.includes(stage))) fail(400, "交付单查询条件无效");
    const projectIds = projectStore.visibleTo(scope, projectId);
    return { runs: repo.deliveryRuns({ projectIds, botId, stage }).map(runView) };
  }

  function get(id, identity) {
    const scope = actor(identity);
    const row = getRow(id);
    if (!projectStore.visibleTo(scope, row.project_id).length) fail(404, "未知交付单");
    return runView(row);
  }

  const syncing = new Set();
  async function sync(id, identity, { forceRetryUncertainComment = false } = {}) {
    const access = (row) => writable(row.project_id, identity, row, "sync-tracker");
    const syncable = () => {
      const row = getRow(id);
      const project = access(row);
      if (["canceled", "frozen"].includes(row.stage)) missing("当前阶段不可同步 Tracker");
      return { row, project };
    };
    const check = () => {
      const { row, project } = syncable();
      const { config } = decode(row.tracker_json);
      if (!isDeepStrictEqual(config, project.delivery.tracker)) missing("Tracker 配置已变更，请恢复原交付目标后重试");
      let issueMatches;
      if (config.adapter === "github") {
        try { githubStageStatusMap(config.stageStatusMap); }
        catch { missing("Tracker 阶段映射无效，已停止回写"); }
        try { issueMatches = githubIssueMatcher(config.repo, githubIssueNumber(config.repo, row.issue_ref)); }
        catch { missing("GitHub Issue 编号无效或与授权仓库不匹配"); }
      }
      if (repo.hasNewerDeliveryRun(row, issueMatches)) missing("该工单已有更新的交付单，旧回写已停止");
      return row;
    };
    if (syncing.has(id)) return storage.transact(() => runView(syncable().row));
    syncing.add(id);
    try {
      const initial = await storage.transact(() => syncable().row);
      const deadline = AbortSignal.timeout(8000);
      const pending = decode(initial.writebacks_json);
      for (const stage of ["fix_approved", "completed"]) {
        if (!pending[stage] || pending[stage].status === "synced") continue;
        const persist = (patch, trackerIdentity) => {
          const current = getRow(id);
          access(current);
          if (["canceled", "frozen"].includes(current.stage)) return;
          repo.updateDeliveryRun(id, { actor: identity.actor, expectedVersion: current.version, authorize: access }, (row) => {
            const writebacks = decode(row.writebacks_json);
            if (writebacks[stage].status === "synced") return {};
            const target = decode(row.tracker_json);
            if (trackerIdentity && target.identity && target.identity !== trackerIdentity) missing("Tracker 本机目标已变更");
            return { ...(trackerIdentity && { tracker_json: encode({ ...target, identity: trackerIdentity }) }),
              writebacks_json: encode({ ...writebacks, [stage]: { ...writebacks[stage], ...patch } }) };
          });
        };
        const save = (patch, trackerIdentity) => storage.transact(() => persist(patch, trackerIdentity));
        let commentStateAfterError;
        let hadUncertainComment = false;
        try {
          const authorized = await storage.transact(check);
          const { identity: pinned, config: target } = decode(authorized.tracker_json);
          const resolved = await resolveTracker(authorized.project_id, target, { deadline, async authorizeWrite(send) {
            let response;
            await storage.transact(() => {
              check();
              resolved.verifyBinding?.();
              response = send();
              // Attach a handler before releasing the storage queue.
              response.catch(() => {});
            });
            return response;
          } });
          if (!resolved) {
            await save({ status: "pending", lastError: "Tracker 适配器、目标或本机凭据未配置" });
            break;
          }
          if (pinned && pinned !== resolved.identity) missing("Tracker 本机目标已变更");
          await save({ lastError: null }, resolved.identity);
          const wb = decode(authorized.writebacks_json)[stage];
          if (!wb.commentSynced) {
            const github = target.adapter === "github";
            // Older error receipts cannot distinguish a failed lookup from a lost POST response.
            hadUncertainComment = github && (wb.commentState === "inflight" || wb.commentState === "uncertain" ||
              (wb.commentState === undefined && wb.status === "error"));
            if (!github) await resolved.adapter.getItem(authorized.issue_ref);
            await resolved.adapter.appendComment(authorized.issue_ref, trackerComment(runView(authorized), stage), wb.idempotencyKey,
              github ? { lookupOnly: hadUncertainComment && !forceRetryUncertainComment, beforePost() {
                persist({ commentState: "inflight" });
                commentStateAfterError = "uncertain";
              } } : undefined);
            await save({ commentSynced: true, ...(github && { commentState: null }) });
            commentStateAfterError = undefined;
          }
          const transition = await resolved.adapter.transitionStage(authorized.issue_ref,
            stage === "completed" ? "completed" : "in_progress", { preserveAdvanced: true });
          if (!transition.applied) {
            await save({ status: "error", lastError: "Tracker 未确认阶段变更，请核对权限、状态和版本" });
            break;
          }
          await save({ status: "synced", transitionSynced: true, lastError: null, syncedAt: Date.now() });
        } catch (error) {
          if (commentStateAfterError && !hadUncertainComment && error instanceof HttpError && error.status >= 400 && error.status < 500 &&
              ![408, 499].includes(error.status)) commentStateAfterError = null;
          if (error instanceof UncertainCommentError) commentStateAfterError = "uncertain";
          await save({ status: "error", lastError: trackerError(error),
            ...(commentStateAfterError !== undefined && { commentState: commentStateAfterError }) });
          break;
        }
      }
      return storage.transact(() => get(id, identity));
    } finally { syncing.delete(id); }
  }

  return { create, get, list, update, sync };
}

function trackerError(error) {
  if (error instanceof UncertainCommentError) return error.message;
  if (error.code === "DELIVERY_GATE_BLOCKED") return error.message;
  if (Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return "Tracker 同步失败（HTTP " + error.status + "）";
  return "Tracker 回写失败，请核对本机连接、目标和凭据";
}

function trackerComment(row, stage) {
  const heading = ["交付单 " + row.id, row.issueTitle];
  if (stage === "fix_approved") return [...heading, "已批准修复", "批准人 " + row.fixApproval.actor,
    row.scopeSummary, Array.isArray(row.acceptanceCriteria) ? row.acceptanceCriteria.join("\n") : row.acceptanceCriteria].filter(Boolean).join("\n");
  const { commitSha, targetEnvironmentId, mergeEvidence, deployEvidence, verificationEvidence } = row.completion;
  const { checks, review, overrideReviewReason, actor } = row.releaseApproval;
  return [...heading, "已完成交付", "Commit " + commitSha, "环境 " + targetEnvironmentId, "发布批准人 " + actor,
    checks && "检查 " + (checks.passed ? "通过" : "未通过") + " · " + checks.commitSha + " · " + (checks.summary ?? ""),
    checks?.commands.length && "报告包含 " + checks.commands.length + " 项检查命令，命令明细见交付单",
    review && "评审 " + review.verdict + " · " + review.commitSha + " · " + review.rounds + " 轮 · " + (review.summary ?? ""),
    overrideReviewReason && "评审覆盖理由 " + overrideReviewReason,
    "合并证据 " + mergeEvidence, "发布证据 " + deployEvidence, "复验证据 " + verificationEvidence].filter(Boolean).join("\n");
}
