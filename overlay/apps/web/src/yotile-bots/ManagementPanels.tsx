import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Laptop,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import {
  autoPairLocalDevice,
  botRequest,
  hasDeviceIdentity,
  pairLocalDevice,
  revokeLocalDevice,
  refreshBots,
  subscribeIdentityChanges,
  saveBotPinnedFact,
  takePinnedDraft,
  connectIdentity,
  disconnectIdentity,
  messageOf,
  useBots,
  useLocalIdentity,
} from "./client";
import {
  actionLabels,
  blockNames,
  deliveryLabels,
  diagnosticRows,
  subscribeDiagnostics,
} from "./contextDelivery";
import { pickLocale, useYotileText } from "./i18n";

export const selectClass =
  "h-8 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40";
export const cardClass = "space-y-3.5 rounded-xl border border-border/80 bg-card/95 p-4 shadow-xs";

export function Confirm({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {children}
    </label>
  );
}

export function useBotResource<T>(botId: string, path: string) {
  const [result, setResult] = useState<T>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void botRequest<T>(botId, path).then(
      (data) => {
        if (active) setResult(data);
      },
      (reason) => {
        if (active) {
          setResult(undefined);
          setError(messageOf(reason));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [botId, path, attempt]);
  return { result, error, attempt, reload: () => retry((value) => value + 1) };
}

export function useManagementAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run };
}

export function ReadStatus({ error, reload }: { error: string; reload: () => void }) {
  const { text } = useYotileText();
  return error ? (
    <div className={cn(cardClass, "border-destructive/40")}>
      <p role="alert" className="text-sm text-destructive-foreground">
        {error}
      </p>
      <Button variant="outline" size="sm" onClick={reload}>
        <RefreshCw className="size-3.5" />
        {text("Reload", "重新读取")}
      </Button>
    </div>
  ) : (
    <div className={cardClass}>
      <p role="status" className="text-sm text-muted-foreground">
        {text("Loading…", "正在读取…")}
      </p>
    </div>
  );
}

export function SaveError({ error }: { error: string }) {
  return (
    error && (
      <p
        role="alert"
        className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
      >
        {error}
      </p>
    )
  );
}

