import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { directory, start, pair } from "./hub-v2.mjs";
export async function verifyDeliveryTargetFence(t, mockGithub) {
  const fixture = directory(t);
  const projectId = randomUUID();
  const tracker = await mockGithub(t);
  const entered = Promise.withResolvers(), resumed = Promise.withResolvers();
  tracker.state.beforeRead = async () => {
    entered.resolve();
    await resumed.promise;
  };
  t.after(() => resumed.resolve());
  const host = await start(fixture, "authority", "standalone", {
    DELIVERY_FIXTURE_KEY: tracker.credential, NODE_EXTRA_CA_CERTS: tracker.cert,
  });
  const sign = await pair(host.url);
  const bot = await sign("POST", "/bots", { name: "Fixture owner", environmentId: "local" }, 201);
  const target = { adapter: "github", repo: "wloops/yotile" };
  const delivery = { enabled: true, tracker: target };
  const projectPath = "/bots/projects/" + projectId;
  const project = await sign("POST", "/bots/projects", { botId: bot.id, confirmed: true,
    project: { id: projectId, name: "Fixture project", delivery } }, 201);
  fs.writeFileSync(path.join(host.home, "delivery-trackers.json"), JSON.stringify({ [projectId]: {
    ...target, apiOrigin: tracker.origin, credential: { env: "DELIVERY_FIXTURE_KEY" },
  } }));
  const run = await sign("POST", projectPath + "/delivery-runs", { issueRef: "123", issueTitle: "Fixture issue", sourceKind: "manual" }, 201);
  const approval = sign("POST", "/bots/delivery-runs/" + run.id + "/approve-fix", { confirmed: true, expectedVersion: run.version });
  await Promise.race([entered.promise, approval.then(() => assert.fail("Tracker reached no read checkpoint"))]);
  try {
    await sign("PATCH", projectPath, { botId: bot.id, confirmed: true, revision: project.revision,
      project: { delivery: { ...delivery, tracker: { ...target, repo: "other/repository" } } } });
  } finally { resumed.resolve(); }
  const approved = await approval;
  assert.equal(approved.stage, "fix_approved");
  assert.equal(approved.writebacks.fix_approved.status, "error");
  assert.match(approved.writebacks.fix_approved.lastError, /Tracker 配置已变更/);
  assert.equal(tracker.state.writes.length, 0);
}
