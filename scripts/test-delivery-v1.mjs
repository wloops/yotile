import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { GitHubTrackerAdapter, resolveGithubCredential } from "../daemon/pipelines/github-tracker.mjs";
import { normalizeDelivery } from "../daemon/delivery/policy.mjs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SQLiteAdapter } from "../daemon/storage/sqlite-adapter.mjs";
import { Repository, jsonDocument } from "../daemon/storage/repository.mjs";
import { emptyMemory } from "../daemon/memory-store.mjs";
import { directory, start, call, success, pair, issue } from "./fixtures/hub-v2.mjs";
import { verifyDeliveryTargetFence } from "./fixtures/delivery-tracker.mjs";

const list = "/bots/delivery-runs";
const runPath = (run) => list + "/" + run.id;
const policy = {
  enabled: true,
  tracker: { adapter: "github", repo: "wloops/yotile", stageStatusMap: { in_progress: "doing" } },
  checkCommands: ["npm test", "npm run lint"],
  environments: [{ id: "staging", name: "Staging", hostId: "host-a", deployCommand: "./deploy staging",
    verifyCommands: ["./verify staging"], runbook: "值班人复核部署和监控面板。", requiresReleaseApproval: false }],
};
const draft = { issueRef: "123", issueTitle: "Fixture issue", sourceKind: "group", scopeSummary: "Restore response",
  acceptanceCriteria: ["Handle retry", "Keep data"] };
const sha1 = "a".repeat(40), sha2 = "b".repeat(40);
const completion = { mergeEvidence: "PR merged", deployEvidence: "Rollout job succeeded", verificationEvidence: "Smoke checks passed" };
const auth = (token) => ({ Authorization: "Bearer " + token });
const checkResult = (commitSha, commands = policy.checkCommands) => ({ commitSha, passed: true, commands, summary: "passed" });

async function setup(t, { mode = "standalone", tracker, binding = policy.tracker } = {}) {
  const fixture = directory(t);
  const home = path.join(fixture.root, "authority");
  const [owner, collaborator, stranger, projectId] = Array.from({ length: 4 }, () => randomUUID());
  const tokens = Object.fromEntries([owner, collaborator, stranger].map((id) => [id, randomBytes(32).toString("base64url")]));
  fs.mkdirSync(home);
  const file = path.join(home, "delivery-trackers.json");
  const bind = (origin, target = binding) => fs.writeFileSync(file, JSON.stringify({ [projectId]: {
    ...target, apiOrigin: origin, credential: { env: "DELIVERY_FIXTURE_KEY" },
  } }));
  if (tracker) bind(tracker.origin);
  {
    const repo = new Repository(new SQLiteAdapter(path.join(home, "storage.db")));
    try {
      repo.changeDocuments({ actor: "test:seed", initialize: true, changes: [owner, collaborator, stranger].flatMap((id) => [
        jsonDocument(id + "/bot.json", { id, name: "Fixture Bot", status: "active", projects: [], spaceId: null }),
        { key: id + "/MEMORY.md", kind: "text", content: emptyMemory },
        { key: id + "/INSTRUCTIONS.md", kind: "text", content: "Fixture" },
      ]) });
    } finally { repo.close(); }
  }
  const host = await start(fixture, "authority", mode, { YOTILE_BOTS_PROJECT_TOKENS: JSON.stringify(tokens),
    ...(tracker && { DELIVERY_FIXTURE_KEY: tracker.credential }), ...(tracker?.cert && { NODE_EXTRA_CA_CERTS: tracker.cert }) });
  const as = (id) => async (method, url, body, status = 200) => success(await call(host.url, method, url, body, auth(tokens[id])), status);
  const sign = await pair(host.url);
  const projectPath = "/bots/projects/" + projectId;
  const project = await as(owner)("POST", "/bots/projects", { confirmed: true, confirmAccess: true, botId: owner,
    project: { id: projectId, name: "Delivery project", collaborators: [{ botId: collaborator, permission: "contribute" }] } }, 201);
  const setPolicy = (value, revision, id = owner, status = 200) => as(id)("PATCH", projectPath,
    { confirmed: true, botId: id, revision, project: { delivery: value } }, status);
  return { fixture, host, bind, sign, owner, collaborator, stranger, projectId, projectPath, project, as, setPolicy, tokens,
    createPath: projectPath + "/delivery-runs" };
}

test("SQLite v4 upgrades in place and v5 reopens without altering existing records", (t) => {
  const { root } = directory(t);
  const filename = path.join(root, "legacy.db");
  const original = new SQLiteAdapter(filename);
  original.transaction("test:legacy", () => original.put("meta", "fixture", { value: "preserved" }));
  const oldRevision = original.latestRevision();
  original.close();
  const legacy = new DatabaseSync(filename);
  legacy.exec("DROP TABLE delivery_runs; PRAGMA user_version = 4");
  legacy.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const upgraded = new SQLiteAdapter(filename);
    assert.equal(upgraded.count("delivery_runs"), 0);
    assert.equal(upgraded.get("meta", "fixture").value, "preserved");
    assert.equal(upgraded.latestRevision(), oldRevision);
    upgraded.close();
    const reader = new DatabaseSync(filename, { readOnly: true });
    assert.equal(reader.prepare("PRAGMA user_version").get().user_version, 5);
    assert.equal(reader.prepare("SELECT count(*) AS n FROM pragma_index_list('delivery_runs') WHERE partial = 1").get().n, 1);
    reader.close();
  }
});

