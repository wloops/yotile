import { useYotileLocale } from "./i18n";
import { getRetiredProjectChatMessage } from "./retiredProjectChat";

export { isRetiredProjectChatThread } from "./retiredProjectChat";

export function RetiredProjectChatNotice() {
  return getRetiredProjectChatMessage(useYotileLocale());
}
