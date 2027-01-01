import { useEffect, useState } from "react";
import { ArrowLeft, FileText, Folder, Plus } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Badge } from "~/components/ui/badge";
import { type Bot, messageOf, request } from "./client";
import { useYotileText } from "./i18n";

type Entry = { name: string; kind: "directory" | "file" | "link"; managed: boolean };
type Document = { content: string; revision: string };

export function Files({ bot }: { bot: Bot }) {
  const { text } = useYotileText();
  const [folder, setFolder] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [version, setVersion] = useState(0);
  const [edit, setEdit] = useState<{
    name: string;
    managed: boolean;
    revision: string | null;
    content: string;
  } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const base = "/" + bot.id;
  const target = (name: string) =>
    base + "/file?path=" + encodeURIComponent(folder ? folder + "/" + name : name);

  useEffect(() => {
    let current = true;
    setEntries([]);
    setError("");
    request<{ entries: Entry[] }>(base + "/files?path=" + encodeURIComponent(folder))
      .then((r) => {
        if (current) setEntries(r.entries);
      })
      .catch((e) => {
        if (current) setError(messageOf(e));
      });
    return () => {
      current = false;
    };
  }, [base, folder, version]);

  async function open(entry: Entry) {
    setError("");
    if (entry.kind === "directory") {
      setFolder(folder ? folder + "/" + entry.name : entry.name);
      return;
    }
    setBusy(true);
    try {
      const doc = await request<Document>(target(entry.name));
      setEdit({ ...doc, name: entry.name, managed: entry.managed });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function save(remove: boolean) {
    if (!edit) return;
    setBusy(true);
    setError("");
    try {
      await request(target(edit.name), remove ? "DELETE" : "PUT", {
        revision: edit.revision,
        content: edit.content,
      });
      setEdit(null);
      setConfirm(false);
      setVersion((n) => n + 1);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-5">
      <div className="space-y-3">
        <header className="flex items-center justify-between gap-3">
          <code className="min-w-0 truncate rounded-md bg-muted/60 px-2 py-1 text-xs text-muted-foreground">
            {bot.dir}
            {folder && "/" + folder}
          </code>
          {!edit && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setError("");
                setEdit({ name: "", revision: null, content: "", managed: false });
              }}
            >
              <Plus className="size-3.5" />
              {text("New File", "新建文件")}
            </Button>
          )}
        </header>

        {error && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        )}

        {edit ? (
          <div className="grid gap-3 rounded-xl border border-border/80 bg-card/95 p-4 shadow-xs">
            <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              {text("File name", "文件名")}
              <Input
                readOnly={edit.revision !== null}
                value={edit.name}
                placeholder={text("e.g. notes.md", "例如 notes.md")}
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              />
            </label>
            <Textarea
              aria-label={text("File contents", "文件内容")}
              rows={14}
              className="font-mono text-xs"
              readOnly={edit.managed}
              value={edit.content}
              onChange={(e) => setEdit({ ...edit, content: e.target.value })}
            />
            {edit.managed && (
              <p className="text-xs text-muted-foreground">
                {text(
                  "Managed file · Edit the source in Settings or Memory.",
                  "受管文件 · 请在「设置」或「记忆」标签页修改源内容。",
                )}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setEdit(null);
                  setConfirm(false);
                  setError("");
                }}
              >
                {text("Back to list", "返回列表")}
              </Button>
              {!edit.managed && (
                <>
                  <Button
                    size="sm"
                    disabled={busy || !edit.name.trim() || edit.name.includes("/")}
                    onClick={() => void save(false)}
                  >
                    {text("Save file", "保存文件")}
                  </Button>
                  {edit.revision && (
                    <Button
                      className="ms-auto"
                      size="sm"
                      variant="ghost-destructive"
                      disabled={busy}
                      onClick={() => (confirm ? void save(true) : setConfirm(true))}
                    >
                      {confirm
                        ? text("Confirm file deletion", "确认删除文件")
                        : text("Delete file", "删除文件")}
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80 bg-card/95 shadow-xs">
            {folder && (
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 px-3.5 py-2.5 text-start text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                onClick={() => setFolder(folder.split("/").slice(0, -1).join("/"))}
              >
                <ArrowLeft className="size-3.5" />
                {text("Parent directory", "上一级")}
              </button>
            )}
            {entries.map((entry) => (
              <button
                type="button"
                key={entry.name}
                disabled={busy || entry.kind === "link"}
                className="flex w-full cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-start text-sm transition-colors hover:bg-muted/50 disabled:cursor-default disabled:opacity-65"
                onClick={() => void open(entry)}
              >
                {entry.kind === "directory" ? (
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {entry.kind === "link" ? (
                  <Badge size="sm" variant="secondary">
                    {text("Symlink", "软链")}
                  </Badge>
                ) : entry.managed ? (
                  <Badge size="sm" variant="secondary">
                    {text("Managed", "受管")}
                  </Badge>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
