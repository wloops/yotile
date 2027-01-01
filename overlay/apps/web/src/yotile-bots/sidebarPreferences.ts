export const sidebarPreferenceKey = "yotile-bots.sidebar.v2";

export function loadSidebarPreferences(storage?: Pick<Storage, "getItem">) {
  try {
    const stored = JSON.parse(
      (storage ?? localStorage).getItem(sidebarPreferenceKey) ?? "{}",
    ) as Record<string, unknown> | null;
    return {
      list: stored?.list === true,
      names: stored?.names !== false,
      collapsed: stored?.collapsed === true,
      activeSpaceId: typeof stored?.activeSpaceId === "string" ? stored.activeSpaceId : null,
      hidden: Array.isArray(stored?.hidden)
        ? stored.hidden.filter((id: unknown): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return { list: false, names: true, collapsed: false, activeSpaceId: null, hidden: [] };
  }
}
