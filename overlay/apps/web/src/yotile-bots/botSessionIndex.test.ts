import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";
import { indexBotSessions, indexRunningSessionTasks } from "./botSessionIndex";
import { botProjectId } from "./client";
import { roomLaneThreadId } from "./rooms";
import { sessionRowActivity } from "./sessions";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const a = {
  environmentId: local,
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  projectId: ProjectId.make("a"),
};
const b = {
  environmentId: local,
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  projectId: ProjectId.make("b"),
};
const group = { id: "launch", name: "Work" };
const parent = { environmentId: local, threadId: ThreadId.make("main"), title: "Main" };
const session = (id: string, props: Partial<EnvironmentThreadShell> = {}) =>
  ({
    id: ThreadId.make(id),
    environmentId: local,
    projectId: a.projectId,
    group,
    ...props,
  }) as EnvironmentThreadShell;
const launch = (props: Partial<EnvironmentThreadShell> = {}) =>
  session("launch", {
    projectId: ProjectId.make("repo"),
    hasPendingApprovals: true,
    source: { createdBy: "agent", creationSource: "mcp" } as EnvironmentThreadShell["source"],
    ...props,
  });

describe("session dropdown activity", () => {
  const runtime: NonNullable<EnvironmentThreadShell["runtime"]> = {
    status: "running",
    activeRunId: RunId.make("running"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-01-01T00:01:00Z",
  };
  const main = session("main", { runtime: null, latestRun: null });
  const otherMain = { ...main, environmentId: remote };
  const child = launch({ projectId: a.projectId, hasPendingApprovals: false, runtime });
  const delegated = { ...child, environmentId: remote, delegatedFrom: parent };
  const origins = new Map([["local:launch", { threadId: main.id }]]);
  const connected = [local, remote];

  it("uses scoped origins even for launches in the Bot project and keeps work until the last task ends", () => {
    const rows = [main, otherMain, session("unrelated", { runtime }), child, delegated];
    const initial = indexRunningSessionTasks(rows, new Map(), connected);
    expect([...initial.missingLaunchOrigins.keys()]).toEqual(["local:launch"]);
    expect([...initial.parentKeys]).toEqual(["local:main"]);
    const running = (tasks: EnvironmentThreadShell[], ids = connected) =>
      [...indexRunningSessionTasks([main, otherMain, ...tasks], origins, ids).parentKeys];
    expect(running([child, delegated])).toEqual(["local:main"]);
    expect(running([child])).toEqual(["local:main"]);
    expect(running([delegated])).toEqual(["local:main"]);
    expect(running([delegated], [local])).toEqual([]);
    expect(running([{ ...delegated, runtime: null }, { ...child, runtime: null }])).toEqual([]);
    expect(running([{ ...delegated, delegatedFrom: { ...parent, environmentId: remote } }]))
      .toEqual(["remote:main"]);
  });

  it("follows a mixed chain through a finished task and ignores unrelated or inactive work", () => {
    const middle = { ...delegated, runtime: null, settledAt: runtime.updatedAt };
    const leaf = { ...child, environmentId: remote, id: ThreadId.make("leaf") };
    const refs = new Map([["remote:leaf", { threadId: middle.id }]]);
    const index = indexRunningSessionTasks([main, otherMain, middle, leaf], refs, connected);
    expect([...index.parentKeys]).toEqual(["remote:launch", "local:main"]);
    for (const props of [
      { archivedAt: runtime.updatedAt },
      { deletedAt: runtime.updatedAt },
      { blockedOnThreadWait: true },
      { runtime: null, remoteWorking: true },
      { id: roomLaneThreadId("room", a.id) },
      { delegatedFrom: { ...parent, threadId: ThreadId.make("missing") } },
      { delegatedFrom: { ...parent, environmentId: remote, threadId: delegated.id } },
    ]) {
      const result = indexRunningSessionTasks([main, otherMain, { ...delegated, ...props }], refs, connected);
      expect(result.parentKeys.size).toBe(0);
    }
  });

  it("keeps turn, attention and unread indicators distinct from background activity", () => {
    const row = (props: Partial<EnvironmentThreadShell>, hasTask = true) =>
      sessionRowActivity({ ...main, ...props }, false, hasTask, {});
    expect(row({ remoteWorking: true })).toMatchObject({ status: "idle", backgroundTaskRunning: true });
    expect(row({ remoteWorking: true }, false)).toMatchObject({ status: "idle", backgroundTaskRunning: false });
    expect(row({ runtime: { ...runtime, status: "idle" } })).toMatchObject({ status: "idle", backgroundTaskRunning: true });
    expect(row({ runtime })).toMatchObject({ status: "running", backgroundTaskRunning: false });
    expect(row({ runtime, blockedOnThreadWait: true })).toMatchObject({ status: "idle", backgroundTaskRunning: true });
    expect(row({ hasPendingApprovals: true })).toMatchObject({ status: "approval", backgroundTaskRunning: true });
    expect(row({ pendingSubagentRequest: "user_input" })).toMatchObject({ status: "input", backgroundTaskRunning: true });
    expect(row({
      remoteWorking: true,
      lastVisitedAt: "2026-01-01T00:00:00Z",
      latestRun: {
        runId: RunId.make("finished"), status: "completed", requestedAt: null,
        startedAt: null, completedAt: runtime.updatedAt, assistantMessageId: null,
      },
    })).toEqual({ status: "done", unread: true, backgroundTaskRunning: true });
  });
});

describe("external Bot activity ownership", () => {
  it("associates an ungrouped MCP launch via its detail projection", () => {
    const child = launch({ group: null });
    const main = session("main", { settledAt: "2026-01-01" });
    const other = session("other", { projectId: ProjectId.make(botProjectId(a.id)) });
    const index = indexBotSessions(
      [a],
      [child, main, other],
      [],
      new Map([["local:launch", { threadId: parent.threadId }]]),
    );
    expect(index.ownSessions.get(a.id)).toEqual([main, other]);
    expect(index.externalThreads.get(a.id)).toEqual([child]);
  });

  it("resolves exact environment and parent ahead of a conflicting or shared group", () => {
    const first = session("main", { group: null });
    const second = session("main", {
      environmentId: remote,
      projectId: ProjectId.make(botProjectId(b.id)),
    });
    const child = launch({ environmentId: remote, delegatedFrom: parent });
    const other = launch({
      id: ThreadId.make("other"),
      group: null,
      delegatedFrom: { ...parent, environmentId: remote },
    });
    const index = indexBotSessions([a, b], [first, second, child, other], []);
    expect(index.externalThreads.get(a.id)).toEqual([child]);
    expect(index.externalThreads.get(b.id)).toEqual([other]);
    const shared = indexBotSessions([a, b], [session("main"), second, child, launch()], []);
    expect(shared.externalThreads.get(a.id)).toEqual([child]);
    expect(shared.externalThreads.has(b.id)).toBe(false);
  });

  it("keeps workspace matches scoped and never borrows another Bot's project", () => {
    const project = {
      environmentId: remote,
      id: ProjectId.make("repo"),
      workspaceRoot: "/fixture/.yotile/bots/" + b.id,
    };
    const own = launch({ environmentId: remote, delegatedFrom: parent });
    const sibling = launch({
      id: ThreadId.make("sibling"),
      projectId: b.projectId,
      delegatedFrom: parent,
      group: null,
    });
    const localLaunch = launch({ delegatedFrom: parent });
    const index = indexBotSessions([a, b], [session("main"), own, sibling, localLaunch], [project]);
    expect(index.ownSessions.get(b.id)).toEqual([own, sibling]);
    expect(index.externalThreads.get(a.id)).toEqual([localLaunch]);
    const unknown = indexBotSessions([a], [session("main"), own, localLaunch], [project]);
    expect(unknown.externalThreads.get(a.id)).toEqual([localLaunch]);
  });

  it("excludes manual group members, missing owners, closed threads and room lanes", () => {
    const excluded = [
      launch({
        source: { createdBy: "user", creationSource: "web" } as EnvironmentThreadShell["source"],
      }),
      launch({ group: { id: "other", name: group.name } }),
      launch({ delegatedFrom: { ...parent, environmentId: remote }, group: null }),
      launch({ projectId: ProjectId.make(botProjectId(b.id)) }),
      launch({ archivedAt: "2026-01-01" }),
      launch({ deletedAt: "2026-01-01" }),
      launch({ settledAt: "2026-01-01", delegatedFrom: parent }),
      launch({ id: roomLaneThreadId("room", a.id), delegatedFrom: parent }),
    ];
    for (const child of excluded) {
      expect(indexBotSessions([a], [session("main"), child], []).externalThreads.size).toBe(0);
    }
  });

  it("ignores shared groups, resolves only active launches and follows settled ancestors", () => {
    const main = session("main");
    const middle = launch({
      environmentId: remote,
      delegatedFrom: parent,
      settledAt: "2026-01-01",
    });
    const child = launch({ id: ThreadId.make("child"), environmentId: remote, group: null });
    const unrelated = launch({ id: ThreadId.make("old"), settledAt: "2026-01-01" });
    const shells = [main, middle, child, unrelated, launch()];
    const initial = indexBotSessions([a], shells, []);
    expect([...initial.missingLaunchOrigins.keys()]).toEqual(["remote:child", "local:launch"]);
    expect(initial.externalThreads.size).toBe(0);
    const origins = new Map([
      ["remote:child", { threadId: middle.id }],
      ["local:launch", null],
    ]);
    const index = indexBotSessions([a], shells, [], origins);
    expect(index.missingLaunchOrigins.size).toBe(0);
    expect(index.externalThreads.get(a.id)).toEqual([child]);
    const lineageChild = session("lineage-child", {
      environmentId: remote,
      projectId: middle.projectId,
      hasPendingUserInput: true,
      lineage: { ...child.lineage, parentThreadId: middle.id },
    });
    expect(
      indexBotSessions([a], [main, middle, lineageChild], []).externalThreads.get(a.id),
    ).toEqual([lineageChild]);
    const ancestor = launch({ ...middle, delegatedFrom: null });
    expect([
      ...indexBotSessions([a], [main, ancestor, child], [], origins).missingLaunchOrigins.keys(),
    ]).toEqual(["remote:launch"]);
    origins.set("remote:launch", { ...parent });
    expect(
      indexBotSessions([a], [main, ancestor, child], [], origins).externalThreads.get(a.id),
    ).toEqual([child]);
    origins.set("remote:launch", { threadId: child.id });
    expect(indexBotSessions([a], [main, ancestor, child], [], origins).externalThreads.size).toBe(
      0,
    );
  });

  it("stops at the nearer Bot even when the parent mirrors its approval", () => {
    const main = session("main", { pendingSubagentRequest: "approval" });
    const other = session("other", {
      environmentId: remote,
      projectId: ProjectId.make(botProjectId(b.id)),
      delegatedFrom: parent,
      hasPendingApprovals: true,
    });
    const child = launch({
      delegatedFrom: { ...parent, threadId: other.id, environmentId: remote },
    });
    const index = indexBotSessions([a, b], [main, other, child], []);
    expect(index.ownSessions.get(a.id)).toEqual([{ ...main, pendingSubagentRequest: null }]);
    expect(index.ownSessions.get(b.id)).toEqual([other]);
    expect(index.externalThreads.get(b.id)).toEqual([child]);
    expect(index.externalThreads.has(a.id)).toBe(false);
    const localChild = session("local-child", {
      hasPendingUserInput: true,
      lineage: { ...main.lineage, relationshipToParent: "subagent", parentThreadId: main.id },
    });
    const withLocalRequest = indexBotSessions([a, b], [main, other, localChild], []);
    expect(withLocalRequest.ownSessions.get(a.id)).toEqual([
      { ...main, pendingSubagentRequest: null },
      localChild,
    ]);
    const direct = { ...main, hasPendingApprovals: true };
    expect(indexBotSessions([a, b], [direct, other], []).ownSessions.get(a.id)).toEqual([
      { ...direct, pendingSubagentRequest: null },
    ]);
  });

  it("keeps a colliding project ID on another machine out of unread completions", () => {
    const main = session("main");
    const collision = session("collision", {
      environmentId: remote,
      lastVisitedAt: "2026-01-01T00:00:00Z",
      latestRun: {
        runId: RunId.make("completed"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-01-01T00:01:00Z",
        assistantMessageId: null,
      },
    });
    expect(hasUnseenCompletion(collision)).toBe(true);
    const index = indexBotSessions([a], [main, collision], []);
    expect(index.ownSessions.get(a.id)?.some(hasUnseenCompletion)).toBe(false);
    const sharedId = { ...b, environmentId: remote, projectId: a.projectId };
    const both = indexBotSessions([a, sharedId], [main, collision], []);
    expect(both.ownSessions.get(a.id)).toEqual([main]);
    expect(both.ownSessions.get(b.id)).toEqual([collision]);
  });
});
