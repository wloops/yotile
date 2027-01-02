# Yotile engineering guide

Before changing daemon HTTP guards, Git merging, memory retrieval or consolidation, or frontend integration points, read the relevant [postmortems](postmortem/) and [archived postmortems](docs/postmortem/). For non-obvious fixes, add a short record and a regression at the appropriate test entry point.

## Invariants

- **Ownership and context.** Projects own their identity, memory, decisions and working state. Enforce project permissions and private Bot scope on the server. Keep Yotile UUIDs distinct from native T3 project IDs. Acknowledge incremental context only after delivery. See [Memory V1](docs/memory-v1-api.md).
- **SQLite.** New installs are standalone. The Hub owns authoritative data and controlled schedules. Agents relay writes and are read-only offline. Controlled writes fail closed. Only the [authenticated local V1 private turn](docs/thread-focus-and-storage.md) may prepare from a verified cache. Keep credentials, paths and runtime state on their host. Write via controlled HTTP or the [governance CLI](docs/storage-v2.md). Bot files are projections or compatibility mirrors.
- **Conversations.** Use ordinary native sessions and key runtime state and provenance by environment and thread. Group sessions by device and identify its main chat. Project cards open ordinary sessions locked to that project. Keep retired `yotile-project-chat-*` sessions and descendants static and read-only. Disable entry points, fake workspaces, sends, forks and side chats; exclude them from home drafts and cross-environment candidates even if unarchived. Calculate background tasks and active turns separately; display approval and unread states independently. Preserve SQLite's `project_sessions` and `project_pins` history.
- **Focus.** Follow the [thread focus protocol](docs/thread-focus-and-storage.md) for host validation, version checks and revocation. On `CONTEXT_ISOLATION_REQUIRED`, open a new isolated thread. Refetch after a delayed PUT. Its response must never replace a newer read or same-version redaction.
- **Automation.** Use the [Routine](docs/routines.md) and [Pipeline](docs/pipelines.md) entry points. Recheck grants before dispatch and external writes. Freeze for review if grants change or receipts cannot be verified. Keep fix and release approvals separate. Delivery settings edit the tracker binding; manage policies and runs via the [governance CLI](docs/proposals/004-controlled-feedback-and-delivery-pipelines.md).
- **Memory Sleep.** Preserve `## Pinned`. Consolidate Learned and archives, verifying the archive before committing memory. Optional semantic failures fall back to lexical/CJK retrieval or deterministic consolidation without losing writes.
- **Frontend.** Keep logic in `overlay/`. Edit in an isolated, prepared T3 checkout, export before setup and keep the upstream patch limited to necessary integration points. Inspect its stat and full diff after export. Use shared localization for English and Simplified Chinese, including accessibility and errors. Keep machine IDs and error codes stable.
- **Public contributions.** Use synthetic data and screenshots. Keep credentials, real user data, private integrations and personal paths out of the repo. Use Yotile branding and plain-text T3 Code Desktop compatibility references. Preserve upstream notices and Bloub attribution. Release overlay sources and setup instructions, without local builds.

## Verification

Run from the repository root unless specified. Use Node 24 or 26 for daemon and script tests.

Run [Fast verification](docs/feature-map.md) for the affected journey, plus the required checks below.

| Change | Required command |
| --- | --- |
| Daemon HTTP | `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=false node --test scripts/smoke-daemon.mjs` |
| SQLite, Hub, session focus, or context | `node --test scripts/test-storage-v2.mjs scripts/test-hub-v2.mjs scripts/smoke-context-v1.mjs` and the daemon smoke test |
| Memory V1 reads, writes, migration, or consolidation | `node --test scripts/smoke-memory-v1.mjs` and the daemon smoke test |
| Controlled kernel, schedules, feedback, or delivery | `node --test scripts/test-kernel-v2.mjs scripts/routines.test.mjs scripts/pipelines.test.mjs scripts/test-delivery-v1.mjs` |
| Local disk inspection | `node --test scripts/test-disk-check.mjs` |
| Frontend or upstream integration | `node export.mjs && node setup.mjs`, then inspect the patch diff |

- For session navigation, focus, or home page protections, run `pnpm exec vp test run --project unit src/yotile-bots src/components/Sidebar.logic.test.ts` and `pnpm exec vp test run --project browser src/yotile-bots` from t3code/apps/web. Browser tests require Playwright Chromium.

See [setup](README.md), [terminology](GLOSSARY.md), [product direction](docs/vision.md), [scheduler kernel](docs/kernel-v2.md) and [maintenance](docs/maintenance.md).
