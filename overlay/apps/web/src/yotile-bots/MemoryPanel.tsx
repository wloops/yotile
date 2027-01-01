import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Brain,
  Check,
  Clock,
  Globe,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { Badge } from "~/components/ui/badge";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { toastManager } from "~/components/ui/toast";
import {
  formatFactWithMeta,
  formatLocalDate,
  insertEntry,
  parseEntryMeta,
  readMemory,
  removeEntry,
  replaceEntry,
  sections,
} from "./memory";
import {
  type Bot,
  type MemoryOverview,
  type MemorySearchHit,
  deleteWorkingState,
  getMemoryOverview,
  getWorkingState,
  messageOf,
  saveWorkingState,
  searchBotMemory,
} from "./client";
import { SharedMemoryDialog } from "./SharedMemoryDialog";
import { MemoryNotesAndPeople } from "./MemoryNotesAndPeople";
import { MemorySleepSection } from "./MemorySleepSection";
import { pickLocale, useYotileText } from "./i18n";

function hitLocationLabel(hit: MemorySearchHit): string {
  if (hit.source === "archive") return pickLocale("Archive", "归档");
  const base = hit.relPath.split("/").pop() ?? hit.relPath;
  return hit.line ? `${base}:${hit.line}` : base;
}

export function MemoryPanel({
  botId,
  memory,
  hasUnsavedMemory,
  change,
  onPending,
  onBotMemorySynced,
  onDeepConsolidate,
  onOpenRules,
}: {
  botId: string;
  memory: string;
  hasUnsavedMemory: boolean;
  change: (source: string) => void;
  onPending: (value: boolean) => void;
  onBotMemorySynced: (bot: Bot) => void;
  onDeepConsolidate?: (() => void) | undefined;
  onOpenRules?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const [source, setSource] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(false);
  const [quick, setQuick] = useState("");
  const [quickTemporary, setQuickTemporary] = useState(false);
  const [quickTtlDays, setQuickTtlDays] = useState("14");
  const [editing, setEditing] = useState<{ start: number; text: string } | null>(null);

  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [openNoteDate, setOpenNoteDate] = useState<string | null>(null);
  const [openPersonName, setOpenPersonName] = useState<string | null>(null);
  const [stateDialog, setStateDialog] = useState<{
    content: string;
    initial: string;
    revision: string | null;
    exists: boolean;
    loading: boolean;
  } | null>(null);
  const [stateBusy, setStateBusy] = useState(false);
  const [stateError, setStateError] = useState("");

  const [searchQuery, setSearchQuery] = useState("");
  const [searchIncludeArchive, setSearchIncludeArchive] = useState(false);
  const [searchedQuery, setSearchedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [searchHits, setSearchHits] = useState<MemorySearchHit[]>([]);

  const { entries, valid } = useMemo(() => readMemory(memory), [memory]);
  const today = overview?.today ?? formatLocalDate();
  const yesterday = overview?.yesterday ?? "";
  const fact = quick
    .trim()
    .replace(/^(?:Remember|记住)\s*[:：]\s*/i, "")
    .trim();

  const refreshOverview = useCallback(() => {
    let active = true;
    void getMemoryOverview(botId)
      .then((data) => {
        if (!active || !data || !Array.isArray(data.notes)) return;
        setOverview(data);
      })
      .catch(() => {
        // Keep panel usable even if overview endpoint is temporarily unavailable.
      });
    return () => {
      active = false;
    };
  }, [botId]);

  useEffect(() => refreshOverview(), [refreshOverview]);

  function endEdit() {
    setEditing(null);
    onPending(false);
  }

  async function openWorkingStateEditor() {
    setStateError("");
    setStateDialog({
      content: overview?.state?.content ?? "",
      initial: overview?.state?.content ?? "",
      revision: overview?.state?.revision ?? null,
      exists: Boolean(overview?.state?.exists),
      loading: true,
    });
    try {
      const doc = await getWorkingState(botId);
      const initialContent = doc.exists
        ? doc.content
        : text(
            "# Current Work\n\n## In Progress\n- \n\n## Pending Decisions / Blockers\n- \n",
            "# 当前工作态\n\n## 进行中\n- \n\n## 待确认 / 卡点\n- \n",
          );
      setStateDialog({
        content: initialContent,
        initial: doc.exists ? doc.content : "",
        revision: doc.revision,
        exists: doc.exists,
        loading: false,
      });
    } catch (e) {
      setStateError(messageOf(e));
      setStateDialog((prev) => (prev ? { ...prev, loading: false } : null));
    }
  }

  async function handleSaveWorkingState() {
    if (!stateDialog) return;
    setStateBusy(true);
    setStateError("");
    try {
      await saveWorkingState(botId, {
        content: stateDialog.content,
        revision: stateDialog.revision,
      });
      toastManager.add({
        type: "success",
        title: text("Current work saved to STATE.md", "当前工作态 STATE.md 已保存"),
      });
      setStateDialog(null);
      refreshOverview();
    } catch (e) {
      setStateError(messageOf(e));
    } finally {
      setStateBusy(false);
    }
  }

  async function handleClearWorkingState() {
    setStateBusy(true);
    setStateError("");
    try {
      await deleteWorkingState(botId, stateDialog?.revision ?? overview?.state?.revision ?? null);
      toastManager.add({
        type: "success",
        title: text("Current work cleared from STATE.md", "已清空当前工作态 STATE.md"),
      });
      setStateDialog(null);
      refreshOverview();
    } catch (e) {
      setStateError(messageOf(e));
    } finally {
      setStateBusy(false);
    }
  }

  async function runSearch(query: string, includeArchive = searchIncludeArchive) {
    const q = query.trim();
    if (!q) {
      setSearchedQuery("");
      setSearchHits([]);
      setSearchError("");
      return;
    }
    setSearching(true);
    setSearchedQuery(q);
    setSearchError("");
    try {
      const res = await searchBotMemory(botId, q, { limit: 20, archive: includeArchive });
      setSearchHits(Array.isArray(res.results) ? res.results : []);
    } catch (e) {
      setSearchError(messageOf(e));
      setSearchHits([]);
    } finally {
      setSearching(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/95 px-3.5 py-2.5 shadow-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <Globe className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">
              {text("Shared Space Memory and Global Rules", "领域共享与全局规则")}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {text(
                "Manage global rules on the Rules tab and shared space memory here.",
                "全局原则已收口至「规则」页统一维护；领域共享记忆可在此管理",
              )}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenRules && (
            <Button type="button" size="xs" variant="outline" onClick={onOpenRules}>
              {text("Edit Global Rules", "编辑全局规则")}
            </Button>
          )}
          <Button type="button" size="xs" variant="ghost" onClick={() => setSharedOpen(true)}>
            {text("Manage Spaces", "管理领域")}
          </Button>
        </div>
      </div>

      <section className="space-y-2.5 rounded-xl border border-border/80 bg-card/95 p-3.5 shadow-xs">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(searchQuery);
          }}
        >
          <div className="relative min-w-48 flex-1">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label={text("Search This Bot’s Memory", "搜索本 Bot 记忆")}
              className="ps-8 pe-7"
              placeholder={text(
                "Search long-term memory, daily notes, and profiles (supports Chinese bigrams)",
                "搜索长期记忆、每日笔记与人物档案（支持中文双字匹配）",
              )}
              value={searchQuery}
              onChange={(e) => {
                const next = e.target.value;
                setSearchQuery(next);
                if (!next.trim() && searchedQuery) {
                  setSearchedQuery("");
                  setSearchHits([]);
                  setSearchError("");
                }
              }}
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={text("Clear Search", "清空搜索")}
                className="absolute end-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setSearchQuery("");
                  setSearchedQuery("");
                  setSearchHits([]);
                  setSearchError("");
                }}
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Switch
              size="sm"
              checked={searchIncludeArchive}
              onCheckedChange={(checked) => {
                setSearchIncludeArchive(checked);
                if (searchedQuery) void runSearch(searchedQuery, checked);
              }}
            />
            {text("Include Archive", "含归档")}
          </label>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={!searchQuery.trim() || searching}
          >
            {searching ? text("Searching…", "检索中…") : text("Search", "搜索")}
          </Button>
        </form>

        {searchedQuery ? (
          <div className="space-y-1.5 pt-1">
            {searchError ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {searchError}
              </p>
            ) : searchHits.length === 0 && !searching ? (
              <p className="text-xs text-muted-foreground">
                {text(
                  `No memory entries match “${searchedQuery}”.`,
                  `未找到与「${searchedQuery}」相关的记忆条目。`,
                )}
              </p>
            ) : (
              <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-background/70">
                {searchHits.map((hit, idx) => {
                  const clickable =
                    hit.source === "state" ||
                    (hit.source === "note" && hit.date) ||
                    (hit.source === "person" && hit.name);
                  const rowBody = (
                    <>
                      <Badge size="sm" variant="outline" className="shrink-0 font-mono">
                        {hitLocationLabel(hit)}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                        {hit.text}
                      </span>
                    </>
                  );
                  return clickable ? (
                    <button
                      type="button"
                      key={`${hit.relPath}:${hit.line ?? hit.id ?? idx}`}
                      className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-start transition-colors hover:bg-muted/50"
                      onClick={() => {
                        if (hit.source === "state") void openWorkingStateEditor();
                        else if (hit.source === "note" && hit.date) setOpenNoteDate(hit.date);
                        else if (hit.source === "person" && hit.name) setOpenPersonName(hit.name);
                      }}
                    >
                      {rowBody}
                    </button>
                  ) : (
                    <div
                      key={`${hit.relPath}:${hit.line ?? hit.id ?? idx}`}
                      className="flex items-center gap-2.5 px-3 py-2"
                    >
                      {rowBody}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </section>

      <section className="space-y-2 rounded-xl border border-border/80 bg-card/95 px-3.5 py-3 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Activity className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs font-medium text-foreground">
                  {text("Current Work · STATE.md", "当前工作态 · STATE.md")}
                </p>
                {overview?.state?.exists && overview.state.content.trim() ? (
                  <Badge size="sm" variant="success">
                    {text("In Context", "已注入上下文")}
                  </Badge>
                ) : (
                  <Badge size="sm" variant="outline">
                    {text("Idle", "空闲")}
                  </Badge>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {text(
                  "Keep ongoing tasks, blockers, and recent decisions here. Clear them when finished to keep long-term memory focused.",
                  "覆写维护进行中任务、卡点与最新拍板，完成后直接清空，不污染长期记忆",
                )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {overview?.state?.exists && overview.state.content.trim() ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-destructive"
                disabled={stateBusy}
                onClick={() => void handleClearWorkingState()}
              >
                {text("Clear", "清空")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={stateBusy}
              onClick={() => void openWorkingStateEditor()}
            >
              {overview?.state?.exists && overview.state.content.trim()
                ? text("View / Edit", "查看 / 编辑")
                : text("Edit Current Work", "编辑当前态")}
            </Button>
          </div>
        </div>
        {overview?.state?.exists && overview.state.content.trim() ? (
          <pre className="max-h-28 overflow-hidden whitespace-pre-wrap wrap-anywhere rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
            {overview.state.content.trim().slice(0, 400)}
          </pre>
        ) : null}
      </section>

      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">{text("Long-Term Memory", "长期记忆")}</h3>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          {text("Source Mode", "源码模式")}
          <Switch
            size="sm"
            checked={source}
            disabled={!!quick.trim() || !!editing}
            onCheckedChange={setSource}
          />
        </label>
      </div>
      {source ? (
        <label className="grid gap-2 font-mono text-xs text-muted-foreground">
          MEMORY.md
          <Textarea
            rows={16}
            spellCheck={false}
            value={memory}
            onChange={(e) => change(e.target.value)}
          />
        </label>
      ) : !valid ? (
        <p className="text-sm text-warning-foreground">
          {text(
            "Open Source Mode and check the Pinned and Learned headings.",
            "请打开源码模式，检查 Pinned 和 Learned 标题。",
          )}
        </p>
      ) : (
        <>
          <form
            className="grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!fact || editing) return;
              const targetSection = quickTemporary ? "Learned" : "Pinned";
              const formatted = formatFactWithMeta(fact, {
                temporary: quickTemporary,
                ttlDays: Number.parseInt(quickTtlDays, 10) || 14,
              });
              change(insertEntry(memory, targetSection, "- " + formatted));
              setQuick("");
              onPending(false);
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="bot-quick-memory"
                className="text-xs font-medium text-muted-foreground"
              >
                {quickTemporary
                  ? text(
                      "Add Temporary Memory · Archives Automatically at Expiry",
                      "添加临时记忆 · 到期自动归档",
                    )
                  : text(
                      "Quick Add · Pin for All Conversations",
                      "快速记住 · 长期置顶（每次对话自动带入）",
                    )}
              </label>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <label className="flex items-center gap-1.5">
                  <Switch
                    size="sm"
                    checked={quickTemporary}
                    disabled={!!editing}
                    onCheckedChange={setQuickTemporary}
                  />
                  {text("Temporary Memory", "临时记忆")}
                </label>
                {quickTemporary ? (
                  <label className="flex items-center gap-1">
                    <Input
                      aria-label={text("Expires After (days)", "有效期天数")}
                      type="number"
                      min={1}
                      max={365}
                      className="h-6 w-16 px-1.5 text-xs"
                      value={quickTtlDays}
                      onChange={(e) => setQuickTtlDays(e.target.value)}
                    />
                    <span>{text("days", "天")}</span>
                  </label>
                ) : null}
              </div>
            </div>
            <div className="flex gap-2">
              <Input
                id="bot-quick-memory"
                value={quick}
                disabled={!!editing}
                maxLength={8000}
                onChange={(e) => {
                  setQuick(e.target.value);
                  onPending(!!e.target.value.trim());
                }}
                placeholder={
                  quickTemporary
                    ? text(
                        "Enter a temporary item to add its date and expiry automatically",
                        "输入临时事项，自动附加绝对日期与到期时间",
                      )
                    : text("Enter a memory and press Enter to add it", "输入一条记忆，回车添加")
                }
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  )
                    e.preventDefault();
                }}
              />
              <Button
                variant="outline"
                size="icon"
                type="submit"
                aria-label={
                  quickTemporary
                    ? text("Add to Learned", "添加到 Learned")
                    : text("Add to Pinned", "添加到 Pinned")
                }
                disabled={!fact || !!editing}
              >
                <Plus />
              </Button>
            </div>
          </form>
          {sections.map((section) => {
            const pinned = section === "Pinned";
            const Icon = pinned ? Pin : Brain;
            return (
              <section key={section} className="space-y-2">
                <h4 className="flex items-center gap-2 text-sm font-semibold">
                  <Icon className="size-4 text-muted-foreground" />
                  {pinned
                    ? text("Pinned Memory", "置顶记忆（Pinned）")
                    : text("Learned Memory", "经验积累（Learned）")}
                  <span className="text-xs font-normal text-muted-foreground">
                    {pinned ? text("Owner-Pinned", "主人锁定") : text("Bot-Learned", "Bot 自学")}
                  </span>
                  <Badge size="sm" variant="secondary">
                    {entries[section].length}
                  </Badge>
                </h4>
                {!entries[section].length && (
                  <p className="rounded-xl border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
                    {pinned
                      ? text("No pinned memories yet", "还没有锁定的记忆")
                      : text("No learned memories yet", "还没有自学的记忆")}
                  </p>
                )}
                {entries[section].map((entry) => {
                  const meta = parseEntryMeta(entry.text, today);
                  return (
                    <article
                      key={entry.start}
                      className="rounded-xl border border-border bg-card px-3 py-2.5"
                    >
                      {editing?.start === entry.start ? (
                        <div className="grid gap-2">
                          <Textarea
                            aria-label={text("Edit Memory", "编辑记忆")}
                            autoFocus
                            value={editing.text}
                            onChange={(e) =>
                              setEditing({ start: entry.start, text: e.target.value })
                            }
                          />
                          <div className="flex justify-end gap-1">
                            <Button size="xs" variant="ghost" onClick={endEdit}>
                              {text("Cancel", "取消")}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!editing.text.trim()}
                              onClick={() => {
                                change(replaceEntry(memory, entry, editing.text));
                                endEdit();
                              }}
                            >
                              <Check />
                              {text("Apply", "应用")}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="flex items-start gap-1">
                            <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere py-0.5 text-sm">
                              {entry.text}
                            </p>
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              title={text("Edit Memory", "编辑记忆")}
                              aria-label={text("Edit Memory", "编辑记忆")}
                              disabled={!!editing || !!quick.trim()}
                              onClick={() => {
                                setEditing({ start: entry.start, text: entry.text });
                                onPending(true);
                              }}
                            >
                              <Pencil />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              title={
                                pinned
                                  ? text("Move to Learned", "移到 Learned")
                                  : text("Move to Pinned", "移到 Pinned")
                              }
                              aria-label={
                                pinned
                                  ? text("Move to Learned", "移到 Learned")
                                  : text("Move to Pinned", "移到 Pinned")
                              }
                              disabled={!!editing}
                              onClick={() =>
                                change(
                                  insertEntry(
                                    removeEntry(memory, entry),
                                    pinned ? "Learned" : "Pinned",
                                    memory.slice(entry.start, entry.end),
                                  ),
                                )
                              }
                            >
                              {pinned ? <PinOff /> : <Pin />}
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-destructive"
                              title={text("Delete Memory", "删除记忆")}
                              aria-label={text("Delete Memory", "删除记忆")}
                              disabled={!!editing}
                              onClick={() => change(removeEntry(memory, entry))}
                            >
                              <Trash2 />
                            </Button>
                          </div>
                          {meta.recordedDate || meta.expiresAt || meta.temporary ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {meta.recordedDate ? (
                                <Badge size="sm" variant="outline" className="font-mono">
                                  {meta.recordedDate}
                                </Badge>
                              ) : null}
                              {meta.expiresAt ? (
                                <Badge
                                  size="sm"
                                  variant={meta.expired ? "error" : "secondary"}
                                  className="gap-1 font-mono"
                                >
                                  <Clock className="size-3" />
                                  {meta.expired
                                    ? text(`Expired ${meta.expiresAt}`, `已到期 ${meta.expiresAt}`)
                                    : text(`Expires ${meta.expiresAt}`, `到期 ${meta.expiresAt}`)}
                                </Badge>
                              ) : meta.temporary ? (
                                <Badge size="sm" variant="secondary">
                                  {text("Temporary", "临时")}
                                </Badge>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      )}
                    </article>
                  );
                })}
              </section>
            );
          })}
        </>
      )}

      <MemoryNotesAndPeople
        botId={botId}
        today={today}
        yesterday={yesterday}
        notes={overview?.notes ?? []}
        people={overview?.people ?? []}
        onChanged={refreshOverview}
        openNoteDate={openNoteDate}
        onClearOpenNote={() => setOpenNoteDate(null)}
        openPersonName={openPersonName}
        onClearOpenPerson={() => setOpenPersonName(null)}
      />

      <MemorySleepSection
        botId={botId}
        status={overview?.sleep ?? null}
        archiveCount={overview?.archiveCount ?? 0}
        hasUnsavedMemory={hasUnsavedMemory}
        onBotMemorySynced={onBotMemorySynced}
        onRefreshOverview={refreshOverview}
        onDeepConsolidate={onDeepConsolidate}
      />

      <SharedMemoryDialog open={sharedOpen} onOpenChange={setSharedOpen} />

      <Dialog
        open={Boolean(stateDialog)}
        onOpenChange={(open) => {
          if (!open && !stateBusy) setStateDialog(null);
        }}
      >
        <DialogPopup className="max-w-2xl p-5">
          {stateDialog ? (
            <div className="grid gap-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <DialogTitle className="flex items-center gap-2 text-base">
                    <Activity className="size-4 text-muted-foreground" />
                    {text("Current Work (STATE.md)", "当前工作态（STATE.md）")}
                  </DialogTitle>
                  <p className="text-xs text-muted-foreground">
                    {text(
                      "Keep ongoing tasks, blockers, and recent decisions here. Update or clear them as work finishes.",
                      "只保留此刻正在推进的任务、卡点与最新决策；任务完成后直接删改或清空。",
                    )}
                  </p>
                </div>
                <Badge
                  variant={stateDialog.content !== stateDialog.initial ? "secondary" : "outline"}
                >
                  {stateDialog.content !== stateDialog.initial
                    ? text("Unsaved", "未保存")
                    : text(
                        `${stateDialog.content.length} characters`,
                        `${stateDialog.content.length} 字`,
                      )}
                </Badge>
              </div>
              <Textarea
                aria-label={text("Current Work Content", "当前工作态内容")}
                rows={13}
                spellCheck={false}
                className="font-mono text-xs leading-relaxed"
                disabled={stateDialog.loading || stateBusy}
                value={stateDialog.content}
                onChange={(e) =>
                  setStateDialog((prev) => (prev ? { ...prev, content: e.target.value } : null))
                }
              />
              {stateError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {stateError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 pt-1">
                <div>
                  {stateDialog.exists ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      disabled={stateBusy}
                      onClick={() => void handleClearWorkingState()}
                    >
                      <Trash2 className="size-3.5" />
                      {text("Clear Current Work", "清空当前态")}
                    </Button>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={stateBusy}
                    onClick={() => setStateDialog(null)}
                  >
                    {text("Close", "关闭")}
                  </Button>
                  <Button
                    type="button"
                    disabled={stateDialog.loading || stateBusy}
                    onClick={() => void handleSaveWorkingState()}
                  >
                    {stateBusy
                      ? text("Saving…", "保存中…")
                      : text("Save STATE.md", "保存 STATE.md")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
