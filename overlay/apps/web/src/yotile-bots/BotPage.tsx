import { useEffect, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { SidebarInset } from "~/components/ui/sidebar";
import { useComposerDraftStore } from "~/composerDraftStore";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { Editor } from "./Editor";
import { type Bot, messageOf, request, useBots, useLocalIdentity } from "./client";
import { LocalIdentityPanel } from "./ManagementPanels";
import { Button } from "~/components/ui/button";
import { lastSessionTarget } from "./sessions";
import { useYotileText } from "./i18n";

export function BotPage({
  botId,
  routineId,
  clearRoutine,
}: {
  botId: string;
  routineId?: string | undefined;
  clearRoutine?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const navigate = useNavigate();
  const catalog = useBots();
  const local = useAtomValue(localEnvironmentIdAtom);
  const { generation } = useLocalIdentity(botId);
  const [bot, setBot] = useState<Bot | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setBot(null);
    setError("");
    let current = true;
    request<Bot>("/" + encodeURIComponent(botId))
      .then((b) => {
        if (current) setBot(b);
      })
      .catch((e) => {
        if (current) setError(messageOf(e));
      });
    return () => {
      current = false;
    };
  }, [botId, generation]);
  return (
    <SidebarInset className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden">
      {/* Keep an outer wrapper as SidebarInset's immediate child so custom wallpaper themes
          (e.g. Nyx) do not strip the inner readability surface below. */}
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background/94 text-foreground backdrop-blur-md">
          {bot?.privateContentAvailable === false ? (
            <div className="mx-auto w-full max-w-3xl space-y-4 p-6">
              <Button
                size="sm"
                variant="ghost-muted"
                className="-ms-2 h-7 px-2"
                onClick={() => void navigate({ to: "/" })}
              >
                <ArrowLeft className="size-3.5" />
                {text("Back to chat", "返回对话")}
              </Button>
              <LocalIdentityPanel botId={botId} />
            </div>
          ) : bot && (bot.environmentId ?? local) ? (
            <Editor
              key={botId + ":" + generation}
              bot={bot}
              routineId={routineId}
              clearRoutine={clearRoutine}
              environmentId={(bot.environmentId ?? local)!}
              root={catalog.root}
              spaces={catalog.spaces}
              deleted={() => void navigate({ to: "/" })}
              close={async () => {
                const target = await lastSessionTarget(bot);
                void (target
                  ? navigate({ to: "/$environmentId/$threadId", params: target })
                  : navigate({ to: "/" }));
              }}
              consolidateChat={async (ref) => {
                const drafts = useComposerDraftStore.getState();
                const prompt = drafts.getComposerDraft(ref)?.prompt;
                const instruction = [
                  text(
                    "Run a full memory audit with the built-in memory-audit skill. Verify sync has finished, then read INSTRUCTIONS.md, MEMORY.md, STATE.md, the last 7 days of memory/YYYY-MM-DD.md, and .agents/skills/*/SKILL.md (skip memory-audit itself). Check the archive as needed.",
                    "请使用内置 memory-audit 技能执行全量记忆巡检。先确认同步完成，再阅读 INSTRUCTIONS.md、MEMORY.md、STATE.md、近 7 天 memory/YYYY-MM-DD.md 与 .agents/skills/*/SKILL.md（跳过 memory-audit 自身），必要时查归档。",
                  ),
                  text(
                    "1. Priority: explicit requests in this chat > active skill rules / INSTRUCTIONS.md > ## Pinned > ## Learned / STATE.md / historical notes. Cross-check instructions and skills. Remove conflicts, superseded Learned entries, duplicates, and expired temporary preferences. Keep uncertain entries.",
                    "1. 优先级：当前对话明确要求 > 已启用 Skill 规则 / INSTRUCTIONS.md > ## Pinned > ## Learned / STATE.md / 历史笔记。交叉比对人设与 Skill，清理冲突、已被覆盖的 Learned、重复内容与过期临时偏好；存疑保留。",
                  ),
                  text(
                    "2. Never edit or delete ## Pinned. Report potential conflicts with instructions or skills for the owner to resolve.",
                    "2. 绝不修改或删除 ## Pinned；发现 Pinned 与人设/Skill 疑似冲突，仅汇报提醒主人裁决。",
                  ),
                  text(
                    "3. Format preferences, corrections, and lessons as trigger -> action -> reason. Keep facts concise and on one line. Preserve original [YYYY-MM-DD] dates. Tag temporary preferences with [temp] or [expires: YYYY-MM-DD].",
                    "3. 偏好、纠偏和教训用「触发场景 -> 做法 -> 原因」，客观事实保持精简单行；保留原消息的 [YYYY-MM-DD] 绝对日期，临时偏好加 [temp] 或 [expires: YYYY-MM-DD]。",
                  ),
                  text(
                    "4. Before editing or removing Learned entries, append the originals as JSONL to archive/memory-archive.jsonl (reason: rule_conflict / merged, preserve id, content, rawLine, section: Learned, archivedAt, mergedInto, sourceDate). Persist and verify the archive by reading it back. Validate the new MEMORY.md, check that Pinned text and section order are intact and the source has no concurrent changes, then replace it atomically. Stop and report any failure.",
                    "4. 删改 Learned 前先将原条按 JSONL 追加到 archive/memory-archive.jsonl（reason 用 rule_conflict / merged，保留 id、content、rawLine、section: Learned、archivedAt、mergedInto、sourceDate）。先持久化归档并读回验校，再校验新 MEMORY.md，确认 Pinned 原文与章节顺序不变、源文件无并发修改后原子替换；失败停止并报告。",
                  ),
                  text(
                    "5. Trim STATE.md to a rolling window of active tasks, hypotheses to verify, and blockers. Remove completed or abandoned items once conclusions are saved. Report additions, restructuring, conflicts resolved, archived items, state cleanup, and Pinned issues for the owner to resolve.",
                    "5. STATE.md 按滚动窗口精简，仅保留活跃任务、待验证假设与卡点，结论沉淀后裁剪已完成/废弃事项；汇报新增、结构化改写、冲突删改、归档与工作态清理清单，以及需主人裁决的 Pinned 疑点。",
                  ),
                  text(
                    "6. Prioritize the current request. Review progress only when the owner asks. Pass relevant excerpts to delegate_task. Subagents read the main memory and report suggestions. The main Bot writes all updates.",
                    "6. 日常交互优先本轮问题，仅主人询问进展时主动盘点。delegate_task 传入相关摘录，子 Agent 只读主记忆并回报建议，由主 Bot 统一写回。",
                  ),
                ].join("\n");
                drafts.setPrompt(ref, (prompt ? prompt + "\n\n" : "") + instruction);
                await navigate({ to: "/$environmentId/$threadId", params: ref });
              }}
            />
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <p role="status" className="text-sm text-muted-foreground">
                {error || text("Loading Bot…", "正在读取 Bot…")}
              </p>
            </div>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
