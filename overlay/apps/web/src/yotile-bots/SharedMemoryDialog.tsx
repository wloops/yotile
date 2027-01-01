import { useEffect, useState } from "react";
import { Cloud, Globe, Plus } from "lucide-react";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Badge } from "~/components/ui/badge";
import { toastManager } from "~/components/ui/toast";
import {
  type SharedMemory,
  type Space,
  BotRequestError,
  createSpace,
  deleteSpace,
  getSharedMemory,
  getSpace,
  messageOf,
  refreshBots,
  saveSharedMemory,
  saveSpace,
  useBots,
} from "./client";
import { refreshRooms } from "./rooms";
import { useYotileText } from "./i18n";

function draftFrom(doc: SharedMemory | Space | null) {
  const space = doc && "id" in doc ? doc : null;
  return {
    doc,
    content: doc?.content ?? "",
    name: space?.name ?? "",
    color: space?.color ?? "#6366f1",
    order: space ? String(space.order) : "",
  };
}

type Draft = ReturnType<typeof draftFrom>;
const emptyDraft = draftFrom(null);
const spaceFrom = (doc: Draft["doc"]) => (doc && "id" in doc ? doc : null);

function isDirty(draft: Draft) {
  const saved = draftFrom(draft.doc);
  return (
    draft.content !== saved.content ||
    draft.name.trim() !== saved.name ||
    draft.color !== saved.color ||
    draft.order !== saved.order
  );
}

type TabError = { message: string; conflict?: boolean };

export function SharedMemoryDialog({
  open,
  onOpenChange,
  initialSpaceId = null,
  onOpenSync,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSpaceId?: string | null;
  onOpenSync?: () => void;
}) {
  return open ? (
    <SharedMemoryEditor
      key={initialSpaceId ?? "global"}
      initialSpaceId={initialSpaceId}
      close={() => onOpenChange(false)}
      onOpenSync={onOpenSync}
    />
  ) : null;
}