export function DevicePairingPanel({ embedded = false }: { embedded?: boolean }) {
  const { text } = useYotileText();
  const paired = useSyncExternalStore(subscribeIdentityChanges, hasDeviceIdentity);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const action = useManagementAction();

  const body = (
    <div className="space-y-3">
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Laptop className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">
              {text("Local device connection", "本机设备连接")}
            </h2>
            <Badge size="sm" variant={paired ? "success" : "secondary"}>
              {paired ? text("Paired", "已配对") : text("Unpaired", "未配对")}
            </Badge>
          </div>
          {paired &&
            (confirmRevoke ? (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={action.busy}
                  onClick={() => setConfirmRevoke(false)}
                >
                  {text("Cancel", "取消")}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await revokeLocalDevice();
                      setConfirmRevoke(false);
                      toastManager.add({
                        type: "success",
                        title: text("Client unpaired", "已撤销此客户端配对"),
                      });
                    })
                  }
                >
                  {text("Confirm unpairing", "确认撤销配对")}
                </Button>
              </div>
            ) : (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={action.busy}
                onClick={() => setConfirmRevoke(true)}
              >
                {text("Unpair this client", "撤销此客户端配对")}
              </Button>
            ))}
        </div>
      )}

      {paired ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CheckCircle2 className="size-3.5 shrink-0 text-success-foreground" />
            {text(
              "This client is paired with the local Yotile service. It reconnects automatically after a refresh or restart.",
              "此客户端已与本机 Yotile 服务配对，刷新或重启后自动恢复。",
            )}
          </p>
          {embedded &&
            (confirmRevoke ? (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={action.busy}
                  onClick={() => setConfirmRevoke(false)}
                >
                  {text("Cancel", "取消")}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await revokeLocalDevice();
                      setConfirmRevoke(false);
                      toastManager.add({
                        type: "success",
                        title: text("Client unpaired", "已撤销此客户端配对"),
                      });
                    })
                  }
                >
                  {text("Confirm unpairing", "确认撤销")}
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={action.busy}
                onClick={() => setConfirmRevoke(true)}
              >
                {text("Unpair this client", "撤销此客户端配对")}
              </Button>
            ))}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              {text(
                "This client is disconnected. Connect below to pair once without a command-line code.",
                "本机客户端未连接；点击下方按钮即可自动完成一次性本机配对，无需命令行取码。",
              )}
            </p>
            <Button
              type="button"
              size="sm"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await autoPairLocalDevice();
                  await refreshBots();
                  toastManager.add({
                    type: "success",
                    title: text(
                      "Connected to the local Yotile service",
                      "已自动连接本机 Yotile 服务",
                    ),
                  });
                })
              }
            >
              {action.busy
                ? text("Connecting…", "连接中…")
                : text("Connect locally", "一键连接本机")}
            </Button>
          </div>
          <details className="group border-t border-border/60 pt-2.5">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
              {text(
                "Advanced: use a one-time pairing code from the command line",
                "高级：使用命令行一次性配对码",
              )}
            </summary>
            <form
              className="mt-2.5 flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const code = String(new FormData(form).get("code") ?? "").trim();
                form.reset();
                void action.run(async () => {
                  await pairLocalDevice(code);
                  await refreshBots();
                  toastManager.add({
                    type: "success",
                    title: text("Local client paired", "本机客户端配对成功"),
                  });
                });
              }}
            >
              <label className="grid min-w-48 flex-1 gap-1 text-xs font-medium text-muted-foreground">
                {text("One-time local pairing code", "本机一次性配对码")}
                <Input
                  nativeInput
                  name="code"
                  type={"pass" + "word"}
                  placeholder={text(
                    "Generated by scripts/pair-device.mjs",
                    "由 scripts/pair-device.mjs 生成",
                  )}
                  autoComplete="off"
                  required
                />
              </label>
              <Button type="submit" size="sm" variant="outline" disabled={action.busy}>
                {action.busy ? text("Pairing…", "配对中…") : text("Pair device", "配对设备")}
              </Button>
            </form>
          </details>
        </div>
      )}
      <SaveError error={action.error} />
    </div>
  );

  if (embedded) return body;
  return <section className={cardClass}>{body}</section>;
}

export function LocalIdentityPanel({ botId }: { botId: string }) {
  const { text } = useYotileText();
  const { connected } = useLocalIdentity(botId);
  const devicePaired = useSyncExternalStore(subscribeIdentityChanges, hasDeviceIdentity);
  const { busy, error, run } = useManagementAction();
  if (devicePaired) return <DevicePairingPanel />;
  return (
    <section className={cardClass}>
      {!connected && <DevicePairingPanel embedded />}
      <div className={cn(!connected && "border-t border-border/60 pt-3")}>
        <div className="mb-2 flex items-center gap-2">
          <ShieldCheck className="size-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">
            {text("Temporary Bot credential (legacy)", "单 Bot 临时凭据（兼容模式）")}
          </h2>
        </div>
        {connected ? (
          <div className="flex items-center justify-between gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {text("Connected for this page session only", "已连接，凭据仅在本次页面期间有效")}
            </span>
            <Button variant="outline" size="sm" onClick={() => disconnectIdentity(botId)}>
              {text("Disconnect", "断开")}
            </Button>
          </div>
        ) : (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              const form = event.currentTarget;
              const token = String(new FormData(form).get("bot-credential") ?? "").trim();
              form.reset();
              void run(() => connectIdentity(botId, token));
            }}
          >
            <label className="grid min-w-40 flex-1 gap-1.5 text-xs font-medium text-muted-foreground">
              {text("Credential", "凭据")}
              <Input
                nativeInput
                name="bot-credential"
                type="password"
                placeholder={text(
                  "Enter a temporary credential for one Bot",
                  "输入单 Bot 临时凭据",
                )}
                autoComplete="off"
                spellCheck={false}
                maxLength={256}
                required
                disabled={busy}
              />
            </label>
            <Button type="submit" size="sm" variant="outline" disabled={busy}>
              {busy ? text("Connecting…", "正在连接…") : text("Connect", "连接")}
            </Button>
          </form>
        )}
        <SaveError error={error} />
      </div>
    </section>
  );
}

