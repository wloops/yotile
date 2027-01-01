export type YotileLocale = "en" | "zh";

let resolveLocale: () => YotileLocale = () => "en";
let testLocaleOverride: YotileLocale | undefined;

export function setYotileLocaleResolver(resolver: () => YotileLocale): void {
  resolveLocale = resolver;
}

export function setYotileLocaleOverrideForTests(locale?: YotileLocale): void {
  testLocaleOverride = locale;
}

export function getYotileLocale(): YotileLocale {
  return testLocaleOverride ?? resolveLocale();
}

export function pickLocale(
  en: string,
  zh: string,
  locale: YotileLocale = getYotileLocale(),
): string {
  return locale === "zh" ? zh : en;
}
