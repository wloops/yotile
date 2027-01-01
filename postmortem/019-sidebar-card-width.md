# 019. Bot and room cards keep their column width under filtering

The old tile layout calculated widths from the item count and let tiles grow into each row's spare space. Filtering to a Space with one or two items stretched those tiles across the sidebar.

The shared Bot and room grid always allocates three tracks with a zero minimum. Pinned Bots lead the full grid, then each Space contributes its Bots and rooms in order. Unassigned items form the last block. A Bot or room whose Space is missing remains reachable in the full grid.

The Chromium test measures rendered cards in full, single-card and two-card rows and compares Bot and room dimensions. The daemon smoke suite checks the exported ordering helper for cross-Space pins, missing memberships and archived rooms.
