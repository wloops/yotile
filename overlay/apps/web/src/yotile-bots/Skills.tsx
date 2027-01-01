import { useEffect, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  isProviderWorkspaceSnapshotPending,
  type ServerProviderSkill,
} from "@t3tools/contracts/server";
import type { AgentToolsSkill } from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "gt-react";
import { ChevronRight, Search } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  describeSkillFile,
  listBotSkillFiles,
  skillFileEndpoint,
  type BotSkillFile,
  type SkillDocument,
} from "./botSkillFiles";
import { collectBotSkillSnapshots } from "./botSkillDiscovery";
import { messageOf, request, type Bot } from "./client";
import { unwrap } from "./native";
import { useYotileText } from "./i18n";

type SkillMode = "inherit" | "on" | "off";
type SkillSelection = { file: BotSkillFile } | { device: AgentToolsSkill };
const nameKey = (name: string) => name.toLowerCase();
const rowStyle = "flex min-w-0 items-center gap-2 px-3.5 py-2.5 sm:gap-4";
const listStyle = "divide-y divide-border/70 rounded-xl border border-border/80 bg-card/70";

export function Skills({
  bot,
  environmentId,
}: {
  bot: Pick<Bot, "id" | "dir" | "projectId">;
  environmentId: EnvironmentId;
}) {
  const { text } = useYotileText();
  const { id, dir, projectId } = bot;
  const query = useEnvironmentQuery(
    projectId ? serverEnvironment.toolsList({ environmentId, input: { projectId } }) : null,
  );
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const settings = useAtomValue(settingsAtom);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const write = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const messages = useMessages();
  const [files, setFiles] = useState<BotSkillFile[] | null>(null);
  const [fileError, setFileError] = useState("");
  const [fileReload, setFileReload] = useState(0);
  const [overrideError, setOverrideError] = useState("");
  const [updating, setUpdating] = useState(false);
  const [term, setTerm] = useState("");
  const [onlyOverrides, setOnlyOverrides] = useState(false);
  const [showDevice, setShowDevice] = useState(false);
  const [selection, setSelection] = useState<SkillSelection | null>(null);
  const [notice, setNotice] = useState("");
  const [scan, setScan] = useState<{
    skills: readonly ServerProviderSkill[];
    complete: boolean;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void listBotSkillFiles(id).then(
      (items) => {
        if (active) setFiles(items);
      },
      (error: unknown) => {
        if (active) setFileError(messageOf(error));
      },
    );
    return () => {
      active = false;
    };
  }, [id, fileReload]);

  const enabledProviders = JSON.stringify(
    providers
      ?.filter((provider) => provider.enabled && provider.installed)
      .map((provider) => provider.instanceId)
      .sort() ?? [],
  );
  useEffect(() => {
    if (!projectId) return;
    const instanceIds = JSON.parse(enabledProviders) as ProviderInstanceId[];
    setScan(null);
    if (!instanceIds.length) return;
    const controller = new AbortController();
    void Promise.allSettled(
      instanceIds.map(async (instanceId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId, input: { instanceId, cwd: dir, fresh: true, omitProviders: false } },
          { signal: controller.signal, reportFailure: false, reportDefect: false },
        );
        return result._tag === "Success" ? { instanceId, providers: result.value.providers } : null;
      }),
    ).then((results) => {
      if (controller.signal.aborted) return;
      // A fresh scan can evict other providers' cwd entries from the shared cache.
      // Keep each requested result so the status does not depend on which provider finishes last.
      const snapshots = collectBotSkillSnapshots(
        dir,
        results.flatMap((result) =>
          result.status === "fulfilled" && result.value ? [result.value] : [],
        ),
      );
      setScan({
        skills: snapshots.flatMap((snapshot) => snapshot.skills),
        complete:
          snapshots.length === instanceIds.length &&
          snapshots.every((snapshot) => !isProviderWorkspaceSnapshotPending(snapshot)),
      });
    });
    return () => controller.abort();
  }, [dir, enabledProviders, environmentId, fileReload, projectId]);

  const overrides = new Map(
    Object.entries(
      projectId ? (settings?.projectSettingsOverrides[projectId]?.disabledSkills ?? {}) : {},
    ).map(([name, disabled]) => [nameKey(name), disabled]),
  );
  const deviceOff = new Set(settings?.disabledSkills.map(nameKey));
  const discovered = new Map<string, Set<string>>();
  for (const skill of scan?.skills ?? []) {
    if (!skill.enabled) continue;
    const key = nameKey(skill.name);
    const paths = discovered.get(key) ?? new Set<string>();
    paths.add(normalizeProjectPathForComparison(skill.path));
    discovered.set(key, paths);
  }
  const ownedPaths = new Set(
    files?.map(({ path }) => normalizeProjectPathForComparison(dir + "/" + path)),
  );
  const ownedNames = new Set(files?.map((file) => nameKey(file.name)));
  const deviceSkills =
    query.data?.skills.filter((skill) => {
      const key = nameKey(skill.name);
      const paths = discovered.get(key);
      return !ownedNames.has(key) || [...(paths ?? [])].some((path) => !ownedPaths.has(path));
    }) ?? [];
  const lookup = term.trim().toLowerCase();
  const matches = (skill: { name: string; description?: string | undefined }) =>
    nameKey(skill.name).includes(lookup) || !!skill.description?.toLowerCase().includes(lookup);
  const shownFiles = files?.filter(matches) ?? [];
  const shownDevice = deviceSkills.filter(
    (skill) => matches(skill) && (!onlyOverrides || overrides.has(nameKey(skill.name))),
  );
  const deviceOpen = showDevice || !!lookup;
  function modeFor(name: string): SkillMode {
    const override = overrides.get(nameKey(name));
    return override === undefined ? "inherit" : override ? "off" : "on";
  }

  async function change(name: string, mode: SkillMode) {
    if (!projectId || updating || !canWrite) return;
    setUpdating(true);
    setOverrideError("");
    setNotice("");
    try {
      const current = appAtomRegistry.get(settingsAtom);
      if (!current) throw new Error(text("Could not load project settings", "无法读取项目设置"));
      const project = current.projectSettingsOverrides[projectId] ?? {};
      const switches = Object.fromEntries(
        Object.entries(project.disabledSkills ?? {}).filter(
          ([key]) => nameKey(key) !== nameKey(name),
        ),
      );
      if (mode !== "inherit") switches[name] = mode === "off";
      unwrap(
        await write({
          environmentId,
          input: {
            patch: {
              projectSettingsOverrides: { [projectId]: { ...project, disabledSkills: switches } },
            },
          },
        }),
        messages,
      );
    } catch (error) {
      setOverrideError(messageOf(error));
    } finally {
      setUpdating(false);
    }
  }

  function switchFor(name: string) {
    const mode = modeFor(name);
    const inherited = settings
      ? text("Inherit default (", "继承默认（") +
        (deviceOff.has(nameKey(name)) ? text("Disabled", "禁用") : text("Enabled", "启用")) +
        text(")", "）")
      : text("Inherit default", "继承默认");
    return (
      <Select
        value={mode}
        disabled={!projectId || !settings || !canWrite || updating}
        onValueChange={(value) => {
          if (value === "inherit" || value === "on" || value === "off") void change(name, value);
        }}
      >
        <SelectTrigger
          size="sm"
          aria-label={name + text(" on this device", " 的设备状态")}
          className="w-auto shrink-0"
        >
          <SelectValue>
            {() =>
              mode === "inherit"
                ? inherited
                : mode === "on"
                  ? text("Enable", "启用")
                  : text("Disable", "禁用")
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end">
          <SelectItem value="inherit">{inherited}</SelectItem>
          <SelectItem value="on">{text("Enabled", "启用")}</SelectItem>
          <SelectItem value="off">{text("Disabled", "禁用")}</SelectItem>
        </SelectPopup>
      </Select>
    );
  }

  return (
    <div className="space-y-5">
      <h2 className="text-base font-semibold">{text("Bot skills", "这个 Bot 的技能")}</h2>
      <InputGroup>
        <InputGroupAddon className="text-muted-foreground">
          <Search aria-hidden className="size-4" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label={text("Search skills", "搜索技能")}
          placeholder={text("Search by name or purpose", "搜索技能名称或用途")}
          value={term}
          onChange={(event) => setTerm(event.target.value)}
        />
      </InputGroup>
      {overrideError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {overrideError}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      <section aria-labelledby="bot-owned-skills">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id="bot-owned-skills" className="text-sm font-medium">
            {text("Bot-specific", "Bot 专属")}
          </h3>
          <span className="text-xs text-muted-foreground">
            {text("Files sync with this Bot", "文件随 Bot 同步")}
          </span>
        </div>
        {fileError ? (
          <div role="alert" className={listStyle + " px-3.5 py-2 text-xs text-muted-foreground"}>
            {text("Could not load Bot skills · ", "无法读取专属技能 ·")} {fileError}
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setFileError("");
                setFileReload((value) => value + 1);
              }}
            >
              {text("Retry", "重试")}
            </Button>
          </div>
        ) : shownFiles.length ? (
          <ul className={listStyle}>
            {shownFiles.map((file) => {
              const path = normalizeProjectPathForComparison(dir + "/" + file.path);
              const paths = discovered.get(nameKey(file.name));
              const recognized = paths?.has(path);
              const disabled =
                modeFor(file.name) === "off" ||
                (modeFor(file.name) === "inherit" && deviceOff.has(nameKey(file.name)));
              const status = file.error
                ? text("Unavailable", "无法读取")
                : disabled
                  ? text("Disabled on this device", "此设备禁用")
                  : recognized
                    ? text("Detected on this device", "此设备已识别")
                    : projectId && enabledProviders !== "[]" && scan === null
                      ? text("Detecting", "正在识别")
                      : scan?.complete
                        ? text("Undetected on this device", "此设备未识别")
                        : text("Detection status unavailable", "识别状态不可用");
              return (
                <li key={file.path} className={rowStyle}>
                  <div className="min-w-0 flex-1">
                    <p className="wrap-anywhere font-medium">{file.name}</p>
                    {file.description && (
                      <p className="line-clamp-1 text-xs text-muted-foreground">
                        {file.description}
                      </p>
                    )}
                  </div>
                  <span className="max-w-20 text-end text-xs text-muted-foreground sm:max-w-none">
                    {status}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={text("Details for ", "详情 ") + file.name}
                    onClick={() => {
                      setNotice("");
                      setSelection({ file });
                    }}
                  >
                    {text("Details", "详情")}
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={listStyle + " px-3.5 py-3 text-xs text-muted-foreground"}>
            {files === null
              ? text("Loading Bot skills…", "正在读取专属技能…")
              : lookup
                ? text("No matching Bot skills", "没有匹配的专属技能")
                : text("This Bot has no custom skills yet", "这个 Bot 还没有专属技能")}
          </p>
        )}
      </section>
      <section aria-labelledby="device-skills" className="border-t border-border/70 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            id="device-skills"
            size="sm"
            variant="ghost"
            className="-ms-2 px-2"
            aria-expanded={deviceOpen}
            aria-controls="device-skill-list"
            disabled={!!lookup}
            onClick={() => setShowDevice((value) => !value)}
          >
            <ChevronRight
              className={"size-4 shrink-0 transition-transform" + (deviceOpen ? " rotate-90" : "")}
            />
            {text("Inherited from device", "设备继承")}
            {query.data && (
              <span className="text-xs text-muted-foreground">
                {deviceOpen ? shownDevice.length : deviceSkills.length}
              </span>
            )}
          </Button>
          <span className="text-xs text-muted-foreground">
            {text("Overrides apply only to this device", "覆盖仅此设备")}
          </span>
        </div>
        <div id="device-skill-list" hidden={!deviceOpen} className="mt-2 space-y-2">
          {deviceOpen && query.data && (
            <Button
              variant={onlyOverrides ? "secondary" : "outline"}
              size="sm"
              aria-pressed={onlyOverrides}
              onClick={() => setOnlyOverrides((value) => !value)}
            >
              {text("Show overrides only", "只看手动设置")}
            </Button>
          )}
          {deviceOpen &&
            (shownDevice.length ? (
              <ul className={listStyle}>
                {shownDevice.map((skill) => (
                  <li key={skill.name} className={rowStyle}>
                    <button
                      type="button"
                      aria-label={text("Details for ", "详情 ") + skill.name}
                      onClick={() => setSelection({ device: skill })}
                      className="min-w-0 flex-1 cursor-pointer rounded-sm text-start focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="block wrap-anywhere font-medium hover:underline">
                        {skill.name}
                      </span>
                      {skill.description && (
                        <span className="block line-clamp-1 text-xs text-muted-foreground">
                          {skill.description}
                        </span>
                      )}
                    </button>
                    {switchFor(skill.name)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={listStyle + " px-3.5 py-3 text-xs text-muted-foreground"}>
                {!projectId
                  ? text("Connect the Bot project first", "请先连接 Bot 项目")
                  : query.error
                    ? text("Could not load device skills · ", "无法读取设备技能 · ") + query.error
                    : query.isPending
                      ? text("Loading device skills…", "正在读取设备技能…")
                      : onlyOverrides && !lookup
                        ? text("No device overrides", "暂无手动设置的设备技能")
                        : text("No matching device skills", "没有匹配的设备技能")}
              </p>
            ))}
        </div>
      </section>
      <SkillDialog
        botId={id}
        selection={selection}
        close={() => setSelection(null)}
        renderSwitch={switchFor}
        overrideError={overrideError}
        onSaved={(file) => {
          setFiles(
            (current) => current?.map((item) => (item.path === file.path ? file : item)) ?? [file],
          );
          setNotice(
            text("Skill saved. It will sync with this Bot.", "技能已保存，将随 Bot 数据同步。"),
          );
          setFileError("");
          setFileReload((value) => value + 1);
          query.refresh();
        }}
      />
    </div>
  );
}

function SkillDialog({
  botId,
  selection,
  close,
  onSaved,
  renderSwitch,
  overrideError,
}: {
  botId: string;
  selection: SkillSelection | null;
  close: () => void;
  onSaved: (file: BotSkillFile) => void;
  renderSwitch: (name: string) => React.ReactNode;
  overrideError: string;
}) {
  const { text } = useYotileText();
  const file = selection && "file" in selection ? selection.file : null;
  const device = selection && "device" in selection ? selection.device : null;
  const skill = file ?? device;
  const path = file?.path;
  const [doc, setDoc] = useState<SkillDocument | null>(null);
  const [content, setContent] = useState("");
  const [editing, setEditing] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const dirty = editing && doc?.content !== content;

  useEffect(() => {
    setDoc(null);
    setContent("");
    setEditing(false);
    setDiscarding(false);
    setError("");
    setLoadError("");
    if (!path) return;
    let active = true;
    void request<SkillDocument>(skillFileEndpoint(botId, path)).then(
      (file) => {
        if (active) {
          setDoc(file);
          setContent(file.content);
        }
      },
      (error: unknown) => {
        if (active) setLoadError(messageOf(error));
      },
    );
    return () => {
      active = false;
    };
  }, [botId, path]);

  function requestClose() {
    if (saving) return;
    if (dirty) setDiscarding(true);
    else close();
  }

  async function save() {
    if (!path || !doc || saving || !dirty) return;
    setSaving(true);
    setError("");
    try {
      const saved = await request<SkillDocument>(skillFileEndpoint(botId, path), "PUT", {
        revision: doc.revision,
        content,
      });
      onSaved(describeSkillFile(path, saved.content));
      close();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={selection !== null}
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
      disablePointerDismissal={saving || dirty}
    >
      <DialogPopup className={file ? "max-w-2xl" : "max-w-md"} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{file?.name ?? device?.name}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {path ?? text("Device override for this Bot", "此 Bot 的设备级覆盖")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3">
          {device && (
            <p className="whitespace-pre-wrap wrap-anywhere text-sm">
              {device.description ||
                text("No description available on this device.", "设备未提供技能说明。")}
            </p>
          )}
          {skill && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {text("Enabled on this device only", "启用状态 · 仅此设备")}
              </span>
              {renderSwitch(skill.name)}
            </div>
          )}
          {overrideError && (
            <p role="alert" className="text-xs text-destructive-foreground">
              {overrideError}
            </p>
          )}
          {file &&
            (loadError ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {loadError}
              </p>
            ) : !doc ? (
              <p role="status" className="text-sm text-muted-foreground">
                {text("Reading SKILL.md…", "正在读取 SKILL.md…")}
              </p>
            ) : editing ? (
              <Textarea
                aria-label={text("SKILL.md contents", "SKILL.md 内容")}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                disabled={saving || discarding}
                className="h-[min(22rem,42dvh)] font-mono text-xs leading-relaxed"
              />
            ) : (
              <pre className="max-h-[min(22rem,42dvh)] overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border bg-muted/35 p-3 font-mono text-xs leading-relaxed">
                {doc.content}
              </pre>
            ))}
          {error && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {error}
            </p>
          )}
          {discarding && (
            <p role="alert" className="text-sm">
              {text("Discard unsaved changes?", "有尚未保存的修改，是否放弃？")}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {discarding ? (
            <>
              <Button variant="outline" onClick={() => setDiscarding(false)}>
                {text("Keep editing", "继续编辑")}
              </Button>
              <Button variant="destructive" onClick={close}>
                {text("Discard changes", "放弃修改")}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" disabled={saving} onClick={requestClose}>
                {text("Close", "关闭")}
              </Button>
              {doc &&
                (editing ? (
                  <Button disabled={saving || !dirty} onClick={() => void save()}>
                    {saving ? text("Saving…", "正在保存…") : text("Save skill", "保存技能")}
                  </Button>
                ) : (
                  <Button onClick={() => setEditing(true)}>{text("Edit skill", "编辑技能")}</Button>
                ))}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
