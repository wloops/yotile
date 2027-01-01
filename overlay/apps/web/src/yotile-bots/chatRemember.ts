import { toastManager } from "~/components/ui/toast";
import { botRequest, messageOf } from "./client";
import { pickLocale } from "./i18n";

interface Input {
  requestId: string;
  environmentId: string;
  threadId: string;
  projectId?: string | undefined;
  remote: boolean;
  fact: string;
}
type Result =
  | {
      status: "confirm";
      options: {
        id: string;
        name: string;
        slug?: string;
        path: string;
        readers: { id: string; name: string }[];
      }[];
      text: string;
      confirmation: string;
      conflict?: boolean;
    }
  | { status: "saved"; name: string; path: string; added: boolean };

export async function rememberInChat(
  botId: string,
  input: Input,
  choice?: { scope: string; confirmation: string },
) {
  try {
    const result = await botRequest<Result>(botId, "/" + botId + "/memory/remember", "POST", {
      ...input,
      ...(choice ? { ...choice, confirmed: true } : {}),
    });
    if (result.status === "saved") {
      toastManager.add({
        type: "success",
        title: result.added
          ? pickLocale("Remembered", "已记住")
          : pickLocale("Already in memory", "这条记忆已存在"),
        description: result.name + " · " + result.path,
      });
      return;
    }
    const choose = (target: string) => () => {
      if (notice) toastManager.close(notice);
      void rememberInChat(botId, input, { scope: target, confirmation: result.confirmation });
    };
    const choices = result.options.map(({ id, name, slug, path, readers }) => ({
      id,
      props: {
        className: "h-auto max-w-full whitespace-normal break-all text-left",
        children:
          (id === "bot"
            ? pickLocale("This Bot · ", "此 Bot · ") + name
            : pickLocale("Project · ", "项目 · ") +
              name +
              pickLocale(" (", "（") +
              slug +
              pickLocale(")", "）")) +
          " · " +
          path +
          pickLocale(" / Pinned · Visible to: ", " / Pinned · 可读：") +
          readers
            .map(
              (reader) => reader.name + pickLocale(" (", "（") + reader.id + pickLocale(")", "）"),
            )
            .join(pickLocale(", ", "、")),
        onClick: choose(id),
      },
    }));
    const notice = toastManager.add({
      type: "info",
      timeout: 0,
      title: result.conflict
        ? pickLocale(
            "Memory or access has changed. Confirm again.",
            "记忆版本或可读范围已变化，请再次确认",
          )
        : pickLocale("Confirm memory scope", "确认记忆归属"),
      description: result.text,
      data: { fullDescription: true, actionLayout: "stacked-end", additionalActions: choices },
    });
  } catch (error) {
    toastManager.add({
      type: "error",
      title: pickLocale("Memory could not be saved", "记忆尚未写入"),
      description: messageOf(error),
      timeout: 0,
      actionProps: {
        children: pickLocale("Retry", "重试"),
        onClick: () => {
          void rememberInChat(
            botId,
            input,
            // Older daemons report expiration in Chinese without an error code.
            messageOf(error).includes("确认已过期") ? undefined : choice,
          );
        },
      },
    });
  }
}