test("delivery policy is shared, owner-managed and rejects credentials", async (t) => {
  const f = await setup(t);
  assert.equal(f.project.delivery, undefined);
  await f.as(f.owner)("POST", f.createPath, draft, 409);
  const saved = await f.setPolicy(policy, f.project.revision);
  assert.deepEqual(saved.delivery, { ...policy, baseRef: "origin/main", reviewPolicy: "risk_based" });
  assert.deepEqual((await f.as(f.collaborator)("GET", f.projectPath + "?botId=" + f.collaborator)).delivery, saved.delivery);
  const persisted = JSON.parse(fs.readFileSync(path.join(f.host.bots, "_projects", f.projectId, "project.json")));
  assert.deepEqual(persisted.delivery, saved.delivery);
  await f.setPolicy(policy, saved.revision, f.collaborator, 403);
  const environment = policy.environments[0];
  for (const invalid of [
    { ...policy, tracker: { ...policy.tracker, token: "plaintext" } },
    { ...policy, tracker: { ...policy.tracker, stageStatusMap: { unknown: "done" } } },
    { ...policy, environments: [environment, environment] },
    { ...policy, checkCommands: ["curl -H 'Authorization: Basic Zml4dHVyZQ==' https://example.invalid"] },
    { ...policy, environments: [{ ...environment, deployCommand: "curl -H 'pRoXy-AuThOrIzAtIoN: Token fixture' https://example.invalid" }] },
    { ...policy, environments: [{ ...environment, verifyCommands: ["curl -H 'Authorization%3A%20Bearer%20fixture' https://example.invalid"] }] },
    { ...policy, environments: [{ ...environment, runbook: "Use this header:\nAuthorization: fixture" }] },
    { ...policy, environments: [{ ...environment, runbook: '{"Authorization": "Basic fixture"}' }] },
    { ...policy, environments: [{ ...environment, runbook: "{'Proxy-Authorization': 'Bearer fixture'}" }] },
    { ...policy, environments: [{ ...environment, runbook: "{'Proxy-Authorization': 'Basic fixture'}" }] },
    { ...policy, environments: [{ ...environment, runbook: "Proxy-Authorization: Basic not-$LOCAL_AUTH" }] },
    { ...policy, environments: [{ ...environment, runbook: "Use https://alice:literal@example.invalid" }] },
    { ...policy, environments: [{ ...environment, deployCommand: "API_KEY='literal' ./deploy" }] },
    { ...policy, environments: [{ ...environment, verifyCommands: ["curl https://example.invalid/?access_token=literal"] }] },
    { ...policy, environments: [{ ...environment, runbook: "-----BEGIN OPENSSH PRIVATE KEY-----" }] },
  ]) await f.setPolicy(invalid, saved.revision, f.owner, 400);
  for (const stage of ["triaged", "investigated", "needs_info", "in_progress", "in_review"]) {
    for (const status of ["closed", "completed"]) {
      await f.setPolicy({ ...policy, tracker: { ...policy.tracker, stageStatusMap: { [stage]: status } } },
        saved.revision, f.owner, 400);
    }
  }
  const references = await f.setPolicy({ ...policy,
    checkCommands: ['curl -H "Authorization: Bearer $LOCAL_AUTH" https://example.invalid',
      'headers=\'{"Authorization": "$API_TOKEN"}\''],
    environments: [{ ...environment, deployCommand: 'curl -H "Proxy-Authorization: Basic ${LOCAL_PROXY}" https://example.invalid',
      verifyCommands: ['curl -H "Authorization: $VERIFY_HEADER" https://example.invalid'],
      runbook: 'Authorization: Token ${LOCAL_AUTH}\nContinue with the rollout.\n' +
        "{'Proxy-Authorization': 'Basic ${PROXY_TOKEN}'}" }],
  }, saved.revision);
  assert.ok(references.delivery.environments[0].runbook.includes('$' + '{LOCAL_AUTH}'));
  const github = await f.setPolicy({ enabled: true, tracker: { adapter: "github", repo: "org/repository" } }, references.revision);
  assert.equal(github.delivery.tracker.adapter, "github");
  const run = await f.as(f.owner)("POST", f.createPath, { ...draft, issueRef: "org/repository#14", sourceKind: "manual" }, 201);
  assert.equal(run.trackerAdapter, "github");
  const approved = await f.as(f.owner)("POST", runPath(run) + "/approve-fix", { confirmed: true, expectedVersion: run.version });
  assert.equal(approved.writebacks.fix_approved.status, "pending");
});

