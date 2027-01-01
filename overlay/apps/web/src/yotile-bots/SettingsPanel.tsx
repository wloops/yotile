import { useId, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useMessages } from "gt-react";
import { Check, ChevronRight, RotateCcw, Search } from "lucide-react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { useProjects } from "~/state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { TraitsPicker } from "~/components/chat/TraitsPicker";
import { runtimeModeConfig, runtimeModeOptions } from "~/components/chat/runtimeModeConfig";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Badge } from "~/components/ui/badge";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { cn } from "~/lib/utils";
import { type LinkedProject, type SpaceSummary, isBotProject } from "./client";
import { ProjectDeviceMatches } from "./ProjectDeviceMatches";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Avatar, validColor } from "./BotIdentity";
import {
  AVATAR_EXPRESSIONS,
  STICKER_VIEWS,
  PLUSH_SHAPES,
  plushIconValue,
  resolvePlushShape,
  type AvatarAppearance,
} from "./avatarAppearance";
import { STICKER_FALLBACK } from "./StickerAvatar";
import { pickLocale, useYotileText } from "./i18n";

const palette = () =>
  [
    [pickLocale("Crimson", "绯红"), "#d64550"],
    [pickLocale("Warm sand", "暖沙"), "#d6b98c"],
    [pickLocale("Sky blue", "天蓝"), "#469cf0"],
    [pickLocale("Mint", "薄荷"), "#3ec495"],
    [pickLocale("Rose", "玫粉"), "#df5699"],
    [pickLocale("Indigo", "靛蓝"), "#6366f1"],
    [pickLocale("Violet", "鸢紫"), "#8b5cf6"],
    [pickLocale("Amber", "琥珀"), "#e09132"],
    [pickLocale("Coral", "珊瑚"), "#e06652"],
    [pickLocale("Graphite", "石墨"), "#64748b"],
  ] as const;

