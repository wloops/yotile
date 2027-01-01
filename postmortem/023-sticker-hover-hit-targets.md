# PM-023: Small stickers need hover feedback without a render loop

The original CSS tilt was superseded by projected eye movement in [PM-024](024-sticker-projected-gaze.md).

The 48 px cutoff was for continuous status rendering, not for pointer feedback. The sidebar tile's 32 px sticker and the chat header's 20 px sticker originally tilted their cached poster once on hover. Use a stationary hit target so the tilt itself cannot break and restart hover. The chat header began supplying its active thread status for stickers so work and approval/input poses take precedence. Explicit static previews and reduced-motion users do not tilt.

`BotNavigation.browser.test.tsx` checks the computed transform, repeat entry, mid-animation exit, reduced motion, approval, and static editor choices in Chromium. `scripts/smoke-daemon.mjs` guards the independent size and motion policies.
