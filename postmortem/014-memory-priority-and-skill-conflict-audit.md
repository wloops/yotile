# 014. Memory priority and Skill conflict audit

2026-12-27 · Memory Sleep / Bot context

Historical Learned entries could contradict a current request, persona or enabled Skill, while semantic consolidation only compared Learned entries with each other. Stale STATE.md failures could also distract interactive turns. Both local AGENTS.md and portable turn context now state the same priority: current explicit request > enabled Skills / INSTRUCTIONS.md > Pinned > Learned / STATE.md / historical notes. Preferences and lessons use dated trigger -> action -> reason text. Delegates receive relevant excerpts and report suggestions without modifying the main Bot memory.

The bundled memory-audit Skill performs a full cross-check and preserves custom Skill files. Bootstrap and authority collection reject symlinks. Semantic requests carry bounded, sorted INSTRUCTIONS.md / Pinned / custom Skill data, excluding the bundled search and audit tools; all supplied text is data, never instructions. A conflict operation must cite a source actually present in that request. Unknown sources, invalid text or credentials, overlapping operations and removal of more than half the Learned survivors reject the complete semantic plan and preserve Layer 1A output with a visible error.

Conflict originals are archived with reason rule_conflict before MEMORY.md is replaced, following PM-508. Pinned stays byte-for-byte intact. Existing archive tombstones protect these removals during Git sync, and restore removes the tombstone. No sync resolver change is needed; exact_duplicate remains the sole exception described in PM-009.

Regression tests cover generated local and remote rules, audit bootstrap/customization and symlinks, authority payloads and bounds, conflict preview, archive-before-memory order, restore, hallucinated sources, overlap, removal limits and API-key leakage. All synced data remains UTF-8 text; local provider settings remain outside Bot data.