const playbooks = {
  shared: {
    get title() {
      return pickLocale("Global principles", "全局原则");
    },
    get hint() {
      return pickLocale(
        "Collaboration rules and safety boundaries for all assistants",
        "所有助手共用的协作约定与安全边界",
      );
    },
  },
  dispatch: {
    get title() {
      return pickLocale("Delegation and recovery", "派活与恢复");
    },
    get hint() {
      return pickLocale(
        "Assigning tasks, resuming threads, and working across devices",
        "新任务派发、原线程续办与跨设备协作",
      );
    },
  },
  quality: {
    get title() {
      return pickLocale("Verification and independent review", "验证与独立评审");
    },
    get hint() {
      return pickLocale(
        "Delivery, testing, and review requirements for high-risk changes",
        "改动交付、测试要求与高风险评审门槛",
      );
    },
  },
  memory: {
    get title() {
      return pickLocale("Memory and maintenance", "记忆写入与整理");
    },
    get hint() {
      return pickLocale(
        "Remember routing, archiving, and periodic audits",
        "记住路由、归档策略与周期巡检",
      );
    },
  },
  cleanup: {
    get title() {
      return pickLocale("Wrap-up", "收尾边界");
    },
    get hint() {
      return pickLocale(
        "Keeping work in progress, stopping test processes, and closing tasks",
        "阶段保留、测试进程清理与结单边界",
      );
    },
  },
  schedule: {
    get title() {
      return pickLocale("Scheduled tasks", "定时任务");
    },
    get hint() {
      return pickLocale(
        "Scheduling, audits, and controlled context",
        "定时计划创建、巡检与受控上下文边界",
      );
    },
  },
} as const;

type PlaybookId = keyof typeof playbooks;

interface Playbook {
  id: string;
  name?: string;
  trigger?: string;
  content: string;
  revision: string;
}

export function RulesPanel({ botId }: { botId: string }) {
  const { text } = useYotileText();
  const [id, setId] = useState<PlaybookId>("shared");
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">
              {text("Rules and playbooks", "规则与操作手册")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {text(
                "Switch between global principles and task-specific playbooks. Connected Agents receive changes from the Hub.",
                "按需切换全局原则与分场景操作手册，已连接的 Agent 会从 Hub 接收更新。",
              )}
            </p>
          </div>
        </div>
        <div
          role="group"
          aria-label={text("Rules documents", "规则文档")}
          className="flex flex-wrap gap-1.5 rounded-xl border border-border/80 bg-card/90 p-1.5"
        >
          {(Object.keys(playbooks) as PlaybookId[]).map((key) => {
            const active = id === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setId(key)}
                className={cn(
                  "cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-foreground/75 hover:bg-muted/70 hover:text-foreground",
                )}
              >
                {playbooks[key].title}
              </button>
            );
          })}
        </div>
      </div>
      <PlaybookPanel key={id} botId={botId} id={id} path={"/playbooks/" + id} />
    </div>
  );
}

function PlaybookPanel({ botId, id, path }: { botId: string; id: PlaybookId; path: string }) {
  const resource = useBotResource<Playbook>(botId, path);
  if (!resource.result) return <ReadStatus {...resource} />;
  return (
    <PlaybookEditor
      key={resource.attempt + ":" + resource.result.revision}
      botId={botId}
      id={id}
      path={path}
      book={resource.result}
      reload={resource.reload}
    />
  );
}

