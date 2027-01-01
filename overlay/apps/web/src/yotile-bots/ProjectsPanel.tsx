import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Copy,
  FileText,
  FolderGit2,
  GitBranch,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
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
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { Avatar } from "./BotIdentity";
import { ProjectDeliverySettings } from "./ProjectDeliverySettings";
import { resolveAvatarAppearance } from "./avatarAppearance";
import { botRequest, messageOf, triggerSync, useBots } from "./client";
import { forgetProjectContext } from "./contextDelivery";
import { formatLocalDate, readMemory } from "./memory";
import {
  cardClass,
  Confirm,
  ReadStatus,
  SaveError,
  useBotResource,
  useManagementAction,
} from "./ManagementPanels";
import {
  useVisibleProjects,
  type Project,
  type ProjectFields,
  type Resource,
} from "./visibleProjects";
import { pickLocale, useYotileText } from "./i18n";

function lifecycleLabels() {
  return {
    active: pickLocale("Active", "进行中"),
    paused: pickLocale("Paused", "已暂停"),
    archived: pickLocale("Archived", "已归档"),
  } as const;
}
function roleLabels() {
  return {
    owner: pickLocale("Owner", "主责"),
    read: pickLocale("Read-only", "只读"),
    contribute: pickLocale("Contributor", "可贡献"),
  } as const;
}

const endpoint = (id: string) => "/projects/" + encodeURIComponent(id);

function projectFingerprint(fields: ProjectFields) {
  return JSON.stringify({
    name: fields.name.trim(),
    slug: fields.slug.trim(),
    aliases: fields.aliases.map((a) => a.trim()).filter(Boolean),
    description: fields.description,
    spaceId: fields.spaceId,
    ownerBotId: fields.ownerBotId,
    collaborators: fields.collaborators,
    resources: fields.resources,
    status: fields.status,
  });
}

