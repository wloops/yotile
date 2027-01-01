import { useAtomValue } from "@effect/atom-react";
import { request } from "@t3tools/client-runtime/rpc";
import { getBrowseParentPath } from "@t3tools/client-runtime/state/projects";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkStatus } from "@t3tools/contracts/peerLink";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Check, Monitor } from "lucide-react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useProjects } from "~/state/entities";
import { useEnvironment, useEnvironmentIdentities } from "~/state/environments";
import {
  offersLinkedEnvironmentsAtom,
  peerLinkEnvironment,
  useLinkedEnvironments,
} from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "~/state/session";
import { botIdFromWorkspaceRoot, botProjectId, useBots } from "./client";
import { pickLocale, useYotileText, type YotileLocale } from "./i18n";

type DeviceProjectMatch = { state: keyof ReturnType<typeof deviceMatchLabels>; path?: string };

function deviceMatchLabels(locale: YotileLocale) {
  return {
    "bot-not-synced": pickLocale("Bot has not synced", "Bot 未同步", locale),
    "legacy-config": pickLocale(
      "Could not verify legacy configuration",
      "无法确认旧版配置",
      locale,
    ),
    "link-not-synced": pickLocale("Project link has not synced", "关联未同步", locale),
    "no-mapping": pickLocale("Device has no mapping", "设备未提供映射", locale),
    "no-match": pickLocale("No Match", "未匹配", locale),
    matched: pickLocale("Matched", "已匹配", locale),
    "missing-directory": pickLocale("Directory unavailable", "目录不可用", locale),
    offline: pickLocale("Device offline", "设备离线", locale),
    expired: pickLocale("Device link expired", "设备链接已过期", locale),
    connecting: pickLocale("Connecting", "连接中", locale),
    disconnected: pickLocale("Device disconnected", "设备未连接", locale),
    "access-denied": pickLocale("Read access denied", "无读取权限", locale),
    "missing-bot-directory": pickLocale(
      "Could not locate the Bot directory",
      "无法定位 Bot 目录",
      locale,
    ),
    "read-error": pickLocale("Could not read", "读取失败", locale),
    checking: pickLocale("Checking…", "正在检查", locale),
  };
}

function readObject(file: ProjectReadFileResult): Record<string, unknown> {
  if (file.truncated)
    throw new Error(pickLocale("Project mapping file is too large", "项目映射文件过大"));
  const data: unknown = JSON.parse(file.contents);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(pickLocale("Invalid project mapping format", "项目映射格式无效"));
  return data as Record<string, unknown>;
}

// The saved key is the same even if each machine gives its checkout a different name.
function resolveDeviceProjectMatch(
  botFile: ProjectReadFileResult,
  pathsFile: ProjectReadFileResult,
  botId: string,
  key: string,
): DeviceProjectMatch {
  if (botFile.exists === false) return { state: "bot-not-synced" };
  const bot = readObject(botFile);
  if (bot.id !== botId || !Array.isArray(bot.projects))
    throw new Error(pickLocale("Invalid Bot configuration", "Bot 配置无效"));
  if (bot.projects.some((p) => typeof p?.key !== "string")) return { state: "legacy-config" };
  const project = bot.projects.find((p) => p.key === key);
  if (!project) return { state: "link-not-synced" };
  if (pathsFile.exists === false) return { state: "no-mapping" };
  const paths = readObject(pathsFile);
  if (!Object.hasOwn(paths, key)) return { state: "no-match" };
  const path = paths[key];
  if (typeof path !== "string" || !isAbsolutePath(path))
    throw new Error(pickLocale("Invalid project directory", "项目目录无效"));
  return { state: "matched", path };
}

