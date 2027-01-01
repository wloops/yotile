import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const privateText = "PRIVATE_TEST_BODY";
const credential = "PRIVATE_TEST_CREDENTIAL";
const date = "2026-12-29";
const key = "example.test/team/repo";
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
function sample(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yotile-preview-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "bots"), state = path.join(home, "local.json");
  const botId = randomUUID(), outsider = randomUUID(), projectId = randomUUID(), resourceId = randomUUID();
  const bot = path.join(root, botId), workspace = path.join(home, "private-workspace");
  const config = path.join(workspace, ".git", "config");
  const botFile = path.join(bot, "bot.json"), memory = path.join(bot, "MEMORY.md");
  write(botFile, { id: botId, projects: [{ key, name: privateText }] });
  write(path.join(root, outsider, "bot.json"), { id: outsider, projects: [{ key, name: privateText }] });
  write(config, '[remote "origin"]\n  url = https://user:' + credential + '@' + key + '.git\n');
  const local = { projectPaths: { [key]: { path: workspace, id: "t3-id" } }, credentials: { token: credential } };
  write(state, local);
  const project = { schemaVersion: 1, id: projectId, name: "陶瓷项目", slug: "porcelain", description: privateText,
    spaceId: null, ownerBotId: botId, collaborators: [], resources: [{ id: resourceId, type: "git", key, purpose: privateText }], status: "active", aliases: [] };
  const projectFile = path.join(root, "_projects", projectId, "project.json");
  write(projectFile, project);
  write(memory, "# Memory\r\n\r\n## Pinned\r\n" + privateText + " " + credential + " " + workspace +
    "\r\n\r\n## Learned\r\n- " + privateText + " [" + date + "]\r\n");
  write(path.join(bot, "memory", date + ".md"), "# Today\n- " + privateText + "\n- 长段落\n  " + credential + "\n");
  write(path.join(root, outsider, "memory", date + ".md"), "- 陶瓷项目 " + privateText + "\n");
  const args = ["--root", root, "--local-state", state];
  const cli = (values = args, name = "preview-memory-v1.mjs") => spawnSync(process.execPath,
    [path.join(import.meta.dirname, name), ...values], { encoding: "utf8", timeout: 5000 });
  const report = () => {
    const result = cli();
    assert.equal(result.status, 0, result.stderr);
    for (const secret of [privateText, credential, key, "陶瓷项目", workspace, home, "t3-id"]) {
      assert.ok(!(result.stdout + result.stderr).includes(secret));
    }
    return JSON.parse(result.stdout);
  };
  const snapshot = () => fs.readdirSync(home, { recursive: true }).sort().map((name) => {
    const file = path.join(home, name), info = fs.lstatSync(file);
    return [name, info.mtimeMs, info.ctimeMs, info.isFile() ? fs.readFileSync(file).toString("base64") : null];
  });
  return { home, root, state, botId, outsider, project, projectFile, local, bot, botFile, memory, workspace, config, cli, report, snapshot };
}

test("live migration preview projects strictly redacted rows and leaves every fixture file alone", (t) => {
  const s = sample(t);
  const before = s.snapshot();
  const report = s.report();
  assert.deepEqual(s.snapshot(), before);
  assert.deepEqual(report.stats, { bots: 2, entries: 6, suggested: 2, unclassified: 4, pinnedProtected: 1 });
  const get = (section) => report.entries.find((entry) => entry.botId === s.botId && entry.section === section);
  assert.deepEqual(get("Pinned"), { botId: s.botId, file: "MEMORY.md", line: 4,
    section: "Pinned", pinned: true, hasLocalBindingPath: true, mentionsLocalPath: true, candidates: [], suggestedProjectId: null,
    confidence: null, reasons: ["pinned-protected"] });
  assert.deepEqual(get("Learned").candidates, [{ projectId: s.project.id, evidence: ["unique-repository-origin"] }]);
  assert.equal(get("Daily").suggestedProjectId, s.project.id);
  assert.ok(report.entries.find((entry) => entry.botId === s.outsider).reasons.includes("no-project-evidence"));
  const old = s.cli(["preview", "--root", s.root], "migrate-memory-v1.mjs");
  assert.equal(old.status, 1);
  assert.deepEqual(s.snapshot(), before);
});

