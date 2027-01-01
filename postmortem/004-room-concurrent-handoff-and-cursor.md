# 004: Room Concurrent Handoff Drop & Interleaved `lastSeenSeq` Skip

2026-12-26 · Bot collaboration rooms / cross-machine runtime

## Symptom

Observed during a real 4-Bot cross-repo handoff (`#1`–`#10`):
1. Message `#6` concurrently woke Bot A (fast) and Bot B (slow, 3 min search). Bot A finished `#7`, waking Bot C (`#8`), which hit `maxAutoHandoffs = 4` and paused the room (`pendingHandoffBotIds = [Bot A, Bot B]`). When Bot B finished `#9` a minute later and `@Bot C`, Bot C was dropped from `pendingHandoffBotIds`.
2. When Bot B posted `#9` after only seeing up to `#6` (`prepared.latestSeq = 6`), `roomRuntime` updated Bot B's `lastSeenSeq` to `9` (`posted.message.seq`), permanently skipping interleaved messages `#7` and `#8` (including `#8`'s follow-up question to Bot B).
3. When a second machine's background watcher recovered Bot B's async callback `#10`, `saveRoomLane` omitted `projectId` (writing `null` to `local.json`) and left the originating machine's `lastSeenSeq` at `9`, which would re-feed Bot B's own `#10` as an unread delta on its next turn.

## Root Cause

- `finishMember()` gated auto-handoff on `!entry.snapshot.paused`, conflating a manual Stop (`manuallyPaused`) with an automatic handoff-cap pause; late concurrent completions and `queuedWakes` were discarded instead of accumulated into `pendingHandoffBotIds`.
- Advancing `lastSeenSeq` to `posted.message.seq` assumes no other member posted between `prepareRoomTurn` (`prepared.latestSeq`) and `postRoomMessage` (`posted.message.seq`), which is false under concurrent replies.
- `buildRoomContext()` in `daemon/rooms-store.mjs` included a Bot's own messages in incremental `seq > cursor` deltas and did not distinguish a cold lane on a synced second machine reusing an existing remote lane thread.

## Fix

1. Added `planRoomHandoff()` in `rooms.ts` and used it in both `finishMember()` and `handleAsyncLaneCompletion()`: manual Stop discards follow-ups, while a cap-paused room continues accumulating late concurrent `@targets` (and queued wakes) into `pendingHandoffBotIds`.
2. Added `computeNextLaneSeenSeq()` in `rooms.ts`: only advance `lastSeenSeq` to `postedSeq` when `postedSeq === preparedLatestSeq + 1` (or when no non-self messages lie between `prevSeenSeq` and `postedSeq` during async recovery); otherwise keep `preparedLatestSeq` so interleaved teammate messages are delivered on the next turn.
3. Updated `buildRoomContext()` in `daemon/rooms-store.mjs` to exclude a Bot's own messages from incremental (`cursor > 0`) deltas and to start from the Bot's last own message when `reuseExistingLane` is true on a machine without a local cursor yet.
4. Passed `shell.projectId` from `startRoomLaneWatcher()` / `reconcileRoomLanes()` into `saveRoomLane()`.

## Lesson

In multi-actor append-only rooms, a worker's write sequence (`postedSeq`) is NOT a safe read watermark whenever concurrent actors can interleave writes. Always watermark reads by the snapshot read sequence (`preparedLatestSeq`) and separate user-initiated stop from cap-induced pause.
