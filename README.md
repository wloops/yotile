English | [简体中文](README.zh-CN.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/yotile-mark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/yotile-mark-light.svg">
    <img src="docs/assets/yotile-mark-light.svg" width="104" height="104" alt="Yotile mark">
  </picture>
</p>
<h1 align="center">Yotile</h1>
<p align="center"><strong>Persistent AI Bots, Multi-Bot Rooms &amp; Shared Memory</strong></p>

> **Yotile is an unofficial community overlay and local companion daemon for T3 Code Desktop, not affiliated with, endorsed by, or maintained by T3 Tools, Inc.**

Yotile adds a **Bots** sidebar to T3 Code Desktop. Give each Bot a home, keep its memory across native conversations, and bring several Bots together when work spans projects. Messages, attachments, diffs, and tool approvals use the native backend.

## Features

- **Persistent AI Bots.** Each Bot has an isolated home directory with instructions and layered memory: `MEMORY.md` separates `Pinned` from `Learned`, `STATE.md` holds current work, and daily notes and people profiles add context. Memory Sleep consolidates learned entries and archives while preserving pinned entries. [Memory API](docs/memory-v1-api.md)
- **Multi-Bot rooms.** Use `@mentions` for handoffs and choose smart quiet, mention-only, or orchestrator mode. Jump to a Bot's native thread for tool approval, return to the room, and distill conclusions into Bot memory. A round limit stops handoff loops.
- **Independent projects and thread focus.** Projects have their own memory and member permissions. Switch between device-grouped sessions and set an eligible thread's focus to automatic, no project, or a specific project. Devices can match local repositories by Git remote or project name. [Thread focus and storage](docs/thread-focus-and-storage.md)
- **Local-first storage and multi-device sync.** SQLite starts in standalone mode and materializes UTF-8 files under `~/.yotile/bots/` for external tools and editors. Pair Agents with an authoritative Hub for live sync and read-only access offline. A Hub can publish optional read-only Git snapshots for disaster recovery. [SQLite and Hub operations](docs/storage-v2.md)
- **Controlled automation and delivery.** Routines schedule Bot work under explicit authorization. Projects can bind a GitHub Issues delivery tracker. Fix and release approvals are separate, and the scheduler rechecks authorization before dispatch or external writes. [Routines](docs/routines.md) · [Delivery](docs/proposals/004-controlled-feedback-and-delivery-pipelines.md)
- **V3.1 disk safety.** Read-only diagnostics report evidence about worktrees, caches, and recovery readiness. The quarantine ledger supports a 48-hour review window and Owner controls. Production asset moves, restores, and releases are currently paused. [Maintenance](docs/maintenance.md)
- **Interactive avatars.** Choose felt plush or Bloub sticker materials. Idle avatars react to hover and follow the pointer with their eyes.
- **English and Simplified Chinese UI.** Yotile follows the T3 Code language setting automatically.

## Architecture

```mermaid
flowchart LR
    Desktop["Desktop + Yotile overlay"] --> Runtime["Native threads and approvals"]
    Desktop -->|loopback| Daemon["Local Yotile daemon"]
    Daemon --> Store["Local SQLite"]
    Daemon -->|SQLite Agent| Hub["Optional Hub"]
    Store --> Files["UTF-8 projection"]
    Hub -->|one-way backup| Git["Optional read-only Git snapshot"]
```

## Screenshots

![Bots and project overview](docs/assets/demo-overview.png)
![Bot memory editor](docs/assets/demo-memory.png)
![Multi-Bot collaboration room](docs/assets/demo-room.png)

## Build and install

The pinned upstream is **v0.1.19-nightly.20261227.6859** at commit `e642c1fa8fc2a4ee34376427185afc6b5859538d`. Use the matching Desktop Nightly and build the frontend locally from source. [Upstream pin](versions.json)

Install Git, Node **26.15.1**, and pnpm **12.26.0** for the frontend build. If `fnm` is available, setup can install and select the pinned Node version. The daemon runs on Node 24 or 26. The Bot file browser also needs Python 3 with Unix directory descriptor support.

~~~sh
git clone https://github.com/wloops/yotile.git
cd yotile
node setup.mjs
~~~

1. From your desktop session, run the daemon installer below.
2. In T3 Code Desktop (Nightly), choose **View → Use Custom Frontend…**. Paste the absolute build directory printed by setup (the local `t3code/apps/web/dist` folder), then choose **Trust and Use**.
3. After the window reloads, select **+** next to **Bots**. Choose **View → Restore Bundled Frontend** to switch back.

### Daemon service

Run from the Yotile checkout as your desktop user.

~~~sh
node scripts/install-bot-daemon.mjs
node scripts/install-bot-daemon.mjs status
~~~

| Platform | Service | Logs |
| --- | --- | --- |
| macOS | LaunchAgent at `~/Library/LaunchAgents/dev.yotile.bot-daemon.plist`, installed into the current GUI login session | `~/Library/Logs/YotileBots/` |
| Linux | User unit at `~/.config/systemd/user/yotile-bot-daemon.service`, enabled and started with `systemctl --user` | `journalctl --user -u yotile-bot-daemon.service` |

Windows daemon service installation is not yet supported. On macOS and Linux, you can run the daemon in the foreground with `node daemon/yotile-bot-daemon.mjs`. The installer also accepts `start`, `stop`, and `--uninstall`. Uninstall removes the service registration and retains Bot data and native conversations. Re-run installation after moving the checkout or replacing the Node executable.

The daemon listens on `127.0.0.1:28426`. Use `YOTILE_BOTS_DIR` to set the Bot data directory. If you set `YOTILE_BOTS_PORT`, use the same value for the frontend build and daemon or service installer. A fresh installation creates `~/.yotile/yotile.db` automatically. If you have an existing Bot file tree, follow the storage guide to migrate it before starting the new daemon. [Storage setup](docs/storage-v2.md) · [Security](SECURITY.md)

## Contributing

See the development workflow and verification commands before opening a pull request. [Contributing](CONTRIBUTING.md) · [Engineering guide](AGENTS.md)

Crafted by [Restflux](https://restflux.com) · [MIT License](LICENSE) · Bloub textures and rendering credits in [NOTICE](NOTICE).
