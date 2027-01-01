import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { pickHomeProject } from "~/homeDraft";

const environmentId = EnvironmentId.make("local");

function project(id: string, updatedAt: string): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: "/workspace/" + id,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: updatedAt,
    updatedAt,
    scripts: [],
  };
}

it("skips the newest unarchived retired project when choosing the home draft", () => {
  const ordinary = project("ordinary", "2026-12-30T00:00:00Z");
  const retired = project("yotile-project-chat-legacy", "2026-12-31T00:00:00Z");
  const input = { threads: [], connectedEnvironmentIds: [environmentId], primary: null };

  expect(pickHomeProject({ ...input, projects: [retired, ordinary] })).toBe(ordinary);
  expect(pickHomeProject({ ...input, projects: [retired] })).toBeNull();
});