test("both gates bind evidence and Tracker replays isolate partial failures", async (t) => {
  const tracker = await mockGithub(t);
  const { state } = tracker;
  const f = await setup(t, { tracker });
  let project = await f.setPolicy(policy, f.project.revision);
  const owner = f.as(f.owner);
  let run = await owner("POST", f.createPath, { ...draft, highRisk: false }, 201);
  const url = runPath(run);
  const post = (action, body, status = 200) => owner("POST", url + "/" + action, body, status);
  const update = (body, status = 200) => post("record-progress", { expectedVersion: run.version, ...body }, status);
  const approval = (run, sha = sha1, extra = {}) => ({ confirmed: true, expectedVersion: run.version,
    expectedProjectRevision: project.revision, commitSha: sha, targetEnvironmentId: "staging", ...extra });
  assert.equal(run.stage, "draft");
  assert.equal(run.version, 1);
  assert.equal((await owner("POST", f.createPath, draft, 409)).code, "DELIVERY_ISSUE_ACTIVE");
  const separate = await owner("POST", f.createPath, { ...draft, issueRef: "124", sourceKind: "direct" }, 201);
  assert.equal(separate.sourceKind, "direct");
  assert.deepEqual((await owner("GET", list + "?stage=draft&projectId=" + f.projectId + "&botId=" + f.owner)).runs.length, 2);
  await f.as(f.stranger)("POST", url + "/approve-fix", { confirmed: true, expectedVersion: run.version }, 403);
  await f.as(f.collaborator)("POST", url + "/approve-fix", { confirmed: true, expectedVersion: run.version }, 403);
  await f.as(f.stranger)("GET", url, undefined, 404);
  assert.deepEqual((await f.as(f.stranger)("GET", list)).runs, []);
  assert.equal((await f.as(f.collaborator)("GET", url)).id, run.id);
  assert.equal((await call(f.host.url, "GET", list)).status, 401);
  await post("approve-fix", { expectedVersion: run.version }, 403);
  await post("complete", { expectedVersion: run.version, commitSha: sha1, targetEnvironmentId: "staging", ...completion }, 409);
  state.ignoreLabels = true;
  run = await f.sign("POST", url + "/approve-fix", { confirmed: true, expectedVersion: run.version, botId: f.owner });
  assert.equal(run.stage, "fix_approved");
  assert.match(run.fixApproval.actor, /^device:/);
  assert.equal(run.writebacks.fix_approved.status, "error");
  assert.equal(run.writebacks.fix_approved.commentSynced, true);
  assert.equal(state.comments.length, 1);
  state.ignoreLabels = false;
  run = await post("sync-tracker", {});
  assert.equal(run.writebacks.fix_approved.status, "synced");
  assert.equal(state.item.labels.some(({ name }) => name === "doing"), true);
  const unchanged = await post("sync-tracker", {});
  assert.equal(unchanged.version, run.version);
  assert.equal(state.writes.filter(({ url }) => url.endsWith("/comments")).length, 1);
  assert.equal(state.writes.filter(({ url }) => url.endsWith("/labels")).length, 2);
  assert.equal((await post("record-progress", { expectedVersion: 1, branch: "stale" }, 409)).code, "VERSION_CONFLICT");
  run = await update({ headCommitSha: sha1, branch: "feat/fix", worktreePath: "/fixture/fix" });
  assert.match((await post("approve-release", approval(run), 409)).error, /必跑检查/);
  run = await update({ checks: checkResult(sha1, ["npm test"]), readyForReview: true });
  assert.equal(run.stage, "in_review");
  assert.match((await post("approve-release", approval(run), 409)).error, /必跑检查/);
  run = await update({ checks: checkResult(sha1), highRisk: true });
  assert.equal(run.highRisk, true);
  assert.equal((await update({ highRisk: false }, 409)).code, "DELIVERY_GATE_BLOCKED");
  assert.deepEqual(await owner("GET", url), run);
  assert.match((await post("approve-release", approval(run), 409)).error, /GO/);
  run = await update({ review: { commitSha: sha1, verdict: "NO-GO", rounds: 1 } });
  await post("approve-release", approval(run), 409);
  run = await update({ review: { commitSha: sha1, verdict: "GO", rounds: 2 } });
  await post("approve-release", approval(run, sha1, { expectedProjectRevision: undefined }), 400);
  run = await post("approve-release", approval(run));
  assert.equal(run.releaseApproval.projectRevision, project.revision);
  assert.deepEqual(run.releaseApproval.policy.target, policy.environments[0]);
  assert.equal(run.releaseApproval.boundCommitSha, sha1);
  assert.equal(run.releaseApproval.actor, "bot:" + f.owner);
  run = await update({ readyForReview: true });
  assert.equal(run.stage, "in_review");
  assert.equal(run.releaseApproval.invalidatedReason, "review_requested");
  run = await post("approve-release", approval(run));
  run = await update({ headCommitSha: sha2 });
  assert.equal(run.stage, "in_review");
  assert.equal(run.releaseApproval.invalidatedReason, "commit_changed");
  assert.equal(run.checks, null);
  assert.equal(run.review, null);
  await post("complete", { expectedVersion: run.version, commitSha: sha1, targetEnvironmentId: "staging", ...completion }, 409);
  run = await update({ checks: checkResult(sha2) });
  await post("approve-release", approval(run, sha1), 409);
  await post("approve-release", approval(run, sha2, { targetEnvironmentId: "unknown" }), 409);
  run = await post("approve-release", approval(run, sha2, { overrideReviewReason: "Owner accepted fixture risk" }));
  assert.equal(run.releaseApproval.overrideReviewReason, "Owner accepted fixture risk");
  const staleApproval = approval(run, sha2, { overrideReviewReason: "Owner accepted fixture risk" });
  project = await f.setPolicy({ ...policy, environments: [{ ...policy.environments[0], deployCommand: "./new-deploy" }] }, project.revision);
  assert.equal((await post("approve-release", staleApproval, 409)).code, "VERSION_CONFLICT");
  assert.equal((await post("complete", { expectedVersion: run.version, commitSha: sha2,
    targetEnvironmentId: "staging", ...completion }, 409)).code, "VERSION_CONFLICT");
  assert.deepEqual(await owner("GET", url), run);
  run = await post("approve-release", approval(run, sha2, { overrideReviewReason: "Owner accepted fixture risk" }));
  await post("complete", { expectedVersion: run.version, commitSha: sha2, targetEnvironmentId: "other", ...completion }, 409);
  const renamed = await owner("PATCH", f.projectPath, { botId: f.owner, confirmed: true, revision: project.revision,
    project: { name: "Renamed project" } });
  assert.notEqual(renamed.revision, run.releaseApproval.projectRevision);
  state.loseComment = true;
  run = await post("complete", { expectedVersion: run.version, commitSha: sha2, targetEnvironmentId: "staging", ...completion });
  assert.equal(run.stage, "completed");
  assert.equal(run.writebacks.completed.status, "error");
  run = await post("sync-tracker", {});
  assert.equal(run.writebacks.completed.status, "synced");
  assert.equal(state.item.state, "closed");
  assert.equal(state.comments.length, 2);
  const comment = state.comments.at(-1);
  for (const evidence of [...Object.values(completion), sha2, "Owner accepted fixture risk"]) assert.ok(comment.body.includes(evidence));
  assert.deepEqual(await owner("GET", url), run);
  const canceled = await owner("POST", runPath(separate) + "/cancel", { expectedVersion: separate.version, confirmed: true, reason: "Obsolete" });
  assert.equal(canceled.stage, "canceled");
  await owner("POST", runPath(separate) + "/sync-tracker", {}, 409);
  assert.equal((await owner("POST", f.createPath, { ...draft, issueRef: "124" }, 201)).stage, "draft");
  const db = new DatabaseSync(f.host.filename, { readOnly: true });
  const approvalAudits = db.prepare("SELECT actor, after FROM revisions WHERE entity = 'delivery_runs' AND entity_id = ?").all(run.id);
  assert.ok(approvalAudits.some(({ actor, after }) => actor.startsWith("device:") && JSON.parse(after).stage === "fix_approved"));
  assert.ok(approvalAudits.some(({ actor, after }) => actor === "bot:" + f.owner && JSON.parse(after).stage === "release_approved"));
  db.close();
});