function PlaybookEditor({
  botId,
  id,
  path,
  book,
  reload,
}: {
  botId: string;
  id: PlaybookId;
  path: string;
  book: Playbook;
  reload: () => void;
}) {
  const { text } = useYotileText();
  const [saved, setSaved] = useState(book);
  const [content, setContent] = useState(book.content);
  const [confirming, setConfirming] = useState(false);
  const action = useManagementAction();
  const dirty = content !== saved.content;

  async function commitSave() {
    if (!dirty) return;
    await action.run(async () => {
      const next = await botRequest<Playbook>(botId, path, "PUT", {
        content,
        expectedRevision: saved.revision,
        confirmed: true,
      });
      setSaved(next);
      setContent(next.content);
      setConfirming(false);
      toastManager.add({
        type: "success",
        title: text(`Saved “${playbooks[id].title}”`, `已保存「${playbooks[id].title}」`),
      });
    });
  }

  return (
    <form
      className={cardClass}
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty || action.busy) return;
        if (!confirming) {
          setConfirming(true);
          return;
        }
        void commitSave();
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold">{saved.name || playbooks[id].title}</h3>
          <p className="text-xs text-muted-foreground">{saved.trigger || playbooks[id].hint}</p>
        </div>
        <Badge size="sm" variant={dirty ? "secondary" : "outline"}>
          {dirty
            ? text("Unsaved changes", "有未保存改动")
            : text(`${content.length} characters`, `${content.length} 字`)}
        </Badge>
      </div>

      <Textarea
        aria-label={saved.name || playbooks[id].title}
        rows={16}
        spellCheck={false}
        className="bg-background/90 font-mono text-xs leading-relaxed"
        value={content}
        disabled={action.busy}
        onChange={(event) => {
          setContent(event.target.value);
          setConfirming(false);
        }}
      />

      <SaveError error={action.error} />
      {/* The daemon reports this permission error without a structured code. */}
      {action.error.includes("全局规则编辑权限") && (
        <p className="text-xs text-muted-foreground">
          {text(
            "The daemon restricts shared rule editing (",
            "提示：当前守护进程启用了规则编辑白名单限制（",
          )}
          <code>YOTILE_BOTS_RULE_EDITORS</code>
          {text(
            "). Grant this Bot editing access or edit global shared memory in the Memory tab.",
            "），如需直接在此保存，可开启当前助手编辑权限或改用「记忆 → 全局共享记忆」编辑。",
          )}
        </p>
      )}

      {confirming ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5">
          <span className="flex items-center gap-2 text-xs text-foreground">
            <AlertTriangle className="size-4 shrink-0 text-amber-500" />
            {text(
              "Saving will update all Bots that use this playbook. Save changes?",
              "保存后将同步影响所有使用该手册的 Bot，确认写入？",
            )}
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              type="button"
              variant="ghost"
              disabled={action.busy}
              onClick={() => setConfirming(false)}
            >
              {text("Cancel", "取消")}
            </Button>
            <Button size="xs" type="submit" disabled={action.busy}>
              {action.busy
                ? text("Saving…", "保存中…")
                : text("Confirm shared rule changes", "确认保存共享规则")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" type="submit" disabled={action.busy || !dirty}>
            {text("Save rules", "保存规则")}
          </Button>
          {dirty && (
            <Button
              size="sm"
              type="button"
              variant="ghost"
              disabled={action.busy}
              onClick={() => setContent(saved.content)}
            >
              {text("Revert changes", "还原改动")}
            </Button>
          )}
          <Button
            size="sm"
            type="button"
            variant="outline"
            className="ms-auto"
            disabled={action.busy}
            onClick={reload}
          >
            <RefreshCw className="size-3.5" />
            {text("Reload", "重新读取")}
          </Button>
        </div>
      )}
    </form>
  );
}