// Earlier daemons published resolved paths using these fixed markers in AGENTS.md.
function readInstructionsMatch(
  config: ProjectReadFileResult,
  file: ProjectReadFileResult,
  key: string,
): DeviceProjectMatch | null {
  if (file.exists === false || file.truncated) return null;
  const projects = readObject(config).projects;
  if (!Array.isArray(projects)) return null;
  const name = projects.find((p) => p.key === key)?.name;
  if (typeof name !== "string" || projects.filter((p) => p.name === name).length !== 1) return null;
  const end = file.contents.lastIndexOf("\n\n## 工作约定\n\n");
  if (end < 0) return null;
  const beforeRules = file.contents.slice(0, end);
  const marker = "\n\n## 关联项目\n\n";
  const start = beforeRules.lastIndexOf(marker);
  if (start < 0) return null;
  const prefix = "- " + name;
  const lines = beforeRules.slice(start + marker.length).split("\n");
  if (lines.includes(prefix + "（本机未检出）")) return { state: "no-match" };
  const matches = lines.filter((entry) => entry.startsWith(prefix + " ("));
  if (matches.length !== 1) return null;
  const line = matches[0];
  const separator = line?.indexOf("): ", prefix.length + 2) ?? -1;
  const path = separator >= 0 ? line?.slice(separator + 3) : null;
  return path && isAbsolutePath(path) ? { state: "matched", path } : null;
}

function matchWithLabel({ state, ...match }: DeviceProjectMatch, locale: YotileLocale) {
  return { label: deviceMatchLabels(locale)[state], ...match };
}

export function resolveDeviceProject(
  botFile: ProjectReadFileResult,
  pathsFile: ProjectReadFileResult,
  botId: string,
  key: string,
  locale: YotileLocale = "zh",
) {
  return matchWithLabel(resolveDeviceProjectMatch(botFile, pathsFile, botId, key), locale);
}

export function matchFromInstructions(
  config: ProjectReadFileResult,
  file: ProjectReadFileResult,
  key: string,
  locale: YotileLocale = "zh",
) {
  const match = readInstructionsMatch(config, file, key);
  return match && matchWithLabel(match, locale);
}

const deviceProjectQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "yotile-bots:device-project-match",
  staleTimeMs: 0,
  execute: Effect.fnUntraced(function* (input: { dir: string; botId: string; key: string }) {
    const root = getBrowseParentPath(input.dir)?.replace(/[/\\]+$/, "");
    if (!root)
      return yield* Effect.fail(new Error(pickLocale("Invalid Bot directory", "Bot 目录无效")));
    const read = (path: string) =>
      request(WS_METHODS.projectsReadFile, {
        cwd: input.dir,
        relativePath: path,
        allowMissing: true,
      });
    const [botFile, pathsFile] = yield* Effect.all(
      [read("bot.json"), read(root + ".project-paths.json")],
      { concurrency: 2 },
    );
    let result = yield* Effect.try(() =>
      resolveDeviceProjectMatch(botFile, pathsFile, input.botId, input.key),
    );
    if (result.state === "no-mapping") {
      const instructions = yield* read("AGENTS.md").pipe(Effect.option);
      if (Option.isSome(instructions)) {
        result = readInstructionsMatch(botFile, instructions.value, input.key) ?? result;
      }
    }
    if (!result.path) return result;
    const { entries } = yield* request(WS_METHODS.filesystemGetMetadata, { paths: [result.path] });
    return entries[0]?.kind === "directory"
      ? result
      : { ...result, state: "missing-directory" as const };
  }),
});

function MatchRow({ device, match }: { device: string; match: DeviceProjectMatch }) {
  const { locale } = useYotileText();
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-1.5">
      <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
        <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="break-words">{device}</span>
      </span>
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        {match.state === "matched" && (
          <Check aria-hidden="true" className="size-3 text-emerald-600 dark:text-emerald-400" />
        )}
        {deviceMatchLabels(locale)[match.state]}
      </span>
      {match.path && (
        <code
          dir="auto"
          className="col-span-2 ps-5 font-mono text-[11px] break-all text-muted-foreground"
        >
          {match.path}
        </code>
      )}
    </li>
  );
}

