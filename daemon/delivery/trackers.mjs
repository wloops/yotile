import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assertDisjoint } from "../storage/materializer.mjs";
import { protectCredential } from "../storage/repository.mjs";
import { assertTrackerAdapter } from "../pipelines/tracker.mjs";
import { GitHubTrackerAdapter, githubApiOrigin, resolveGithubCredential } from "../pipelines/github-tracker.mjs";
import { plainObject } from "../pipelines/core.mjs";

export function createDeliveryTrackerResolver({ filename, publicRoot, home }) {
  return async (projectId, tracker, options) => {
    if (tracker.adapter !== "github") return null;
    assertDisjoint(filename, publicRoot);
    let bindings;
    try { bindings = JSON.parse(await readFile(filename, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const binding = bindings?.[projectId];
    if (!plainObject(binding) || binding.adapter !== tracker.adapter ||
        !plainObject(binding.credential) || Object.hasOwn(binding.credential, "value")) return null;
    if (binding.repo !== tracker.repo) return null;
    const apiOrigin = githubApiOrigin(binding.apiOrigin);
    const credential = await resolveGithubCredential(binding.credential, { home, apiOrigin, deadline: options.deadline });
    if (!credential) return null;
    protectCredential(credential);
    const adapter = new GitHubTrackerAdapter({ ...tracker, apiOrigin }, { ...options, credential });
    return { adapter: assertTrackerAdapter(adapter), identity: apiOrigin, verifyBinding() {
      assertDisjoint(filename, publicRoot);
      if (!isDeepStrictEqual(JSON.parse(readFileSync(filename, "utf8"))?.[projectId], binding))
        throw new Error("Tracker binding changed");
    } };
  };
}