export function ProjectsPanel({ botId, botName }: { botId: string; botName?: string }) {
  const { text } = useYotileText();
  const [selection, select] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [detailVersion, refreshDetail] = useState(0);
  const listing = useVisibleProjects(botId);
  const { storageMode } = useBots();
  if (!listing.result) return <ReadStatus {...listing} />;
  const { projects, writesEnabled, sync } = listing.result;
  const canWrite = writesEnabled && !sync.paused && !sync.conflict;
  const syncNeedsAttention =
    !storageMode &&
    sync.enabled &&
    !sync.paused &&
    !sync.conflict &&
    (sync.state === "error" || sync.lastSyncAt === null);

  const archivedCount = projects.filter((p) => p.status === "archived").length;
  const needle = search.trim().toLocaleLowerCase();
  const visibleProjects = projects.filter((project) => {
    if (!showArchived && project.status === "archived" && project.id !== selection) return false;
    if (!needle) return true;
    return [project.name, project.slug, project.description, ...project.aliases]
      .join(" ")
      .toLocaleLowerCase()
      .includes(needle);
  });

  async function handleQuickSync() {
    if (syncing) return;
    setSyncing(true);
    try {
      await triggerSync();
      listing.reload();
      refreshDetail((value) => value + 1);
      toastManager.add({ type: "success", title: text("Sync complete", "同步完成") });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: text("Sync Failed", "同步失败"),
        description: messageOf(error),
      });
    } finally {
      setSyncing(false);
    }
  }

  // Drill-down: creating a new project replaces the list so the user starts at the top.
  if (selection === "new") {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost-muted"
            size="sm"
            className="-ms-2 h-7 px-2"
            onClick={() => select(null)}
          >
            <ArrowLeft className="size-3.5" />
            {text("Back to Projects", "返回项目列表")}
          </Button>
          <span className="text-xs text-muted-foreground">{text("New Project", "新建项目")}</span>
        </div>
        <ProjectEditor
          botId={botId}
          canWrite={canWrite}
          cancel={() => select(null)}
          saved={(id) => {
            select(id);
            listing.reload();
          }}
        />
      </div>
    );
  }

  // Drill-down: viewing/editing a selected project replaces the list cleanly.
  if (selection) {
    return (
      <ProjectDetails
        key={selection + ":" + detailVersion}
        botId={botId}
        id={selection}
        canWrite={canWrite}
        close={() => select(null)}
        reloadListing={listing.reload}
        onChange={(id) => {
          select(id);
          listing.reload();
          refreshDetail((value) => value + 1);
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className={cardClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{text("Project Memory", "项目记忆")}</h2>
            <Badge size="sm" variant="secondary">
              {projects.length} {text(" projects", " 个项目")}
            </Badge>
            {sync.enabled && (
              <Badge
                size="sm"
                variant={
                  sync.conflict
                    ? "error"
                    : sync.paused || syncNeedsAttention
                      ? "secondary"
                      : "success"
                }
              >
                {sync.conflict
                  ? text("Sync Conflict", "同步冲突")
                  : sync.paused
                    ? text("Sync Paused", "同步暂停")
                    : sync.state === "syncing"
                      ? text("Syncing", "同步中")
                      : sync.state === "error"
                        ? text("Sync Error", "同步异常")
                        : sync.lastSyncAt
                          ? text(
                              `Synced · ${new Date(sync.lastSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
                              `已同步 · ${new Date(sync.lastSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
                            )
                          : text("Pending Sync", "待同步")}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {syncNeedsAttention && (
              <Button
                size="xs"
                variant="outline"
                disabled={syncing}
                onClick={() => void handleQuickSync()}
              >
                <RefreshCw className={cn("size-3", syncing && "animate-spin")} />
                {syncing ? text("Syncing…", "同步中…") : text("Sync Now", "立即同步")}
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                listing.reload();
                refreshDetail((value) => value + 1);
              }}
            >
              <RefreshCw className="size-3" />
              {text("Refresh", "刷新")}
            </Button>
            <Button size="xs" disabled={!canWrite} onClick={() => select("new")}>
              <Plus className="size-3.5" />
              {text("New Project", "新建项目")}
            </Button>
          </div>
        </div>

        {!canWrite && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
            <span role="status" className="flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
              {sync.paused
                ? text(
                    "Sync is paused for migration. Project writes are temporarily unavailable.",
                    "迁移维护期间同步已暂停，项目写入暂不可用。",
                  )
                : sync.conflict
                  ? text(
                      "Resolve the sync conflict before writing to projects.",
                      "存在同步冲突，请先解决冲突后再写入项目。",
                    )
                  : text(
                      "Project writes are disabled in the daemon (YOTILE_BOTS_PROJECT_WRITES=1).",
                      "守护进程尚未启用项目写入（YOTILE_BOTS_PROJECT_WRITES=1）。",
                    )}
            </span>
          </div>
        )}

        {sync.conflict && (
          <p
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
          >
            {text("There is a sync conflict.", "存在同步冲突。")}
            {typeof sync.conflict === "object"
              ? " " + sync.conflict.file + " · " + sync.conflict.reason
              : text("Open sync settings to compare both versions.", "请到同步设置核对双方版本。")}
          </p>
        )}

        {(projects.length > 4 || archivedCount > 0) && (
          <div className="flex flex-wrap items-center gap-3">
            {projects.length > 4 && (
              <div className="relative min-w-44 flex-1">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  aria-label={text("Search Projects", "搜索项目")}
                  className="h-8 ps-8 text-xs"
                  placeholder={text(
                    "Filter by project name, short name, or alias",
                    "筛选项目名称、简称或别名",
                  )}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
            )}
            {archivedCount > 0 && (
              <label className="ms-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch size="sm" checked={showArchived} onCheckedChange={setShowArchived} />
                {text(`Show Archived (${archivedCount})`, `显示已归档（${archivedCount}）`)}
              </label>
            )}
          </div>
        )}

        {projects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center">
            <FolderGit2 className="mx-auto mb-2 size-5 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">
              {botName
                ? text(`No projects for “${botName}” yet`, `「${botName}」名下暂无项目`)
                : text("No projects for this Bot yet", "当前助手名下暂无项目")}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {text(
                "This list shows projects the Bot owns or contributes to. Create a project or switch to its owner to see their projects.",
                "这里展示该助手主责或参与协作的项目；可点击上方「新建项目」，或切换到对应业务负责人查看其项目。",
              )}
            </p>
          </div>
        ) : visibleProjects.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
            {text("No matching projects.", "没有匹配的项目。")}
          </p>
        ) : (
          <ul className="grid gap-1.5" aria-label={text("Project List", "项目列表")}>
            {visibleProjects.map((project) => (
              <li key={project.id}>
                <button
                  type="button"
                  onClick={() => select(project.id)}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-xl border border-border/75 bg-background/75 px-3.5 py-2.5 text-start transition-colors outline-none hover:border-border hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {project.name}
                      </span>
                      <Badge
                        size="sm"
                        variant={project.status === "active" ? "success" : "secondary"}
                      >
                        {lifecycleLabels()[project.status]}
                      </Badge>
                      <Badge size="sm" variant="outline">
                        {roleLabels()[project.permission]}
                      </Badge>
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {project.description.trim() || project.slug}
                      {project.resources.length > 0 &&
                        text(
                          ` · ${project.resources.length} resources`,
                          ` · ${project.resources.length} 个资源`,
                        )}
                      {project.collaborators.length > 0 &&
                        text(
                          ` · ${project.collaborators.length} collaborators`,
                          ` · ${project.collaborators.length} 位协作者`,
                        )}
                    </p>
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

type DetailTab = "docs" | "settings" | "bindings";

function ProjectDetails({
  botId,
  id,
  canWrite,
  close,
  reloadListing,
  onChange,
}: {
  botId: string;
  id: string;
  canWrite: boolean;
  close: () => void;
  reloadListing: () => void;
  onChange: (id: string | null) => void;
}) {
  const { text } = useYotileText();
  const data = useBotResource<Project>(botId, endpoint(id));
  const { storageMode } = useBots();
  const [section, setSection] = useState<DetailTab>("docs");
  if (!data.result) {
    return (
      <div className="space-y-3">
        <Button
          type="button"
          variant="ghost-muted"
          size="sm"
          className="-ms-2 h-7 px-2"
          onClick={close}
        >
          <ArrowLeft className="size-3.5" />
          {text("Back to Projects", "返回项目列表")}
        </Button>
        <ReadStatus {...data} />
      </div>
    );
  }
  const project = data.result;
  const editable = canWrite && project.status !== "archived";
  const hasGitBindings =
    project.permission === "owner" && project.resources.some((r) => r.type === "git");

  const sections: Array<readonly [DetailTab, string, typeof FileText]> = [
    ["docs", text("Project Documents", "项目文档"), FileText],
    ["settings", text("Project Settings", "项目设置"), Settings2],
    ...(hasGitBindings
      ? ([["bindings", text("Local Repository Binding", "本机仓库绑定"), GitBranch]] as const)
      : []),
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost-muted"
          size="sm"
          className="-ms-2 h-7 px-2"
          onClick={close}
        >
          <ArrowLeft className="size-3.5" />
          {text("Back to Projects", "返回项目列表")}
        </Button>
        <button
          type="button"
          title={text("Copy Project ID", "复制项目 ID")}
          onClick={() => {
            void navigator.clipboard?.writeText(project.id);
            toastManager.add({
              type: "success",
              title: text("Project ID copied", "已复制项目 ID"),
            });
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          <span className="max-w-36 truncate">{project.id}</span>
          <Copy className="size-3 shrink-0" />
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/95 px-4 py-3 shadow-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground">
            <FolderGit2 className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold text-foreground">{project.name}</h2>
              <Badge size="sm" variant={project.status === "active" ? "success" : "secondary"}>
                {lifecycleLabels()[project.status]}
              </Badge>
              <Badge size="sm" variant="outline">
                {roleLabels()[project.permission]}
              </Badge>
            </div>
            {project.description.trim() && (
              <p className="truncate text-xs text-muted-foreground">{project.description.trim()}</p>
            )}
          </div>
        </div>
        <div
          className="flex flex-wrap gap-1 rounded-lg border border-border/70 bg-muted/35 p-0.5"
          role="group"
          aria-label={text("Project Details", "项目详情视图")}
        >
          {sections.map(([key, label, Icon]) => {
            const active = section === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setSection(key)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" />
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {section === "docs" && (
        <ProjectDocuments botId={botId} project={project} canWrite={editable} />
      )}
      {section === "settings" && (
        <>
          <ProjectDeliverySettings
            key={project.revision}
            botId={botId}
            project={project}
            canWrite={editable && storageMode !== "snapshot-follower"}
            saved={() => {
              data.reload();
              reloadListing();
              toastManager.add({
                type: "success",
                title: text("Issue tracker binding saved", "工单平台绑定已保存"),
              });
            }}
          />
          <ProjectEditor
            key={projectFingerprint(project)}
            botId={botId}
            project={project}
            canWrite={canWrite}
            saved={onChange}
          />
        </>
      )}
      {section === "bindings" && hasGitBindings && (
        <ProjectBindings botId={botId} project={project} canWrite={editable} />
      )}
    </div>
  );
}

function ProjectEditor({
  botId,
  project,
  canWrite,
  cancel,
  saved,
}: {
  botId: string;
  project?: Project;
  canWrite: boolean;
  cancel?: () => void;
  saved: (id: string | null) => void;
}) {
  const { text } = useYotileText();
  const { bots, spaces } = useBots();
  const botSpace = bots.find((bot) => bot.id === botId)?.spaceId ?? null;
  const initialDraft = (): ProjectFields =>
    project ?? {
      id: crypto.randomUUID(),
      name: "",
      slug: "",
      aliases: [],
      description: "",
      spaceId: botSpace,
      ownerBotId: botId,
      collaborators: [],
      resources: [],
      status: "active",
    };
  const [draft, setDraft] = useState<ProjectFields>(initialDraft);
  const [access, confirmAccess] = useState(false);
  const [crossSpace, confirmCrossSpace] = useState(false);
  const action = useManagementAction();

  const dirty = !project || projectFingerprint(draft) !== projectFingerprint(project);
  const owner = bots.find((bot) => bot.id === draft.ownerBotId);
  const crossesSpace =
    (owner ? (owner.spaceId ?? null) : draft.spaceId) !== draft.spaceId ||
    draft.collaborators.some((member) => {
      const bot = bots.find((candidate) => candidate.id === member.botId);
      return (
        (bot
          ? (bot.spaceId ?? null)
          : Object.hasOwn(member, "spaceId")
            ? member.spaceId
            : draft.spaceId) !== draft.spaceId
      );
    });
  const accessChanged = project
    ? draft.ownerBotId !== project.ownerBotId ||
      draft.spaceId !== project.spaceId ||
      JSON.stringify(draft.collaborators) !== JSON.stringify(project.collaborators)
    : draft.collaborators.length > 0 || crossesSpace;
  const canEdit = canWrite && (!project || project.permission === "owner");
  const submit =
    canEdit &&
    dirty &&
    Boolean(draft.name.trim()) &&
    (!accessChanged || (access && (!crossesSpace || crossSpace)));

  function update(changes: Partial<ProjectFields>) {
    setDraft((value) => ({ ...value, ...changes }));
    confirmAccess(false);
    confirmCrossSpace(false);
  }

  const availableCollaborators = bots.filter(
    (bot) =>
      bot.id !== draft.ownerBotId && !draft.collaborators.some((member) => member.botId === bot.id),
  );
  const activeSpace = spaces.find((space) => space.id === draft.spaceId);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!submit) return;
        void action.run(async () => {
          const {
            id,
            name,
            slug,
            aliases,
            description,
            spaceId,
            ownerBotId,
            collaborators,
            resources,
            status,
          } = draft;
          const next = await botRequest<Project | { id: string; transferred: true }>(
            botId,
            project ? endpoint(id) : "/projects",
            project ? "PATCH" : "POST",
            {
              botId,
              confirmed: true,
              ...(project ? { revision: project.revision } : {}),
              project: {
                id,
                name: name.trim(),
                slug: slug.trim() || name.trim(),
                aliases: aliases.map((a) => a.trim()).filter(Boolean),
                description,
                spaceId,
                ownerBotId,
                collaborators,
                resources,
                status,
              },
              ...(accessChanged ? { confirmAccess: true } : {}),
              ...(accessChanged && crossesSpace ? { confirmCrossSpace: true } : {}),
            },
          );
          if (accessChanged) forgetProjectContext();
          toastManager.add({
            type: "success",
            title: project
              ? text("Project settings saved", "项目设置已保存")
              : text("Project created", "项目已创建"),
          });
          saved("transferred" in next ? null : next.id);
        });
      }}
    >
      <fieldset disabled={!canEdit || action.busy} className="min-w-0 space-y-4">
        {/* Section 1: Basic Info */}
        <section className={cardClass}>
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold">{text("Basic Information", "基本信息")}</h3>
            <p className="text-xs text-muted-foreground">
              {text(
                "Set the project name, aliases, and space so the Bot can recognize the project and recall its context in chat.",
                "配置项目名称、别名与所属领域，方便对话时自动识别并召回项目上下文。",
              )}
            </p>
          </div>
          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              {text("Name", "名称")}
              <Input
                required
                maxLength={120}
                placeholder={text("Project Name", "项目名称")}
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
              />
            </label>
            <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              {text("Short Name", "简称")}
              <Input
                maxLength={120}
                placeholder={text("Defaults to the project name", "留空则默认与名称一致")}
                value={draft.slug}
                onChange={(event) => update({ slug: event.target.value })}
              />
            </label>
            <div className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              <span>{text("Space", "所属领域")}</span>
              <Select
                value={draft.spaceId ?? "__global__"}
                disabled={!canEdit || action.busy}
                onValueChange={(value) => {
                  if (!value) return;
                  update({ spaceId: value === "__global__" ? null : value });
                }}
              >
                <SelectTrigger aria-label={text("Space", "所属领域")} className="w-full">
                  <SelectValue>
                    {() =>
                      activeSpace ? (
                        <span className="flex items-center gap-2">
                          {activeSpace.color && (
                            <span
                              aria-hidden
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: activeSpace.color }}
                            />
                          )}
                          <span className="truncate">{activeSpace.name}</span>
                        </span>
                      ) : (
                        <span>{text("Global", "全局")}</span>
                      )
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="__global__">{text("Global", "全局")}</SelectItem>
                  {spaces.map((space) => (
                    <SelectItem key={space.id} value={space.id}>
                      <span className="flex items-center gap-2">
                        {space.color && (
                          <span
                            aria-hidden
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: space.color }}
                          />
                        )}
                        <span>{space.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              <span>{text("Status", "状态")}</span>
              <ToggleGroup
                aria-label={text("Project Status", "项目状态")}
                value={[draft.status]}
                disabled={!canEdit || action.busy}
                onValueChange={(values) => {
                  const next = values.at(-1);
                  if (next === "active" || next === "paused" || next === "archived") {
                    update({ status: next });
                  }
                }}
                className="w-full"
              >
                {(
                  Object.keys(lifecycleLabels()) as Array<keyof ReturnType<typeof lifecycleLabels>>
                ).map((key) => (
                  <Toggle key={key} value={key} className="flex-1">
                    {lifecycleLabels()[key]}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>
          </div>
          <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            {text(
              "Aliases (comma-separated, recognized in chat)",
              "别名（逗号分隔，对话中提到别名即可命中）",
            )}
            <Input
              placeholder={text("e.g. catalog, product catalog", "例如：新品、新品应用")}
              value={draft.aliases.join(",")}
              onChange={(event) => update({ aliases: event.target.value.split(/[,，]/) })}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            {text("Description", "简介")}
            <Textarea
              rows={3}
              maxLength={4096}
              placeholder={text(
                "Describe what this project does in one sentence",
                "一句话说明这个项目做什么",
              )}
              value={draft.description}
              onChange={(event) => update({ description: event.target.value })}
            />
          </label>
        </section>

        {/* Section 2: Owner & Collaborators */}
        <section className={cardClass}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Users className="size-4 text-muted-foreground" />
                {text("Members and Permissions", "成员与权限")}
              </h3>
              <p className="text-xs text-muted-foreground">
                {text(
                  "The owner Bot can read, write, and manage the project. Collaborators can read or contribute to project memory according to their assigned access.",
                  "主责 Bot 拥有完整读写与管理权，协作者按「只读」或「可贡献」访问项目记忆。",
                )}
              </p>
            </div>
          </div>

          <div className="divide-y divide-border/60 rounded-xl border border-border/75 bg-background/60">
            <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">
                  {text("Owner Bot", "主责 Bot")}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {project
                    ? text(
                        "Changing the owner transfers project management to the selected Bot",
                        "更换主责会将项目管理权移交给目标 Bot",
                      )
                    : text("Defaults to the current Bot", "默认由当前 Bot 担任主责")}
                </p>
              </div>
              <Select
                value={draft.ownerBotId}
                disabled={!project || !canEdit || action.busy}
                onValueChange={(ownerBotId) => {
                  if (!ownerBotId) return;
                  update({
                    ownerBotId,
                    collaborators: draft.collaborators.filter(
                      (member) => member.botId !== ownerBotId,
                    ),
                  });
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={text("Owner Bot", "主责 Bot")}
                  className="min-w-44"
                >
                  <SelectValue>
                    {() =>
                      owner ? (
                        <span className="flex items-center gap-2">
                          <Avatar
                            color={owner.color}
                            icon={owner.icon}
                            appearance={resolveAvatarAppearance(owner.avatarAppearance)}
                            seed={owner.id}
                            size={18}
                            animate="never"
                          />
                          <span className="truncate">{owner.name}</span>
                        </span>
                      ) : (
                        <span className="truncate">{draft.ownerBotId}</span>
                      )
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end">
                  {!owner && <SelectItem value={draft.ownerBotId}>{draft.ownerBotId}</SelectItem>}
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      <span className="flex items-center gap-2">
                        <Avatar
                          color={bot.color}
                          icon={bot.icon}
                          appearance={resolveAvatarAppearance(bot.avatarAppearance)}
                          seed={bot.id}
                          size={18}
                          animate="never"
                        />
                        <span>{bot.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-2.5 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">
                  {text("Collaborators", "协作者")}
                  <span className="ms-1.5 font-normal text-muted-foreground">
                    {draft.collaborators.length
                      ? text(
                          `${draft.collaborators.length} added`,
                          `已添加 ${draft.collaborators.length} 位`,
                        )
                      : text("Visible to the Owner Only", "仅主责可见")}
                  </span>
                </p>
                {canEdit && availableCollaborators.length > 0 && (
                  <Select
                    value=""
                    disabled={action.busy}
                    onValueChange={(picked) => {
                      if (!picked) return;
                      update({
                        collaborators: [
                          ...draft.collaborators,
                          { botId: picked, permission: "read" },
                        ],
                      });
                    }}
                  >
                    <SelectTrigger
                      size="compact"
                      aria-label={text("Add Collaborator", "添加协作者")}
                      className="w-auto min-w-0"
                    >
                      <span className="flex items-center gap-1.5 text-xs">
                        <UserPlus className="size-3.5" />
                        {text("Add Collaborator", "添加协作者")}
                      </span>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {availableCollaborators.map((bot) => (
                        <SelectItem key={bot.id} value={bot.id}>
                          <span className="flex items-center gap-2">
                            <Avatar
                              color={bot.color}
                              icon={bot.icon}
                              appearance={resolveAvatarAppearance(bot.avatarAppearance)}
                              seed={bot.id}
                              size={18}
                              animate="never"
                            />
                            <span>{bot.name}</span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </div>

              {draft.collaborators.length > 0 && (
                <div className="grid gap-1.5">
                  {draft.collaborators.map((member) => {
                    const memberBot = bots.find((b) => b.id === member.botId);
                    const memberName = memberBot?.name ?? member.botId;
                    return (
                      <div
                        key={member.botId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/80 px-2.5 py-1.5"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {memberBot && (
                            <Avatar
                              color={memberBot.color}
                              icon={memberBot.icon}
                              appearance={resolveAvatarAppearance(memberBot.avatarAppearance)}
                              seed={memberBot.id}
                              size={20}
                              animate="never"
                            />
                          )}
                          <span className="truncate text-xs font-medium text-foreground">
                            {memberName}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <ToggleGroup
                            aria-label={memberName + text("’s permissions", "的权限")}
                            size="sm"
                            value={[member.permission]}
                            disabled={!canEdit || action.busy}
                            onValueChange={(values) => {
                              const perm = values.at(-1);
                              if (perm !== "read" && perm !== "contribute") return;
                              update({
                                collaborators: draft.collaborators.map((item) =>
                                  item.botId === member.botId
                                    ? { ...item, permission: perm }
                                    : item,
                                ),
                              });
                            }}
                          >
                            <Toggle value="read">{text("Read-only", "只读")}</Toggle>
                            <Toggle value="contribute">{text("Contributor", "可贡献")}</Toggle>
                          </ToggleGroup>
                          {canEdit && (
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost-destructive"
                              title={text(`Remove ${memberName}`, `移除 ${memberName}`)}
                              aria-label={text(`Remove ${memberName}`, `移除 ${memberName}`)}
                              onClick={() =>
                                update({
                                  collaborators: draft.collaborators.filter(
                                    (item) => item.botId !== member.botId,
                                  ),
                                })
                              }
                            >
                              <X className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Section 3: Resources */}
        <section className={cardClass}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <GitBranch className="size-4 text-muted-foreground" />
                {text("Linked Resources", "关联资源")}
              </h3>
              <p className="text-xs text-muted-foreground">
                {text(
                  "Link a Git repository or reference document to identify project context across devices.",
                  "绑定 Git 仓库或参考文档链接，用于多机自动识别项目上下文。",
                )}
              </p>
            </div>
            {canEdit && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  update({
                    resources: [
                      ...draft.resources,
                      { id: crypto.randomUUID(), type: "git", key: "", purpose: "" },
                    ],
                  })
                }
              >
                <Plus className="size-3.5" />
                {text("Add Resource", "添加资源")}
              </Button>
            )}
          </div>

          {draft.resources.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-4 text-center text-xs text-muted-foreground">
              {text("No linked resources yet", "暂无关联资源")}
            </p>
          ) : (
            <div className="space-y-2">
              {draft.resources.map((resource) => {
                const edit = (changes: Partial<Resource>) =>
                  update({
                    resources: draft.resources.map((item) =>
                      item.id === resource.id ? { ...item, ...changes } : item,
                    ),
                  });
                return (
                  <div
                    className="grid items-center gap-2 rounded-xl border border-border/70 bg-background/60 p-2 sm:grid-cols-[7.5rem_minmax(0,1.4fr)_minmax(0,1fr)_auto]"
                    key={resource.id}
                  >
                    <Select
                      value={resource.type}
                      disabled={!canEdit || action.busy}
                      onValueChange={(value) => {
                        if (value === "git" || value === "link") edit({ type: value });
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label={text("Resource Type", "资源类型")}
                        className="w-full min-w-0"
                      >
                        <SelectValue>
                          {() => (
                            <span className="flex items-center gap-1.5 text-xs">
                              {resource.type === "git" ? (
                                <GitBranch className="size-3.5 text-muted-foreground" />
                              ) : (
                                <Link2 className="size-3.5 text-muted-foreground" />
                              )}
                              {resource.type === "git"
                                ? text("Repository", "仓库")
                                : text("Link", "链接")}
                            </span>
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="git">
                          <span className="flex items-center gap-1.5">
                            <GitBranch className="size-3.5 text-muted-foreground" />
                            {text("Repository", "仓库")}
                          </span>
                        </SelectItem>
                        <SelectItem value="link">
                          <span className="flex items-center gap-1.5">
                            <Link2 className="size-3.5 text-muted-foreground" />
                            {text("Link", "链接")}
                          </span>
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                    <Input
                      aria-label={text("Match Key or URL", "匹配键或链接")}
                      className="font-mono text-xs"
                      placeholder={resource.type === "git" ? "github.com/org/repo" : "https://…"}
                      required
                      value={resource.key}
                      onChange={(event) => edit({ key: event.target.value })}
                    />
                    <Input
                      aria-label={text("Resource Purpose", "资源用途")}
                      className="text-xs"
                      placeholder={text("Describe its purpose (optional)", "用途说明（可选）")}
                      maxLength={256}
                      value={resource.purpose}
                      onChange={(event) => edit({ purpose: event.target.value })}
                    />
                    {canEdit && (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-destructive"
                        title={text("Remove Resource", "移除资源")}
                        aria-label={text("Remove Resource", "移除资源")}
                        onClick={() =>
                          update({
                            resources: draft.resources.filter((item) => item.id !== resource.id),
                          })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Action Bar */}
        {canEdit && (
          <div className="space-y-3">
            {accessChanged && (
              <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5">
                <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
                  {text(
                    "These changes affect project authorization or sharing. Confirm before saving.",
                    "本次改动涉及项目授权或共享范围变更，请二次确认：",
                  )}
                </p>
                <Confirm checked={access} onChange={confirmAccess}>
                  {text(
                    "Confirm Project Ownership and Permission Changes",
                    "确认变更项目授权与主责",
                  )}
                </Confirm>
                {crossesSpace && (
                  <Confirm checked={crossSpace} onChange={confirmCrossSpace}>
                    {text(
                      "Confirm Sharing This Project’s Memory Across Spaces",
                      "确认跨域共享此项目记忆",
                    )}
                  </Confirm>
                )}
              </div>
            )}
            <SaveError error={action.error} />
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/95 px-4 py-3 shadow-xs">
              <span className="text-xs text-muted-foreground">
                {!project
                  ? text("Enter a project name to create it", "填写项目名称后即可创建")
                  : dirty
                    ? text("Unsaved settings changes", "有未保存的设置改动")
                    : text("All settings saved", "所有设置已保存")}
              </span>
              <div className="flex items-center gap-2">
                {cancel && (
                  <Button type="button" size="sm" variant="ghost" onClick={cancel}>
                    {text("Cancel", "取消")}
                  </Button>
                )}
                {project && dirty && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={action.busy}
                    onClick={() => {
                      setDraft(initialDraft());
                      confirmAccess(false);
                      confirmCrossSpace(false);
                    }}
                  >
                    {text("Discard Changes", "还原改动")}
                  </Button>
                )}
                <Button size="sm" type="submit" disabled={!submit}>
                  {action.busy
                    ? text("Saving…", "保存中…")
                    : project
                      ? text("Save Project", "保存项目")
                      : text("Create Project", "创建项目")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </fieldset>
      {!canEdit && <SaveError error={action.error} />}
    </form>
  );
}

function documentLabels() {
  return {
    project: pickLocale("Overview", "名片"),
    memory: pickLocale("Memory", "记忆"),
    decisions: pickLocale("Decisions", "决策"),
    state: pickLocale("Current Work", "工作态"),
    daily: pickLocale("Log", "日志"),
  } as const;
}
type DocumentType = keyof ReturnType<typeof documentLabels>;
interface EntryBase {
  id: string;
  date: string;
}
interface DailyEntry extends EntryBase {
  source: string;
  text: string;
}
interface TaskEntry extends EntryBase {
  title: string;
  detail: string;
  status: "active" | "done";
}
interface DecisionEntry extends EntryBase {
  conclusion: string;
  basis: string;
  status: "active" | "superseded";
  supersedes: string[];
}
type Entry = DailyEntry | TaskEntry | DecisionEntry;
interface ProjectDocument {
  path: string;
  revision: string;
  content?: string;
  entries?: Entry[];
}

function ProjectDocuments({
  botId,
  project,
  canWrite,
}: {
  botId: string;
  project: Project;
  canWrite: boolean;
}) {
  const { text } = useYotileText();
  const [type, setType] = useState<DocumentType>("project");
  const [date, setDate] = useState(formatLocalDate);
  const path = endpoint(project.id) + "/documents/" + type + (type === "daily" ? "/" + date : "");
  const editable =
    canWrite &&
    (project.permission === "owner" || (project.permission === "contribute" && type === "daily"));
  return (
    <section className={cardClass}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={text("Project Documents", "项目文档")}
          className="flex flex-wrap gap-1"
        >
          {(Object.keys(documentLabels()) as DocumentType[]).map((key) => {
            const active = type === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setType(key)}
                className={cn(
                  "cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-foreground/75 hover:bg-muted/70 hover:text-foreground",
                )}
              >
                {documentLabels()[key]}
              </button>
            );
          })}
        </div>
        {type === "daily" && (
          <Input
            aria-label={text("Log Date", "日志日期")}
            type="date"
            className="h-8 w-auto text-xs"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        )}
      </div>
      {(type !== "daily" || date) && (
        <DocumentReader
          key={path}
          botId={botId}
          path={path}
          type={type}
          date={date}
          editable={editable}
        />
      )}
    </section>
  );
}

interface DocumentProps {
  botId: string;
  path: string;
  type: DocumentType;
  date: string;
  editable: boolean;
}
function DocumentReader(props: DocumentProps) {
  const resource = useBotResource<ProjectDocument>(props.botId, props.path);
  if (!resource.result) return <ReadStatus {...resource} />;
  return (
    <DocumentEditor
      key={resource.attempt + ":" + resource.result.revision}
      {...props}
      initial={resource.result}
      reload={resource.reload}
    />
  );
}

function DocumentEditor({
  botId,
  path,
  type,
  date,
  editable,
  initial,
  reload,
}: DocumentProps & {
  initial: ProjectDocument;
  reload: () => void;
}) {
  const { text } = useYotileText();
  const [doc, setDoc] = useState(initial);
  const [content, setContent] = useState(initial.content ?? "");
  const [entries, setEntries] = useState(initial.entries ?? []);
  const action = useManagementAction();
  const isMarkdown = type === "project" || type === "memory";
  const dirty = isMarkdown
    ? content !== doc.content
    : JSON.stringify(entries) !== JSON.stringify(doc.entries);
  function pinnedSection(markdown: string) {
    const { headings, valid } = readMemory(markdown);
    return valid
      ? markdown.slice(
          markdown.lastIndexOf("\n", headings.Pinned) + 1,
          markdown.lastIndexOf("\n", headings.Learned) + 1,
        )
      : markdown;
  }
  const changesPinned =
    type === "memory" && pinnedSection(content) !== pinnedSection(doc.content ?? "");
  function update(next: Entry[]) {
    setEntries(next);
  }
  function add() {
    const base = { id: crypto.randomUUID(), date: type === "daily" ? date : formatLocalDate() };
    if (type === "daily") update([...entries, { ...base, source: botId, text: "" }]);
    if (type === "state")
      update([...entries, { ...base, title: "", detail: "", status: "active" }]);
    if (type === "decisions")
      update([
        ...entries,
        { ...base, conclusion: "", basis: "", status: "active", supersedes: [] },
      ]);
  }
  function entryFields(entry: Entry) {
    const saved = doc.entries?.find((value) => value.id === entry.id);
    const edit = (next: Entry) =>
      update(entries.map((value) => (value.id === entry.id ? next : value)));
    if ("source" in entry)
      return (
        <>
          <p className="text-xs text-muted-foreground">
            {entry.date} · {entry.source}
          </p>
          <Textarea
            aria-label={text("Log Content", "日志内容")}
            required
            readOnly={Boolean(saved) || !editable}
            value={entry.text}
            onChange={(event) => edit({ ...entry, text: event.target.value })}
          />
        </>
      );
    if ("title" in entry) {
      const locked = !editable || (saved && "status" in saved && saved.status === "done");
      return (
        <>
          <label className="grid gap-1 text-xs font-medium text-muted-foreground">
            {text("Task", "任务")}
            <Input
              required
              readOnly={Boolean(locked)}
              value={entry.title}
              onChange={(event) => edit({ ...entry, title: event.target.value })}
            />
          </label>
          <Textarea
            aria-label={text("Task Details", "任务详情")}
            readOnly={Boolean(locked)}
            value={entry.detail}
            onChange={(event) => edit({ ...entry, detail: event.target.value })}
          />
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{text("Status", "状态")}</span>
            <ToggleGroup
              aria-label={text("Task Status", "任务状态")}
              size="sm"
              value={[entry.status]}
              disabled={Boolean(locked)}
              onValueChange={(values) => {
                const status = values.at(-1);
                if (status === "active" || status === "done") edit({ ...entry, status });
              }}
            >
              <Toggle value="active">{text("Active", "进行中")}</Toggle>
              <Toggle value="done">{text("Closed", "已结束")}</Toggle>
            </ToggleGroup>
          </div>
        </>
      );
    }
    const locked = Boolean(saved) || !editable;
    const replacedBy = entries.find(
      (value) => "supersedes" in value && value.supersedes.includes(entry.id),
    );
    return (
      <>
        <p className="text-xs text-muted-foreground">
          {entry.date} ·{" "}
          {replacedBy || entry.status === "superseded"
            ? text("Superseded", "已替代")
            : text("Active", "有效")}
        </p>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {text("Decision", "结论")}
          <Textarea
            required
            readOnly={locked}
            value={entry.conclusion}
            onChange={(event) => edit({ ...entry, conclusion: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {text("Rationale", "依据")}
          <Textarea
            required
            readOnly={locked}
            value={entry.basis}
            onChange={(event) => edit({ ...entry, basis: event.target.value })}
          />
        </label>
        {locked ? (
          entry.supersedes.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {text("Supersedes ", "替代 ")}{" "}
              {entry.supersedes
                .map((id) => {
                  const previous = entries.find((value) => value.id === id);
                  return previous && "conclusion" in previous ? previous.conclusion : id;
                })
                .join(text(", ", "、"))}
            </p>
          )
        ) : (
          <div className="space-y-2">
            {doc.entries
              ?.filter(
                (value): value is DecisionEntry =>
                  "supersedes" in value && value.status === "active",
              )
              .map((value) => (
                <Confirm
                  key={value.id}
                  checked={entry.supersedes.includes(value.id)}
                  onChange={(checked) =>
                    edit({
                      ...entry,
                      supersedes: checked
                        ? [...entry.supersedes, value.id]
                        : entry.supersedes.filter((id) => id !== value.id),
                    })
                  }
                >
                  {text("Supersedes ", "替代 ")} {value.conclusion}
                </Confirm>
              ))}
          </div>
        )}
      </>
    );
  }
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!editable || !dirty) return;
        void action.run(async () => {
          const superseded = new Set(
            entries.flatMap((entry) => ("supersedes" in entry ? entry.supersedes : [])),
          );
          const nextEntries = entries.map((entry) =>
            "supersedes" in entry
              ? { ...entry, status: superseded.has(entry.id) ? "superseded" : "active" }
              : entry,
          );
          const next = await botRequest<ProjectDocument>(botId, path, "PUT", {
            botId,
            confirmed: true,
            revision: doc.revision,
            ...(isMarkdown ? { content } : { entries: nextEntries }),
            ...(changesPinned ? { confirmPinned: true } : {}),
          });
          setDoc(next);
          setContent(next.content ?? "");
          setEntries(next.entries ?? []);
          toastManager.add({
            type: "success",
            title: text(`Saved “${documentLabels()[type]}”`, `已保存「${documentLabels()[type]}」`),
          });
        });
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <code className="truncate rounded bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          {doc.path}
        </code>
        {dirty && (
          <Badge size="sm" variant="secondary">
            {text("Unsaved changes", "有未保存改动")}
          </Badge>
        )}
      </div>
      <fieldset disabled={action.busy} className="min-w-0 space-y-3">
        {isMarkdown ? (
          <Textarea
            aria-label={documentLabels()[type]}
            rows={12}
            className="bg-background/90 font-mono text-xs leading-relaxed"
            readOnly={!editable}
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
        ) : (
          <>
            {!entries.length && (
              <p className="rounded-lg border border-dashed border-border py-5 text-center text-xs text-muted-foreground">
                {text("No ", "暂无 ")}
                {documentLabels()[type]}
                {text(" entries yet.", " 记录。")}
              </p>
            )}
            {entries.map((entry) => (
              <div
                key={entry.id}
                className="space-y-2 rounded-lg border border-border/75 bg-background/70 p-3"
              >
                {entryFields(entry)}
                {editable && !doc.entries?.some((value) => value.id === entry.id) && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => update(entries.filter((value) => value.id !== entry.id))}
                  >
                    {text("Remove New Entry", "移除新条目")}
                  </Button>
                )}
              </div>
            ))}
            {editable && (
              <Button type="button" size="xs" variant="outline" onClick={add}>
                <Plus className="size-3" />
                {text("Add ", "添加 ")}
                {type === "state" ? text("Task", "任务") : documentLabels()[type]}
              </Button>
            )}
          </>
        )}
        <div className="flex items-center gap-2 pt-1">
          {editable && (
            <Button type="submit" size="sm" disabled={!dirty || action.busy}>
              {action.busy ? text("Saving…", "保存中…") : text("Save Document", "保存文档")}
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" className="ms-auto" onClick={reload}>
            <RefreshCw className="size-3.5" />
            {text("Reload", "重新读取")}
          </Button>
        </div>
      </fieldset>
      <SaveError error={action.error} />
    </form>
  );
}

interface Binding {
  t3ProjectId: string;
  workspaceRoot: string;
}
interface BindingReceipt {
  revision: string;
  binding: Binding | null;
  status: "confirmed" | "missing" | "stale";
  match?: Binding | null;
  candidates?: Binding[];
}
function ProjectBindings({
  botId,
  project,
  canWrite,
}: {
  botId: string;
  project: Project;
  canWrite: boolean;
}) {
  const { text } = useYotileText();
  const gitResources = project.resources.filter((resource) => resource.type === "git");
  if (!gitResources.length) return null;
  return (
    <section className={cardClass}>
      <h3 className="text-sm font-semibold">{text("Local Repository Binding", "本机仓库绑定")}</h3>
      {gitResources.map((resource) => (
        <details
          open={gitResources.length === 1}
          className="space-y-3 rounded-lg border border-border/75 bg-background/70 p-3"
          key={resource.id}
        >
          <summary className="cursor-pointer break-all font-mono text-xs font-medium">
            {resource.key}
          </summary>
          <BindingReader
            botId={botId}
            path={endpoint(project.id) + "/bindings/" + resource.id}
            canWrite={canWrite}
          />
        </details>
      ))}
    </section>
  );
}
function BindingReader({
  botId,
  path,
  canWrite,
}: {
  botId: string;
  path: string;
  canWrite: boolean;
}) {
  const resource = useBotResource<BindingReceipt>(botId, path);
  if (!resource.result) return <ReadStatus {...resource} />;
  return (
    <BindingEditor
      key={resource.attempt + ":" + resource.result.revision}
      botId={botId}
      path={path}
      initial={resource.result}
      reload={resource.reload}
      canWrite={canWrite}
    />
  );
}
function BindingEditor({
  botId,
  path,
  initial,
  reload,
  canWrite,
}: {
  botId: string;
  path: string;
  initial: BindingReceipt;
  reload: () => void;
  canWrite: boolean;
}) {
  const { text } = useYotileText();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const hasRead = useEnvironmentScope(localId, AuthFilesystemReadScope);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const { root } = useBots();
  const [receipt, setReceipt] = useState(initial);
  const [choice, setChoice] = useState("");
  const [mismatch, confirmMismatch] = useState(false);
  const action = useManagementAction();
  const localCandidates = projects.filter(
    (project) =>
      project.environmentId === localId &&
      !project.archivedAt &&
      !project.id.startsWith("yotile-bot-project-") &&
      project.workspaceRoot !== root &&
      !project.workspaceRoot.startsWith(root + "/"),
  );
  const options = receipt.candidates ?? [];
  const key = (binding: Binding) => JSON.stringify([binding.t3ProjectId, binding.workspaceRoot]);
  const selected = options.find((candidate) => key(candidate) === choice);
  const differs = Boolean(selected && (!receipt.match || key(selected) !== key(receipt.match)));
  const canSave =
    canWrite && hasRead && (choice === "clear" || (selected && (!differs || mismatch)));
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        void action.run(async () => {
          const next = await botRequest<BindingReceipt>(botId, path, "PUT", {
            botId,
            confirmed: true,
            revision: receipt.revision,
            binding: selected ?? null,
            ...(differs ? { confirmMismatch: true } : {}),
          });
          setReceipt(next);
          setChoice("");
          confirmMismatch(false);
          toastManager.add({
            type: "success",
            title: text("Local repository binding updated", "本机仓库绑定已更新"),
          });
        });
      }}
    >
      <p className="break-all text-xs">
        <Badge
          size="sm"
          variant={receipt.status === "confirmed" ? "success" : "secondary"}
          className="me-2"
        >
          {
            {
              confirmed: text("Bound", "已绑定"),
              missing: text("Unbound", "未绑定"),
              stale: text("Binding Invalid", "绑定失效"),
            }[receipt.status]
          }
        </Badge>
        {receipt.binding && (
          <code className="text-muted-foreground">{receipt.binding.workspaceRoot}</code>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {hasRead && (
          <Button
            size="xs"
            type="button"
            variant="outline"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                const candidates = localCandidates.slice(0, 100).map((project) => ({
                  t3ProjectId: project.id,
                  workspaceRoot: project.workspaceRoot,
                }));
                const next = await botRequest<BindingReceipt>(botId, path, "POST", {
                  botId,
                  candidates,
                });
                setReceipt(next);
                setChoice(next.match ? key(next.match) : "");
                confirmMismatch(false);
              })
            }
          >
            {text("Review Local Candidates", "核对本机候选")}
          </Button>
        )}
        <Button type="button" size="xs" variant="ghost" disabled={action.busy} onClick={reload}>
          <RefreshCw className="size-3" />
          {text("Reload", "重新读取")}
        </Button>
      </div>
      {receipt.candidates && (
        <p className="text-xs text-muted-foreground">
          {receipt.match
            ? text("Found one matching local repository", "已找到唯一匹配的本机仓库")
            : options.length
              ? text(
                  "No unique match. Review the candidates and choose a repository.",
                  "未找到唯一匹配，请从候选中核对选择",
                )
              : text("No local candidates available", "没有可用的本机候选")}
        </p>
      )}
      {canWrite && hasRead && (options.length > 0 || receipt.status !== "missing") && (
        <fieldset disabled={action.busy} className="min-w-0 space-y-2.5">
          <div className="grid gap-1 text-xs font-medium text-muted-foreground">
            <span>{text("Local Workspace", "本机工作区")}</span>
            <Select
              value={choice}
              disabled={action.busy}
              onValueChange={(value) => {
                setChoice(value ?? "");
                confirmMismatch(false);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={text("Local Workspace", "本机工作区")}
                className="w-full"
              >
                <SelectValue placeholder={text("Select a Workspace", "选择工作区")}>
                  {() =>
                    choice === "clear" ? (
                      <span>{text("Clear Binding", "清除绑定")}</span>
                    ) : selected ? (
                      <span className="truncate font-mono text-xs">{selected.workspaceRoot}</span>
                    ) : (
                      <span className="text-muted-foreground">
                        {text("Select a Workspace", "选择工作区")}
                      </span>
                    )
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option) => (
                  <SelectItem key={key(option)} value={key(option)}>
                    <span className="font-mono text-xs">{option.workspaceRoot}</span>
                  </SelectItem>
                ))}
                {receipt.status !== "missing" && (
                  <SelectItem value="clear">{text("Clear Binding", "清除绑定")}</SelectItem>
                )}
              </SelectPopup>
            </Select>
          </div>
          {differs && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5">
              <Confirm checked={mismatch} onChange={confirmMismatch}>
                {text("Confirm Use of an Unverified Repository", "确认使用未经自动核实的仓库")}
              </Confirm>
            </div>
          )}
          <Button type="submit" size="sm" disabled={!canSave}>
            {text("Save Binding", "保存绑定")}
          </Button>
        </fieldset>
      )}
      <SaveError error={action.error} />
    </form>
  );
}
