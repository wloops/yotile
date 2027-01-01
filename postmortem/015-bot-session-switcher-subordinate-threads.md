# Bot navigation separates top-level sessions from child activity

2026-12-28 · frontend / Bot navigation

Bot navigation used every active shell for the switcher, preview, unread count and remembered destination. Subagents, side chats, workflow steps and delegated children consequently appeared as standalone conversations, produced false unread badges and could replace the last opened parent.

Use the shared isListedThreadLineage rule plus scoped delegatedUnderParent keys to select top-level sessions for navigation, preview and unread. Keep all active non-room sessions for status, activity sorting and selection, so a child awaiting approval or input remains visible on its Bot and viewing a child keeps the Bot selected. Validate stored destinations and the bound Main fallback with the same rule.

Regression coverage: BotNavigation.browser.test.tsx exercises all four child types, child breadcrumbs and selection, storage, status summaries and unread/navigation exclusions. scripts/smoke-daemon.mjs also checks the pure predicate against the exported overlay.
