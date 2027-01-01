import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BotRequestError, botRequest } from "./client";
import {
  approveDeliveryFix,
  approveDeliveryRelease,
  cancelDeliveryRun,
  createDeliveryRun,
  deliveryError,
  getDeliveryRun,
  listDeliveryRuns,
  saveProjectDelivery,
  syncDeliveryTracker,
  type DeliveryPolicy,
} from "./delivery";
import { setYotileLocaleOverrideForTests } from "./i18n";

vi.mock("./client", () => ({
  BotRequestError: class extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly isolationRequired = false,
      readonly code?: string,
    ) {
      super(message);
    }
  },
  botRequest: vi.fn(),
}));

const request = vi.mocked(botRequest);
beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

beforeEach(() => request.mockReset());

it("encodes delivery routes and sends only the requested project policy and approval fields", async () => {
  const policy: DeliveryPolicy = {
    enabled: false,
    baseRef: "origin/main",
    checkCommands: [],
    reviewPolicy: "risk_based",
    environments: [],
  };
  const project = { id: "project/id", revision: "r1" };
  const run = { id: "run/id", version: 7 };
  const updated = { ...run, version: 9 };
  request.mockResolvedValue(updated);
  await saveProjectDelivery("bot", project, policy);
  await listDeliveryRuns("bot", { projectId: project.id, botId: "filter-bot", stage: "in_review" });
  await getDeliveryRun("bot", run.id);
  await createDeliveryRun("bot", project.id, {
    issueRef: "P-1",
    issueTitle: "title",
    sourceKind: "manual",
  });
  expect(await approveDeliveryFix("bot", run)).toBe(updated);
  await approveDeliveryRelease("bot", updated, {
    expectedProjectRevision: project.revision,
    commitSha: "a".repeat(40),
    targetEnvironmentId: "staging",
  });
  await cancelDeliveryRun("bot", updated, "obsolete");
  await syncDeliveryTracker("bot", run.id);
  expect(request.mock.calls).toEqual([
    [
      "bot",
      "/projects/project%2Fid",
      "PATCH",
      { botId: "bot", confirmed: true, revision: "r1", project: { delivery: policy } },
      20_000,
    ],
    [
      "bot",
      "/delivery-runs?projectId=project%2Fid&botId=filter-bot&stage=in_review",
      "GET",
      undefined,
      10_000,
    ],
    ["bot", "/delivery-runs/run%2Fid", "GET", undefined, 10_000],
    [
      "bot",
      "/projects/project%2Fid/delivery-runs",
      "POST",
      { botId: "bot", issueRef: "P-1", issueTitle: "title", sourceKind: "manual" },
      20_000,
    ],
    [
      "bot",
      "/delivery-runs/run%2Fid/approve-fix",
      "POST",
      { botId: "bot", confirmed: true, expectedVersion: 7 },
      20_000,
    ],
    [
      "bot",
      "/delivery-runs/run%2Fid/approve-release",
      "POST",
      {
        botId: "bot",
        confirmed: true,
        expectedVersion: 9,
        expectedProjectRevision: "r1",
        commitSha: "a".repeat(40),
        targetEnvironmentId: "staging",
      },
      20_000,
    ],
    [
      "bot",
      "/delivery-runs/run%2Fid/cancel",
      "POST",
      { botId: "bot", confirmed: true, expectedVersion: 9, reason: "obsolete" },
      20_000,
    ],
    ["bot", "/delivery-runs/run%2Fid/sync-tracker", "POST", { botId: "bot" }, 20_000],
  ]);
});

it.each([
  [409, "VERSION_CONFLICT", "已更新"],
  [409, "DELIVERY_GATE_BLOCKED", "交付门禁阻塞 · 当前 Commit 缺少通过的项目必跑检查"],
  [409, "DELIVERY_ISSUE_ACTIVE", "已有进行中的交付单"],
  [403, undefined, "没有交付写入权限"],
  [503, "HUB_OFFLINE_READ_ONLY", "主库暂不可用"],
] as const)("maps HTTP %s (%s) while retaining status and code", (status, code, message) => {
  const error = deliveryError(
    new BotRequestError("当前 Commit 缺少通过的项目必跑检查", status, false, code),
  );
  expect(error).toMatchObject({ status, code, message: expect.stringContaining(message) });
});
