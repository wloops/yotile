import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import {
  type Bot,
  connectIdentity,
  refreshDeviceIdentity,
  messageOf,
  request,
  useBots,
} from "./client";
import { Appearance, SpaceSelect } from "./SettingsPanel";
import { validColor } from "./BotIdentity";
import { exportBotAvatar } from "./avatarExport";
import {
  avatarAppearanceForSave,
  plushIconValue,
  resolveAvatarAppearance,
  type PlushShapeId,
} from "./avatarAppearance";
import { pickLocale, useYotileText } from "./i18n";

const PRESETS = () =>
  [
    {
      label: pickLocale("Engineering Lead", "研发总管"),
      shape: "cercle" as PlushShapeId,
      color: "#d64550",
      instructions: pickLocale(
        "You lead engineering across my projects. Communicate concisely in English by default. Break down complex requests and diagnose errors. Delegate lengthy code changes and research to the relevant projects as background tasks. Keep the main chat responsive.",
        "你是我的跨项目研发总管，默认用简洁中文沟通。遇到复杂需求或报错时先帮我拆解定位，把耗时的代码改动和调研通过后台任务派给对应项目去跑，主对话保持轻量随时响应我。",
      ),
    },
    {
      label: pickLocale("Project Lead", "项目负责人"),
      shape: "hexagone" as PlushShapeId,
      color: "#d6b98c",
      instructions: pickLocale(
        "Track progress, requirements, demo acceptance, and release readiness for the assigned project. Structure your findings and save important decisions to long-term memory promptly.",
        "你负责持续跟进指定业务项目的进展、需求梳理、Demo 验收和上线清点。保持结构化结论输出，重要决定及时写入长期记忆。",
      ),
    },
    {
      label: pickLocale("Daily Review", "每日巡检"),
      shape: "galet" as PlushShapeId,
      color: "#469cf0",
      instructions: pickLocale(
        "Regularly review recent commits, unfinished branches, and risks in linked repositories. Send a morning brief of up to five lines. Keep it short when everything looks good.",
        "你负责定期巡检关联仓库的近期提交、未完成分支和风险项，输出 5 行以内精炼晨报；没有异常时尽量简洁。",
      ),
    },
  ] as const;

export function CreateBot({
  environmentId,
  initialSpaceId = null,
  close,
  created,
}: {
  environmentId: EnvironmentId;
  initialSpaceId?: string | null;
  close: () => void;
  created: (bot: Bot) => Promise<void>;
}) {
  const { text } = useYotileText();
  const { spaces } = useBots();
  const [spaceId, setSpaceId] = useState(initialSpaceId);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState(plushIconValue("cercle"));
  const [appearance, setAppearance] = useState(() => resolveAvatarAppearance());
  const [color, setColor] = useState<string>("#d64550");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    setBusy(true);
    setError("");
    try {
      const nextIcon = icon.trim() || "🤖";
      const avatarAppearance = avatarAppearanceForSave(appearance);
      const avatarImage = await exportBotAvatar({
        icon: nextIcon,
        color,
        seed: name.trim() || "cercle",
        appearance,
      });
      const { creationCredential, ...bot } = await request<Bot & { creationCredential?: string }>(
        "",
        "POST",
        {
          issueCredential: true,
          environmentId,
          name: name.trim(),
          spaceId: spaces.some((space) => space.id === spaceId) ? spaceId : null,
          color,
          icon: nextIcon,
          ...(avatarAppearance ? { avatarAppearance } : {}),
          ...(avatarImage ? { avatarImage } : {}),
          instructions,
        },
      );
      if (creationCredential) await connectIdentity(bot.id, creationCredential);
      else await refreshDeviceIdentity();
      await created(bot);
      close();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div className="grid min-h-0 gap-4 overflow-y-auto overscroll-contain p-5">
            <div>
              <DialogTitle>{text("New Bot", "新建 Bot")}</DialogTitle>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {text(
                  "Has its own long-term memory and can delegate background work across projects.",
                  "拥有独立长期记忆，可跨项目后台派活",
                )}
              </p>
            </div>

            <SpaceSelect spaces={spaces} value={spaceId} onChange={setSpaceId} />

            <div className="flex flex-wrap items-center gap-1.5">
              {PRESETS().map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="rounded-full border border-border/80 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  onClick={() => {
                    if (!name.trim()) setName(preset.label);
                    setIcon(plushIconValue(preset.shape));
                    setColor(preset.color);
                    setInstructions(preset.instructions);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <Appearance
              icon={icon}
              color={color}
              seed={name.trim() || "cercle"}
              appearance={appearance}
              setAppearance={setAppearance}
              setColor={setColor}
              setIcon={setIcon}
              compact
            />

            <label className="grid gap-1.5 text-sm font-medium">
              {text("Name", "名称")}
              <Input
                autoFocus
                required
                maxLength={100}
                placeholder={text(
                  "e.g. Engineering Lead, Integration Lead",
                  "例如：研发总管、工厂对接负责人",
                )}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className="grid gap-1.5 text-sm font-medium">
              {text("Instructions", "人设指令")}
              <Textarea
                value={instructions}
                placeholder={text(
                  "Describe this Bot’s responsibilities, reply style, and how it should collaborate…",
                  "描述这个 Bot 负责的领域、回复风格与协作方式…",
                )}
                onChange={(e) => setInstructions(e.target.value)}
                rows={3}
              />
            </label>

            {error && (
              <p role="alert" className="text-xs text-destructive-foreground">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 justify-end gap-2 border-t border-border/60 px-5 py-3">
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>
              {text("Cancel", "取消")}
            </Button>
            <Button disabled={busy || !name.trim() || !validColor(color)} type="submit">
              {busy ? text("Creating…", "创建中…") : text("Create Bot", "创建 Bot")}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