function RemoteMatchRow({
  environmentId,
  label,
  botId,
  projectKey,
  workspace,
  linkStatus,
}: {
  environmentId: EnvironmentId;
  label: string;
  botId: string;
  projectKey: string;
  workspace?: string | undefined;
  linkStatus?: PeerLinkStatus | undefined;
}) {
  const environment = useEnvironment(environmentId);
  const phase = environment?.connection.phase;
  const allowed = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const home = environment?.serverConfig?.homeDirectory;
  const dir = workspace ?? (home ? resolveWorkspaceFilePath(".yotile/bots/" + botId, home) : null);
  const enabled = phase === "connected" && allowed && !!dir;
  const query = useEnvironmentQuery(
    enabled ? deviceProjectQuery({ environmentId, input: { dir, botId, key: projectKey } }) : null,
  );
  useLiveRefresh(
    () => {
      if (!query.isPending) query.refresh();
    },
    {
      enabled,
      key: JSON.stringify([environmentId, botId, projectKey]),
      intervalMs: 30_000,
    },
  );

  let match: DeviceProjectMatch;
  if (phase !== "connected" && (linkStatus === "unreachable" || phase === "offline"))
    match = { state: "offline" };
  else if (phase !== "connected" && linkStatus === "expired") match = { state: "expired" };
  else if (phase === "connecting" || phase === "reconnecting") match = { state: "connecting" };
  else if (phase !== "connected") match = { state: "disconnected" };
  else if (denied) match = { state: "access-denied" };
  else if (!dir && environment?.serverConfig) match = { state: "missing-bot-directory" };
  else if (query.error) match = { state: "read-error" };
  else match = query.data ?? { state: "checking" };
  return <MatchRow device={label} match={match} />;
}

export function ProjectDeviceMatches({
  botId,
  localId,
  projectKey,
  projectName,
}: {
  botId: string;
  localId: EnvironmentId;
  projectKey: string;
  projectName: string;
}) {
  const { text } = useYotileText();
  const identities = useEnvironmentIdentities();
  const offersLinks = useAtomValue(offersLinkedEnvironmentsAtom(localId));
  const canListLinks = useEnvironmentScope(localId, AuthAccessReadScope);
  const readLinks = offersLinks && canListLinks;
  const links = useEnvironmentQuery(
    readLinks ? peerLinkEnvironment.list({ environmentId: localId, input: {} }) : null,
  );
  const names = useLinkedEnvironments(readLinks ? null : localId);
  const devices = new Map(names);
  for (const peer of links.data?.links ?? []) devices.set(peer.environmentId, peer.label);
  for (const identity of identities) devices.set(identity.environmentId, identity.label);
  const allProjects = useProjects();
  const catalog = useBots();
  const local = catalog.bots
    .find((bot) => bot.id === botId)
    ?.projects.find((p) => p.key === projectKey);
  const localLabel = devices.get(localId);
  devices.delete(localId);
  return (
    <ul
      aria-label={projectName + text(" device matches", "的设备匹配")}
      className="mx-3 divide-y divide-border/50 border-t border-border/60 py-0.5"
    >
      <MatchRow
        device={
          localLabel ? text("This Host · ", "本机 · ") + localLabel : text("This Host", "本机")
        }
        match={
          catalog.error
            ? { state: "read-error" }
            : !local
              ? { state: "link-not-synced" }
              : local.missing || !local.path
                ? { state: "no-match" }
                : { state: "matched", path: local.path }
        }
      />
      {[...devices].map(([id, label]) => {
        const workspace = allProjects.find(
          (p) =>
            p.environmentId === id &&
            !p.archivedAt &&
            (botIdFromWorkspaceRoot(p.workspaceRoot) === botId || p.id === botProjectId(botId)),
        )?.workspaceRoot;
        const linkStatus = links.data?.links.find((peer) => peer.environmentId === id)?.status;
        return (
          <RemoteMatchRow
            key={id}
            environmentId={id}
            label={label}
            botId={botId}
            projectKey={projectKey}
            workspace={workspace}
            linkStatus={linkStatus}
          />
        );
      })}
      {links.error && (
        <li className="py-1.5 text-xs text-muted-foreground">
          {text("Could not load linked devices", "无法读取关联设备列表")}
        </li>
      )}
    </ul>
  );
}
