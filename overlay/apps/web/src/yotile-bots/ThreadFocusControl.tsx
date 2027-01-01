import { useState } from "react";
import { Check, ChevronDown, Circle, Folder, Sparkles } from "lucide-react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { useManagementAction } from "./ManagementPanels";
import type { SessionTarget } from "./sessions";
import {
  isThreadFocusReadOnly,
  noProjectFocusLabel,
  refreshThreadFocus,
  threadFocusError,
  threadFocusLabel,
  updateThreadFocus,
  type FocusSelection,
  type ThreadFocus,
} from "./threadFocus";
import { BotRequestError } from "./client";
import { useVisibleProjects, type Project } from "./visibleProjects";
import { pickLocale, useYotileText } from "./i18n";

const rowClass =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent focus-visible:bg-accent disabled:opacity-60";
const modes = () =>
  [
    {
      mode: "auto",
      label: pickLocale("Auto", "自动识别"),
      detail: pickLocale("Match projects by chat content", "按聊天内容自动匹配项目"),
      icon: Sparkles,
    },
    {
      mode: "none",
      label: noProjectFocusLabel(),
      detail: pickLocale("Exclude all project context", "不注入任何项目上下文"),
      icon: Circle,
    },
  ] as const;

interface Props {
  botId: string;
  target: SessionTarget;
  readOnlyMessage: string | undefined;
  focus: ThreadFocus | undefined;
  ready: boolean;
}

export function ThreadFocusControl(props: Props) {
  const { result, error: listError } = useVisibleProjects(props.botId);
  const projects = listError
    ? []
    : (result?.projects.filter((project) => project.status !== "archived") ?? []);
  if (result && !listError && projects.length === 0 && props.focus?.mode !== "project") return null;
  return (
    <FocusPopover
      {...props}
      projects={projects}
      loading={!result && !listError}
      listError={listError}
    />
  );
}

interface ProjectOptions {
  projects: Project[];
  loading: boolean;
  listError: string;
}

function FocusPopover(props: Props & ProjectOptions) {
  const { text } = useYotileText();
  const { focus, readOnlyMessage, ready } = props;
  const [open, setOpen] = useState(false);
  const mode = focus?.mode ?? "auto";
  const Icon = mode === "project" ? Folder : mode === "none" ? Circle : Sparkles;
  const label =
    !focus && readOnlyMessage
      ? text("Thread Focus", "项目焦点")
      : threadFocusLabel(focus, !readOnlyMessage);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={label}
        title={label}
        className={cn(
          "inline-flex h-7 min-w-8 max-w-32 items-center gap-1 rounded-full border border-border px-1.5 text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
          focus?.accessible === false && "text-amber-700 dark:text-amber-400",
        )}
      >
        <Icon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown aria-hidden className="size-3 shrink-0 opacity-65" />
      </PopoverTrigger>
      <PopoverPopup
        aria-label={text("Thread Focus", "项目焦点")}
        align="end"
        padding="none"
        className="max-h-[70vh] w-68 overflow-y-auto p-1"
      >
        {open &&
          (readOnlyMessage ? (
            <>
              <p role="alert" className="px-2 py-1.5 text-xs text-destructive">
                {readOnlyMessage}
              </p>
              {ready && (
                <button
                  type="button"
                  className={rowClass}
                  onClick={() => {
                    void refreshThreadFocus(props.botId, props.target.environmentId);
                  }}
                >
                  {text("Refresh thread focus", "刷新项目焦点")}
                </button>
              )}
            </>
          ) : !ready ? (
            <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
              {text("Loading thread focus…", "正在读取项目焦点…")}
            </p>
          ) : (
            <FocusOptions {...props} close={() => setOpen(false)} />
          ))}
      </PopoverPopup>
    </Popover>
  );
}

function FocusOptions({
  botId,
  target,
  focus,
  projects,
  loading,
  listError,
  close,
}: Props & ProjectOptions & { close: () => void }) {
  const { text } = useYotileText();
  const { run, busy, error } = useManagementAction();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const mode = focus?.mode ?? "auto";
  const select = (selection: FocusSelection) =>
    void run(async () => {
      try {
        await updateThreadFocus(botId, target, selection, focus?.version ?? 0);
      } catch (error) {
        setNeedsRefresh(
          isThreadFocusReadOnly(error) ||
            (error instanceof BotRequestError && error.code === "VERSION_CONFLICT"),
        );
        throw new Error(threadFocusError(error));
      }
      close();
    });
  const errorAlert = error && (
    <p role="alert" className="px-2 py-1.5 text-xs text-destructive">
      {error}
    </p>
  );
  if (needsRefresh) {
    return (
      <>
        {errorAlert}
        <button
          type="button"
          className={rowClass}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await refreshThreadFocus(botId, target.environmentId);
              setNeedsRefresh(false);
            })
          }
        >
          {text("Refresh thread focus", "刷新项目焦点")}
        </button>
      </>
    );
  }
  return (
    <>
      {errorAlert}
      {modes().map(({ mode: value, label, detail, icon: Icon }) => (
        <button
          key={value}
          type="button"
          className={rowClass}
          aria-pressed={mode === value}
          disabled={busy}
          onClick={() => select({ mode: value })}
        >
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block">{label}</span>
            <span className="block text-xs text-muted-foreground">{detail}</span>
          </span>
          {mode === value && <Check aria-hidden className="size-4 shrink-0" />}
        </button>
      ))}
      {(projects.length > 0 || loading || Boolean(listError)) && (
        <section
          className="mt-1 border-t border-border pt-1"
          aria-label={text("Select project", "指定项目")}
        >
          <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
            {text("Select project", "指定项目")}
          </h2>
          {listError && (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
              {text("Could not load projects", "无法读取项目列表")}
            </p>
          )}
          {loading && (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
              {text("Loading…", "加载中…")}
            </p>
          )}
          {projects.map((project) => {
            const selected = mode === "project" && focus?.projectId === project.id;
            return (
              <button
                key={project.id}
                type="button"
                className={rowClass}
                aria-pressed={selected}
                disabled={busy}
                onClick={() => select({ mode: "project", projectId: project.id })}
              >
                <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {selected && <Check aria-hidden className="size-4 shrink-0" />}
              </button>
            );
          })}
        </section>
      )}
    </>
  );
}
