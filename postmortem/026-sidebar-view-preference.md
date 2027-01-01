# 026. Restoring the sidebar view without changing the default

The mixed Bot and room sidebar stopped reading `list` and `names`. Bringing back the old defaults would silently change existing sidebars. Only a stored boolean `true` opts into the list, and only `false` hides tile names. Keep both in the existing local record alongside hidden IDs, the selected Space, and collapse state.

Both layouts use the same card and fixed 32 px avatar, including archived rooms. Keep the stationary pointer target and the accessible name and hover title even when the visual label is off. The daemon smoke suite covers migration and defaults; Chromium covers both layouts and avatar materials.

The sidebar sync action uses `POST /sync` directly. The settings dialog’s sync button saves settings first and must not be reused for a shortcut that only runs sync. Status reads that started before a manual sync cannot overwrite its result. Chromium checks the one-request path with a mock that fails if configuration is written.
