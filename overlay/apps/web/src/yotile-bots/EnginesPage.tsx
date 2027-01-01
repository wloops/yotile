import { Database, HardDrive, LayoutGrid, RefreshCw, Workflow } from "lucide-react";
import { useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Tabs } from "@base-ui/react/tabs";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { getSyncStatus, useBots, type SyncStatus } from "./client";
import { KernelFreezes, useKernelFreezes } from "./KernelFreezes";
import { DiskCheckCard } from "./DiskCheckCard";
import { refreshCleanupStatus } from "./diskSafetyStatus";
import { EngineLoadNotice, PipelineSection, useEnginesStatus } from "./EnginePipelines";
import { MemorySleepCard } from "./MemorySleepCard";
import { RoutineOverviewSection } from "./AgentRoutines";
import { StoragePanel } from "./StoragePanel";
import { SyncDialog } from "./SyncDialog";
import { useYotileText } from "./i18n";

export function systemSettingsSearch(search: Record<string, unknown>) {
  const { tab } = search;
  return tab === "storage" || tab === "disk" || tab === "pipelines" ? { tab } : {};
}

export function EnginesPage() {
  const { text } = useYotileText();
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const wide = useMediaQuery("sm");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyStatus, setLegacyStatus] = useState<SyncStatus | null>(null);
  const tab = systemSettingsSearch(search).tab ?? "overview";
  const tabs = [
    [
      "overview",
      LayoutGrid,
      text("Overview & Automation", "概览与自动化"),
      text("Manage background tasks on this host.", "管理本机运行的后台任务。"),
    ],
    [
      "disk",
      HardDrive,
      text("Disk & Cleanup", "磁盘与清理"),
      text(
        "Check available space and review items before removing them.",
        "检查可用空间，并在释放前核查清理项目。",
      ),
    ],
    [
      "storage",
      Database,
      text("Storage & Sync", "存储与同步"),
      text(
        "Monitor local storage, connected devices, and recovery options.",
        "查看本机存储、已接入设备与恢复选项。",
      ),
    ],
    [
      "pipelines",
      Workflow,
      text("Pipelines", "流水线"),
      text(
        "Manage external feedback pipelines and their shared schedule.",
        "管理外部反馈流水线及其共用排程。",
      ),
    ],
  ] as const;
  useBots();
  const status = useEnginesStatus();
  const { data, identity, loading, refresh } = status;
  const freezes = useKernelFreezes() ?? data?.freezes;
  const pipelineAttention =
    data?.pipelines.some(
      (pipeline) =>
        pipeline.lastError || pipeline.lastRunOk === false || pipeline.stateOwnerMismatch,
    ) || freezes?.some(({ job }) => job.kind === "pipeline");
  const active = tabs.find(([id]) => id === tab) ?? tabs[0];

  return (
    <SidebarInset className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden">
      <Tabs.Root
        value={tab}
        orientation={wide ? "vertical" : "horizontal"}
        onValueChange={(value) =>
          void navigate({
            to: "/yotile-bots/engines",
            search: systemSettingsSearch({ tab: value }),
          })
        }
        className="min-h-0 flex-1 overflow-y-auto bg-background text-foreground"
      >
        <div className="mx-auto w-full max-w-6xl px-4 pt-6 pb-10 sm:px-8 sm:pt-10">
          <h1 className="mb-5 text-2xl font-semibold tracking-tight sm:mb-7">
            {text("System Settings", "系统设置")}
          </h1>
          <div className="flex min-w-0 flex-col gap-5 sm:flex-row sm:items-start sm:gap-8">
            <Tabs.List
              aria-label={text("System Settings", "系统设置")}
              className="sticky top-0 z-10 -mx-1 flex shrink-0 gap-1 overflow-x-auto bg-background px-1 py-1 sm:top-5 sm:mx-0 sm:w-52 sm:flex-col sm:overflow-visible sm:px-0"
            >
              {tabs.map(([id, Icon, label]) => (
                <Tabs.Tab
                  key={id}
                  value={id}
                  className="flex shrink-0 cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 py-2 text-start text-sm font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-active:bg-accent data-active:text-accent-foreground"
                >
                  <Icon aria-hidden className="size-4 shrink-0" />
                  {label}
                  {id === "pipelines" && pipelineAttention && (
                    <span
                      className="ms-auto size-1.5 rounded-full bg-amber-500"
                      role="img"
                      aria-label={text("Needs attention", "需要关注")}
                    />
                  )}
                </Tabs.Tab>
              ))}
            </Tabs.List>
            <div className="min-w-0 flex-1 space-y-5 sm:border-s sm:border-border/60 sm:ps-8">
              <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-4">
                <div className="min-w-0 space-y-1">
                  <h2 className="text-lg font-semibold tracking-tight">{active[2]}</h2>
                  <p className="text-sm text-muted-foreground">{active[3]}</p>
                  {tab === "overview" && data && (
                    <p className="wrap-anywhere text-xs text-muted-foreground">
                      {text("Current Host · ", "当前主机 · ")}
                      {data.deviceId ?? text("This Host", "本机")}
                    </p>
                  )}
                </div>
                {tab !== "storage" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={loading}
                    onClick={() => {
                      refresh();
                      if (tab === "disk") refreshCleanupStatus();
                    }}
                  >
                    <RefreshCw className="size-3.5" /> {text("Refresh", "刷新")}
                  </Button>
                )}
              </header>
              {tab !== "storage" && <EngineLoadNotice status={status} />}
              <Tabs.Panel value="overview" className="space-y-5" key={"overview-" + identity}>
                {!!freezes?.length && <KernelFreezes freezes={freezes} refresh={refresh} />}
                {data && (
                  <>
                    <RoutineOverviewSection
                      routines={data.routines ?? []}
                      deviceId={data.deviceId}
                      stateError={data.routinesError}
                      refresh={refresh}
                    />
                    <MemorySleepCard
                      sleep={data.memorySleep}
                      canManageHost={data.canManageHost}
                      refresh={refresh}
                    />
                  </>
                )}
              </Tabs.Panel>
              <Tabs.Panel value="disk" key={"disk-" + identity}>
                {data && (
                  <DiskCheckCard
                    deviceId={data.deviceId}
                    status={data.diskCheck}
                    canManageHost={data.canManageHost}
                    refreshing={loading}
                    refresh={refresh}
                  />
                )}
              </Tabs.Panel>
              <Tabs.Panel value="storage">
                <StoragePanel openLegacy={() => setLegacyOpen(true)} />
              </Tabs.Panel>
              <Tabs.Panel value="pipelines" key={"pipelines-" + identity}>
                {data && <PipelineSection status={status} />}
              </Tabs.Panel>
            </div>
          </div>
        </div>
      </Tabs.Root>
      <SyncDialog
        open={legacyOpen}
        onOpenChange={setLegacyOpen}
        readStatus={getSyncStatus}
        status={legacyStatus}
        onStatusChange={setLegacyStatus}
      />
    </SidebarInset>
  );
}
