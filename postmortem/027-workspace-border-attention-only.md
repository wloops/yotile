# PM-027: Workspace tile border flow is an attention signal

The outer border used the aggregate `active` count, so a running-only project animated both its tile outline and its right-hand activity ring.

Gate the outer flow on the tile’s `attention` count instead. Keep the existing warning animation (or static warning under reduced motion) even when other threads are running in that project. Keep the activity ring, subtitle counts, and ordering on their existing status logic; the normal selection outline and More indicator are independent.

The overlay smoke check guards the render condition. Chromium coverage checks running-only, waiting-only, and mixed tiles, plus the transition back to running-only while the tile stays selected.

## More and scroll position

Workspace tiles live below Bots, inside SidebarContent’s scroll-area viewport. The generic project picker resets that viewport to the top. Tile actions opt out of that reset: compact and modifier clicks keep their position, and closing More anchors the compact workspace section after React commits the shorter list. Keep focus on the original tile if it survives; fall back to All if clearing the selection removes it. Closing either explicit More control returns focus to the compact More button when it exists.
