import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import {
  engineIdentitySnapshot,
  getKernelFreezes,
  messageOf,
  resolveKernelFreeze,
  subscribeIdentityChanges,
} from "./client";
import type { FreezeAction, KernelFreeze } from "./client";
import { cardClass } from "./ManagementPanels";
import { useYotileText } from "./i18n";

export function useKernelFreezes() {
  const identity = useSyncExternalStore(subscribeIdentityChanges, engineIdentitySnapshot);
  const [result, setResult] = useState<{ identity: number; freezes: KernelFreeze[] }>();
  useEffect(() => {
    let active = true;
    const refresh = () =>
      void getKernelFreezes()
        .then((data) => {
          if (active && Array.isArray(data.freezes)) setResult({ identity, freezes: data.freezes });
        })
        .catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener("yotile-kernel-freezes", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("yotile-kernel-freezes", refresh);
    };
  }, [identity]);
  return result?.identity === identity ? result.freezes : undefined;
}

function FreezeRow({ freeze, refresh }: { freeze: KernelFreeze; refresh: () => void }) {
  const { text } = useYotileText();
  const kinds: Record<string, string> = {
    routine: text("Bot Routines", "Bot 定时"),
    pipeline: text("Pipelines", "流水线"),
    room: text("Group Chats", "群聊"),
    memory_sleep: text("Memory Sleep", "记忆整理"),
    project_sleep: text("Project Memory Sleep", "项目记忆整理"),
    disk: text("Disk Checks", "磁盘巡检"),
  };
  const [action, setAction] = useState<FreezeAction>("skip_slot");
  const [busy, setBusy] = useState(false);
  async function resolve() {
    setBusy(true);
    try {
      await resolveKernelFreeze(freeze.id, action);
      window.dispatchEvent(new Event("yotile-kernel-freezes"));
      refresh();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: text("Could not unfreeze task", "解封失败"),
        description: messageOf(error),
      });
    }
    setBusy(false);
  }
  return (
    <li className="space-y-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <strong>{kinds[freeze.job.kind] ?? freeze.job.kind}</strong>
        <span className="break-all text-muted-foreground">
          {freeze.job.ownerId} · {freeze.job.id}
        </span>
      </div>
      <p className="text-sm">
        {freeze.detail} <code>{freeze.code}</code>
      </p>
      <p className="text-xs text-muted-foreground">
        {text("Last Known State · ", "最后已知状态 · ")} {freeze.lastState} ·{" "}
        {new Date(freeze.at).toLocaleString()}
      </p>
      {freeze.terminationPending && (
        <p role="status" className="text-sm">
          {text(
            "Waiting for confirmation that the previous T3 run ended",
            "等待确认旧 T3 运行已终止",
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={text("After Unfreezing", "解封后处理")}
          className="rounded-md border border-border bg-background p-1 text-sm"
          value={action}
          disabled={busy || freeze.terminationPending}
          onChange={(event) =>
            setAction(event.target.value === "retry_once" ? "retry_once" : "skip_slot")
          }
        >
          <option value="skip_slot">{text("Skip This Slot", "跳过本槽位")}</option>
          <option value="retry_once">{text("Retry Once", "补跑一次")}</option>
        </select>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || freeze.terminationPending}
          onClick={() => void resolve()}
        >
          {text("Confirm Review and Unfreeze", "确认已核查并解封")}
        </Button>
      </div>
    </li>
  );
}

export function KernelFreezes({
  freezes,
  refresh,
}: {
  freezes: KernelFreeze[];
  refresh: () => void;
}) {
  const { text } = useYotileText();
  return (
    <section
      className={cardClass}
      aria-label={text("Frozen Tasks (Fail-Closed)", "已冻结任务（Fail-Closed）")}
    >
      <h2 className="text-sm font-semibold">
        {text("Frozen Tasks (Fail-Closed)", "已冻结任务（Fail-Closed）")}
      </h2>
      {freezes.length ? (
        <ul className="space-y-2">
          {freezes.map((freeze) => (
            <FreezeRow key={freeze.id} freeze={freeze} refresh={refresh} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{text("No frozen tasks", "没有冻结任务")}</p>
      )}
    </section>
  );
}
