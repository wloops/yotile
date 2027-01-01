import { useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { getOrNull } from "effect/Option";
import { decodeUnknownOption } from "effect/Schema";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ArrowLeft,
  Activity,
  BookOpen,
  CalendarClock,
  ChevronRight,
  Files as FilesIcon,
  FolderGit2,
  MessageSquare,
  ScrollText,
  SlidersHorizontal,
  Trash2,
  Wrench,
} from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { DeleteBotDialog } from "./DeleteBotDialog";
import { Skills } from "./Skills";
import { Files } from "./Files";
import { Avatar, BotStatus, botStatus, validColor } from "./BotIdentity";
import { exportBotAvatar } from "./avatarExport";
import { avatarAppearanceForSave, resolveAvatarAppearance } from "./avatarAppearance";
import {
  type Bot,
  type SpaceSummary,
  consumePendingBotTab,
  markMemorySaved,
  messageOf,
  refreshBots,
  request,
  takePinnedDraft,
  useLocalIdentity,
} from "./client";
import { useSyncNativeBotTitle } from "./native";
import { Appearance, ExecutionDefaults, ProjectPicker, SpaceSelect } from "./SettingsPanel";
import { MemoryPanel } from "./MemoryPanel";
import { readMemory } from "./memory";
import { useBotAllSessions } from "./sessions";
import { Routines } from "./Routines";
import {
  BotPinnedForm,
  ContextDiagnostics,
  LocalIdentityPanel,
  RulesPanel,
} from "./ManagementPanels";
import { ProjectsPanel } from "./ProjectsPanel";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { useYotileText } from "./i18n";

const decodeModel = decodeUnknownOption(ModelSelection);

