# SQLite 存储与 Hub 运维

Node 24 或 26 运行 daemon。SQLite 是唯一的存储引擎。新安装默认以 `standalone` 启动，无需额外环境变量。数据库默认为 Bot 目录旁的 `yotile.db`，可用 `YOTILE_BOTS_DB_PATH` 覆盖。运行时投影目录由 `YOTILE_BOTS_DIR` 指定，默认为 `~/.yotile/bots`。默认物化 UTF-8 兼容镜像供工具和编辑器读取。旧服务配置中的 `YOTILE_BOTS_STORAGE=sqlite` 可继续保留，存储引擎始终为 SQLite。使用自定义投影目录的现有安装可通过 `YOTILE_BOTS_DB_PATH` 继续打开原数据库。设置 `YOTILE_BOTS_COMPAT_MIRROR=0` 可在新投影目录仅保留运行时文件。用 HTTP 或治理 CLI 写入权威数据。SQLite 事务保存 Bot、房间与项目文档以及写入所涉及的主机绑定；原有本机状态文件继续供旧工具使用。

## 迁移

已使用 SQLite 的安装可直接重启。已有 Bot 文件树的安装需先完成核验迁移。

1. 在权威主机上运行 `node scripts/migrate-v2-sqlite.mjs --rehearsal --bots-dir ~/.yotile/bots`。核对两个副本、文件哈希、JSONL 记录以及二进制计数。若 Room 附件保存在自定义位置，用 `--media-dir` 指定旧目录。
2. 在维护窗口停止旧 daemon 与其他写入者，再运行 `node scripts/migrate-v2-sqlite.mjs --execute`。工具把完整 Yotile 目录及现有反馈流水线状态复制至 `~/.yotile-v2-migration-backups/`，核验成功后才发布新数据库。可用 `--db-path` 指定新的目标文件。
3. 使用 `YOTILE_BOTS_MODE=hub` 启动权威主机，或使用 `standalone` 保持单机模式。回退旧 daemon 前，先导出最新 SQLite 快照并核对切换后新增数据，再由本机所有者决定如何恢复旧文件树。SQLite daemon 接管后的 Routine 与流水线水位保存在本机数据库中。使用旧版独立流水线运行器前需先核对运行账本，避免从旧水位重新派发。

现有 Bot、项目和本机客户端授权仍适用。SQLite 模式由现有本机设备配对或已配发的 Bot 凭据获取私有数据访问权限。Hub 设备凭据可读取整个组织的权威快照，只签发给受信任的主机。浏览器创建 Bot 的 SQLite 响应不带新明文凭据，未配对客户端沿用自动配对流程。

## 调度归属切换

迁移演练和正式导入都输出 `orphanedSchedules`。清单包含已启用且指向非 Hub 设备的周期 Routine，以及当前主机流水线配置中指向非 Hub 的已启用 Pipeline。演练默认用本机 `local.json.deviceId` 作为 Hub ID。在其他主机演练时用 `--hub-device-id <id>` 指定 Mac mini 的调度设备 ID，用 `--local-state` 和 `--pipelines-config` 指定自定义配置。本机巡检或持有有效 Bot 凭据的客户端可从 `GET /bots/storage/status` 读取 `orphanedScheduleCount`、`blockedScheduleCount` 和 `scheduleScanErrors`。本机已配对的管理客户端可从 `GET /bots/storage/overview` 读取 `orphanedSchedules` 与 `blockedSchedules` 明细。可在从机设置 `YOTILE_BOTS_HUB_DEVICE_ID`；未提供时没有证据确认归属的任务会标为 `HUB_DEVICE_UNKNOWN`。

切换前，在 Hub 的定时任务设置中重新指定 Routine 调度主机，并在 Hub 配置相应 Pipeline 的路径、凭据引用和状态归属。核对旧水位和待恢复批次后再启用。启动 `agent` 或 `snapshot-follower` 时，如果仍有已启用的本机排程或扫描无法核实，daemon 会在开始监听前报 `REPLICA_SCHEDULES_BLOCKED`。旧 Bot 树不在默认位置时，用 `YOTILE_BOTS_LEGACY_SCHEDULE_BOTS_DIR` 指定。只在明确接受这些任务暂停后才设置 `YOTILE_BOTS_CONFIRM_REPLICA_SCHEDULE_PAUSE=1`。该确认会保留状态告警，不会为 Hub 接管排程。

## Hub 和 Fedora