test("PM-082: in-flight delivery Tracker requests recheck project targets before writing", { timeout: 10_000 }, (t) => verifyDeliveryTargetFence(t, mockGithub));

test("Agent relays authorized delivery requests and fails closed offline", async (t) => {
  const f = await setup(t, { mode: "hub" });
  await f.setPolicy(policy, f.project.revision);
  const node = issue(f.host.filename, "Delivery agent");
  const agent = await start(f.fixture, "agent", "agent", { YOTILE_BOTS_HUB_URL: f.host.url, YOTILE_BOTS_HUB_TOKEN: node.token });
  const sign = await pair(agent.url);
  const run = await sign("POST", f.createPath, draft, 201);
  const approved = await sign("POST", runPath(run) + "/approve-fix", { confirmed: true, expectedVersion: run.version });
  assert.equal(approved.stage, "fix_approved");
  assert.equal(approved.writebacks.fix_approved.status, "pending");
  assert.match(approved.fixApproval.actor, /^device:/);
  assert.equal(approved.fixApproval.hubDeviceId, node.id);
  assert.deepEqual(await sign("GET", runPath(run)), approved);
  assert.deepEqual((await sign("GET", list)).runs, [approved]);
  assert.deepEqual(await f.as(f.owner)("GET", runPath(run)), approved);
  await f.host.stop();
  assert.equal((await sign("POST", runPath(run) + "/record-progress", { expectedVersion: approved.version, headCommitSha: sha1 }, 503)).code,
    "HUB_OFFLINE_READ_ONLY");
  assert.equal((await sign("GET", runPath(run), undefined, 503)).code, "HUB_OFFLINE_READ_ONLY");
});

