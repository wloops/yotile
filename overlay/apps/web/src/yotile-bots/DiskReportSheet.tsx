import { Tabs } from "@base-ui/react/tabs";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { toastManager } from "~/components/ui/toast";
import { getDiskCheckReport, type DiskCheckStatus } from "./client";
import { CacheReportList, diskCleanupPrompt, WorktreeReportList } from "./DiskCleanupSummary";
import { engineDate, engineError } from "./EnginePipelines";
import { useYotileText } from "./i18n";

const tabClass =
  "relative cursor-pointer rounded-t-md px-2.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-active:bg-muted/40 data-active:text-foreground data-active:shadow-[inset_0_-2px_var(--color-foreground)]";
type Report = Awaited<ReturnType<typeof getDiskCheckReport>>;

export function DiskReportSheet({
  status,
  deviceId,
  scanning,
  scanNotice,
  refreshStatus,
  onClose,
}: {
  status: DiskCheckStatus;
  deviceId: string | null;
  scanning: boolean;
  scanNotice: string;
  refreshStatus: () => void;
  onClose: () => void;
}) {
  const { text } = useYotileText();
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<{ key: string; payload?: Report; error?: string }>();
  const [copied, setCopied] = useState<string>();
  const readKey = JSON.stringify([status.reportVersion, status.lastReportAt, scanning, revision]);
  useEffect(() => {
    let current = true;
    void getDiskCheckReport().then(
      (payload) => {
        if (current) setRead({ key: readKey, payload });
      },
      (error: unknown) => {
        if (current) setRead({ key: readKey, error: engineError(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [readKey]);

  const payload = read?.key === readKey ? read.payload : undefined;
  const error = read?.key === readKey ? read.error : undefined;
  const version = payload?.reportVersion;
  const wrongVersion =
    !!payload?.report && !!status.reportVersion && status.reportVersion !== version;
  const scan = wrongVersion
    ? null
    : (payload?.reportScan ??
      (version && version === status.reportVersion ? status.reportScan : null));
  const advisory = scan?.advisory;
  const prompt =
    payload?.report && !scanning && scan && version
      ? diskCleanupPrompt(deviceId, scan, version, payload.generatedAt ?? scan.startedAt)
      : null;
  const isCopied = !!prompt && copied === readKey;
  async function copyPrompt() {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(readKey);
    } catch {
      toastManager.add({
        type: "error",
        title: text("Could not write to the clipboard", "剪贴板写入失败"),
      });
    }
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent className="max-w-2xl">
        <SheetHeader className="shrink-0 border-b border-border/70 pe-12">
          <SheetTitle>{text("Disk Check Report", "磁盘巡检报告")}</SheetTitle>
          <SheetDescription>
            {text("Scan Time · ", "扫描时间 · ")}{" "}
            {engineDate(scan?.startedAt ?? (wrongVersion ? null : payload?.generatedAt))}
          </SheetDescription>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!prompt} onClick={() => void copyPrompt()}>
              {isCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {isCopied
                ? text("Copied", "已复制")
                : text("Copy Cleanup Prompt for Bot / AI", "复制清理提示词给 Bot / AI")}
            </Button>
            <span aria-live="polite" className="sr-only">
              {isCopied ? text("Cleanup prompt copied", "已复制清理提示词") : ""}
            </span>
            {(error || wrongVersion) && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  refreshStatus();
                  setRevision((value) => value + 1);
                }}
              >
                {text("Reload", "重新读取")}
              </Button>
            )}
          </div>
        </SheetHeader>
        <Tabs.Root defaultValue="worktree" className="flex min-h-0 flex-1 flex-col">
          <Tabs.List
            aria-label={text("Disk Check Report Contents", "磁盘巡检报告内容")}
            className="flex shrink-0 flex-wrap gap-1 border-b border-border/70 px-4 sm:px-6"
          >
            <Tabs.Tab className={tabClass} value="worktree">
              Worktree ({advisory?.worktreeCount ?? 0})
            </Tabs.Tab>
            <Tabs.Tab className={tabClass} value="caches">
              {text("Caches and Large Directories (", "缓存与大目录 (")}
              {advisory?.cacheCount ?? 0})
            </Tabs.Tab>
            <Tabs.Tab className={tabClass} value="raw">
              {text("Raw Report", "原始报告")}
            </Tabs.Tab>
          </Tabs.List>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
            {scanning && (
              <p role="status" className="mb-3 text-xs text-muted-foreground">
                {text(
                  "Disk check in progress. The report will refresh when the scan finishes.",
                  "正在巡检，完成后将刷新报告。",
                )}
              </p>
            )}
            {!scanning && scanNotice && (
              <p role="status" className="mb-3 text-xs text-muted-foreground">
                {scanNotice}
              </p>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : wrongVersion ? (
              <p role="status" className="text-sm text-muted-foreground">
                {text(
                  "The disk check report has changed. Reload to see the latest version.",
                  "巡检报告已更新，请重新读取当前版本。",
                )}
              </p>
            ) : !payload ? (
              <p role="status" className="text-sm text-muted-foreground">
                {text("Loading report…", "正在读取报告…")}
              </p>
            ) : payload.report === null ? (
              <p className="text-sm text-muted-foreground">
                {text("No saved disk check report yet.", "暂无已保存的巡检报告。")}
              </p>
            ) : (
              <>
                <Tabs.Panel value="worktree">
                  {advisory ? <WorktreeReportList advisory={advisory} /> : <NoSummary />}
                </Tabs.Panel>
                <Tabs.Panel value="caches">
                  {advisory ? <CacheReportList advisory={advisory} /> : <NoSummary />}
                </Tabs.Panel>
                <Tabs.Panel value="raw">
                  <pre className="select-text whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-relaxed">
                    {payload.report}
                  </pre>
                </Tabs.Panel>
              </>
            )}
          </div>
        </Tabs.Root>
      </SheetContent>
    </Sheet>
  );
}

function NoSummary() {
  const { text } = useYotileText();
  return (
    <p className="text-sm text-muted-foreground">
      {text(
        "This version has no directory summary. See the raw report.",
        "此版本没有目录摘要，可查看原始报告。",
      )}
    </p>
  );
}