- 在 Mac mini 上为独立 HTTPS 隧道配置 `YOTILE_BOTS_HUB_HOSTS`。隧道指向 daemon 的 loopback 监听，保留 Hub 公网 Host，并只路由 `/hub/v1/*`。
- `node scripts/hub-device.mjs issue --confirm --label fedora --token-file <fifo>` 签发设备凭据。凭据经已有的 0600 FIFO 交给等待的本机秘密管理程序；数据库只保存摘要。加 `--read-only` 限制为只读快照设备。用 `list` 查看 ID 与版本，使用 `revoke --confirm --id <id> --version <version>` 吊销。
- 为 Fedora 准备空 Bot 投影目录或使用已有的 SQLite 投影。旧工作树可作为回退副本保留。在 Fedora 设置 `YOTILE_BOTS_MODE=agent`、`YOTILE_BOTS_HUB_URL` 和 `YOTILE_BOTS_HUB_TOKEN`。凭据通过服务管理器的秘密存储注入进程。Agent 通过 SSE 刷新 `hub-cache.db`，断网时仍可以查询本机缓存。受控写操作返回 `HUB_OFFLINE_READ_ONLY`。授权变更后由 Hub 重查项目及 Room 的接收范围。
- 没有固定 Hub URL 时可设置 `YOTILE_BOTS_MODE=snapshot-follower`。把 `YOTILE_BOTS_SNAPSHOT_REMOTE` 配成快照 Git 仓库，或用 `YOTILE_BOTS_SNAPSHOT_DIR` 读取本机的已发布快照。配置 Hub URL 并重新启动后进入 Agent 模式。

## 灾备和治理

Hub 在 `YOTILE_BOTS_BACKUP_DIR`（默认数据库旁的 `backups/`）保留最近 14 份 SQLite 热备。设置 `YOTILE_BOTS_SNAPSHOT_DIR` 可生成附 SHA-256 清单的只读快照。可选 `YOTILE_BOTS_SNAPSHOT_REMOTE` 将快照单向推送到 `YOTILE_BOTS_SNAPSHOT_REF`，默认 `refs/heads/yotile-v2-snapshot`。发布目录应由 Hub 专用。Hub 配置快照 Git 远端时会保留发布目录中的 `.git`。仅本机导出到已有快照仓时，用 `YOTILE_BOTS_SNAPSHOT_PRESERVE_GIT=1` 显式保留。远端拒绝推送时，在「存储与多设备同步」Tab 或签名查询 `/bots/storage/overview` 时查看错误并校验目标引用。

用 `node scripts/yotile-admin.mjs status --confirm` 查询治理版本。Bot、领域、项目和 Bot 文件操作使用 `--version` 检查当前实体或文件版本，新文件使用 `--version 0`。项目授权操作要求 `--bot` 为当前主责，跨域授权另加 `--confirm-cross-space`。所有治理命令使用 `--confirm` 并将操作者记为 `governance:owner-cli`。可加 `--snapshot-dir` 导出操作后的快照。目标含 `.git` 时默认拒绝导出。对独立的快照仓，给 `--out-dir` 或 `--snapshot-dir` 同时传 `--preserve-git`，更新快照文件并保留 Git 元数据。

- `transfer-project --project <id> --bot <current-owner> --owner <new-owner>`
- `set-collaborators --project <id> --bot <owner> --collaborators-file <json>`
- `remove-bot --id <id> --soft-archive`
- `update-bot --id <id> --patch-file <json>` 与 `update-space --id <id> --patch-file <json>`
- `update-shared --content-file <markdown>`
- `update-playbook --id <dispatch|quality|memory|cleanup|schedule> --content-file <markdown>`
- `append-note --id <bot> --date YYYY-MM-DD --content-file <markdown>`
- `set-state --id <bot> --content-file <markdown>`
- `set-skill --id <bot> --path .agents/skills/<name>/SKILL.md --content-file <markdown>`
- `export-snapshot --out-dir <directory>`

项目交付治理命令也需要 `--confirm`。

- `list-projects` 从 SQLite 读取项目 ID、名称、主责、状态、配置版本和交付策略。项目尚未配置交付时，`delivery` 为 `null`。
- `set-project-delivery --project <id> --delivery-file <path|-> [--expected-revision <rev>]` 写入共享交付策略。用 `-` 从 stdin 读取 JSON，可将列表或上次写入回执中的 `revision` 传给 `--expected-revision`。
- `create-delivery-run --project <id> --issue-ref <ref> --issue-title <title> [--source-kind <manual|group|direct>]` 为启用了交付的活动项目登记 `draft` 草稿。来源默认为 `manual`，可用 `--issue-url`、`--high-risk`、`--scope-summary`、`--acceptance-criteria` 补充信息。修复与发布仍需分别审批。

更新全局共享规则或手册时，必须择一提供 `--content <text>` 或 `--content-file <path>`。用 `--content-file -` 从 stdin 读取多行 UTF-8 Markdown。手册需要保留匹配的 `id`、`name`、`trigger` 和非空正文。可将对应 GET 接口或上次写入回执的内容哈希传给 `--expected-revision <rev>`。版本冲突会拒绝写入。

回执的 `revision` 是文档内容哈希，`latestRevision` 是 SQLite 审计序号。`path` 指向文档的兼容镜像位置。启用兼容镜像（`mirrorEnabled: true`）时，正文投影为 `SHARED.md` 和 `_playbooks/<id>.md`。所有活跃 Bot 的 `AGENTS.md` 会按共享正文和手册索引重新合成。连接同一数据库的 daemon 会在下一次事务开始时加载最新内容，无需重启。若投影失败，回执会保留已提交的 SQLite 版本并给出 `projectionError`。
