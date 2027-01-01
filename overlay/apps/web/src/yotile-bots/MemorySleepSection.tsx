import { useEffect, useState } from "react";
import { Archive, ChevronRight, Eye, History, Moon, Play, RotateCcw, Sparkles } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import {
  type Bot,
  type MemoryArchiveEntry,
  type MemorySleepConfig,
  type MemorySleepPreview,
  type MemorySleepRun,
  type MemorySleepStatus,
  getMemoryArchive,
  messageOf,
  previewMemorySleep,
  restoreMemoryArchive,
  runMemorySleep,
  updateMemorySleepConfig,
} from "./client";
import { useYotileText } from "./i18n";

const ARCHIVE_PAGE_SIZE = 10;

const MAGPIE_BASE_URL = "http://127.0.0.1:3425/v1";
const MAGPIE_MODEL = "com/glm-5.3-flash";
type SemanticProvider = MemorySleepConfig["semantic"]["provider"];

function archivedTotal(run: MemorySleepRun) {
  return (
    run.archivedExact + run.archivedPinnedDup + run.archivedExpired + (run.archivedSemantic ?? 0)
  );
}

function SemanticResult({ result }: { result: MemorySleepRun | MemorySleepPreview }) {
  const { text } = useYotileText();
  const count = result.archivedSemantic ?? 0;
  const archiveLabel =
    "dryRun" in result ? text("Would Archive", "拟归档") : text("Archived", "归档");
  if (result.semanticStatus === "error") {
    return (
      <p role="status" className="text-xs text-warning-foreground">
        {text("Semantic cleanup failed (", "语义整理失败（")}
        {archiveLabel} {count} {text(" entries): ", " 条）： ")}
        {result.semanticError}
        {text(". Continued with rule-based cleanup.", "。已回退到规则整理。")}
      </p>
    );
  }
  return (
    <p className="text-xs text-muted-foreground">
      {text("Semantic Cleanup: ", "语义整理： ")}
      {result.semanticStatus === "ok" ? text("Complete", "完成") : text("Skipped", "已跳过")}
      {text(" (", "（")}
      {archiveLabel} {count} {text(" entries)", " 条）")}
    </p>
  );
}

function formatDateLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
}

