# 受控执行内核

在现有 SQLite standalone 或 Hub 模式启动 daemon。首次打开 V1 SQLite 库时会新增 `leases_and_freezes` 表。Agent 转发群聊操作并订阅 Hub 的事件流，私聊回执仍由 Agent 在执行主机上观察。传统文件模式继续提供原 API 和浏览器群聊回退。

## 运行与恢复

- 运行账本保存任务类型、归属、排程槽位和授权指纹。T3 投递发起前登记 `dispatched`。只在本机只读 SQLite 中看到对应运行后确认回执。
- Cron 采用五段表达式和显式 IANA 时区。一次性任务接受带时区的 ISO 8601 时间，执行完成后停用。
- `single_project` 指定单个项目与可选 Git 资源。`project_set` 指定多个授权项目。`space_read` 只注入 Bot 所在领域内仍可读取的活动项目，该作用域的 Routine 创建全新的 T3 线程并使用 `approval-required` 运行模式。
- 任务因授权撤销、缩权或回执不可核实时会在后台引擎显示根因。确认实际执行结果后，在「已冻结任务（Fail-Closed）」选择「跳过本槽位」或「补跑一次」。Room 和 Routine 冻结后由 Daemon 请求停止旧运行，SQLite 确认运行终态后才允许解封。解封写入 SQLite 审计。若流水线已有待确认的 T3 启动记录，补跑先按原批次和线程标识寻找现有结果。
- 群聊的 `/send`、`/events` 和 `/stop` 使用现有 Bot 设备身份。Hub 保存轮次、当前 lane 和待接力成员。SSE 重连从当前快照恢复。管理员可从原生 T3 界面处理 lane 审批。
- 私聊以原生用户消息 ID、T3 线程和项目一并关联 `deliveryId`。Agent 离线期间将已观察的回执留在本机，联网后向 `/hub/v1/ack` 补报。Hub 在原 Agent 分区核对交付和实时授权。可用 `YOTILE_BOTS_T3_DB_PATH` 配置本机 T3 SQLite 位置。
