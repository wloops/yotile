# Yotile engineering guide

Before changing daemon HTTP guards, Git conflict merging, memory retrieval or consolidation, or frontend integration points, read the relevant entries in [postmortem/](postmortem/) and [docs/postmortem/](docs/postmortem/). For non-obvious fixes or edge cases, add a short record in [postmortem/](postmortem/) and a regression at the appropriate test entry point. Use scripts/smoke-daemon.mjs for daemon integration regressions.

## Architecture invariants

- **Memory V1.** Projects own their identity, memory, decisions, and working state. Store and read private Bot memory and project material according to ownership. Enforce project permissions on the server. Deliver core, project, working-state, recalled, and runtime context incrementally per turn and acknowledge only after actual delivery. Keep Yotile project UUIDs distinct from native T3 project IDs.
- **SQLite storage.** Fresh installs run in standalone mode. The Hub owns authoritative data and runs controlled schedules. Agents forward writes, refresh projections through SSE or polling, and observe native receipts on the execution host. Agents are read-only offline. Controlled writes fail closed. Only an authenticated V1, non-remote private `/turn` for the current native environment with a complete mirrored Hub thread boundary and focus may prepare from the local cache while the Hub is unavailable; remote turns, rooms, memory writes and other controlled operations still fail closed. Keep local paths, credentials, and runtime state on their host. Write SQLite through the controlled HTTP API or governance CLI. The UTF-8 file tree under `~/.yotile/bots/` serves as a runtime projection or compatibility mirror. Hubs can publish optional one-way Git snapshots for disaster recovery.
- **Native Bot conversations.** Use ordinary native conversations. Group the header selector by device and identify each device's main chat. Every thread has three project-focus states: automatic, no project, or a specific project. Connected, authorized remote threads can change focus. A project card starts an ordinary thread locked to that project. Manage project materials and membership in Projects.
- **Controlled automation.** Routines and external feedback pipelines use their designated entry points. The SQLite kernel uses schedule slots, authorization fingerprints, and receipts to prevent duplicate dispatch. Recheck authorization before dispatch and external writes. Freeze for review if authorization changes or a receipt cannot be verified. The project delivery settings UI edits only the tracker binding. Fixes and releases require separate approvals. Manage delivery policies and register delivery runs through the governance CLI. Those runs are excluded from the Engine and Bot Routines pages.

## Engineering rules

- **Minimal upstream patch.** Put Yotile logic in overlay/. Edit frontend code in the prepared t3code/apps/web/src/yotile-bots/ checkout and export it. Keep t3code.patch limited to necessary integration points. After export, inspect both `git diff HEAD --stat -- t3code.patch` and `git diff HEAD -- t3code.patch` and confirm each change belongs to an intended integration point.
- **Retired project chats.** Preserve `yotile-project-chat-*` and derived threads for static, read-only compatibility. Keep entry points, fake workspaces, sends, forks, and side chats disabled. Exclude retired workspaces from default home drafts and cross-environment candidates even if they were unarchived. Preserve historical SQLite `project_sessions` and `project_pins` tables and records.
- **Cross-device focus writes.** `PUT /bots/:botId/thread-focus` resolves environment ownership on the Hub from registered devices and Bot bindings. The owning device verifies the active ordinary thread and Bot workspace against the live native projection. Recheck device, binding, and authorization versions inside the transaction. The client supplies its last read `expectedVersion`, initially `0`. Return `409` for ownership or version conflicts and protected threads, `403` for unauthorized or read-only operations, and `503` for offline or unverifiable targets. Reject the write without falling back to a legacy path.
- **Focus changes and revocation.** A focus change invalidates old context deliveries and pending writes. Open a new isolated thread when `/turn` returns `409 CONTEXT_ISOLATION_REQUIRED`. Revocation can redact a GET at the same version. Refetch after a delayed PUT and never let its response overwrite a newer read or a redacted result at the same version.
- **Runtime isolation.** Key headers, session lists, and activity indicators by `environmentId + threadId`. Include the environment in launch provenance and delegation references. Calculate background task activity and active turns independently. Display approval and unread states separately.
- **Memory consolidation.** Memory Sleep leaves `## Pinned` intact. Consolidate only `## Learned` and archives. Persist and verify the archive before committing new memory. If optional semantic services fail, fall back to lexical and CJK bigram retrieval or deterministic consolidation, and preserve writes.
- **Bilingual UI.** Provide English and Simplified Chinese for every user-facing string, including accessibility labels and errors. Use the shared localization layer and follow the native language setting. Keep machine-readable IDs and error codes stable.
- **Privacy and trademarks.** Use synthetic examples and screenshots. Keep credentials, real user data, private integrations, and developer-specific paths out of public changes. Use Yotile brand assets, refer to T3 Code Desktop in plain text for compatibility, and retain upstream notices and the Bloub attribution. Publish source overlay instructions and keep local frontend builds out of releases.

## Verification

Run from the repository root unless specified. Use Node 24 or 26 for daemon and script tests.

| Change | Required command |
| --- | --- |
| Daemon HTTP | `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=false node --test scripts/smoke-daemon.mjs` |
| SQLite, Hub, session focus, or context | `node --test scripts/test-storage-v2.mjs scripts/test-hub-v2.mjs scripts/smoke-context-v1.mjs` and the daemon smoke test |
| Memory V1 reads, writes, migration, or consolidation | `node --test scripts/smoke-memory-v1.mjs` and the daemon smoke test |
| Controlled kernel, schedules, feedback, or delivery | `node --test scripts/test-kernel-v2.mjs scripts/routines.test.mjs scripts/pipelines.test.mjs scripts/test-delivery-v1.mjs` |
| Local disk inspection | `node --test scripts/test-disk-check.mjs` |
| Frontend or upstream integration | `node export.mjs && node setup.mjs`, then inspect the patch diff |

- Temporary Git repositories in daemon smoke tests inherit Git configuration. Keep the process-local `core.autocrlf=false` override above so line endings match text assertions.
- Run `node setup.mjs` in an isolated fresh checkout to install the overlay and frontend dependencies. Export before rerunning setup, which applies the exported overlay, type-checks, and builds. Desktop watches the loaded build directory. Use a separate verification checkout to avoid reloading a live frontend.
- For session navigation, focus, or home page protections, run `pnpm exec vp test run --project unit src/yotile-bots src/components/Sidebar.logic.test.ts` and `pnpm exec vp test run --project browser src/yotile-bots` from t3code/apps/web. Browser tests require Playwright Chromium.

## Documentation

| Topic | Reference |
| --- | --- |
| Setup, upstream baseline, terminology | [README](README.md) · [Glossary](GLOSSARY.md) |
| Project ownership and progressive context | [Vision](docs/vision.md) · [Memory API](docs/memory-v1-api.md) |
| SQLite, Hub and Agent, migration, governance | [Storage](docs/storage-v2.md) |
| Ordinary sessions, thread focus, storage UI | [Thread focus and storage](docs/thread-focus-and-storage.md) |
| Scheduler, leases, freezes, receipts | [Kernel](docs/kernel-v2.md) · [Routines](docs/routines.md) |
| External feedback and delivery tracker | [Pipelines](docs/pipelines.md) · [Delivery design](docs/proposals/004-controlled-feedback-and-delivery-pipelines.md) |
| Local disk and log inspection | [Maintenance](docs/maintenance.md) |