function SharedMemoryEditor({
  initialSpaceId,
  close,
  onOpenSync,
}: {
  initialSpaceId: string | null;
  close: () => void;
  onOpenSync?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const { root, spaces } = useBots();
  const [selected, setSelected] = useState(initialSpaceId);
  const [drafts, setDrafts] = useState<Partial<Record<string, Draft>>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, TabError>>>({});
  const creating = selected === "new";
  const tab = selected ?? "global";
  const draft = drafts[tab];
  const { doc, content, name, color, order } = draft ?? emptyDraft;
  const space = spaceFrom(doc);
  const missing = Boolean(
    root && selected && !creating && !spaces.some(({ id }) => id === selected),
  );
  const removedDrafts = root
    ? Object.values(drafts).flatMap((item) => {
        const original = item && spaceFrom(item.doc);
        return item && original && isDirty(item) && !spaces.some(({ id }) => id === original.id)
          ? [
              {
                id: original.id,
                name: original.name + text(" (deleted)", "（已删除）"),
                color: null,
              },
            ]
          : [];
      })
    : [];
  const error = errors[tab];
  const loading = !creating && !draft && !error;

  function setTabError(next: TabError | undefined) {
    setErrors((prior) => ({ ...prior, [tab]: next }));
  }

  function edit(field: "content" | "name" | "color" | "order", value: string) {
    setDrafts((prior) => ({ ...prior, [tab]: { ...(prior[tab] ?? emptyDraft), [field]: value } }));
  }

  useEffect(() => {
    if (creating || missing || draft) return;
    let active = true;
    void (selected ? getSpace(selected) : getSharedMemory())
      .then((next) => {
        if (active) {
          setDrafts((prior) => ({ ...prior, [tab]: draftFrom(next) }));
          setErrors((prior) => ({ ...prior, [tab]: undefined }));
        }
      })
      .catch((e) => {
        if (active) setErrors((prior) => ({ ...prior, [tab]: { message: messageOf(e) } }));
      });
    return () => {
      active = false;
    };
  }, [selected, creating, missing, tab, draft]);

  const dirty = draft ? isDirty(draft) : false;
  const validOrder = order === "" ? creating : Number.isFinite(Number(order));
  const canSave =
    !error?.conflict &&
    (creating || (dirty && doc)) &&
    (!selected || (Boolean(name.trim()) && validOrder));

  function reportWriteError(e: unknown) {
    setTabError({
      message: messageOf(e),
      conflict: e instanceof BotRequestError && e.status === 409 && !creating,
    });
    if (space && e instanceof BotRequestError && e.status === 404) void refreshBots();
  }

  async function reload() {
    setBusy(true);
    try {
      const latest = selected ? await getSpace(selected) : await getSharedMemory();
      setDrafts((prior) => ({ ...prior, [tab]: draftFrom(latest) }));
      setTabError(undefined);
    } catch (e) {
      setTabError({ message: messageOf(e), conflict: true });
      if (space && e instanceof BotRequestError && e.status === 404) void refreshBots();
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setTabError(undefined);
    try {
      if (creating) {
        const created = await createSpace({
          name,
          color,
          content,
          ...(order !== "" ? { order: Number(order) } : {}),
        });
        await refreshBots();
        setDrafts((prior) => ({ ...prior, new: undefined, [created.id]: draftFrom(created) }));
        setSelected(created.id);
        toastManager.add({ type: "success", title: text("Space created", "领域已创建") });
      } else if (space) {
        const saved = await saveSpace(space.id, {
          name,
          color,
          order: Number(order),
          content,
          revision: space.revision,
        });
        setDrafts((prior) => ({ ...prior, [tab]: draftFrom(saved) }));
        await refreshBots();
        toastManager.add({ type: "success", title: text("Space saved", "领域已保存") });
      } else if (doc) {
        const saved = await saveSharedMemory({ content, revision: doc.revision });
        setDrafts((prior) => ({ ...prior, [tab]: draftFrom(saved) }));
        await refreshBots();
        toastManager.add({
          type: "success",
          title: text("Global shared memory saved", "全局共享记忆已保存"),
        });
        if (!Object.entries(drafts).some(([id, item]) => id !== tab && item && isDirty(item)))
          close();
      }
    } catch (e) {
      reportWriteError(e);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!space || missing) return;
    setBusy(true);
    setConfirm(false);
    setTabError(undefined);
    try {
      await deleteSpace(space.id, space.revision);
      await Promise.all([refreshBots(), refreshRooms()]);
      setDrafts((prior) => ({ ...prior, [tab]: undefined }));
      setSelected(null);
      toastManager.add({ type: "success", title: text("Space deleted", "领域已删除") });
    } catch (e) {
      reportWriteError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) close();
      }}
    >
      <DialogPopup className="max-h-[88vh] max-w-2xl overflow-y-auto p-5">
        <div className="grid gap-4">
          <div className="flex items-start justify-between gap-3">
            <DialogTitle className="flex items-center gap-2">
              <Globe className="size-4 text-muted-foreground" />
              {text("Shared Memory & Spaces", "共享记忆与领域")}
            </DialogTitle>
            <div className="flex items-center gap-2">
              {onOpenSync && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={text("Sync settings", "多机同步设置")}
                  title={text("Sync settings", "多机同步设置")}
                  disabled={busy}
                  onClick={onOpenSync}
                >
                  <Cloud className="size-3.5" />
                </Button>
              )}
              <Badge variant={dirty ? "secondary" : "outline"}>
                {dirty ? text("Unsaved", "未保存") : content.length + text(" characters", " 字")}
              </Badge>
            </div>
          </div>
          <div
            role="group"
            aria-label={text("Select shared memory", "选择共享记忆")}
            className="flex flex-wrap gap-1"
          >
            {[
              { id: null, name: text("Global (SHARED.md)", "全局 (SHARED.md)"), color: null },
              ...spaces,
              ...removedDrafts,
            ].map((item) => (
              <Button
                key={item.id ?? "global"}
                type="button"
                size="xs"
                variant={selected === item.id ? "secondary" : "ghost"}
                aria-pressed={selected === item.id}
                disabled={busy}
                onClick={() => setSelected(item.id)}
              >
                {item.color && (
                  <span
                    aria-hidden
                    className="size-2 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                )}
                {item.name}
              </Button>
            ))}
            <Button
              type="button"
              size="xs"
              variant={creating ? "secondary" : "ghost"}
              aria-pressed={creating}
              disabled={busy}
              onClick={() => setSelected("new")}
            >
              <Plus className="size-3" /> {text("New Space", "新建领域")}
            </Button>
          </div>
          {missing ? (
            <div className="grid gap-2">
              <p role="status" className="text-sm">
                {text(
                  "This space no longer exists. Select Global or create a space.",
                  "此领域已不存在。请选择全局或新建领域。",
                )}
              </p>
              {dirty && (
                <label className="grid gap-1 text-xs">
                  {text("Deleted space draft (copyable)", "已删除领域的草稿（可复制）")}
                  <Textarea readOnly value={content} rows={12} className="font-mono text-xs" />
                </label>
              )}
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={close}
                className="justify-self-end"
              >
                {text("Close", "关闭")}
              </Button>
            </div>
          ) : (
            <>
              {selected && (space || creating) ? (
                <div className="grid grid-cols-[minmax(0,1fr)_auto_6rem] items-end gap-2">
                  <label className="grid gap-1 text-xs">
                    {text("Space name", "领域名称")}
                    <Input
                      value={name}
                      disabled={busy}
                      onChange={(e) => edit("name", e.target.value)}
                    />
                  </label>
                  <label className="grid gap-1 text-xs">
                    {text("Color", "颜色")}
                    <Input
                      type="color"
                      className="w-12 p-1"
                      value={color}
                      disabled={busy}
                      onChange={(e) => edit("color", e.target.value)}
                    />
                  </label>
                  <label className="grid gap-1 text-xs">
                    {text("Order", "顺序")}
                    <Input
                      type="number"
                      step="any"
                      placeholder={text("Last", "末尾")}
                      value={order}
                      disabled={busy}
                      onChange={(e) => edit("order", e.target.value)}
                    />
                  </label>
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {selected
                  ? text(
                      "Included in the context of Bots in this space and synced across devices via Git.",
                      "自动注入本领域 Bot 的上下文，并随 Git 多机同步。",
                    )
                  : text(
                      "Included in all Bot contexts and synced across devices via Git.",
                      "自动注入所有 Bot 的上下文，并随 Git 多机同步。",
                    )}
              </p>
              {doc?.path && (
                <code className="truncate rounded-md bg-muted/60 px-2.5 py-1 text-[11px] text-muted-foreground">
                  {doc.path}
                </code>
              )}
              <Textarea
                aria-label={
                  selected
                    ? text("Space shared memory", "领域共享记忆内容")
                    : text("Global shared memory", "全局共享记忆内容")
                }
                rows={selected ? 12 : 16}
                disabled={loading || busy || (!doc && !creating)}
                spellCheck={false}
                className="font-mono text-xs leading-relaxed"
                placeholder={
                  loading
                    ? text("Reading SHARED.md…", "正在读取 SHARED.md…")
                    : text("# Background and collaboration guidelines", "# 背景与协作约定")
                }
                value={content}
                onChange={(e) => edit("content", e.target.value)}
              />
              {error ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {error.message}
                  {error.conflict &&
                    text(
                      " Reloading will replace this draft with the latest version.",
                      " 重新加载会用最新版本替换本页草稿。",
                    )}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 pt-1">
                {space && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy || loading || error?.conflict}
                    onClick={() => setConfirm(true)}
                    className="mr-auto text-destructive-foreground hover:text-destructive-foreground"
                  >
                    {text("Delete space", "删除领域")}
                  </Button>
                )}
                <Button type="button" variant="ghost" disabled={busy} onClick={close}>
                  {text("Close", "关闭")}
                </Button>
                {error?.conflict && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void reload()}
                  >
                    {text("Reload latest version", "重新加载最新版本")}
                  </Button>
                )}
                <Button
                  type="button"
                  disabled={loading || busy || !canSave}
                  onClick={() => void save()}
                >
                  {busy
                    ? text("Working…", "处理中…")
                    : creating
                      ? text("Create space", "创建领域")
                      : selected
                        ? text("Save space", "保存领域")
                        : text("Save and sync to all Bots", "保存并同步全员")}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogPopup>
      <AlertDialog open={confirm && !missing} onOpenChange={setConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {text(`Delete “${space?.name}”?`, `删除「${space?.name}」？`)}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {text(
                "This deletes the space’s shared memory and unassigns its Bots and rooms. The Bots and rooms remain available.",
                "领域的共享记忆将被删除。不会删除 Bot 和群聊，仅解除归属。",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              {text("Cancel", "取消")}
            </Button>
            <Button variant="destructive" onClick={() => void remove()}>
              {text("Confirm deletion", "确认删除")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </Dialog>
  );
}