export function Editor({
  bot,
  environmentId,
  root,
  spaces,
  close,
  deleted,
  consolidateChat,
  routineId,
  clearRoutine,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  root: string;
  spaces: readonly SpaceSummary[];
  close: () => void;
  deleted: () => void;
  consolidateChat?: (ref: ScopedThreadRef) => Promise<void>;
  routineId?: string | undefined;
  clearRoutine?: (() => void) | undefined;
}) {
  const { text } = useYotileText();
  const tabs = [
    ["settings", text("Settings", "设置"), SlidersHorizontal],
    ["memory", text("Memory", "记忆"), BookOpen],
    ["projects", text("Projects", "项目"), FolderGit2],
    ["skills", text("Skills", "技能"), Wrench],
    ["files", text("Files", "文件"), FilesIcon],
    ["schedules", text("Schedules", "定时"), CalendarClock],
    ["rules", text("Rules", "规则"), ScrollText],
    ["diagnostics", text("Diagnostics", "诊断"), Activity],
  ] as const;
  const [revision, setRevision] = useState(bot.revision);
  const [tab, setTab] = useState(() => {
    const pendingTab = consumePendingBotTab();
    return routineId ? "schedules" : (pendingTab ?? "settings");
  });
  const activeTab = routineId ? "schedules" : tab;
  const [pinnedDraft, setPinnedDraft] = useState(() => takePinnedDraft(bot.id));
  const identity = useLocalIdentity(bot.id);
  const [spaceId, setSpaceId] = useState(bot.spaceId ?? null);
  const [name, setName] = useState(bot.name);
  const [color, setColor] = useState(bot.color);
  const [icon, setIcon] = useState(bot.icon ?? "🤖");
  const [appearance, setAppearance] = useState(() => resolveAvatarAppearance(bot.avatarAppearance));
  const [savedAvatar, setSavedAvatar] = useState(() => ({
    icon: bot.icon ?? "🤖",
    color: bot.color,
    appearance: avatarAppearanceForSave(resolveAvatarAppearance(bot.avatarAppearance)),
  }));
  const [instructions, setInstructions] = useState(bot.instructions);
  const [defaultModel, setDefaultModel] = useState<ModelSelection | null>(() => {
    const model = bot.defaultModel;
    return model
      ? (getOrNull(decodeModel(model)) ?? getOrNull(decodeModel({ ...model, options: undefined })))
      : null;
  });
  const [defaultRuntimeMode, setDefaultRuntimeMode] = useState<RuntimeMode | null>(
    bot.defaultRuntimeMode ?? null,
  );
  const [projects, setProjects] = useState(bot.projects);
  const [memory, setMemory] = useState(bot.memory);
  const [savedMemory, setSavedMemory] = useState(bot.memory);
  const [pendingMemory, setPendingMemory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const sessions = useBotAllSessions(bot);
  const status = botStatus(bot, sessions);
  const syncNativeTitle = useSyncNativeBotTitle();
  const memoryChanged = memory !== savedMemory;
  const pinnedPrefix = (content: string) => {
    const learned = readMemory(content).headings.Learned;
    return learned === undefined ? content : content.slice(0, learned);
  };
  const pinnedChanged = memoryChanged && pinnedPrefix(memory) !== pinnedPrefix(savedMemory);

  async function save() {
    if (bot.privateContentAvailable === false) return;
    setBusy(true);
    setError("");
    try {
      const trimmedName = name.trim();
      const nextIcon = icon.trim() || "🤖";
      const avatarAppearance = avatarAppearanceForSave(appearance);
      // A save on a WebGL2-less device must not overwrite a good sticker export unless the avatar changed.
      const avatarChanged =
        nextIcon !== savedAvatar.icon ||
        color !== savedAvatar.color ||
        JSON.stringify(avatarAppearance) !== JSON.stringify(savedAvatar.appearance);
      const avatarImage =
        appearance.material !== "sticker" || avatarChanged
          ? await exportBotAvatar({ icon: nextIcon, color, seed: bot.id, appearance })
          : undefined;
      const profile = {
        name: trimmedName,
        ...(spaces.length
          ? { spaceId: spaces.some((space) => space.id === spaceId) ? spaceId : null }
          : {}),
        color,
        icon: nextIcon,
        avatarAppearance,
        ...(avatarImage ? { avatarImage } : {}),
        instructions,
        defaultModel,
        defaultRuntimeMode,
        projects,
        ...(memoryChanged
          ? { memory, confirmed: true, ...(pinnedChanged ? { confirmPinned: true } : {}) }
          : {}),
      };
      const updated = await request<Bot>("/" + bot.id, "PATCH", { ...profile, revision });
      markMemorySaved(bot.id, updated.memoryHash);
      await syncNativeTitle(updated, updated.name);
      toastManager.add({ type: "success", title: text("Bot settings saved", "Bot 配置已保存") });
      setRevision(updated.revision);
      setSavedAvatar({ icon: nextIcon, color, appearance: avatarAppearance });
      setProjects(updated.projects);
      setMemory(updated.memory);
      setSavedMemory(updated.memory);
      await refreshBots();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const thread = bot.threadId ? { environmentId, threadId: bot.threadId } : null;

  return (
    <Tabs.Root
      value={activeTab}
      onValueChange={(value) => {
        setTab(value);
        if (routineId && value !== "schedules") clearRoutine?.();
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="shrink-0 border-b border-border/80 bg-background/60">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-5 pt-4 sm:px-8">
          <div className="flex items-center justify-between">
            <Button variant="ghost-muted" size="sm" className="-ms-2 h-7 px-2" onClick={close}>
              <ArrowLeft className="size-3.5" />
              {text("Back to chat", "返回对话")}
            </Button>
          </div>

          <div className="flex min-w-0 items-center gap-4">
            <Avatar
              color={color}
              icon={icon}
              appearance={appearance}
              seed={bot.id}
              size={60}
              status={status}
              animate="always"
              transition="pop"
            />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
                  {name.trim() || bot.name}
                </h1>
                <BotStatus status={status} badge />
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <MessageSquare className="size-3" />
                  {text(
                    `${Math.max(1, sessions.length)} chat${sessions.length > 1 ? "s" : ""}`,
                    `${Math.max(1, sessions.length)} 个会话`,
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setTab("projects")}
                  className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-muted/60 hover:text-foreground"
                >
                  <FolderGit2 className="size-3" />
                  {text("Manage projects", "项目管理")}
                </button>
              </div>
            </div>
          </div>

          <Tabs.List
            aria-label={text("Bot settings", "Bot 配置")}
            className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-2"
          >
            {tabs.map(([id, label, Icon]) => (
              <Tabs.Tab
                key={id}
                value={id}
                data-bot-tab={id}
                className={cn(
                  "relative flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-active:bg-accent data-active:text-accent-foreground",
                  id === "rules" &&
                    "ms-3 before:absolute before:start-[-0.55rem] before:h-4 before:w-px before:bg-border",
                )}
              >
                <Icon className="size-3.5" />
                {label}
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-5 py-6 text-sm sm:px-8">
          <Tabs.Panel value="settings" className="space-y-5">
            <Appearance
              icon={icon}
              color={color}
              seed={bot.id}
              summary={{
                name: name.trim() || bot.name,
                space:
                  spaces.find((space) => space.id === spaceId)?.name ?? text("General", "通用"),
              }}
              appearance={appearance}
              setAppearance={setAppearance}
              setColor={setColor}
              setIcon={setIcon}
            />
            <div className={cn("grid items-end gap-3", spaces.length > 0 && "sm:grid-cols-2")}>
              <label className="grid gap-1.5 text-sm font-medium">
                {text("Name", "名称")}
                <Input
                  value={name}
                  maxLength={100}
                  placeholder={text("Bot name", "Bot 名称")}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <SpaceSelect spaces={spaces} value={spaceId} onChange={setSpaceId} />
            </div>
            <label className="grid gap-1.5 text-sm font-medium">
              {text("Instructions", "人设与指令")}
              <Textarea
                rows={3}
                placeholder={text("What is this Bot responsible for?", "这个 Bot 负责什么？")}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </label>
            <ExecutionDefaults
              environmentId={environmentId}
              projectId={bot.projectId}
              defaultModel={defaultModel}
              defaultRuntimeMode={defaultRuntimeMode}
              setDefaultModel={setDefaultModel}
              setDefaultRuntimeMode={setDefaultRuntimeMode}
            />
            <div className="space-y-3 border-t border-border/60 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-medium">{text("Linked Projects", "关联项目")}</h3>
                  <p className="text-xs text-muted-foreground">
                    {text(
                      "Manage project documents, access, and local repositories.",
                      "管理项目文档、权限与本机仓库。",
                    )}
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setTab("projects")}
                >
                  <FolderGit2 className="size-3.5" />
                  {text("Manage in Projects", "前往「项目」管理")}
                </Button>
              </div>
              <details className="group border-t border-border/60 pt-2.5">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                  <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
                  {text(
                    `Legacy directory links (${projects.length} linked)`,
                    `兼容：旧版目录关联（当前 ${projects.length} 项）`,
                  )}
                </summary>
                <div className="mt-3">
                  <ProjectPicker
                    botId={bot.id}
                    environmentId={environmentId}
                    root={root}
                    projects={projects}
                    change={setProjects}
                  />
                </div>
              </details>
            </div>
            <SettingsDisclosure title={text("Device Access", "设备访问")}>
              <LocalIdentityPanel botId={bot.id} />
            </SettingsDisclosure>
            <section className="space-y-3 border-t border-destructive/30 pt-4">
              <h3 className="text-sm font-semibold text-destructive-foreground">
                {text("Danger Zone", "危险操作")}
              </h3>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  {text("Permanently delete this Bot.", "永久删除此 Bot。")}
                </p>
                <Button
                  variant="destructive-outline"
                  size="sm"
                  onClick={() => setConfirm(true)}
                  disabled={busy}
                >
                  <Trash2 className="size-3.5" />
                  {text("Delete Bot", "删除 Bot")}
                </Button>
              </div>
            </section>
          </Tabs.Panel>

          <Tabs.Panel value="projects" className="space-y-4">
            {identity.connected ? (
              <ProjectsPanel key={identity.generation} botId={bot.id} botName={bot.name} />
            ) : (
              <LocalIdentityPanel botId={bot.id} />
            )}
          </Tabs.Panel>

          <Tabs.Panel value="rules" className="space-y-4">
            {identity.connected ? (
              <RulesPanel key={identity.generation} botId={bot.id} />
            ) : (
              <LocalIdentityPanel botId={bot.id} />
            )}
          </Tabs.Panel>

          <Tabs.Panel value="diagnostics">
            <ContextDiagnostics botId={bot.id} />
          </Tabs.Panel>

          <Tabs.Panel value="memory" keepMounted>
            {identity.connected && !memoryChanged && pinnedDraft && (
              <BotPinnedForm
                botId={bot.id}
                initialFact={pinnedDraft}
                onDismiss={() => setPinnedDraft("")}
                onSaved={async () => {
                  const updated = await request<Bot>("/" + bot.id);
                  setMemory(updated.memory);
                  setSavedMemory(updated.memory);
                  setRevision(updated.revision);
                }}
              />
            )}
            <MemoryPanel
              botId={bot.id}
              memory={memory}
              hasUnsavedMemory={memory !== savedMemory}
              change={(next) => setMemory(next)}
              onPending={setPendingMemory}
              onOpenRules={() => setTab("rules")}
              onBotMemorySynced={(updated) => {
                markMemorySaved(bot.id, updated.memoryHash);
                setMemory(updated.memory);
                setSavedMemory(updated.memory);
                setRevision(updated.revision);
                void refreshBots();
              }}
              {...(thread && consolidateChat
                ? {
                    onDeepConsolidate: () => {
                      void consolidateChat(thread).catch((e) =>
                        toastManager.add({ type: "error", title: messageOf(e) }),
                      );
                    },
                  }
                : {})}
            />
          </Tabs.Panel>

          <Tabs.Panel value="skills">
            <Skills bot={bot} environmentId={environmentId} />
          </Tabs.Panel>

          <Tabs.Panel value="files">
            <Files bot={{ ...bot, projects }} />
          </Tabs.Panel>

          <Tabs.Panel value="schedules">
            <Routines
              botId={bot.id}
              routineId={routineId}
              clearRoutine={() => {
                setTab("schedules");
                clearRoutine?.();
              }}
              thread={thread}
              sessionIds={new Set(sessions.map((t) => t.id))}
              projectId={bot.projectId}
            />
          </Tabs.Panel>
        </div>
      </div>

      {(tab === "memory" || tab === "settings") && (
        <footer className="shrink-0 border-t border-border/80 bg-background/95 backdrop-blur-xs">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-5 py-3 sm:px-8">
            {pendingMemory && (
              <p className="text-xs text-muted-foreground">
                {text(
                  "Add or apply the current entry in the Memory tab first.",
                  "请先在记忆页添加或应用当前条目。",
                )}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <div className="flex items-center gap-2">
                {tab === "memory" && memoryChanged && (
                  <Badge size="sm" variant="secondary">
                    {text("Unsaved memory changes", "有未保存记忆改动")}
                  </Badge>
                )}
                <Button
                  size="sm"
                  disabled={busy || !name.trim() || !validColor(color) || pendingMemory}
                  onClick={() => void save()}
                >
                  {busy ? text("Saving…", "保存中…") : text("Save", "保存")}
                </Button>
              </div>
            </div>
          </div>
        </footer>
      )}

      {confirm && (
        <DeleteBotDialog
          bot={bot}
          revision={revision}
          close={() => setConfirm(false)}
          deleted={deleted}
        />
      )}
    </Tabs.Root>
  );
}
