# Workspace activity follows the visible thread list

2026-12-27 · frontend / sidebar

Workspace cards counted raw shells, including archived threads and delegated children. Settled or snoozed background runs could also keep a card looking active after the user had moved the thread out of the working list.

Use the shared visible-thread filter and scoped thread keys, then exclude explicit settlement and effective snooze before counting working or attention. Reuse the sidebar snooze wake clock so timed wakes refresh counts. Mount projection-backed activity rings only for active, expanded cards.

Bots and rooms now share one persisted tab selection and collapse state. Room navigation, notifications, and creation reveal the rooms tab; its activity badges stay in the header while Bots is selected. Reattach the tile resize observer when returning to Bots.

Regression coverage lives in `BotNavigation.browser.test.tsx`: listed counts, archived/delegated exclusions, settled/snoozed runs, idle projection subscriptions, activity resolution, and switching from a collapsed section to rooms. Per the task's explicit constraint, no daemon or scripts files were modified.
