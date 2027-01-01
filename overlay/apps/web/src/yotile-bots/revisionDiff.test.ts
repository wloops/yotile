import { expect, it } from "vite-plus/test";
import { changedLines } from "./revisionDiff";

it("shows the changed section in rollback direction, including create and delete", () => {
  expect(changedLines("header\ncurrent\nfooter", "header\nprevious\nfooter")).toEqual({ before: ["current"], after: ["previous"], firstLine: 2 });
  expect(changedLines("created", null)).toEqual({ before: ["created"], after: [], firstLine: 1 });
  expect(changedLines(null, "deleted")).toEqual({ before: [], after: ["deleted"], firstLine: 1 });
});
