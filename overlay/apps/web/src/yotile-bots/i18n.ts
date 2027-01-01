import { useSyncExternalStore } from "react";
import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import { resolveWebLocaleSelection } from "~/i18n/locales";
import { subscribeI18n } from "~/i18n/runtime";

import { getYotileLocale, setYotileLocaleResolver, type YotileLocale } from "./localeText.ts";

export { getYotileLocale, pickLocale, setYotileLocaleOverrideForTests, type YotileLocale } from "./localeText.ts";

function resolveBrowserLocale(): YotileLocale {
  try {
    const language = getClientSettings().language;
    const browserLocales =
      typeof navigator !== "undefined"
        ? (navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean))
        : [];
    const systemLocales =
      typeof window !== "undefined"
        ? (window.desktopBridge?.getPreferredSystemLanguages?.() ?? [])
        : [];
    const { catalogLocale } = resolveWebLocaleSelection(language, browserLocales, systemLocales);
    return /^zh(?:-|$)/i.test(catalogLocale) ? "zh" : "en";
  } catch {
    const nav = typeof navigator !== "undefined" ? (navigator.language ?? "") : "";
    return /^zh(?:-|$)/i.test(nav) ? "zh" : "en";
  }
}

setYotileLocaleResolver(resolveBrowserLocale);

function subscribe(listener: () => void): () => void {
  const unsubI18n = subscribeI18n(listener);
  const unsubSettings = subscribeClientSettings(listener);
  if (typeof window !== "undefined") {
    window.addEventListener("languagechange", listener);
  }
  return () => {
    unsubI18n();
    unsubSettings();
    if (typeof window !== "undefined") {
      window.removeEventListener("languagechange", listener);
    }
  };
}

export function useYotileLocale(): YotileLocale {
  return useSyncExternalStore(subscribe, getYotileLocale, () => "en");
}

export function useYotileText() {
  const locale = useYotileLocale();
  return {
    locale,
    isZh: locale === "zh",
    text: (en: string, zh: string) => (locale === "zh" ? zh : en),
  };
}