export function MemorySleepSection({
  botId,
  status,
  archiveCount,
  hasUnsavedMemory,
  onBotMemorySynced,
  onRefreshOverview,
  onDeepConsolidate,
}: {
  botId: string;
  status: MemorySleepStatus | null;
  archiveCount: number;
  hasUnsavedMemory: boolean;
  onBotMemorySynced: (bot: Bot) => void;
  onRefreshOverview: () => void;
  onDeepConsolidate?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const SEMANTIC_PROVIDERS = [
    { value: "none", label: text("Off", "关闭") },
    {
      value: "openai-compatible",
      label: text("OpenAI-Compatible (including Magpie)", "OpenAI 兼容（含 Magpie）"),
    },
    { value: "ollama", label: "Ollama" },
  ] satisfies Array<{ value: SemanticProvider; label: string }>;
  const REASON_LABELS: Record<string, string> = {
    rule_conflict: text("Conflict with Instructions or Skill", "与人设/Skill冲突"),
    skill_redundant: text("Covered by a Skill", "已被 Skill 覆盖"),
    exact_duplicate: text("Exact Duplicate", "精确重复"),
    pinned_duplicate: text("Duplicates Pinned Memory", "与 Pinned 重复"),
    expired: text("Expired", "已到期"),
    ttl_expired: text("Temporary Entry Expired", "临时超期"),
    semantic_merged: text("Semantic Merge", "语义合并"),
    semantic_superseded: text("Superseded", "已被新口径取代"),
    merged: text("Merged", "已合并"),
    manual: text("Manually Archived", "手动归档"),
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<MemorySleepPreview | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);

  const [dailyTime, setDailyTime] = useState(status?.config.dailyTime ?? "03:00");
  const [ttlDays, setTtlDays] = useState(String(status?.config.temporaryTtlDays ?? 30));
  const [retentionDays, setRetentionDays] = useState(
    String(status?.config.archiveRetentionDays ?? 30),
  );
  const {
    enabled: savedSemanticEnabled = false,
    provider: savedProvider = "none",
    baseUrl: savedBaseUrl = "",
    toolModel: savedToolModel = "",
    hasApiKey = false,
  } = status?.config.semantic ?? {};
  const [semanticEnabled, setSemanticEnabled] = useState(savedSemanticEnabled);
  const [provider, setProvider] = useState<SemanticProvider>(savedProvider);
  const [baseUrl, setBaseUrl] = useState(savedBaseUrl);
  const [toolModel, setToolModel] = useState(savedToolModel);
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const usesMagpiePreset =
    provider === "openai-compatible" && baseUrl.trim().replace(/\/+$/, "") === MAGPIE_BASE_URL;
  const hasKeyForEndpoint =
    hasApiKey && provider === savedProvider && baseUrl.trim() === savedBaseUrl;

  const [archiveEntries, setArchiveEntries] = useState<MemoryArchiveEntry[]>([]);
  const [archiveTotal, setArchiveTotal] = useState(archiveCount);
  const [archivePage, setArchivePage] = useState(0);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  useEffect(() => {
    if (!status?.config) return;
    setDailyTime(status.config.dailyTime);
    setTtlDays(String(status.config.temporaryTtlDays));
    setRetentionDays(String(status.config.archiveRetentionDays));
  }, [
    status?.config.dailyTime,
    status?.config.temporaryTtlDays,
    status?.config.archiveRetentionDays,
  ]);

  useEffect(() => {
    setSemanticEnabled(savedSemanticEnabled);
    setProvider(savedProvider);
    setBaseUrl(savedBaseUrl);
    setToolModel(savedToolModel);
    setApiKey("");
    setClearApiKey(false);
  }, [botId, savedSemanticEnabled, savedProvider, savedBaseUrl, savedToolModel, hasApiKey]);

  useEffect(() => {
    setArchiveTotal(archiveCount);
  }, [archiveCount]);

  async function loadArchivePage(pageIndex: number) {
    setArchiveLoading(true);
    setError("");
    try {
      const page = await getMemoryArchive(botId, pageIndex * ARCHIVE_PAGE_SIZE, ARCHIVE_PAGE_SIZE);
      setArchiveEntries(page.entries);
      setArchiveTotal(page.total);
      setArchivePage(pageIndex);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setArchiveLoading(false);
    }
  }

  useEffect(() => {
    if (archiveOpen) void loadArchivePage(archivePage);
  }, [archiveOpen, botId]);

  async function toggleEnabled(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      await updateMemorySleepConfig(botId, { enabled });
      onRefreshOverview();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings() {
    const ttl = Number.parseInt(ttlDays, 10);
    const keep = Number.parseInt(retentionDays, 10);
    setBusy(true);
    setError("");
    try {
      await updateMemorySleepConfig(botId, {
        dailyTime: dailyTime.trim(),
        temporaryTtlDays: ttl,
        archiveRetentionDays: keep,
        semantic: {
          enabled: semanticEnabled,
          provider,
          baseUrl,
          toolModel,
          ...(clearApiKey ? { apiKey: "" } : !usesMagpiePreset && apiKey.trim() ? { apiKey } : {}),
        },
      });
      setApiKey("");
      setClearApiKey(false);
      setPreview(null);
      toastManager.add({
        type: "success",
        title: text("Memory Sleep settings updated", "睡眠整理配置已更新"),
      });
      onRefreshOverview();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function handlePreview() {
    setBusy(true);
    setError("");
    try {
      const report = await previewMemorySleep(botId);
      setPreview(report);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunNow() {
    if (hasUnsavedMemory) {
      setError(
        text(
          "Use Save at the bottom to save your MEMORY.md edits before running cleanup.",
          "请先点击底部「保存」保存当前对 MEMORY.md 的编辑，再执行整理。",
        ),
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await runMemorySleep(botId);
      setPreview(null);
      onBotMemorySynced(res.bot);
      onRefreshOverview();
      if (archiveOpen) void loadArchivePage(0);
      const total = archivedTotal(res.run);
      toastManager.add({
        type: "success",
        title:
          total > 0
            ? text(`Archived ${total} memory entries`, `已整理归档 ${total} 条记忆`)
            : text("No memory entries needed cleanup", "记忆已整洁，无需改动"),
        ...(res.run.semanticError
          ? {
              description: text(
                "Semantic cleanup failed. Continued with rule-based cleanup.",
                "语义整理失败，已回退到规则整理。",
              ),
            }
          : res.run.purgedArchive > 0
            ? {
                description: text(
                  `Also removed ${res.run.purgedArchive} expired archive entries`,
                  `同时清理了 ${res.run.purgedArchive} 条超期归档`,
                ),
              }
            : {}),
      });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore(entryId: string) {
    if (hasUnsavedMemory) {
      setError(
        text(
          "Use Save at the bottom to save your edits before restoring archived entries.",
          "请先点击底部「保存」保存当前编辑，再从回收站恢复条目。",
        ),
      );
      return;
    }
    setRestoringId(entryId);
    setError("");
    try {
      const res = await restoreMemoryArchive(botId, entryId);
      onBotMemorySynced(res.bot);
      onRefreshOverview();
      await loadArchivePage(
        archiveEntries.length <= 1 && archivePage > 0 ? archivePage - 1 : archivePage,
      );
      toastManager.add({
        type: "success",
        title: text("Restored to long-term memory", "已恢复到长期记忆"),
        description: res.restored.content,
      });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setRestoringId(null);
    }
  }

  const enabled = status?.config.enabled ?? true;
  const lastRun = status?.lastRun ?? null;
  const runs = status?.runs ?? [];

  return (
    <section className="space-y-3 border-t border-border/70 pt-5">
      <div className="rounded-xl border border-border/80 bg-card/70 p-4 space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <Moon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-semibold">
                  {text("Memory Sleep", "睡眠整理 · Memory Sleep")}
                </h4>
                <Badge size="sm" variant={enabled ? "success" : "secondary"}>
                  {enabled
                    ? text(
                        `Daily at ${status?.config.dailyTime ?? "03:00"}`,
                        `每日 ${status?.config.dailyTime ?? "03:00"}`,
                      )
                    : text("Paused", "已暂停")}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {text(
                  "Automatically removes duplicates and expired temporary entries from ## Learned. ## Pinned is always preserved. Archived entries can be restored for 30 days.",
                  "自动对 ## Learned 去重与清理到期临时记忆（永不修改 ## Pinned），移入 30 天可恢复归档。",
                )}
                {status?.nextRunDate && enabled
                  ? text(` Next run: ${status.nextRunDate}.`, ` 下次计划：${status.nextRunDate}。`)
                  : ""}
              </p>
            </div>
          </div>
          <Switch
            size="sm"
            aria-label={text("Enable Daily Memory Sleep", "启用每日睡眠整理")}
            checked={enabled}
            disabled={busy}
            onCheckedChange={(checked) => void toggleEnabled(checked)}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void handlePreview()}
          >
            <Eye className="size-3.5" />
            {text("Preview Cleanup (Dry Run)", "预览整理（Dry Run）")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void handleRunNow()}
          >
            <Play className="size-3.5" />
            {text("Run Cleanup Now", "立即整理")}
          </Button>
          {onDeepConsolidate ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={onDeepConsolidate}
            >
              <Sparkles className="size-3.5" />
              {text("Refine with Bot", "用 Bot 深度提炼")}
            </Button>
          ) : null}
          {lastRun ? (
            <span className="ms-auto text-[11px] text-muted-foreground">
              {text("Last Run: ", "上次整理： ")}
              {formatDateLabel(lastRun.endedAt)}
              {text(" (Checked ", " （检查 ")} {lastRun.examined}{" "}
              {text(" entries, archived ", " 条，归档 ")} {archivedTotal(lastRun)}{" "}
              {text(" entries)", " 条）")}
            </span>
          ) : null}
        </div>

        {lastRun ? <SemanticResult result={lastRun} /> : null}

        {hasUnsavedMemory ? (
          <p className="text-xs text-warning-foreground">
            {text(
              "MEMORY.md has unsaved changes. Use Save at the bottom before running cleanup or restoring entries.",
              "当前 MEMORY.md 有未保存修改；执行「立即整理」或「恢复归档」前请先点击底部「保存」。",
            )}
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}

        {preview ? (
          <div className="space-y-2 rounded-lg border border-border/80 bg-background/70 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {text("Preview: checked ", "预览结果：检查 ")} {preview.examined}{" "}
                {text(" Learned entries (protected ", " 条 Learned（已保护 ")}{" "}
                {preview.pinnedProtected} {text(" Pinned entries)", " 条 Pinned）")}
              </span>
              <Button type="button" size="xs" variant="ghost" onClick={() => setPreview(null)}>
                {text("Collapse", "收起")}
              </Button>
            </div>
            <SemanticResult result={preview} />
            {preview.archiveProposed.length === 0 && preview.purgedArchive === 0 ? (
              <p className="text-muted-foreground">
                {text(
                  "No duplicate or expired memory entries to archive.",
                  "当前记忆很干净，没有重复或到期条目需要归档。",
                )}
              </p>
            ) : (
              <>
                {preview.archiveProposed.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border/60 bg-card/60 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                      <p className="text-foreground">{item.content}</p>
                      {item.mergedInto ? (
                        <p className="text-muted-foreground">→ {item.mergedInto}</p>
                      ) : null}
                    </div>
                    <Badge size="sm" variant="secondary">
                      {REASON_LABELS[item.reason] ?? item.reason}
                    </Badge>
                  </div>
                ))}
                {preview.purgedArchive > 0 ? (
                  <p className="text-muted-foreground">
                    {text("Also removes ", "同时将清理 ")} {preview.purgedArchive}{" "}
                    {text(
                      " archive entries past their retention period.",
                      " 条超过保留天数的旧归档记录。",
                    )}
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        <div className="space-y-2 border-t border-border/60 pt-2.5">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <span className="flex items-center gap-1.5">
              <ChevronRight
                className={`size-3.5 transition-transform ${settingsOpen ? "rotate-90" : ""}`}
              />
              {text(
                "Cleanup Settings (Local Schedule and Retention)",
                "整理参数（本地定时与保留策略）",
              )}
            </span>
          </button>
          {settingsOpen ? (
            <div className="grid gap-3 pt-1 sm:grid-cols-3">
              <label className="grid gap-1 text-xs text-muted-foreground">
                {text("Daily Time (24-hour)", "每日时间（24h）")}
                <Input
                  font="mono"
                  value={dailyTime}
                  placeholder="03:00"
                  onChange={(e) => setDailyTime(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground">
                {text("Temporary Memory TTL (days)", "临时记忆 TTL（天）")}
                <Input
                  type="number"
                  min={1}
                  max={365}
                  value={ttlDays}
                  onChange={(e) => setTtlDays(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground">
                {text("Archive Retention (days)", "归档保留天数")}
                <Input
                  type="number"
                  min={1}
                  max={365}
                  value={retentionDays}
                  onChange={(e) => setRetentionDays(e.target.value)}
                />
              </label>
              <div className="space-y-2.5 border-t border-border/60 pt-2.5 sm:col-span-3">
                <h5 className="text-xs font-medium text-foreground">
                  {text("Semantic Cleanup (optional)", "语义整理（1B 可选）")}
                </h5>
                <label className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  {text(
                    "Enable Semantic Cleanup (Merge, Supersession, and Rule Conflicts)",
                    "启用语义整理（同义合并、新旧替代与规则冲突）",
                  )}
                  <Switch
                    size="sm"
                    checked={semanticEnabled}
                    disabled={busy}
                    onCheckedChange={setSemanticEnabled}
                  />
                </label>
                <p className="text-xs text-muted-foreground">
                  {text(
                    "Uses INSTRUCTIONS.md, ## Pinned, and .agents/skills/*/SKILL.md to find duplicates, superseded entries, and rule conflicts. ## Pinned is always preserved.",
                    "启用后结合 INSTRUCTIONS.md、## Pinned 与 .agents/skills/*/SKILL.md 检查同义合并、新旧替代及规则冲突，绝不修改 ## Pinned。",
                  )}
                </p>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="grid min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
                    <span>{text("Provider", "服务商")}</span>
                    <Select<SemanticProvider>
                      items={SEMANTIC_PROVIDERS}
                      value={provider}
                      disabled={busy}
                      onValueChange={(value) => {
                        if (value) setProvider(value);
                      }}
                    >
                      <SelectTrigger
                        aria-label={text("Semantic Cleanup Provider", "语义整理服务商")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {SEMANTIC_PROVIDERS.map(({ value, label }) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setProvider("openai-compatible");
                      setBaseUrl(MAGPIE_BASE_URL);
                      setToolModel(MAGPIE_MODEL);
                      setApiKey("");
                    }}
                  >
                    {text("Use Local Magpie", "填入本机 Magpie")}
                  </Button>
                </div>
                {provider !== "none" ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="grid gap-1 text-xs text-muted-foreground">
                      Base URL
                      <Input
                        font="mono"
                        value={baseUrl}
                        disabled={busy}
                        onChange={(e) => setBaseUrl(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-xs text-muted-foreground">
                      Tool Model
                      <Input
                        font="mono"
                        value={toolModel}
                        disabled={busy}
                        onChange={(e) => setToolModel(e.target.value)}
                      />
                    </label>
                    {!usesMagpiePreset ? (
                      <div className="flex items-end gap-2 sm:col-span-2">
                        <label className="grid flex-1 gap-1 text-xs text-muted-foreground">
                          {text("API Key (optional)", "API Key（可选）")}
                          <Input
                            type="password"
                            autoComplete="new-password"
                            value={apiKey}
                            placeholder={
                              clearApiKey
                                ? text("Removed on save", "保存后移除")
                                : hasKeyForEndpoint
                                  ? text(
                                      "Saved. Enter a new key to replace it",
                                      "已保存，可输入新密钥",
                                    )
                                  : ""
                            }
                            disabled={busy}
                            onChange={(e) => {
                              setApiKey(e.target.value);
                              setClearApiKey(false);
                            }}
                          />
                        </label>
                        {hasKeyForEndpoint && !clearApiKey ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setApiKey("");
                              setClearApiKey(true);
                            }}
                          >
                            {text("Remove Key", "移除密钥")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <p className="text-[11px] text-muted-foreground">
                  {text(
                    "When enabled, Learned entries eligible for cleanup are sent to the selected service. Pinned memory is preserved, and entries are archived before merging so they can be restored. Preview the changes first.",
                    "启用后会向所选服务发送待整理的 Learned 条目。绝不修改 Pinned；合并前先写入可还原归档，建议先点「预览」确认效果。",
                  )}
                </p>
              </div>
              <div className="flex justify-end sm:col-span-3">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void saveSettings()}
                >
                  {text("Save Settings", "保存参数")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="space-y-2 border-t border-border/60 pt-2.5">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setArchiveOpen((v) => !v)}
          >
            <span className="flex items-center gap-1.5">
              <ChevronRight
                className={`size-3.5 transition-transform ${archiveOpen ? "rotate-90" : ""}`}
              />
              <Archive className="size-3.5" />
              {text("Archive (Restorable)", "归档回收站（可一键恢复）")}
            </span>
            <Badge size="sm" variant="secondary">
              {archiveTotal}
            </Badge>
          </button>
          {archiveOpen ? (
            <div className="space-y-2 pt-1">
              {archiveLoading ? (
                <p className="text-xs text-muted-foreground">
                  {text("Loading archive…", "正在读取归档…")}
                </p>
              ) : archiveEntries.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {text("The archive is empty.", "归档回收站为空。")}
                </p>
              ) : (
                <>
                  {archiveEntries.map((entry) => (
                    <article
                      key={entry.id}
                      className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 flex-1 wrap-anywhere text-xs text-foreground">
                          {entry.content}
                        </p>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={restoringId !== null}
                          onClick={() => void handleRestore(entry.id)}
                        >
                          <RotateCcw className="size-3" />
                          {restoringId === entry.id
                            ? text("Restoring…", "恢复中…")
                            : text("Restore", "恢复")}
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <Badge size="sm" variant="outline">
                          {REASON_LABELS[entry.reason] ?? entry.reason}
                        </Badge>
                        <span>{formatDateLabel(entry.archivedAt)}</span>
                        {entry.mergedInto ? (
                          <span className="truncate font-mono">→ {entry.mergedInto}</span>
                        ) : null}
                      </div>
                    </article>
                  ))}
                  {archiveTotal > ARCHIVE_PAGE_SIZE ? (
                    <div className="flex items-center justify-between pt-1 text-xs text-muted-foreground">
                      <span>
                        {text("Page ", "第 ")} {archivePage * ARCHIVE_PAGE_SIZE + 1}–
                        {Math.min((archivePage + 1) * ARCHIVE_PAGE_SIZE, archiveTotal)}{" "}
                        {text(" of ", " / 共 ")} {archiveTotal} {text(" entries", " 条")}
                      </span>
                      <div className="flex gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={archivePage === 0 || archiveLoading}
                          onClick={() => void loadArchivePage(archivePage - 1)}
                        >
                          {text("Previous Page", "上一页")}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={
                            (archivePage + 1) * ARCHIVE_PAGE_SIZE >= archiveTotal || archiveLoading
                          }
                          onClick={() => void loadArchivePage(archivePage + 1)}
                        >
                          {text("Next Page", "下一页")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </div>

        {runs.length > 0 ? (
          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <button
              type="button"
              className="flex w-full cursor-pointer items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setRunsOpen((v) => !v)}
            >
              <span className="flex items-center gap-1.5">
                <ChevronRight
                  className={`size-3.5 transition-transform ${runsOpen ? "rotate-90" : ""}`}
                />
                <History className="size-3.5" />
                {text("Recent Runs", "最近运行记录")}
              </span>
              <Badge size="sm" variant="secondary">
                {runs.length}
              </Badge>
            </button>
            {runsOpen ? (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/60 text-xs">
                {runs.slice(0, 6).map((run) => (
                  <div
                    key={run.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="flex items-center gap-2">
                      <Badge size="sm" variant={run.status === "succeeded" ? "success" : "error"}>
                        {run.trigger === "scheduled"
                          ? text("Scheduled", "定时")
                          : text("Manual", "手动")}
                      </Badge>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {formatDateLabel(run.endedAt)}
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      {text("Checked ", "检查 ")} {run.examined} {text(" · Archived ", " · 归档 ")}{" "}
                      {archivedTotal(run)}{" "}
                      {text(" · Removed Old Archive Entries ", " · 清理旧归档 ")}{" "}
                      {run.purgedArchive}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