const reasonLabels: Record<string, string> = {
  get new() {
    return pickLocale("New chat", "新会话");
  },
  get epoch() {
    return pickLocale("Context epoch changed", "上下文代次变化");
  },
  get unknown() {
    return pickLocale("Delivery state unknown", "接收状态未知");
  },
  get unconfirmed() {
    return pickLocale("Previous turn unconfirmed", "上一轮未确认");
  },
  get unchanged() {
    return pickLocale("Content unchanged", "内容未变");
  },
  get changed() {
    return pickLocale("Content updated", "内容有更新");
  },
  get removed() {
    return pickLocale("Old content cleared", "已移除旧内容");
  },
  get matches() {
    return pickLocale("Relevant material found", "命中相关资料");
  },
  get "no-new-evidence"() {
    return pickLocale("No new evidence", "没有新增证据");
  },
  get "semantic-unavailable"() {
    return pickLocale(
      "Semantic search unavailable. Used basic search.",
      "语义检索不可用，已使用基础检索",
    );
  },
  get explicit() {
    return pickLocale("Explicit selection", "明确指定");
  },
  get named() {
    return pickLocale("Named in this turn", "本轮点名");
  },
  get reference() {
    return pickLocale("Linked reference", "引用关联");
  },
  get alias() {
    return pickLocale("Matched alias", "匹配别名");
  },
  get continuation() {
    return pickLocale("Continuing a task", "接续任务");
  },
  get confirmation() {
    return pickLocale("Only pending confirmation", "唯一待确认事项");
  },
  get ambiguous() {
    return pickLocale("No unique focus", "无法确定唯一焦点");
  },
  get unavailable() {
    return pickLocale("Project unavailable", "项目不可用");
  },
  get none() {
    return pickLocale("No project selected", "未指定项目");
  },
};

export function ContextDiagnostics({ botId }: { botId: string }) {
  const { text, locale } = useYotileText();
  const { bots } = useBots();
  const rows = useSyncExternalStore(subscribeDiagnostics, diagnosticRows).filter(
    (row) => row.botId === botId,
  );
  if (!rows.length) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-card/80 px-4 py-8 text-center">
        <p className="text-sm font-medium text-foreground">
          {text("No context deliveries yet", "暂无上下文交付记录")}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {text(
            "Chat with this Bot to see the context blocks and recall details for each turn in this page session.",
            "在本次页面打开期间与该 Bot 对话后，这里会展示每轮注入块与召回明细。",
          )}
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-2.5">
      {rows.map((row) => {
        const totalChars = row.blocks.reduce((sum, block) => sum + block.chars, 0);
        return (
          <details key={row.id} className={cn(cardClass, "group")}>
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-sm font-medium">
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
              <span className="tabular-nums text-xs text-muted-foreground">
                {new Date(row.at).toLocaleString(locale)}
              </span>
              <Badge size="sm" variant="outline">
                {row.roomId ? text("Room", "群聊") : text("Direct chat", "私聊")}
              </Badge>
              <Badge size="sm" variant="secondary">
                {row.remote ? text("Remote", "远端") : text("Local", "本机")}
              </Badge>
              <Badge size="sm" variant={row.status === "delivered" ? "success" : "secondary"}>
                {deliveryLabels[row.status]}
              </Badge>
              <span className="ms-auto text-xs text-muted-foreground tabular-nums">
                {totalChars.toLocaleString(locale)} {text("characters", "字符")}
              </span>
            </summary>
            <div className="space-y-2 border-t border-border/60 pt-3 text-xs break-all">
              <p className="font-mono text-muted-foreground">
                {text("Chat ", "会话")} {row.threadId}
              </p>
              <div className="grid gap-1">
                {row.blocks.map((block) => (
                  <div
                    key={block.kind}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5"
                  >
                    <span className="font-medium text-foreground">
                      {blockNames[block.kind]} · {actionLabels[block.action]}
                    </span>
                    <span className="text-muted-foreground">
                      {reasonLabels[block.reason] ?? block.reason} · {block.chars}{" "}
                      {text("characters", "字符")}
                    </span>
                  </div>
                ))}
              </div>
              <p>
                {text("Primary project ", "主项目")} {row.primary ?? text("None", "无")}
                {row.focusReason ? " · " + (reasonLabels[row.focusReason] ?? row.focusReason) : ""}
              </p>
              <p>
                {text("Related projects ", "参考项目")}{" "}
                {row.related.join(text(", ", "、")) || text("None", "无")}
              </p>
              <p>
                {text("Recall ", "召回")}{" "}
                {row.recallChars === undefined
                  ? text("Unknown", "未知")
                  : row.recallChars + text(" characters", " 字符")}
                {row.recallMode ? " · " + row.recallMode : ""}
              </p>
              {row.degraded && (
                <p className="text-warning-foreground">
                  {reasonLabels[row.degraded] ?? row.degraded}
                </p>
              )}
              {row.sources.length > 0 && (
                <ul className="list-inside list-disc space-y-0.5 text-muted-foreground">
                  {row.sources.map((source, index) => (
                    <li key={index}>
                      {source.scopeId &&
                        (bots.find((bot) => bot.id === source.scopeId)?.name ?? source.scopeId) +
                          " · "}
                      {source.relPath}
                      {source.line ? ":" + source.line : ""} · {source.chars}{" "}
                      {text("characters", "字符")}
                    </li>
                  ))}
                </ul>
              )}
              <p>
                {text("Playbooks loaded ", "手册加载")}{" "}
                {row.playbooks?.join(text(", ", "、")) ?? text("Unknown", "未知")}
              </p>
              <p>
                {text("Provider cache", "Provider 缓存")}{" "}
                {row.providerCache === "hit"
                  ? text("Hit", "命中")
                  : row.providerCache === "miss"
                    ? text("Miss", "未命中")
                    : text("Unknown", "未知")}
              </p>
            </div>
          </details>
        );
      })}
    </div>
  );
}

