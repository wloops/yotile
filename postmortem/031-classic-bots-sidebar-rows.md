# 031. List mode is not a one-column tile grid

When the mixed Bot and room sidebar restored the layout preference, list mode still rendered compact tiles. Names were visible, but the latest message, status, and time were not scannable. The overflow also combined two check glyphs and put Bot visibility checks in the icon column.

Keep a dedicated two-line presentation inside the shared card. The first line owns the title, pin, and time or unread marker; the second reserves room for the existing action trigger without hiding the time. Use the current status and message data, and recognize room topic dividers as topic titles, not messages from a sender. Keep the overflow's leading icons/avatars and trailing checks in separate columns. Both view and visibility items use the same Lucide Check in a fixed-width slot, even when unchecked. Replace only sidebar checkbox content via Base UI's render callback so the native indicator is not mounted and semantics stay with the menu primitive.

Daemon smoke coverage exercises room preview fallbacks and topic dividers. Chromium checks list row geometry at 300 and 176 px as well as menu glyphs, keyboard selection, and existing layout and sync actions.
