# 普通 Bot 会话焦点与存储管理

## 会话与项目资产

Bot 顶栏按设备分组显示普通会话，主对话带有「默认」标记。已连接且已授权的本机和远端会话均可将项目焦点设为「自动」「不关联项目」或指定项目。「不关联项目」不注入任何项目上下文。从项目卡片点「新建会话」会打开主责 Bot 的普通会话，并将焦点锁定到该项目。

项目记忆、决定、任务和成员权限继续由 Bot「项目」页管理。旧项目主聊及其历史入口已下线。SQLite 保留既有的 `project_sessions`、`project_pins` 表和记录，原有 T3 数据也保存在本机。

## 普通 Bot 会话焦点 API

两个接口均使用 SQLite，接受有该 Bot 权限的已配对本机客户端或 Bot Bearer 凭据。Agent 通过 Hub 访问焦点。Agent 断线时焦点读写返回 `503 HUB_OFFLINE_READ_ONLY`。

- `GET /bots/:botId/thread-focus[?environmentId=…]` 返回 `200` 和 `{ hostId, focuses: ThreadFocus[] }`。省略过滤条件时返回该 Bot 在当前主机分区的全部已记录焦点。传入环境 ID 时，Hub 按会话归属主机批量读取该环境的普通会话焦点。环境归属不明、设备未登记或已撤销时返回 `503`。成功返回的列表中缺失的会话按 `{ mode: "auto", projectId: null, version: 0 }` 处理。
- `PUT /bots/:botId/thread-focus` 接收 JSON `{ environmentId, threadId, mode, projectId, expectedVersion }`，返回 `200` 和更新后的 `ThreadFocus`。客户端传入刚读到的焦点版本，首次保存传 `0`，版本过期返回 `409 VERSION_CONFLICT`。旧客户端可省略 `expectedVersion`。首次保存版本为 `1`，状态变化时版本递增，版本检查通过且状态相同的请求返回原记录。环境和线程 ID 最长 256 字符，以 ASCII 字母或数字开头，其余可包含字母、数字及 `._:-`。目标须是归属主机的 T3 中属于当前 Bot 的活跃普通会话。群聊 lane 和退役项目主聊拒绝写入。
- 跨设备写入要求归属设备已登记、可写并提供实时 T3 工作区核验。Hub 核对归属设备、Bot 与项目授权后写入该环境对应的主机分区。归属设备离线或无法核验时返回 `503`，只读设备返回 `403`。远端修改需要 Hub 和参与设备运行支持该接口的 daemon。

`ThreadFocus` 的字段为 `hostId`、`botId`、`environmentId`、`threadId`、`mode`、`projectId`、`version`、`updatedAt`（Unix 毫秒）与 `updatedBy`。`project` 记录额外包含 `accessible`（布尔值）和 `projectName`（可见时返回名称，失效时返回 `null`）。GET 按当前项目授权重新求值。已暂停项目可继续查看，已归档项目视为失效。

- `auto` 沿用 V1 自动推断。`none` 关闭项目推断，清空旧 `[project]` 块。两种模式的 `projectId` 可省略或传 `null`。
- `project` 需要一个当前可见的项目 UUID。`/turn` 重新核验项目授权，并优先锁定所选项目。绑定失效时清空项目块，若既有线程已收到收窄前的授权，则返回 `409 CONTEXT_ISOLATION_REQUIRED`。修改焦点会让旧交付和待确认写入失效。`/turn` 的 `projectId` 字段仍传原生 T3 工作区 ID。
- 参数非法返回 `400`，缺少有效身份返回 `401`，Bot 或项目无权访问返回 `403`，Bot 不存在返回 `404`，目标线程不匹配、受保护或授权状态冲突返回 `409`，无法读取本机 T3 投影返回 `503`。

## Agent 离线本机私聊