test("live preview rechecks a confirmed binding and leaves shared origins ambiguous", (t) => {
  const s = sample(t);
  const id = s.project.resources[0].id;
  const alternate = path.join(s.home, "second-workspace");
  write(path.join(alternate, ".git", "config"), fs.readFileSync(s.config, "utf8"));
  s.local.projectPaths.other = { path: alternate, id: "other" };
  const learned = () => s.report().entries.find((entry) => entry.section === "Learned");
  write(s.state, s.local);
  assert.deepEqual(learned().reasons, ["multiple-local-workspaces"]);
  s.local.projectBindings = { [id]: { t3ProjectId: "t3-id", workspaceRoot: s.workspace } };
  s.local.projectBindingScopes = { [id]: { projectId: s.project.id, key, origin: key } };
  write(s.state, s.local);
  assert.equal(learned().confidence, "confirmed-binding");
  const otherId = randomUUID();
  write(path.join(s.root, "_projects", otherId, "project.json"), { ...s.project, id: otherId,
    name: "另一个项目", resources: [{ ...s.project.resources[0], id: randomUUID() }] });
  assert.equal(learned().suggestedProjectId, null);
  assert.ok(learned().reasons.includes("multiple-project-candidates"));
  write(s.config, '[remote "origin"]\n  url = https://example.test/team/different.git\n');
  assert.deepEqual(learned().reasons, ["no-project-evidence"]);
});

test("live preview validates linked worktree metadata and rejects symlinks, hard links and unsafe invocations", (t) => {
  const s = sample(t);
  const meta = path.join(s.home, "repo-metadata");
  fs.renameSync(path.join(s.workspace, ".git"), meta);
  write(path.join(meta, "worktrees", "second", "commondir"), "../..\n");
  write(path.join(s.workspace, ".git"), "gitdir: " + path.join(meta, "worktrees", "second") + "\n");
  assert.equal(s.report().stats.suggested, 2);
  const rootLink = path.join(s.home, "linked-bots");
  fs.symlinkSync(s.root, rootLink);
  const stateLink = path.join(s.home, "linked-state.json");
  fs.symlinkSync(s.state, stateLink);
  for (const args of [[], ["--root", "bots", "--local-state", s.state],
    ["--root", rootLink, "--local-state", s.state], ["--root", s.root, "--local-state", stateLink],
    ["apply", "--root", s.root, "--local-state", s.state]]) {
    const result = s.cli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(s.home));
  }
  const moved = path.join(s.home, "private-note");
  fs.renameSync(s.memory, moved);
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    link(moved, s.memory);
    const result = s.cli();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!(result.stderr.includes(privateText) || result.stderr.includes(s.home)));
    fs.unlinkSync(s.memory);
  }
  fs.renameSync(moved, s.memory);
  const config = path.join(meta, "config");
  fs.renameSync(config, moved);
  fs.symlinkSync(moved, config);
  assert.equal(s.cli().status, 1);
});

test("live preview ignores Git include directives and does not trust a saved key by itself", (t) => {
  const s = sample(t);
  const included = path.join(s.home, "other-config");
  write(included, fs.readFileSync(s.config, "utf8"));
  write(s.config, "[include]\n  path = " + included + "\n");
  const before = s.snapshot();
  const learned = s.report().entries.find((entry) => entry.section === "Learned");
  assert.deepEqual(learned.reasons, ["no-project-evidence"]);
  assert.deepEqual(s.snapshot(), before);
});

test("zero registered projects: use only source binding ordinals and distinguish strong, weak and ambiguous leads", (t) => {
  const s = sample(t);
  fs.unlinkSync(s.projectFile);
  fs.rmdirSync(path.dirname(s.projectFile));
  const refs = Array.from({ length: 16 }, (_, i) => ({ key: "name:legacy-" + (100 + i), name: "业务-" + (100 + i) }));
  refs[0].key = key;
  write(s.botFile, { id: s.botId, projects: refs });
  write(path.join(s.root, s.outsider, "memory", date + ".md"), "- 单绑定但正文未点名\n");
  const day = path.join(s.bot, "memory", date + ".md");
  const backtick = String.fromCharCode(96);
  write(day, ["# Today", "- 业务-105 明确点名", "- 仓库 " + backtick + s.workspace + backtick,
    "- 无关对话", "- 业务-105 和 业务-110", "- 配置 " + backtick + "/Users/example/settings" + backtick,
    "- [source:internal] [2026-01-01] 业务-105", ""].join("\n"));
  const before = s.snapshot();
  const output = s.report();
  assert.deepEqual(s.snapshot(), before);
  const rows = output.entries.filter(({ botId, section }) => botId === s.botId && section === "Daily");
  assert.deepEqual(rows.map(({ suggestedBindingIndex }) => suggestedBindingIndex), [6, 1, null, null, null, null]);
  assert.deepEqual(rows[0].candidates, [{ bindingIndex: 6, evidence: ["binding-name-mentioned"] }]);
  assert.deepEqual(rows[1].candidates, [{ bindingIndex: 1, evidence: ["unique-repository-path-mentioned"] }]);
  assert.deepEqual(rows[2].candidates, []);
  assert.deepEqual(rows[3].candidates.map(({ bindingIndex }) => bindingIndex), [6, 11]);
  assert.equal(rows[4].mentionsLocalPath, true);
  assert.deepEqual(rows[5].reasons, ["date-conflict"]);
  assert.equal(output.entries.find(({ botId }) => botId === s.outsider).confidence, "single-binding-weak");
  assert.doesNotMatch(JSON.stringify(output), /projectId|业务-105|example\/settings/);
});
