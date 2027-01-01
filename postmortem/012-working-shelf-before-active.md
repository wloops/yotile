# 012: Moving Working Above Active Must Preserve Drag Order

2026-12-27 · frontend / sidebar

## Risk

Working belongs immediately after Pinned in chronological and project-folder views. The drop-target parser previously stopped collecting reorderable rows at the Working header. Moving that header ahead of the Active divider would silently omit every Active row from drag order calculations.

## Fix

Treat Working as a section to skip while collecting Pinned/Active rows, then resume at the Active divider. Only Snoozed and Settled terminate collection. Keep rendering, keyboard navigation, and outline order aligned, and measure drag reach from the remaining bottom shelves.

## Regression coverage

The sidebar logic test covers dropping into Working, moving between Pinned and Active, and reordering Active with Working between them. The daemon smoke suite exercises the same exported drop resolver from the prepared frontend checkout when available.