const githubTarget = { adapter: "github", repo: "wloops/yotile" };
const issuePath = "/repos/wloops/yotile/issues/123";

async function mockGithub(t) {
  const { root } = directory(t);
  const key = path.join(root, "key.pem"), cert = path.join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const roots = getCACertificates("default");
  setDefaultCACertificates([...roots, fs.readFileSync(cert, "utf8")]);
  const credential = randomBytes(32).toString("base64url");
  const item = { id: 987, number: 123, title: "Fixture issue", state: "open", html_url: "https://example.invalid/issues/123",
    labels: [{ name: "bug" }, { name: "priority/high" }, { name: "yotile:old" }] };
  const state = { item, requests: [], writes: [], comments: [] };
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, async (req, res) => {
    const respond = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    state.requests.push(req.url);
    if (req.headers.authorization !== "Bearer " + credential) return respond(401, {});
    if (state.redirect) {
      res.setHeader("Location", "/redirected");
      return respond(302, {});
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const { method, url } = req;
    if (method !== "GET") state.writes.push({ method, url, body });
    if (method === "GET" && url === issuePath) {
      await state.beforeRead?.();
      return respond(200, item);
    }
    if (method === "POST" && url === issuePath.split("/123")[0]) return respond(201, { ...item, ...body });
    if (method === "GET" && url.startsWith(issuePath + "/comments?per_page=100&page=")) {
      const page = Number(url.split("page=").at(-1));
      if (page * 100 < state.comments.length) res.setHeader("Link", '<https://example.invalid/next>; rel="next"');
      return respond(200, state.comments.slice((page - 1) * 100, page * 100));
    }
    if (method === "POST" && url === issuePath + "/comments") {
      state.beforeComment?.();
      if (state.holdComment) return;
      if (state.rejectComment) return respond(403, {});
      const comment = { id: state.comments.length + 1, ...body };
      state.comments.push(comment);
      if (state.loseComment) {
        state.loseComment = false;
        return respond(500, { message: credential });
      }
      return respond(201, comment);
    }
    if (method === "POST" && url === issuePath + "/labels") {
      state.beforeLabels?.();
      if (state.ignoreLabels) return respond(200, item.labels);
      for (const name of body.labels) {
        if (!item.labels.some((label) => label.name === name)) item.labels.push({ name });
      }
      state.afterLabels?.();
      return respond(200, item.labels);
    }
    if (method === "DELETE" && url.startsWith(issuePath + "/labels/")) {
      const name = decodeURIComponent(url.slice((issuePath + "/labels/").length));
      if (!item.labels.some((label) => label.name === name)) return respond(404, {});
      item.labels = item.labels.filter((label) => label.name !== name);
      res.writeHead(204).end();
      return;
    }
    if (method === "PATCH" && url === issuePath) {
      if (state.failClose) return respond(503, { message: credential });
      Object.assign(item, body);
      return respond(200, item);
    }
    respond(404, {});
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); setDefaultCACertificates(roots); });
  const origin = "https://127.0.0.1:" + server.address().port;
  const adapter = new GitHubTrackerAdapter({ ...githubTarget, apiOrigin: origin }, { credential });
  return { adapter, credential, origin, state, cert };
}

test("GitHub validates destinations, normalizes Issue references and rejects PR writes", async (t) => {
  const { adapter, state } = await mockGithub(t);
  for (const repo of ["org/..", "org/.", "org/a/b", "org/%2f", "org\\repo", "org/repo?x", "org/repo\n", "a b/repo"]) {
    assert.throws(() => new GitHubTrackerAdapter({ repo }));
    assert.throws(() => normalizeDelivery({ tracker: { ...githubTarget, repo } }), { status: 400 });
  }
  for (const apiOrigin of ["http://example.invalid", "https://u@example.invalid", "https://example.invalid/api", "https://example.invalid#"]) {
    assert.throws(() => new GitHubTrackerAdapter({ ...githubTarget, apiOrigin }));
  }
  for (const ref of ["other/repo#1", "0", "#-1", "1.5", "1e2", "123/..", "123\n", "#", "9007199254740992"]) {
    await assert.rejects(adapter.getItem(ref));
  }
  assert.deepEqual(state.requests, []);
  for (const ref of ["123", "#123", "Wloops/yotile#123"]) {
    assert.deepEqual((await adapter.getItem(ref)).item, { id: 987, number: 123, title: state.item.title, state: "open",
      labels: ["bug", "priority/high", "yotile:old"], url: state.item.html_url, isPullRequest: false });
  }
  const fields = { title: "new", body: "detail", labels: ["bug"] };
  assert.equal((await adapter.createItem(fields)).title, fields.title);
  assert.deepEqual(state.writes[0].body, fields);
  state.item.pull_request = {};
  assert.equal((await adapter.getItem("123")).item.isPullRequest, true);
  await assert.rejects(adapter.transitionStage("123", "completed"));
  await assert.rejects(adapter.appendComment("123", "text", "key"));
  assert.equal(state.writes.length, 1);
});

