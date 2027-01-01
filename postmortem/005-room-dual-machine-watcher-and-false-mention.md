# 005: Dual-Machine Room Watcher Bypassing Auto-Handoff Cap & Summary False `@` Wakes

2026-12-26 · Bot collaboration rooms / dual-machine T3 Desktop

## Symptom

1. When T3 Desktop was open on both Mac mini and Fedora (linked via remote environment), Mac mini hit `maxAutoHandoffs` and paused the room (`#16`). Before Git synced `#16` to Fedora, Fedora's `startRoomLaneWatcher` observed Mac mini's lane completion via WebSocket, saw `autoHandoffCount = 0` in Fedora's local memory, posted `#16` again, and woke downstream `@项目助手` (`#18`) right past Mac mini's pause gate.
2. When the user asked `@协调助手` to summarize the thread for the owner (`#11`), `协调助手` wrote `**@项目助手**：...` and `**@支持助手**：...` inside the summary (`#12`), unintentionally triggering a 6-message auto-handoff chain (`#13`–`#18`).

## Root Cause

- `startRoomLaneWatcher()` in `roomRuntime.ts` inspected `threadShells` across **all** connected environments rather than only the local host environment, causing multiple open desktops to race on the same lane completion with separate in-memory handoff counters.
- Room instructions in `daemon/rooms-store.mjs` encouraged `@对方名字` for handoffs without explicitly forbidding `@` when merely summarizing or referencing roles to `@主人`.

## Fix

1. Added `shouldWatcherHandleLane()` in `rooms.ts` and guarded `startRoomLaneWatcher()` so only the host machine (`shell.environmentId === localEnvironmentId`) performs live async callback watching and downstream `@` handoffs.
2. Added `shouldReconcileLane()` with a 15-second grace period for remote lanes during room-open `reconcileRoomLanes()` (which only recovers messages silently and never triggers handoffs), preventing duplicate writes during Git sync propagation.
3. Filtered currently running bots out of `pendingHandoffNames` in `RoomPage.tsx` so the pause banner never contradicts a live running row above it.
4. Clarified room prompt rules #4 & #5 in `daemon/rooms-store.mjs`: use `@对方名字` only when requesting immediate action; use plain role names without `@` in summaries for `@主人`, and reply `(no output)` if accidentally tagged in a summary. Raised default `maxAutoHandoffs` to `6` (valid range `0..20`, UI options `0/2/4/6/8/12`).

## Lesson

When multiple desktops observe shared remote thread projections, live side-effecting orchestration (posting + downstream waking) must have a single deterministic owner (`environmentId === localEnvironmentId`), while remote observers remain passive readers with grace-delayed silent reconciliation.