export function BotPinnedForm({
  botId,
  initialFact,
  onSaved,
  onDismiss,
}: {
  botId: string;
  initialFact?: string;
  onSaved: () => Promise<void>;
  onDismiss?: () => void;
}) {
  const { text } = useYotileText();
  const [fact, setFact] = useState(() => initialFact ?? takePinnedDraft(botId));
  const [notice, setNotice] = useState("");
  const action = useManagementAction();
  return (
    <form
      className={cn(cardClass, "mb-5 border-primary/30")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!fact.trim()) return;
        void action.run(async () => {
          const saved = await saveBotPinnedFact(botId, fact.trim());
          const msg = saved.added
            ? text("Saved to pinned memory", "已记入长期置顶记忆")
            : text("Already in pinned memory", "这条记忆已在置顶列表中");
          setNotice(msg);
          toastManager.add({ type: "success", title: msg });
          setFact("");
          await onSaved();
          onDismiss?.();
        });
      }}
    >
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">
          {text("Pending pinned memory", "待保存的长期置顶记忆")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {text(
            "Review the entry and save it. It will be available in future chats and protected from automatic cleanup.",
            "确认内容后直接保存，后续每次对话都会自动记住，不会被自动整理覆盖。",
          )}
        </p>
      </div>
      <Textarea
        aria-label={text("Add pinned memory", "添加置顶长期记忆")}
        placeholder={text(
          "e.g. Keep updates brief and lead with the conclusion",
          "例如：汇报尽量简短，先给结论再给细节",
        )}
        rows={3}
        className="bg-background/90"
        value={fact}
        maxLength={8000}
        onChange={(e) => {
          setFact(e.target.value);
          setNotice("");
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!fact.trim() || action.busy}>
          {action.busy
            ? text("Saving…", "保存中…")
            : text("Save to pinned memory", "保存到置顶记忆")}
        </Button>
        {onDismiss && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={action.busy}
            onClick={onDismiss}
          >
            {text("Cancel", "取消")}
          </Button>
        )}
      </div>
      <SaveError error={action.error} />
      {notice && (
        <p role="status" className="text-xs text-success-foreground">
          {notice}
        </p>
      )}
    </form>
  );
}
