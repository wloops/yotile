import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { focusEnvironmentIds, refreshThreadFocus, threadFocusLabel, updateThreadFocus, type ThreadFocus } from "./threadFocus";

const { botRequest, localEnvironment, subscribeIdentityChanges } = vi.hoisted(() => ({
  botRequest: vi.fn(),
  localEnvironment: vi.fn(),
  subscribeIdentityChanges: vi.fn(),
}));
vi.mock("./client", () => ({ botRequest, subscribeIdentityChanges }));
vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => ({ language: "en" }),
  subscribeClientSettings: () => () => {},
}));
vi.mock("~/i18n/runtime", () => ({ subscribeI18n: () => () => {} }));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: { get: localEnvironment } }));
vi.mock("~/state/primaryEnvironment", () => ({ localEnvironmentIdAtom: {} }));

const botId = "11111111-1111-4111-8111-111111111111";
const environmentId = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const threadId = ThreadId.make("same-thread-id");
const endpoint = "/" + botId + "/thread-focus";

beforeEach(() => {
  botRequest.mockReset();
  localEnvironment.mockReturnValue(environmentId);
  subscribeIdentityChanges.mock.calls[0]?.[0]();
});

it("shares an in-flight batch read within one Bot and environment", async () => {
  const batch = Promise.withResolvers<{ hostId: string; focuses: [] }>();
  botRequest.mockReturnValue(batch.promise);
  const reads = [refreshThreadFocus(botId, environmentId), refreshThreadFocus(botId, environmentId)];
  expect(reads[0]).toBe(reads[1]);
  await Promise.resolve();
  expect(botRequest).toHaveBeenCalledExactlyOnceWith(botId, endpoint + "?environmentId=local");
  batch.resolve({ hostId: "local-host", focuses: [] });
  await Promise.all(reads);
});

it("deduplicates connected session groups and limits concurrent reads across environments", async () => {
  const ids = [environmentId, remote, ...[1, 2, 3, 4].map((id) => EnvironmentId.make("device-" + id))];
  const groups = focusEnvironmentIds(remote, ids, [...ids, remote, EnvironmentId.make("offline")]);
  expect(groups).toEqual([...ids].sort());
  const first = Promise.withResolvers<{ focuses: [] }>();
  botRequest.mockReturnValueOnce(first.promise).mockResolvedValue({ focuses: [] });
  const reads = groups.map((id) => refreshThreadFocus(botId, id));
  expect(refreshThreadFocus(botId, remote)).toBe(reads[groups.indexOf(remote)]);
  await Promise.resolve();
  expect(botRequest).toHaveBeenCalledTimes(4);
  first.resolve({ focuses: [] });
  await Promise.all(reads);
  expect(botRequest.mock.calls.map(([, path]) => path)).toEqual(groups.map((id) => endpoint + "?environmentId=" + id));
});

it("sends the explicit environment and displayed version for local and remote writes", async () => {
  const selection = { mode: "project", projectId: "fixture-project" } as const;
  for (const [id, expectedVersion] of [[environmentId, 0], [remote, 4]] as const) {
    const target = { environmentId: id, threadId };
    const response = { botId, hostId: id + "-host", ...target, ...selection, version: expectedVersion + 1 };
    botRequest.mockResolvedValueOnce(response);
    await expect(updateThreadFocus(botId, target, selection, expectedVersion)).resolves.toBe(response);
    expect(botRequest).toHaveBeenLastCalledWith(botId, endpoint, "PUT", { ...target, ...selection, expectedVersion });
  }
  botRequest.mockResolvedValueOnce({ botId, hostId: "local-host", environmentId, threadId });
  await expect(updateThreadFocus(botId, { environmentId: remote, threadId }, selection, 5)).rejects.toThrow("The host device changed");
});

it("shares the short labels and masks stale project names", () => {
  const focus: ThreadFocus = { botId, hostId: "remote-host", environmentId: remote, threadId, mode: "project",
    projectId: "fixture-project", projectName: "项目甲", accessible: true, version: 1, updatedAt: 0, updatedBy: "fixture" };
  expect(threadFocusLabel(focus, true)).toBe("项目甲");
  expect(threadFocusLabel({ ...focus, accessible: false }, true)).toBe("Project access revoked");
  expect(threadFocusLabel(focus, false)).toBe("Locked project");
  expect(threadFocusLabel({ ...focus, mode: "none" }, true)).toBe("Unlinked");
  expect(threadFocusLabel(undefined, true)).toBe("Auto");
});

it.each([false, true])("keeps a same-version revoked read when the PUT arrives late (read pending: %s)", async (readPending) => {
  const target = { environmentId: remote, threadId };
  const selection = { mode: "project", projectId: "fixture-project" } as const;
  const focus: ThreadFocus = { botId, hostId: "remote-host", ...target, ...selection,
    version: 1, updatedAt: 0, updatedBy: "fixture", accessible: true, projectName: "已撤权项目" };
  const redacted = { ...focus, accessible: false, projectName: null };
  const batch = { hostId: focus.hostId, focuses: [redacted] };
  const put = Promise.withResolvers<ThreadFocus>();
  const concurrentRead = Promise.withResolvers<typeof batch>();
  const reconciliation = Promise.withResolvers<typeof batch>();
  botRequest.mockReturnValueOnce(put.promise).mockResolvedValueOnce(batch);
  const update = updateThreadFocus(botId, target, selection, 0);
  await refreshThreadFocus(botId, remote);
  if (readPending) botRequest.mockReturnValueOnce(concurrentRead.promise);
  const inFlight = readPending ? refreshThreadFocus(botId, remote) : undefined;
  botRequest.mockReturnValueOnce(reconciliation.promise);
  put.resolve(focus);
  await expect(update).resolves.toEqual(redacted);
  if (inFlight) {
    concurrentRead.resolve(batch);
    await inFlight;
  }
  await vi.waitFor(() => expect(botRequest.mock.calls).toEqual([
    [botId, endpoint, "PUT", { ...target, ...selection, expectedVersion: 0 }],
    ...Array.from({ length: readPending ? 3 : 2 }, () => [botId, endpoint + "?environmentId=remote"]),
  ]));
  reconciliation.resolve(batch);
  await refreshThreadFocus(botId, remote);
});
