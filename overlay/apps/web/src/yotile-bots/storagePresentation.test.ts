import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { revisionPresentation, storageTime } from "./storagePresentation";
import { setYotileLocaleOverrideForTests } from "./i18n";

beforeEach(() => setYotileLocaleOverrideForTests("zh"));
afterEach(() => setYotileLocaleOverrideForTests());

it("formats storage timestamps relative to the user's local day", () => {
  const now = new Date(2026, 11, 31, 16).getTime();
  expect(storageTime(new Date(2026, 11, 31, 11, 47).getTime(), now)).toBe("今天 11:47");
  expect(storageTime(new Date(2026, 11, 30, 0, 5).getTime(), now)).toBe("2026-12-30 00:05");
  expect(storageTime(null, now)).toBe("—");
});

it("labels profiles, project notes, rules, skills and rollbacks by their document paths", () => {
  const describe = (summary: string, targetName: string | null = null, rolledBack = false) =>
    revisionPresentation({ entity: "documents", operation: "update", summary, targetName, rolledBack });
  expect(describe("bot-id/bot.json", "示例助手")).toEqual({ title: "更新助手配置", summary: "示例助手 · bot.json" });
  expect(describe("_projects/project-id/memory/2026-12-31.md", "示例项目")).toEqual({ title: "更新项目记忆", summary: "示例项目 · memory/2026-12-31.md" });
  expect(describe("SHARED.md")).toEqual({ title: "修改共享规则", summary: "SHARED.md" });
  expect(describe("bot-id/.agents/skills/sample/SKILL.md").title).toBe("更新技能");
  expect(describe("bot-id/STATE.md", "示例助手", true).title).toBe("回滚文档");
});