function AvatarOptions<T extends string>({
  label,
  value,
  options,
  preview,
  onChange,
}: {
  label: string;
  value: T;
  options: Readonly<Record<T, string>>;
  preview: (key: T) => React.ReactNode;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1 text-xs font-medium text-muted-foreground">{label}</legend>
      <div className="grid grid-flow-col auto-cols-fr gap-1 sm:gap-1.5">
        {(Object.keys(options) as T[]).map((key) => (
          <label
            key={key}
            className="relative flex min-w-0 flex-col items-center gap-0.5 rounded-xl border border-transparent py-1 text-xs text-muted-foreground hover:bg-muted/60 has-checked:border-foreground/40 has-checked:bg-accent/80 has-checked:font-medium has-checked:text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring"
          >
            <input
              type="radio"
              name={name}
              value={key}
              checked={value === key}
              onChange={() => onChange(key)}
              className="absolute inset-0 z-10 size-full cursor-pointer opacity-0"
            />
            {preview(key)}
            {options[key]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function Appearance({
  icon,
  color,
  seed = "yotile-bot",
  appearance,
  setAppearance,
  compact = false,
  summary,
  setColor,
  setIcon,
}: {
  icon: string;
  color: string;
  seed?: string;
  appearance: Required<AvatarAppearance>;
  setAppearance: (v: Required<AvatarAppearance>) => void;
  compact?: boolean;
  summary?: { name: string; space: string };
  setColor: (v: string) => void;
  setIcon: (v: string) => void;
}) {
  const { text } = useYotileText();
  const [customizing, setCustomizing] = useState(false);
  const controlsId = useId();
  const activeShape = resolvePlushShape(icon, seed);
  const isSticker = appearance.material === "sticker";
  const shapes = compact ? PLUSH_SHAPES.slice(0, 5) : PLUSH_SHAPES;
  return (
    <section
      aria-label={text("Avatar appearance", "头像外观")}
      className="group/avatar grid min-w-0 gap-4 rounded-xl border border-border/70 bg-card p-3 sm:p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span
          aria-hidden="true"
          className="grid size-14 shrink-0 place-items-center rounded-lg bg-muted/50"
        >
          <Avatar
            icon={icon}
            color={color}
            seed={seed}
            appearance={appearance}
            size={56}
            animate="never"
          />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="wrap-anywhere text-sm font-medium">
            {summary?.name ?? text("Avatar appearance", "头像外观")}
          </p>
          {summary && (
            <p className="wrap-anywhere text-xs text-muted-foreground">{summary.space}</p>
          )}
        </div>
        {summary && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={customizing}
            aria-controls={controlsId}
            onClick={() => setCustomizing(!customizing)}
          >
            {text("Customize Avatar", "自定义头像")}
          </Button>
        )}
      </div>
      <div
        id={controlsId}
        hidden={!!summary && !customizing}
        className={cn("space-y-4", summary && "border-t border-border/60 pt-4")}
      >
        <ToggleGroup
          aria-label={text("Avatar style", "头像材质")}
          value={activeShape ? [appearance.material] : []}
          onValueChange={(values) => {
            const material = values.at(-1);
            if (material !== "plush" && material !== "sticker") return;
            if (!activeShape) setIcon(plushIconValue("cercle"));
            setAppearance({ ...appearance, material });
          }}
        >
          <Toggle value="plush">{text("Plush", "毛绒")}</Toggle>
          <Toggle value="sticker">{text("Sticker", "贴纸")}</Toggle>
        </ToggleGroup>
        <p
          role="status"
          className="hidden text-xs text-muted-foreground group-has-[[data-sticker-fallback]]/avatar:block"
        >
          {STICKER_FALLBACK()}
        </p>
        <div className="grid min-w-0 gap-3.5">
          <fieldset>
            <legend className="mb-2.5 text-xs font-medium text-muted-foreground">
              {text("Shape", "形状")}
            </legend>
            <div className={cn("grid grid-cols-5 gap-1.5", !compact && "sm:grid-cols-10")}>
              {shapes.map((shape) => {
                const selected = activeShape === shape.id;
                return (
                  <button
                    type="button"
                    key={shape.id}
                    title={shape.label}
                    aria-label={text(`Shape ${shape.label}`, `形象 ${shape.label}`)}
                    aria-pressed={selected}
                    className={cn(
                      "flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border p-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-foreground/25 bg-accent/80 shadow-xs"
                        : "border-transparent hover:bg-muted/60",
                    )}
                    onClick={() => setIcon(plushIconValue(shape.id))}
                  >
                    <Avatar
                      color={color}
                      icon={plushIconValue(shape.id)}
                      appearance={appearance}
                      seed={seed}
                      size={28}
                      animate="never"
                    />
                  </button>
                );
              })}
            </div>
          </fieldset>

          {activeShape && (
            <>
              <AvatarOptions
                label={text("Idle expression", "待机表情")}
                value={appearance.expression}
                options={{ ...AVATAR_EXPRESSIONS }}
                preview={(expression) => (
                  <Avatar
                    color={color}
                    icon={icon}
                    appearance={{ ...appearance, expression }}
                    seed={seed}
                    size={44}
                    animate="never"
                  />
                )}
                onChange={(expression) => setAppearance({ ...appearance, expression })}
              />
              {isSticker && (
                <AvatarOptions
                  label={text("Idle gaze", "待机视线")}
                  value={appearance.view}
                  options={{ ...STICKER_VIEWS }}
                  preview={(view) => (
                    <Avatar
                      color={color}
                      icon={icon}
                      appearance={{ ...appearance, view }}
                      seed={seed}
                      size={52}
                      animate="never"
                    />
                  )}
                  onChange={(view) => setAppearance({ ...appearance, view })}
                />
              )}
            </>
          )}

          <fieldset className="border-t border-border/60 pt-3.5">
            <legend className="mb-2.5 text-xs font-medium text-muted-foreground">
              {text("Color", "颜色")}
            </legend>
            <div className="flex flex-wrap gap-2.5">
              {palette().map(([label, value]) => {
                const selected = color.toLowerCase() === value;
                return (
                  <button
                    type="button"
                    key={value}
                    title={label}
                    aria-label={label}
                    aria-pressed={selected}
                    style={{ backgroundColor: value }}
                    className="grid size-6 cursor-pointer place-items-center rounded-full shadow-xs ring-offset-2 ring-offset-card transition-transform outline-none hover:scale-110 aria-pressed:ring-2 aria-pressed:ring-foreground/65 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setColor(value)}
                  >
                    {selected && <Check className="size-3.5 text-white" strokeWidth={3} />}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <details className="group border-t border-border/60 pt-2.5">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
              {text("Custom color or emoji", "自定义色码或改用 Emoji")}
            </summary>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className="grid gap-1 text-xs text-muted-foreground">
                {text("Hex color", "HEX 色码")}
                <Input
                  font="mono"
                  aria-invalid={!validColor(color)}
                  value={color}
                  maxLength={7}
                  onChange={(e) => setColor(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground">
                {text("Custom emoji", "自定义 Emoji")}
                <Input
                  value={activeShape ? "" : icon}
                  placeholder={text("e.g. 🦉", "例如 🦉")}
                  maxLength={128}
                  onChange={(e) => setIcon(e.target.value || plushIconValue("cercle"))}
                />
              </label>
            </div>
          </details>
          {!validColor(color) && (
            <p className="text-xs text-destructive-foreground">
              {text(
                "Enter a six-digit hex color such as #d64550.",
                "请输入六位 HEX 色码，如 #d64550。",
              )}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

export function ExecutionDefaults({
  environmentId,
  projectId,
  defaultModel,
  defaultRuntimeMode,
  setDefaultModel,
  setDefaultRuntimeMode,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  defaultModel: ModelSelection | null;
  defaultRuntimeMode: RuntimeMode | null;
  setDefaultModel: (v: ModelSelection | null) => void;
  setDefaultRuntimeMode: (v: RuntimeMode | null) => void;
}) {
  const { text } = useYotileText();
  const m = useMessages();
  const navigate = useNavigate();
  const unifiedSettings = useEnvironmentSettings(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = config?.providers ?? EMPTY_SERVER_PROVIDERS;
  const settings = config?.settings;
  const entries = settings ? providerInstanceEntriesFor(providers, settings, projectId) : [];
  const globalModel =
    settings?.defaultModelSelection ??
    (settings ? resolveProjectDefaultProviderModelSelection(providers, settings, projectId) : null);
  const activeSelection = defaultModel ?? globalModel;
  const modelOptions = activeSelection
    ? getCustomModelOptionsByInstance(
        unifiedSettings,
        providers,
        activeSelection.instanceId,
        activeSelection.model,
      )
    : new Map();
  const activeEntry = entries.find((entry) => entry.instanceId === activeSelection?.instanceId);
  const globalRuntimeMode = settings?.defaultRuntimeMode ?? "auto";
  const globalModeLabel = m(runtimeModeConfig[globalRuntimeMode].label);
  const activeMode = defaultRuntimeMode ?? globalRuntimeMode;
  const ActiveModeIcon = runtimeModeConfig[activeMode].icon;

  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">
          {text("Default model and permissions", "默认模型与权限")}
        </h3>
        <span className="text-xs text-muted-foreground">
          {text("Applies to new chats or on first binding", "新建会话或首次绑定时生效")}
        </span>
      </div>
      <div className="@container divide-y divide-border/60">
        <div className="grid items-center gap-3 py-3 @min-[32rem]:grid-cols-[minmax(0,1fr)_auto]">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-medium">
              {text("Default model", "默认模型")}
              {defaultModel === null && (
                <Badge variant="secondary">{text("Use global setting", "跟随全局")}</Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {text(
                "Choose a model and reasoning effort for new chats.",
                "设置新对话使用的模型与思考深度。",
              )}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 @min-[32rem]:justify-end">
            {activeSelection ? (
              <>
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={activeSelection.instanceId}
                  model={activeSelection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptions}
                  triggerClassName="h-8 max-w-52 rounded-lg border border-border/80 bg-background/80 px-2.5 text-xs"
                  onOpenProviderSetup={(instanceId) => {
                    void navigate({
                      to: "/settings/providers",
                      search: { environmentId, instanceId },
                    });
                  }}
                  onInstanceModelChange={(instanceId, model) =>
                    setDefaultModel(pickModelSelection(defaultModel, instanceId, model))
                  }
                />
                {defaultModel && activeEntry ? (
                  <TraitsPicker
                    provider={activeEntry.driverKind}
                    models={activeEntry.models}
                    model={defaultModel.model}
                    modelOptions={defaultModel.options ?? []}
                    closeOnClick={false}
                    allowPromptInjectedEffort={false}
                    triggerClassName="h-8 rounded-lg border border-border/80 bg-background/80 px-2.5 text-xs"
                    onModelOptionsChange={(options) =>
                      setDefaultModel(
                        createModelSelection(defaultModel.instanceId, defaultModel.model, options),
                      )
                    }
                  />
                ) : null}
                {defaultModel !== null ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    title={text("Reset to global default", "重置为跟随全局默认")}
                    aria-label={text("Reset default model", "重置默认模型")}
                    onClick={() => setDefaultModel(null)}
                  >
                    <RotateCcw className="size-3.5" />
                  </Button>
                ) : null}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                {text("No models available", "暂无可用模型")}
              </span>
            )}
          </div>
        </div>

        <div className="grid items-center gap-3 py-3 @min-[32rem]:grid-cols-[minmax(0,1fr)_auto]">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-medium">
              {text("Default permission mode", "默认权限模式")}
              {defaultRuntimeMode === null && (
                <Badge variant="secondary">{text("Use global setting", "跟随全局")}</Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {text(
                "Choose whether this Bot needs approval to run commands or edit files.",
                "控制该 Bot 执行命令和修改文件前是否需要审批确认。",
              )}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Select
              value={defaultRuntimeMode ?? "__global__"}
              onValueChange={(value) => {
                if (!value || value === "__global__") setDefaultRuntimeMode(null);
                else if ((runtimeModeOptions as readonly string[]).includes(value))
                  setDefaultRuntimeMode(value as RuntimeMode);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={text("Default permission mode", "默认权限模式")}
                className="min-w-36"
              >
                <SelectValue>
                  {(value: string | null) =>
                    !value || value === "__global__" ? (
                      <span className="flex items-center gap-1.5">
                        <ActiveModeIcon className="size-3.5 text-muted-foreground" />
                        <span>
                          {text(
                            `Use global setting (${globalModeLabel})`,
                            `跟随全局（${globalModeLabel}）`,
                          )}
                        </span>
                      </span>
                    ) : (
                      <span className="flex items-center gap-1.5">
                        <ActiveModeIcon className="size-3.5 text-muted-foreground" />
                        <span>{m(runtimeModeConfig[value as RuntimeMode].label)}</span>
                      </span>
                    )
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="__global__">
                  {text(
                    `Use global setting (${globalModeLabel})`,
                    `跟随全局（${globalModeLabel}）`,
                  )}
                </SelectItem>
                {runtimeModeOptions.map((mode) => {
                  const Icon = runtimeModeConfig[mode].icon;
                  return (
                    <SelectItem key={mode} value={mode}>
                      <span className="flex items-center gap-2">
                        <Icon className="size-3.5 text-muted-foreground" />
                        <span>{m(runtimeModeConfig[mode].label)}</span>
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
            {defaultRuntimeMode !== null ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                title={text("Reset to global default", "重置为跟随全局默认")}
                aria-label={text("Reset default permission mode", "重置默认权限模式")}
                onClick={() => setDefaultRuntimeMode(null)}
              >
                <RotateCcw className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ProjectPicker({
  botId,
  environmentId,
  root,
  projects,
  change,
}: {
  botId: string;
  environmentId: EnvironmentId;
  root: string;
  projects: LinkedProject[];
  change: (p: LinkedProject[]) => void;
}) {
  const { text } = useYotileText();
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const candidates = useProjects()
    .filter(
      (p) =>
        p.environmentId === environmentId &&
        !p.archivedAt &&
        !isBotProject(p.id) &&
        !isScratchProject(p, config?.scratchWorkspaceRoot ?? null) &&
        !/[\\/]\.t3[\\/]scratch(?:[\\/]|$)/i.test(p.workspaceRoot) &&
        !/^no project$/i.test(p.title.trim()) &&
        p.workspaceRoot !== root &&
        !p.workspaceRoot.startsWith(root + "/"),
    )
    .map((p) => ({ id: String(p.id), name: p.title, path: p.workspaceRoot }));
  const sameProject = (a: LinkedProject, b: LinkedProject) =>
    Boolean((a.key && b.key && a.key === b.key) || (a.id && b.id && a.id === b.id));
  const needle = search.trim().toLocaleLowerCase();
  const matches = (p: LinkedProject) =>
    (p.name + " " + p.path + " " + (p.key ?? "")).toLocaleLowerCase().includes(needle);

  function row(p: LinkedProject) {
    const selected = projects.some((x) => sameProject(x, p));
    const itemKey = p.key || p.id || p.name;
    return (
      <div
        key={itemKey}
        className={cn(
          "rounded-xl border",
          selected ? "border-foreground/25 bg-accent/85" : "border-border/80 bg-card/95",
        )}
      >
        <div className="flex items-center">
          <button
            type="button"
            role="checkbox"
            aria-checked={selected}
            onClick={() =>
              change(selected ? projects.filter((x) => !sameProject(x, p)) : [...projects, p])
            }
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-start hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              className={cn(
                "grid size-4 shrink-0 place-items-center rounded border transition-colors",
                selected
                  ? "border-foreground bg-foreground text-background"
                  : "border-input bg-background",
              )}
            >
              {selected && <Check className="size-3" strokeWidth={2.5} />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="truncate text-sm font-medium">{p.name}</span>
                {p.missing ? (
                  <Badge variant="outline">{text("Not checked out locally", "本机未检出")}</Badge>
                ) : null}
                {selected && !p.key && (
                  <span className="text-xs text-muted-foreground">{text("Unsaved", "待保存")}</span>
                )}
              </span>
              <span
                title={p.path || p.key}
                className="block truncate font-mono text-[11px] text-muted-foreground"
              >
                {p.path ||
                  p.key ||
                  text("Matches automatically after local checkout", "等待本机检出后自动匹配")}
              </span>
            </span>
          </button>
          {selected && p.key && (
            <Button
              type="button"
              variant="ghost-muted"
              size="sm"
              className="me-2 shrink-0"
              aria-label={p.name + text(" across devices", "的设备匹配")}
              aria-expanded={expanded.has(p.key)}
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(itemKey)) next.delete(itemKey);
                  else next.add(itemKey);
                  return next;
                })
              }
            >
              {text("Device matches", "设备匹配")}{" "}
              <ChevronRight
                aria-hidden="true"
                className={cn("size-3.5", expanded.has(itemKey) && "rotate-90")}
              />
            </Button>
          )}
        </div>
        {selected && p.key && expanded.has(itemKey) && (
          <ProjectDeviceMatches
            botId={botId}
            localId={environmentId}
            projectName={p.name}
            projectKey={p.key}
          />
        )}
      </div>
    );
  }

  // Keep the saved repository key and local mapping even when T3 uses a different title.
  const selectedProjects = projects.map((p) => {
    const candidate = candidates.find((c) => sameProject(p, c));
    return candidate ? { ...p, name: candidate.name } : p;
  });
  const visible = [
    ...selectedProjects,
    ...candidates.filter((c) => !projects.some((p) => sameProject(p, c))),
  ].filter(matches);
  return (
    <section className="space-y-2.5">
      <h3 className="flex items-center justify-between text-sm font-medium">
        {text("Link projects", "关联业务项目")}
        <Badge variant="secondary">
          {text("Selected", "已选")} {projects.length}
        </Badge>
      </h3>
      <div className="relative">
        <Input
          type="search"
          aria-label={text("Search projects", "搜索项目")}
          placeholder={text("Search project names or paths", "搜索项目名称或路径")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {!search && (
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute end-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
        )}
      </div>
      <div className="grid max-h-60 gap-1.5 overflow-y-auto">
        {visible.map(row)}
        {!visible.length && (
          <p className="rounded-xl border border-dashed border-border p-3 text-xs text-muted-foreground">
            {search
              ? text("No matching projects", "没有匹配的项目")
              : text("No projects available to link", "暂无可关联的业务项目")}
          </p>
        )}
      </div>
    </section>
  );
}

export function SpaceSelect({
  spaces,
  value,
  onChange,
}: {
  spaces: readonly SpaceSummary[];
  value: string | null;
  onChange: (spaceId: string | null) => void;
}) {
  const { text } = useYotileText();
  if (!spaces.length) return null;
  const active = spaces.find((space) => space.id === value);
  return (
    <div className="grid gap-1.5 text-sm font-medium">
      <span>{text("Space", "所属领域")}</span>
      <Select
        value={active ? active.id : "__general__"}
        onValueChange={(next) => {
          if (!next) return;
          onChange(next === "__general__" ? null : next);
        }}
      >
        <SelectTrigger aria-label={text("Space", "所属领域")} className="w-full">
          <SelectValue>
            {() =>
              active ? (
                <span className="flex items-center gap-2">
                  {active.color && (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: active.color }}
                    />
                  )}
                  <span className="truncate">{active.name}</span>
                </span>
              ) : (
                <span>{text("General", "通用")}</span>
              )
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="__general__">{text("General", "通用")}</SelectItem>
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
  );
}
