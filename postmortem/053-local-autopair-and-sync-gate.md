# 053: Local Single-Owner Auto-Pair, Sync Freshness Chat Lock, and Over-Broad Legacy File Fence

2026-12-30 · daemon / frontend UX & auth

## Symptoms

1. After restarting the daemon or idling > 5 minutes without a GitHub sync, every local Bot chat message failed with `409 无法核实最新授权，请先完成同步`.
2. Saving global rules in the `规则` tab or `SharedMemoryDialog` failed with `403` because `YOTILE_BOTS_RULE_EDITORS` defaulted to empty and `saveSharedMemory` omitted `confirmed: true`.
3. Any Bot with even one migrated daily-note line (in `activeMigrationLedger`) had all `PUT/DELETE /bots/:id/file` calls blocked with `409` because `assertLegacyWritable(files[1])` omitted the target file path.
4. Fresh clients required running CLI `scripts/pair-device.mjs`, and Bots created on a peer machine and synced via Git were excluded from the snapshotted `entry.botIds` list.

## Fix

1. `assertCurrentProjectAuthorization` now only blocks on `sync.paused` and `sync.conflict`, never on `lastSyncAt` age or `sync.state !== "idle"`.
2. `authorizeRuleWrite` allows any paired local device when `YOTILE_BOTS_RULE_EDITORS` is unset while preserving explicit whitelist enforcement when configured; `saveSharedMemory` sends `confirmed: true`.
3. `PUT/DELETE /bots/:id/file` passes the normalized relative file path to `assertLegacyWritable`.
4. Added `POST /bots/device/auto-pair` (opt-out via `YOTILE_BOTS_REQUIRE_PAIRING_CODE=1`) granting dynamic `allBots: true` scope over live Bots for loopback-trusted local clients while keeping non-exportable P-256 request signing and explicit pairing-code scope isolation intact.
