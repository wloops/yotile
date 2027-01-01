# 017. Space deletion must clear every member's saved context

A DELETE could skip an unreadable member profile or clear a Bot's membership before finding that `INSTRUCTIONS.md` was missing. The request returned 204 while the Bot's existing context still carried the old Space memory. A retry could no longer find that Bot by membership.

Deletion strictly reads all Bot and Room memberships and renders the affected Bots' new instructions before writing any member files. If a member write or the Space directory rename fails, the daemon restores the files it wrote. The Space stays visible until all Bot profiles, derived instructions and Room profiles have been updated.

The daemon smoke test removes a Bot's instructions, damages member profiles, and injects a Room write failure after Bot updates. It checks that the original membership and saved context survive and that retrying clears the old Space memory.