test("PM-086: GitHub CLI runs only trusted executables with a minimal environment", async (t) => {
  const { state, origin, credential } = await mockGithub(t);
  const { root } = directory(t);
  const ghExecutable = path.join(root, "gh");
  const spec = { gh: true, ghExecutable };
  const options = { home: root, apiOrigin: origin, testGhDirectory: root };
  const emptyDirectory = fs.mkdtempSync(path.join(root, "empty-"));
  const script = '#!/bin/sh\n[ "$1 $2" = "auth token" ] && [ -z "$DELIVERY_FIXTURE_KEY" ] && [ -z "$GH_TOKEN" ] || exit 1\n';
  const previous = process.env.DELIVERY_FIXTURE_KEY;
  const previousPath = process.env.PATH;
  const previousGhToken = process.env.GH_TOKEN;
  process.env.DELIVERY_FIXTURE_KEY = credential;
  process.env.GH_TOKEN = credential;
  process.env.PATH = root;
  t.after(() => {
    if (previous === undefined) delete process.env.DELIVERY_FIXTURE_KEY;
    else process.env.DELIVERY_FIXTURE_KEY = previous;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousGhToken;
  });
  fs.writeFileSync(ghExecutable, script + 'printf "%s\\n" ' + credential + '\n', { mode: 0o700 });
  await assert.rejects(resolveGithubCredential(spec, { home: root, apiOrigin: origin }), /路径不受信任/);
  await assert.rejects(resolveGithubCredential({ gh: true }, { ...options, testGhDirectory: emptyDirectory }), /未找到/);
  await assert.rejects(resolveGithubCredential({ ...spec, ghExecutable: 'gh' }, options), /配置无效/);
  const wrongName = path.join(root, "other");
  fs.symlinkSync(ghExecutable, wrongName);
  await assert.rejects(resolveGithubCredential({ ...spec, ghExecutable: wrongName }, options), /配置无效/);
  const escaped = path.join(emptyDirectory, "gh");
  fs.symlinkSync(ghExecutable, escaped);
  await assert.rejects(resolveGithubCredential({ gh: true, ghExecutable: escaped }, { ...options, testGhDirectory: emptyDirectory }), /不受信任/);
  fs.chmodSync(ghExecutable, 0o702);
  await assert.rejects(resolveGithubCredential(spec, options), /权限无效/);
  fs.chmodSync(ghExecutable, 0o600);
  await assert.rejects(resolveGithubCredential(spec, options), /无法从本机/);
  fs.chmodSync(ghExecutable, 0o700);
  const token = await resolveGithubCredential(spec, options);
  assert.equal(token, credential);
  assert.equal(await resolveGithubCredential({ gh: true }, options), credential);
  await assert.rejects(resolveGithubCredential(spec, { ...options, testGhDirectory: emptyDirectory }), /不受信任/);
  assert.equal(await resolveGithubCredential({ env: "DELIVERY_FIXTURE_KEY" }, options), credential);
  const adapter = new GitHubTrackerAdapter({ ...githubTarget, apiOrigin: origin }, { credential: token });
  state.redirect = true;
  await assert.rejects(adapter.getItem("123"), /请求失败/);
  assert.deepEqual(state.requests, [issuePath]);
  fs.writeFileSync(ghExecutable, script + 'printf "%s" ' + credential + ' >&2\nexit 1\n');
  await assert.rejects(resolveGithubCredential(spec, options), (error) => {
    assert.ok(!String(error.stack).includes(credential));
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("GitHub comment replay scans subsequent pages and serializes concurrent retries", async (t) => {
  const { adapter, state } = await mockGithub(t);
  state.comments = Array.from({ length: 100 }, (_, id) => ({ id, body: "unrelated" }));
  const post = () => adapter.appendComment("#123", "text", "key");
  const [first, second] = await Promise.all([post(), post()]);
  assert.deepEqual(first, second);
  assert.deepEqual(await post(), first);
  assert.equal(first.body, "text\n\n<!-- yotile-idempotency:key -->");
  assert.equal(state.writes.length, 1);
  assert.ok(state.requests.some((url) => url.endsWith("&page=2")));
});

test("GitHub policy and runtime reject terminal labels for all non-terminal stages", async () => {
  for (const stage of ["triaged", "investigated", "needs_info", "in_progress", "in_review"]) {
    for (const label of ["CLOSED", "yotile:completed", "Released"]) {
      const tracker = { ...githubTarget, stageStatusMap: { completed: "released", [stage]: label } };
      assert.throws(() => normalizeDelivery({ tracker }), { status: 400 });
      assert.throws(() => new GitHubTrackerAdapter(tracker), /非终结阶段/);
      const adapter = new GitHubTrackerAdapter(githubTarget, { fetch: () => assert.fail("Unexpected request") });
      adapter.stageStatusMap = { ...adapter.stageStatusMap, ...tracker.stageStatusMap };
      await assert.rejects(adapter.transitionStage("123", stage), /非终结阶段/);
    }
  }
});

test("PM-086: GitHub stage writes preserve concurrent business label edits and later checkpoints", async (t) => {
  const { state, origin, credential } = await mockGithub(t);
  const stageStatusMap = { triaged: "To triage", in_progress: "work/active", in_review: "Review" };
  const tracker = normalizeDelivery({ tracker: { ...githubTarget, stageStatusMap } }).tracker;
  const adapter = new GitHubTrackerAdapter({ ...tracker, apiOrigin: origin }, { credential });
  state.item.labels.push({ name: "To triage" });
  state.beforeLabels = () => {
    state.item.labels = state.item.labels.filter(({ name }) => !["bug", "yotile:old"].includes(name));
    state.item.labels.push({ name: "added concurrently" });
    state.beforeLabels = undefined;
  };
  await adapter.transitionStage("123", "in_progress");
  assert.deepEqual(state.writes, [
    { method: "POST", url: issuePath + "/labels", body: { labels: ["work/active"] } },
    { method: "DELETE", url: issuePath + "/labels/yotile%3Aold", body: null },
    { method: "DELETE", url: issuePath + "/labels/To%20triage", body: null },
  ]);
  state.afterLabels = () => {
    state.item.labels = state.item.labels.filter(({ name }) => name !== "priority/high");
    state.item.labels.push({ name: "added before delete" });
    state.afterLabels = undefined;
  };
  await adapter.transitionStage("123", "in_review");
  await adapter.transitionStage("123", "in_progress", { preserveAdvanced: true });
  assert.deepEqual(state.writes.slice(3), [
    { method: "POST", url: issuePath + "/labels", body: { labels: ["Review"] } },
    { method: "DELETE", url: issuePath + "/labels/work%2Factive", body: null },
  ]);
  assert.deepEqual(state.item.labels.map(({ name }) => name), ["added concurrently", "Review", "added before delete"]);
  state.ignoreLabels = true;
  await assert.rejects(adapter.transitionStage("123", "completed"), /未确认标签/);
  assert.equal(state.item.state, "open");
  assert.equal(state.writes.length, 6);
});

test("PM-086: GitHub records intent before POST and only retries an uncertain comment after confirmation", async (t) => {
  const tracker = await mockGithub(t);
  const { state } = tracker;
  const f = await setup(t, { tracker, binding: githubTarget });
  await f.setPolicy({ ...policy, tracker: githubTarget }, f.project.revision);
  const owner = f.as(f.owner);
  const run = await owner("POST", f.createPath, { ...draft, issueRef: "123" }, 201);
  const post = (action, body, status = 200) => owner("POST", runPath(run) + "/" + action, body, status);
  const sync = async (body = {}) => (await post("sync-tracker", body)).writebacks.fix_approved;
  const db = new DatabaseSync(f.host.filename);
  t.after(() => db.close());
  const read = () => JSON.parse(db.prepare("SELECT writebacks_json FROM delivery_runs WHERE id = ?").get(run.id).writebacks_json);
  const intents = [];
  state.beforeComment = () => intents.push(read().fix_approved.commentState);
  state.holdComment = true;
  const response = await fetch(f.host.url + runPath(run) + "/approve-fix", {
    method: "POST", headers: { ...auth(f.tokens[f.owner]), "Content-Type": "application/json" },
    body: JSON.stringify({ confirmed: true, expectedVersion: run.version }), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  const approved = await response.json();
  assert.deepEqual(intents, ["inflight"]);
  assert.equal(approved.writebacks.fix_approved.commentState, "uncertain");
  assert.equal(read().fix_approved.commentState, "uncertain");
  state.holdComment = false;
  state.comments = Array.from({ length: 101 }, () => ({ body: "unrelated" }));
  state.requests.length = 0;
  const blocked = await sync();
  assert.equal(blocked.commentSynced, false);
  assert.match(blocked.lastError, /确认未送达后.*forceRetryUncertainComment: true/);
  assert.ok(state.requests.some((url) => url.endsWith("&page=2")));
  await post("sync-tracker", { forceRetryUncertainComment: "true" }, 400);
  const writebacks = read();
  writebacks.fix_approved.commentState = "inflight";
  db.prepare("UPDATE delivery_runs SET writebacks_json = ? WHERE id = ?").run(JSON.stringify(writebacks), run.id);
  assert.equal((await sync()).commentState, "uncertain");
  assert.equal(state.writes.length, 1);
  state.rejectComment = true;
  const rejected = await sync({ forceRetryUncertainComment: true });
  assert.equal(rejected.commentState, "uncertain");
  assert.match(rejected.lastError, /HTTP 403/);
  state.rejectComment = false;
  assert.equal((await sync()).commentSynced, false);
  assert.equal(state.writes.length, 2);
  const retried = await sync({ forceRetryUncertainComment: true });
  assert.equal(retried.status, "synced");
  assert.equal(retried.commentSynced, true);
  assert.deepEqual(intents, ["inflight", "inflight", "inflight"]);
  assert.deepEqual(state.writes[0], state.writes[1]);
  assert.deepEqual(state.writes[0], state.writes[2]);
  assert.equal(state.comments.length, 102);
});

test("PM-085: GitHub delivery gates, repository binding and partial writeback recovery", async (t) => {
  const tracker = await mockGithub(t);
  const { state } = tracker;
  const f = await setup(t, { tracker, binding: githubTarget });
  const project = await f.setPolicy({ ...policy, tracker: githubTarget }, f.project.revision);
  const owner = f.as(f.owner);
  const create = (issueRef, status) => owner("POST", f.createPath, { ...draft, issueRef, highRisk: true }, status);
  await create("other/repo#1", 400);
  f.bind(tracker.origin, { ...githubTarget, repo: "other/repo" });
  const mismatch = await create("#124", 201);
  const pending = await owner("POST", runPath(mismatch) + "/approve-fix", { confirmed: true, expectedVersion: mismatch.version });
  assert.equal(pending.writebacks.fix_approved.status, "pending");
  assert.deepEqual(state.requests, []);
  f.bind(tracker.origin);
  let run = await create("#123", 201);
  assert.equal(run.issueRef, "wloops/yotile#123");
  const db = new DatabaseSync(f.host.filename);
  db.prepare("UPDATE delivery_runs SET issue_ref = ? WHERE id = ?").run("#123", run.id);
  db.close();
  assert.equal((await create("123", 409)).code, "DELIVERY_ISSUE_ACTIVE");
  const post = (action, body, status = 200) => owner("POST", runPath(run) + "/" + action, body, status);
  const sync = () => post("sync-tracker", {});
  run = await post("approve-fix", { confirmed: true, expectedVersion: run.version });
  assert.equal(run.writebacks.fix_approved.status, "synced");
  assert.match(state.comments[0].body, /已批准修复/);
  assert.deepEqual(state.writes[1].body.labels, ["yotile:in-progress"]);
  assert.equal(state.item.state, "open");
  assert.equal(state.writes.length, 3);
  const release = { commitSha: sha1, targetEnvironmentId: "staging" };
  const approve = (status) => post("approve-release", { ...release, confirmed: true, expectedVersion: run.version,
    expectedProjectRevision: project.revision }, status);
  await approve(409);
  run = await post("record-progress", { expectedVersion: run.version, headCommitSha: sha1, readyForReview: true,
    checks: checkResult(sha1), review: { commitSha: sha1, verdict: "GO", rounds: 2 } });
  run = await approve();
  state.loseComment = true;
  run = await post("complete", { ...release, expectedVersion: run.version, ...completion });
  assert.equal(run.stage, "completed");
  assert.equal(run.writebacks.completed.commentSynced, false);
  assert.equal(run.writebacks.completed.commentState, "uncertain");
  assert.equal(run.writebacks.completed.status, "error");
  assert.ok(!JSON.stringify(run).includes(tracker.credential));
  state.comments.unshift(...Array.from({ length: 100 }, () => ({ body: "unrelated" })));
  state.afterLabels = () => f.bind(tracker.origin, { ...githubTarget, repo: "other/repo" });
  run = await sync();
  assert.equal(run.writebacks.completed.commentSynced, true);
  assert.equal(run.writebacks.completed.status, "error");
  assert.equal(state.item.state, "open");
  assert.deepEqual(state.writes[4].body.labels, ["yotile:completed"]);
  assert.equal(state.writes.length, 5);
  state.afterLabels = undefined;
  f.bind(tracker.origin);
  state.failClose = true;
  run = await sync();
  assert.equal(run.writebacks.completed.status, "error");
  state.failClose = false;
  run = await sync();
  assert.equal(run.writebacks.completed.status, "synced");
  assert.equal(state.item.state, "closed");
  assert.deepEqual(state.writes.at(-1).body, { state: "closed", state_reason: "completed" });
  assert.deepEqual(state.writes.map(({ method }) => method), ["POST", "POST", "DELETE", "POST", "POST", "DELETE", "PATCH", "PATCH"]);
  assert.equal(state.comments.length, 102);
  for (const evidence of [...Object.values(completion), sha1, "GO", "staging", "passed"]) {
    assert.ok(state.comments.at(-1).body.includes(evidence));
  }
  assert.deepEqual(await sync(), run);
  assert.equal(state.writes.length, 8);
});
