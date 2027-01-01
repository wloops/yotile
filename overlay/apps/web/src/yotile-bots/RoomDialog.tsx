import { useMemo, useState } from "react";
import { Archive, ArchiveRestore, Check, Trash2 } from "lucide-react";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { type BotSummary, messageOf, useBots } from "./client";
import { Avatar } from "./BotIdentity";
import { SpaceSelect } from "./SettingsPanel";
import { groupBySpace } from "./spaces";
import { RoomAvatar } from "./RoomAvatar";
import {
  ROOM_MODE_LABELS,
  type RoomDetail,
  type RoomMode,
  type RoomSummary,
  createRoom,
  deleteRoom,
  updateRoom,
} from "./rooms";
import { useYotileText } from "./i18n";

const HANDOFF_OPTIONS = [0, 2, 4, 6, 8, 12] as const;

export function RoomDialog({
  bots,
  room,
  preselectBotIds,
  initialSpaceId = null,
  initialConfirmDelete = false,
  close,
  saved,
  deleted,
}: {
  bots: ReadonlyArray<BotSummary>;
  room?: RoomSummary;
  preselectBotIds?: ReadonlyArray<string>;
  initialSpaceId?: string | null;
  initialConfirmDelete?: boolean;
  close: () => void;
  saved?: (room: RoomDetail) => void;
  deleted?: () => void;
}) {
  const { text } = useYotileText();
  const { spaces } = useBots();
  const isEdit = Boolean(room);
  const [spaceId, setSpaceId] = useState(room ? (room.spaceId ?? null) : initialSpaceId);
  const [name, setName] = useState(room?.name ?? "");
  const [description, setDescription] = useState(room?.description ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(() => {
    if (room) return [...room.memberBotIds];
    if (preselectBotIds?.length) return [...preselectBotIds];
    const defaults = initialSpaceId ? bots.filter((bot) => bot.spaceId === initialSpaceId) : bots;
    return defaults.slice(0, 2).map((b) => b.id);
  });
  const [mode, setMode] = useState<RoomMode>(room?.mode ?? "smart");
  const [leadBotId, setLeadBotId] = useState<string | null>(room?.leadBotId ?? null);
  const [maxAutoHandoffs, setMaxAutoHandoffs] = useState<number>(room?.maxAutoHandoffs ?? 6);
  const [confirmDelete, setConfirmDelete] = useState(initialConfirmDelete);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const selectedMembers = useMemo(() => {
    const byId = new Map(bots.map((b) => [b.id, b]));
    return memberIds.map((id) => byId.get(id)).filter((b): b is BotSummary => Boolean(b));
  }, [bots, memberIds]);

  const effectiveLeadId =
    mode === "lead"
      ? leadBotId && memberIds.includes(leadBotId)
        ? leadBotId
        : (memberIds[0] ?? null)
      : null;

  function toggleMember(botId: string) {
    setMemberIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  }

  function renderMember(bot: BotSummary) {
    const selected = memberIds.includes(bot.id);
    return (
      <button
        key={bot.id}
        type="button"
        aria-pressed={selected}
        onClick={() => toggleMember(bot.id)}
        className={cn(
          "flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
          selected ? "bg-background ring-1 ring-primary/60 shadow-xs" : "hover:bg-background/60",
        )}
      >
        <Avatar
          appearance={bot.avatarAppearance}
          icon={bot.icon}
          color={bot.color}
          seed={bot.id}
          size={26}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium text-foreground">{bot.name}</span>
          <span className="block truncate text-[10px] text-muted-foreground">
            {[
              bot.projects.length
                ? bot.projects.map((p) => p.name).join(" / ")
                : text("General Bot", "通用 Bot"),
              bot.defaultModel?.model ? bot.defaultModel.model.split("/").at(-1) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <span
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-full border",
            selected ? "border-primary bg-primary text-primary-foreground" : "border-border",
          )}
        >
          {selected ? <Check className="size-2.5" /> : null}
        </span>
      </button>
    );
  }

  async function submit() {
    if (memberIds.length === 0) {
      setError(text("Select at least one Bot.", "请至少选择 1 位负责人 Bot"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = room
        ? await updateRoom(room.id, {
            revision: room.revision,
            name: name.trim(),
            description: description.trim(),
            ...(spaces.length
              ? { spaceId: spaces.some((space) => space.id === spaceId) ? spaceId : null }
              : {}),
            memberBotIds: memberIds,
            mode,
            leadBotId: effectiveLeadId,
            maxAutoHandoffs,
          })
        : await createRoom({
            name: name.trim(),
            description: description.trim(),
            ...(spaces.length
              ? { spaceId: spaces.some((space) => space.id === spaceId) ? spaceId : null }
              : {}),
            memberBotIds: memberIds,
            mode,
            leadBotId: effectiveLeadId,
            maxAutoHandoffs,
          });
      saved?.(result);
      close();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchive() {
    if (!room || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await updateRoom(room.id, {
        revision: room.revision,
        archived: !room.archived,
      });
      saved?.(result);
      close();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!room || busy) return;
    setBusy(true);
    setError("");
    try {
      await deleteRoom(room.id);
      close();
      deleted?.();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-h-[88vh] max-w-lg overflow-y-auto p-5">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="flex items-center gap-3.5">
            <RoomAvatar members={selectedMembers} size={50} />
            <div className="min-w-0">
              <DialogTitle>
                {isEdit
                  ? text("Room settings", "群聊设置")
                  : text("New Collaboration Room", "新建跨项目协作群")}
              </DialogTitle>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {text(
                  "Bring project leads together to align interfaces, coordinate handoffs, and investigate bugs.",
                  "拉多位项目负责人同群对齐接口、上下游交接与联合查 Bug",
                )}
              </p>
            </div>
          </div>

          <label className="grid gap-1.5 text-sm font-medium">
            {text("Room name (defaults to member names)", "群名称（留空自动按成员命名）")}
            <Input
              autoFocus={!isEdit}
              maxLength={100}
              placeholder={text(
                "e.g. API integration or release triage",
                "例如：手机出库页联调、产研排障群",
              )}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="grid gap-1.5 text-sm font-medium">
            {text("Room goal or context (optional)", "群目标 / 联调背景（可选）")}
            <Textarea
              rows={2}
              maxLength={2000}
              placeholder={text(
                "Describe the shared goal or integration context. All members will receive it…",
                "写明本群负责的跨项目主线或本次联调目标，会自动同步给每位入群负责人…",
              )}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <SpaceSelect spaces={spaces} value={spaceId} onChange={setSpaceId} />

          <div className="grid gap-1.5">
            <div className="flex items-center justify-between text-sm font-medium">
              <span>{text("Choose members", "选择入群成员")}</span>
              <span className="text-xs font-normal text-muted-foreground">
                {text(`Selected ${memberIds.length}`, `已选 ${memberIds.length} 位`)}
              </span>
            </div>
            {bots.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border/70 p-3 text-xs text-muted-foreground">
                {text(
                  "Create a Bot before adding members to a room.",
                  "还没有可用 Bot，请先创建至少一个 Bot。",
                )}
              </p>
            ) : (
              <div className="grid max-h-48 grid-cols-1 gap-1 overflow-y-auto rounded-xl border border-border/70 bg-muted/20 p-2 sm:grid-cols-2">
                {spaces.length
                  ? groupBySpace(bots, spaces).map(({ space, items }) => (
                      <div
                        key={space.id}
                        role="group"
                        aria-label={space.name}
                        className="col-span-full grid gap-1 sm:grid-cols-2"
                      >
                        <div className="col-span-full flex items-center gap-1.5 px-2 py-0.5 text-[11px] text-muted-foreground">
                          <span
                            aria-hidden
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: space.color }}
                          />
                          {space.name}
                        </div>
                        {items.map(renderMember)}
                      </div>
                    ))
                  : bots.map(renderMember)}
              </div>
            )}
          </div>

          <div className="grid gap-1.5">
            <span className="text-sm font-medium">
              {text("How to respond without an @mention", "未 @ 任何人时的响应方式")}
            </span>
            <div className="grid gap-1.5">
              {(["smart", "mention", "lead"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={mode === item}
                  onClick={() => setMode(item)}
                  className={cn(
                    "flex cursor-pointer flex-col gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
                    mode === item
                      ? "border-primary/70 bg-primary/5"
                      : "border-border/70 hover:bg-muted/40",
                  )}
                >
                  <span className="text-xs font-medium text-foreground">
                    {ROOM_MODE_LABELS[item].label}
                    {item === "smart" ? text(" (recommended)", "（推荐）") : ""}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {ROOM_MODE_LABELS[item].hint}
                  </span>
                </button>
              ))}
            </div>
            {mode === "lead" && selectedMembers.length > 0 ? (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/35 p-2">
                <span className="text-xs text-muted-foreground">
                  {text("Coordinator: ", "统筹成员：")}
                </span>
                {selectedMembers.map((bot) => (
                  <button
                    key={bot.id}
                    type="button"
                    onClick={() => setLeadBotId(bot.id)}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors",
                      effectiveLeadId === bot.id
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border/70 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Avatar
                      appearance={bot.avatarAppearance}
                      icon={bot.icon}
                      color={bot.color}
                      seed={bot.id}
                      size={14}
                    />
                    {bot.name}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
            <div>
              <div className="text-xs font-medium text-foreground">
                {text("Automatic Bot handoff limit", "Bot 互 @ 自动接力上限")}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {text(
                  "When the limit is reached, handoffs pause until you confirm.",
                  "达到上限后自动暂停，等你确认再继续",
                )}
              </div>
            </div>
            <div className="flex items-center gap-1">
              {HANDOFF_OPTIONS.map((count) => (
                <button
                  key={count}
                  type="button"
                  onClick={() => setMaxAutoHandoffs(count)}
                  className={cn(
                    "cursor-pointer rounded-md px-2 py-1 text-xs tabular-nums transition-colors",
                    maxAutoHandoffs === count
                      ? "bg-primary font-medium text-primary-foreground"
                      : "bg-background text-muted-foreground hover:text-foreground",
                  )}
                >
                  {count === 0 ? text("Off", "关闭") : text(`${count} rounds`, `${count} 轮`)}
                </button>
              ))}
            </div>
          </div>

          {error ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {isEdit && room ? (
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void toggleArchive()}
                >
                  {room.archived ? (
                    <>
                      <ArchiveRestore className="size-3.5" />
                      {text("Unarchive", "取消归档")}
                    </>
                  ) : (
                    <>
                      <Archive className="size-3.5" />
                      {text("Archive room", "归档群聊")}
                    </>
                  )}
                </Button>
                {confirmDelete ? (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={busy}
                    onClick={() => void remove()}
                  >
                    {text("Confirm deletion", "确认删除")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    className="text-destructive-foreground hover:text-destructive-foreground"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 className="size-3.5" />
                    {text("Delete", "删除")}
                  </Button>
                )}
              </div>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" disabled={busy} onClick={close}>
                {text("Cancel", "取消")}
              </Button>
              <Button type="submit" disabled={busy || memberIds.length === 0}>
                {busy
                  ? text("Saving…", "保存中…")
                  : isEdit
                    ? text("Save changes", "保存修改")
                    : text("Create room", "创建群聊")}
              </Button>
            </div>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
