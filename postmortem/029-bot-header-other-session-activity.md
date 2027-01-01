# PM-029: The Bot session switcher needs a live, visible run

The activity state used by Bot cards and menu rows is broader than the header signal: it can include an idle or waiting provider, work delegated elsewhere, or a cached shell from a disconnected device. Counting one of those would make the header imply that another conversation is running when it is not.

Derive the signal from `useBotSessions`, not the Bot-wide activity summary. Compare both environment and thread ID, require a connected environment and a running shell that is neither blocked nor awaiting the user, and leave the menu itself unchanged. The browser fixture covers transitions and same-ID remote navigation; `scripts/smoke-daemon.mjs` guards the exported predicate against false positives.
