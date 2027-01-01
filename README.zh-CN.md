[English](README.md) | 简体中文

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/yotile-mark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/yotile-mark-light.svg">
    <img src="docs/assets/yotile-mark-light.svg" width="104" height="104" alt="Yotile 标志">
  </picture>
</p>
<h1 align="center">Yotile</h1>
<p align="center"><strong>持久化 AI Bot、多 Bot 协作群聊与共享记忆</strong></p>

> **Yotile 是面向 T3 Code Desktop 的非官方社区前端覆盖层和本地配套守护进程，与 T3 Tools, Inc. 无隶属关系，未获其背书，也不由其维护。**

Yotile 为 T3 Code Desktop 增加「Bots」侧栏。每个 Bot 拥有独立目录，可以在多条原生会话间延续记忆，也可以在群聊中与其他 Bot 跨项目协作。消息、附件、代码差异和工具审批仍由原生后端处理。

## 功能

- **持久化 AI Bot。** 每个 Bot 有独立家目录及指令。`MEMORY.md` 分为 `Pinned` 和 `Learned`，`STATE.md` 记录当前工作，日记和人物资料补充上下文。Memory Sleep 整理 Learned 和归档，保留置顶条目。[记忆 API](docs/memory-v1-api.md)
- **多 Bot 协作群聊。** 用 `@` 点名接力，可选「智能安静」「仅点名触发」或「统筹分派」。可跳转至 Bot 的原生线程审批工具操作，再返回群聊，也可将群内结论沉淀到 Bot 记忆。接力设有轮数上限。
- **独立项目与会话焦点。** 项目有独立记忆和成员权限。会话按设备分组显示会话，可将符合条件的线程设为「自动」「不关联项目」或指定项目。各设备可按 Git remote 或项目名匹配本地仓库。[会话焦点与存储](docs/thread-focus-and-storage.md)
- **本地优先与多设备同步。** SQLite 默认单机运行，并在 `~/.yotile/bots/` 生成 UTF-8 文件，供外部工具和编辑器读取。Agent 配对到权威 Hub 后实时同步，离线可读。Hub 可选用单向 Git 只读快照进行灾备。[SQLite 与 Hub 运维](docs/storage-v2.md)
- **受控自动化与交付。** Routines 在明确授权下调度 Bot。项目可绑定 GitHub Issues 交付跟踪器。修复和发布分别审批，调度器在派发和外部写入前复核授权。[受控定时](docs/routines.md) · [交付](docs/proposals/004-controlled-feedback-and-delivery-pipelines.md)
- **V3.1 磁盘安全。** 只读诊断报告工作树、缓存及恢复条件的证据。隔离区账本支持 48 小时复核窗口与所有者控制。生产环境暂缓移入、恢复和释放资产。[本机巡检](docs/maintenance.md)
- **互动头像。** 可选择毛绒或 Bloub 贴纸材质。空闲头像会对悬停作出反应，视线随鼠标移动。
- **英文与简体中文界面。** Yotile 会自动跟随 T3 Code 的语言设置。

## 架构

```mermaid
flowchart LR
    Desktop["Desktop 与 Yotile 覆盖层"] --> Runtime["原生线程与工具审批"]
    Desktop -->|回环连接| Daemon["本地 Yotile daemon"]
    Daemon --> Store["本地 SQLite"]
    Daemon -->|SQLite Agent| Hub["可选 Hub"]
    Store --> Files["UTF-8 文件投影"]
    Hub -->|单向备份| Git["可选 Git 只读快照"]
```

## 截图

![Bot 与项目概览](docs/assets/demo-overview.png)
![Bot 记忆编辑器](docs/assets/demo-memory.png)
![多 Bot 协作群聊](docs/assets/demo-room.png)

## 构建与安装

上游固定为 **v0.1.19-nightly.20261227.6859**，提交为 `e642c1fa8fc2a4ee34376427185afc6b5859538d`。请使用对应版本的 Desktop Nightly，并在本机从源码构建前端。[上游版本](versions.json)

前端构建需要 Git、Node **26.15.1** 和 pnpm **12.26.0**。如果已安装 `fnm`，setup 可以自动安装并选用上游要求的 Node 版本。daemon 可用 Node 24 或 26 运行。Bot 文件浏览器还需要支持 Unix 目录描述符接口的 Python 3。

~~~sh
git clone https://github.com/wloops/yotile.git
cd yotile
node setup.mjs
~~~

1. 在当前桌面用户会话中运行下方的 daemon 安装命令。
2. 在 T3 Code Desktop (Nightly) 中选择 **View → Use Custom Frontend…**，粘贴 setup 输出的绝对构建路径（本机的 `t3code/apps/web/dist`），再点 **Trust and Use**。
3. 窗口重新加载后，点击「Bots」旁的 **+**。可通过 **View → Restore Bundled Frontend** 切换回内置前端。

### Daemon 服务

使用桌面用户在 Yotile 检出目录运行。

~~~sh
node scripts/install-bot-daemon.mjs
node scripts/install-bot-daemon.mjs status
~~~

| 平台 | 服务 | 日志 |
| --- | --- | --- |
| macOS | 安装 `~/Library/LaunchAgents/dev.yotile.bot-daemon.plist` 到当前图形登录会话 | `~/Library/Logs/YotileBots/` |
| Linux | 写入 `~/.config/systemd/user/yotile-bot-daemon.service`，通过 `systemctl --user` 启用并启动 | `journalctl --user -u yotile-bot-daemon.service` |

Windows 暂不支持安装 daemon 服务。在 macOS 和 Linux 上，可用 `node daemon/yotile-bot-daemon.mjs` 前台运行。安装脚本还支持 `start`、`stop` 和 `--uninstall`。卸载移除服务注册，保留 Bot 数据和原生会话。移动检出目录或更换 Node 可执行文件后，请重新运行安装脚本。

daemon 默认监听 `127.0.0.1:28426`。可用 `YOTILE_BOTS_DIR` 设置 Bot 数据目录。若用 `YOTILE_BOTS_PORT` 改端口，前端构建和 daemon 或服务安装脚本需使用相同的值。全新安装会自动创建 `~/.yotile/yotile.db`。已有 Bot 文件树时，请按存储指南完成迁移后再启动新版 daemon。[存储配置](docs/storage-v2.md) · [安全说明](SECURITY.md)

## 贡献

提交 PR 前，请查看开发流程和验证命令。[贡献指南](CONTRIBUTING.md) · [工程约定](AGENTS.md)

Crafted by [Restflux](https://restflux.com) · [MIT 许可证](LICENSE) · Bloub 纹理与渲染代码署名见 [NOTICE](NOTICE)。