普通私聊的 `POST /bots/:botId/turn` 在 Hub 在线且可写时仍经 Hub 准备。Agent 通过 `GET /hub/v1/host-context` 镜像本设备的 V1 线程边界和 `bot_thread_focus`，在线响应也会更新对应线程的镜像。Hub 断线、设备凭据失效或 Hub 设备只读时，仅当请求明确是当前 daemon 的本机环境、`remote !== true`、已完成完整边界镜像且使用 V1 上下文，才允许使用最近刷新的本机 SQLite 缓存准备本轮上下文。请求仍须通过本机设备签名或 Bot 凭据、Bot scope、项目授权、普通线程归属和 V1 上下文隔离检查；无凭据公共快照、跨设备会话、群聊、记忆写入和其他受控写入不进入离线例外。旧 Hub 不提供镜像时在线链路保持兼容，但不开放离线准备。

离线修改过的线程边界按 key 保留，完整镜像刷新不会将其覆盖。恢复在线后的首次本机 `/turn` 会把该线程的历史边界作为 `previousContext` 交给 Hub，继承离线期间产生的隔离约束；Hub 接受后才清除本机 dirty 标记。离线交付只登记本机 deliveryId，由本机观察或显式 ACK，即使 ACK 前 Hub 已恢复也不会误送到没有该交付记录的 Hub。

设备挑战在重连竞态中失效时，客户端先刷新现有会话，必要时重新执行本机自动配对，并重新建立整轮交付后仅重试尚未发送的 `/turn` 一次；其他写请求不自动重试。显式撤销会持久化并使在途恢复失效，页面刷新后也不会自动配对，只有显式配对才清除撤销状态。

## 存储与多设备同步

从 Bots 区「更多」进入后台引擎中的「存储与多设备同步」Tab。总览显示当前连接状态、活跃助手、项目、记忆条目和有效设备数，下方列出 SQLite、FTS5、文档数和主库地址。Agent 使用轮询时显示「轮询同步中」。断线时显示本机只读缓存及最近取得的备份与快照状态。

Hub 端可以确认执行热备和单向 Git 发布。默认保留最近 14 份 SQLite 热备。配置 `YOTILE_BOTS_SNAPSHOT_DIR` 后会导出只读快照，配置 `YOTILE_BOTS_SNAPSHOT_REMOTE` 后会推送到快照分支。Agent 的「立即拉取刷新」读取 Hub 快照，snapshot-follower 从配置的 Git 远端或本地快照拉取。模式、目录和远端的设置见 [SQLite 存储与 Hub 运维](storage-v2.md)。

Hub 本机已配对客户端可查看设备标签、权限、版本、创建时间及吊销状态。吊销需要二次确认和当前设备版本，成功后现有 SSE 连接会断开。签发通过本机 CLI 输出至 0600 FIFO，由本机秘密管理程序读取。命令指引位于「接入新设备」。已吊销设备收在历史设备折叠区。显式 Hub 备份请求及设备吊销均记录操作者。

内容修订按序号倒序分页，勾选「显示系统内部记录」可查阅完整审计。文档预览显示从当前内容恢复至历史内容的差异。回滚覆盖活动项目或 Bot 的受支持文本记忆、共享规则与 Skills。它要求确认和预览所示版本，文件再次变更后应重新预览。回滚保留原历史并追加一条关联修订。Hub 接受本机已配对操作者，以及经有效读写 Hub 设备中继的全 Bot 范围配对操作者。Agent 断网时回滚请求失败关闭。

## 验证

- 后端运行 `node --test scripts/test-storage-v2.mjs scripts/smoke-context-v1.mjs scripts/test-hub-v2.mjs scripts/smoke-daemon.mjs`。
- 在准备好的 `t3code/apps/web` 中，运行 `pnpm exec vp test run --project unit src/yotile-bots src/components/Sidebar.logic.test.ts` 和 `pnpm exec vp test run --project browser src/yotile-bots`。
- 在仓库根目录运行 `node export.mjs && node setup.mjs` 核对导出、类型和生产构建。
