import { useEffect, useState } from "react";
import { CalendarDays, Plus, Trash2, Users } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import {
  type DailyNoteSummary,
  type PersonSummary,
  deleteDailyNote,
  deletePersonProfile,
  getDailyNote,
  getPersonProfile,
  messageOf,
  saveDailyNote,
  savePersonProfile,
} from "./client";
import { useYotileText } from "./i18n";

const INITIAL_NOTES_SHOWN = 5;

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function MemoryNotesAndPeople({
  botId,
  today,
  yesterday,
  notes,
  people,
  onChanged,
  openNoteDate,
  onClearOpenNote,
  openPersonName,
  onClearOpenPerson,
}: {
  botId: string;
  today: string;
  yesterday: string;
  notes: DailyNoteSummary[];
  people: PersonSummary[];
  onChanged: () => void;
  openNoteDate?: string | null;
  onClearOpenNote?: () => void;
  openPersonName?: string | null;
  onClearOpenPerson?: () => void;
}) {
  const { text } = useYotileText();
  const [showAllNotes, setShowAllNotes] = useState(false);

  // Daily note modal state
  const [noteDialog, setNoteDialog] = useState<{
    date: string;
    content: string;
    initial: string;
    revision: string | null;
    exists: boolean;
    loading: boolean;
  } | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteConfirmDelete, setNoteConfirmDelete] = useState(false);
  const [noteError, setNoteError] = useState("");

  // Person modal state
  const [creatingPerson, setCreatingPerson] = useState(false);
  const [newPersonName, setNewPersonName] = useState("");
  const [personDialog, setPersonDialog] = useState<{
    name: string;
    content: string;
    initial: string;
    revision: string | null;
    exists: boolean;
    loading: boolean;
  } | null>(null);
  const [personBusy, setPersonBusy] = useState(false);
  const [personConfirmDelete, setPersonConfirmDelete] = useState(false);
  const [personError, setPersonError] = useState("");

  async function openNote(date: string, optional = false) {
    setNoteError("");
    setNoteConfirmDelete(false);
    setNoteDialog({
      date,
      content: "",
      initial: "",
      revision: null,
      exists: false,
      loading: true,
    });
    try {
      const doc = await getDailyNote(botId, date, optional);
      const initialContent = doc.exists ? doc.content : `# ${date}\n\n- `;
      setNoteDialog({
        date: doc.date,
        content: initialContent,
        initial: doc.exists ? doc.content : "",
        revision: doc.revision,
        exists: doc.exists,
        loading: false,
      });
    } catch (e) {
      setNoteError(messageOf(e));
      setNoteDialog((prev) => (prev ? { ...prev, loading: false } : null));
    }
  }

  async function openPerson(name: string, optional = false) {
    const clean = name.trim();
    if (!clean) return;
    setPersonError("");
    setPersonConfirmDelete(false);
    setPersonDialog({
      name: clean,
      content: "",
      initial: "",
      revision: null,
      exists: false,
      loading: true,
    });
    try {
      const doc = await getPersonProfile(botId, clean, optional);
      const initialContent = doc.exists
        ? doc.content
        : text(
            `# ${clean}

- Role or relationship:
- Preferences and notes:
`,
            `# ${clean}\n\n- 角色/关系：\n- 偏好与注意事项：\n`,
          );
      setPersonDialog({
        name: doc.name,
        content: initialContent,
        initial: doc.exists ? doc.content : "",
        revision: doc.revision,
        exists: doc.exists,
        loading: false,
      });
    } catch (e) {
      setPersonError(messageOf(e));
      setPersonDialog((prev) => (prev ? { ...prev, loading: false } : null));
    }
  }

  useEffect(() => {
    if (!openNoteDate) return;
    void openNote(openNoteDate, true);
    onClearOpenNote?.();
  }, [openNoteDate]);

  useEffect(() => {
    if (!openPersonName) return;
    void openPerson(openPersonName, true);
    onClearOpenPerson?.();
  }, [openPersonName]);

  async function handleSaveNote() {
    if (!noteDialog) return;
    setNoteBusy(true);
    setNoteError("");
    try {
      await saveDailyNote(botId, noteDialog.date, {
        content: noteDialog.content,
        revision: noteDialog.revision,
      });
      toastManager.add({
        type: "success",
        title: text(`Daily note saved for ${noteDialog.date}`, `已保存每日笔记 ${noteDialog.date}`),
      });
      setNoteDialog(null);
      onChanged();
    } catch (e) {
      setNoteError(messageOf(e));
    } finally {
      setNoteBusy(false);
    }
  }

  async function handleDeleteNote() {
    if (!noteDialog) return;
    setNoteBusy(true);
    setNoteError("");
    try {
      await deleteDailyNote(botId, noteDialog.date, noteDialog.revision);
      toastManager.add({
        type: "success",
        title: text(
          `Daily note deleted for ${noteDialog.date}`,
          `已删除每日笔记 ${noteDialog.date}`,
        ),
      });
      setNoteDialog(null);
      setNoteConfirmDelete(false);
      onChanged();
    } catch (e) {
      setNoteError(messageOf(e));
    } finally {
      setNoteBusy(false);
    }
  }

  async function handleSavePerson() {
    if (!personDialog) return;
    setPersonBusy(true);
    setPersonError("");
    try {
      await savePersonProfile(botId, personDialog.name, {
        content: personDialog.content,
        revision: personDialog.revision,
      });
      toastManager.add({
        type: "success",
        title: text(
          `Profile “${personDialog.name}” saved`,
          `已保存人物档案「${personDialog.name}」`,
        ),
      });
      setPersonDialog(null);
      onChanged();
    } catch (e) {
      setPersonError(messageOf(e));
    } finally {
      setPersonBusy(false);
    }
  }

  async function handleDeletePerson() {
    if (!personDialog) return;
    setPersonBusy(true);
    setPersonError("");
    try {
      await deletePersonProfile(botId, personDialog.name, personDialog.revision);
      toastManager.add({
        type: "success",
        title: text(
          `Profile “${personDialog.name}” deleted`,
          `已删除人物档案「${personDialog.name}」`,
        ),
      });
      setPersonDialog(null);
      setPersonConfirmDelete(false);
      onChanged();
    } catch (e) {
      setPersonError(messageOf(e));
    } finally {
      setPersonBusy(false);
    }
  }

  const visibleNotes = showAllNotes ? notes : notes.slice(0, INITIAL_NOTES_SHOWN);

  return (
    <div className="space-y-5 border-t border-border/70 pt-5">
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CalendarDays className="size-4 text-muted-foreground" />
            <h4 className="text-sm font-semibold">{text("Daily Notes", "每日笔记")}</h4>
            <span className="text-xs text-muted-foreground">memory/YYYY-MM-DD.md</span>
            <Badge size="sm" variant="secondary">
              {notes.length}
            </Badge>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void openNote(today, true)}
          >
            <Plus className="size-3.5" />
            {text("Today’s Note", "今日笔记")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {text(
            "Today’s note (up to 12k characters) and yesterday’s (up to 6k) are included in the standing context. Older notes are recalled as needed during conversations.",
            "今日（≤12k 字）与昨日（≤6k 字）自动注入常驻上下文；更早的日志不占常驻空间，对话时按需自动召回。",
          )}
        </p>
        {notes.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
            {text(
              "No daily notes yet. Open Today’s Note or ask the Bot to log today’s progress in chat.",
              "还没有每日笔记，点右上角「今日笔记」或在聊天中让 Bot 记录当天进展。",
            )}
          </p>
        ) : (
          <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80 bg-card/70">
            {visibleNotes.map((note) => {
              const isToday = note.date === today;
              const isYesterday = note.date === yesterday;
              return (
                <button
                  type="button"
                  key={note.date}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-start text-sm transition-colors hover:bg-muted/50"
                  onClick={() => void openNote(note.date)}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-xs font-medium text-foreground">
                      {note.date}
                    </span>
                    {isToday ? (
                      <Badge size="sm" variant="success">
                        {text("Today · In Context", "今日 · 已注入")}
                      </Badge>
                    ) : isYesterday ? (
                      <Badge size="sm" variant="info">
                        {text("Yesterday · In Context", "昨日 · 已注入")}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {formatBytes(note.size)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {!showAllNotes && notes.length > INITIAL_NOTES_SHOWN ? (
          <Button type="button" size="xs" variant="ghost" onClick={() => setShowAllNotes(true)}>
            {text("Show All (", "展开全部（")}
            {notes.length} {text(")", " 篇）")}
          </Button>
        ) : null}
      </section>

      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-muted-foreground" />
            <h4 className="text-sm font-semibold">
              {text("People & Entities", "人物 / 对象档案")}
            </h4>
            <span className="text-xs text-muted-foreground">
              {text("people/<name>.md", "people/<名称>.md")}
            </span>
            <Badge size="sm" variant="secondary">
              {people.length}
            </Badge>
          </div>
          {!creatingPerson ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setCreatingPerson(true)}
            >
              <Plus className="size-3.5" />
              {text("New Profile", "新建档案")}
            </Button>
          ) : null}
        </div>
        {creatingPerson ? (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = newPersonName.trim();
              if (!clean) return;
              setCreatingPerson(false);
              setNewPersonName("");
              void openPerson(clean, true);
            }}
          >
            <Input
              autoFocus
              value={newPersonName}
              maxLength={120}
              placeholder={text(
                "Enter a contact, supplier, or collaborator name",
                "输入联系人、供应商或协作者名称",
              )}
              onChange={(e) => setNewPersonName(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={!newPersonName.trim()}>
              {text("Open", "打开")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setCreatingPerson(false);
                setNewPersonName("");
              }}
            >
              {text("Cancel", "取消")}
            </Button>
          </form>
        ) : null}
        {people.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
            {text(
              "No profiles yet. Use profiles to track communication preferences and agreements with suppliers, colleagues, and customers.",
              "还没有人物/对象档案。适合独立记录供应商、同事、客户的沟通偏好与合作约定，避免混在杂项记忆里。",
            )}
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {people.map((person) => (
              <button
                type="button"
                key={person.name}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/80 bg-card/70 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
                onClick={() => void openPerson(person.name)}
              >
                <span>{person.name}</span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {formatBytes(person.size)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      <Dialog
        open={Boolean(noteDialog)}
        onOpenChange={(open) => {
          if (!open && !noteBusy) {
            setNoteDialog(null);
            setNoteConfirmDelete(false);
          }
        }}
      >
        <DialogPopup className="max-w-2xl p-5">
          {noteDialog ? (
            <div className="grid gap-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <DialogTitle className="flex items-center gap-2 font-mono text-base">
                    <CalendarDays className="size-4 text-muted-foreground" />
                    memory/{noteDialog.date}.md
                  </DialogTitle>
                  <p className="text-xs text-muted-foreground">
                    {text(
                      "Record daily progress, temporary context, and meeting outcomes. Notes sync across devices via Git after saving.",
                      "按天记录进展、临时上下文与会议结论，保存后自动随 Git 多机同步。",
                    )}
                  </p>
                </div>
                <Badge
                  variant={noteDialog.content !== noteDialog.initial ? "secondary" : "outline"}
                >
                  {noteDialog.content !== noteDialog.initial
                    ? text("Unsaved", "未保存")
                    : text(
                        `${noteDialog.content.length} characters`,
                        `${noteDialog.content.length} 字`,
                      )}
                </Badge>
              </div>
              <Textarea
                aria-label={text("Daily Note Content", "每日笔记内容")}
                rows={15}
                spellCheck={false}
                className="font-mono text-xs leading-relaxed"
                disabled={noteDialog.loading || noteBusy}
                value={noteDialog.content}
                onChange={(e) =>
                  setNoteDialog((prev) => (prev ? { ...prev, content: e.target.value } : null))
                }
              />
              {noteError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {noteError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 pt-1">
                <div>
                  {noteDialog.exists ? (
                    noteConfirmDelete ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={noteBusy}
                          onClick={() => setNoteConfirmDelete(false)}
                        >
                          {text("Cancel", "取消")}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive-outline"
                          disabled={noteBusy}
                          onClick={() => void handleDeleteNote()}
                        >
                          {text("Confirm Deletion", "确认删除")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        disabled={noteBusy}
                        onClick={() => setNoteConfirmDelete(true)}
                      >
                        <Trash2 className="size-3.5" />
                        {text("Delete Note", "删除笔记")}
                      </Button>
                    )
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={noteBusy}
                    onClick={() => setNoteDialog(null)}
                  >
                    {text("Close", "关闭")}
                  </Button>
                  <Button
                    type="button"
                    disabled={noteDialog.loading || noteBusy || !noteDialog.content.trim()}
                    onClick={() => void handleSaveNote()}
                  >
                    {noteBusy ? text("Saving…", "保存中…") : text("Save Note", "保存笔记")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogPopup>
      </Dialog>

      <Dialog
        open={Boolean(personDialog)}
        onOpenChange={(open) => {
          if (!open && !personBusy) {
            setPersonDialog(null);
            setPersonConfirmDelete(false);
          }
        }}
      >
        <DialogPopup className="max-w-2xl p-5">
          {personDialog ? (
            <div className="grid gap-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <DialogTitle className="flex items-center gap-2 text-base">
                    <Users className="size-4 text-muted-foreground" />
                    {text("Profile · ", "人物档案 · ")} {personDialog.name}
                  </DialogTitle>
                  <p className="font-mono text-xs text-muted-foreground">
                    people/{personDialog.name}.md
                  </p>
                </div>
                <Badge
                  variant={personDialog.content !== personDialog.initial ? "secondary" : "outline"}
                >
                  {personDialog.content !== personDialog.initial
                    ? text("Unsaved", "未保存")
                    : text(
                        `${personDialog.content.length} characters`,
                        `${personDialog.content.length} 字`,
                      )}
                </Badge>
              </div>
              <Textarea
                aria-label={text("Profile Content", "人物档案内容")}
                rows={14}
                spellCheck={false}
                className="font-mono text-xs leading-relaxed"
                disabled={personDialog.loading || personBusy}
                value={personDialog.content}
                onChange={(e) =>
                  setPersonDialog((prev) => (prev ? { ...prev, content: e.target.value } : null))
                }
              />
              {personError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {personError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 pt-1">
                <div>
                  {personDialog.exists ? (
                    personConfirmDelete ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={personBusy}
                          onClick={() => setPersonConfirmDelete(false)}
                        >
                          {text("Cancel", "取消")}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive-outline"
                          disabled={personBusy}
                          onClick={() => void handleDeletePerson()}
                        >
                          {text("Confirm Deletion", "确认删除")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        disabled={personBusy}
                        onClick={() => setPersonConfirmDelete(true)}
                      >
                        <Trash2 className="size-3.5" />
                        {text("Delete Profile", "删除档案")}
                      </Button>
                    )
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={personBusy}
                    onClick={() => setPersonDialog(null)}
                  >
                    {text("Close", "关闭")}
                  </Button>
                  <Button
                    type="button"
                    disabled={personDialog.loading || personBusy || !personDialog.content.trim()}
                    onClick={() => void handleSavePerson()}
                  >
                    {personBusy ? text("Saving…", "保存中…") : text("Save Profile", "保存档案")}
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
