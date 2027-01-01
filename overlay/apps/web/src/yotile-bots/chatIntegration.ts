import { readFreshSessionArm } from "~/components/chat/freshSessionArms";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { toastManager } from "~/components/ui/toast";
import { pickLocale } from "./i18n";

export function topicBanner(
  item: ComposerBannerStackItem,
  enabled: boolean,
): ComposerBannerStackItem {
  return enabled
    ? {
        ...item,
        title: pickLocale("The next message starts a new topic", "下一条消息将开启新话题"),
        description: pickLocale(
          "Chat history stays available. The next message starts with fresh context.",
          "保留历史记录，新的上下文从下一条消息开始。",
        ),
        dismissLabel: pickLocale("Continue current topic", "继续当前话题"),
      }
    : item;
}

export function composerFreshArm(
  threadKey: string,
  available: boolean,
  topic: boolean | undefined,
  editing: boolean,
) {
  const armed = readFreshSessionArm(threadKey);
  if (topic && armed !== undefined && !available && !editing) {
    toastManager.add({
      type: "warning",
      title: pickLocale(
        "Could not start a new topic. Try again later or cancel the new topic.",
        "暂时无法开启新话题，请稍后重试或取消新话题。",
      ),
    });
    return null;
  }
  return available ? armed : undefined;
}

export function botHeaderActions(input: {
  ready: boolean;
  armed: boolean;
  busy: boolean;
  held: boolean;
  canStart: boolean;
  cancel: () => void;
  arm: () => void;
  focus: () => void;
  send: (text: string) => Promise<void>;
}) {
  const { ready, armed, busy, held, canStart, cancel, arm, focus, send } = input;
  return {
    pending: armed,
    toggle:
      armed && !busy && !held
        ? cancel
        : ready && canStart && !armed
          ? () => {
              arm();
              focus();
            }
          : undefined,
    send: ready && !armed ? send : undefined,
  };
}
