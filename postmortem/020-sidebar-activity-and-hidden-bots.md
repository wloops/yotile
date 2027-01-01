# 020. Sidebar activity and hidden Bots

The mixed grid skipped the null activity bucket because the All filter has no Space ID. When a Space is selected, All now shows only unassigned Bot and room activity. The selected filter omits its dot.

The v2 preference loader dropped the legacy hidden list before the mount effect saved it. Preserve hidden IDs across preference updates, including card creation, and use the same visible Bots for cards and activity. The overflow menu uses the full catalog to restore hidden Bots.

The daemon smoke test checks legacy preference loading. Chromium covers unassigned approvals, filtering, persistence and visibility toggles.
