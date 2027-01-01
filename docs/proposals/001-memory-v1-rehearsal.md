# V1 记忆迁移合成演练与接入

## CLI 演练

使用 Node 24。先运行 `node --test scripts/smoke-memory-v1.mjs` 可执行完整的合成样本演练。手工演练时，在系统临时目录直属的 `yotile-v1-*` 中创建两份合成文本副本 `bots/` 和 `peer/`。根目录的 `rehearsal.json` 声明 `{"synthetic":true,"executorId":"mac-mini","writesPaused":true,"sleepPaused":true,"publishPaused":true}`。这些字段描述演练条件。CLI 不涉及 daemon、实际 Git 同步或设备配置。

```sh
node scripts/migrate-memory-v1.mjs preview --root "$FIXTURE"
node scripts/migrate-memory-v1.mjs plan --root "$FIXTURE" < "$REVIEWED_MAPPING"
node scripts/migrate-memory-v1.mjs apply --root "$FIXTURE" --confirm "$CONFIRMATION" < "$REVIEWED_MAPPING"
node scripts/migrate-memory-v1.mjs policy --root "$FIXTURE"
node scripts/migrate-memory-v1.mjs cutover --root "$FIXTURE" --confirm "$CONFIRMATION" < "$REVIEWED_MAPPING"
node scripts/migrate-memory-v1.mjs rollback --root "$FIXTURE" --confirm "$CONFIRMATION" < "$REVIEWED_MAPPING"
```

1. `FIXTURE` 使用显式绝对路径。预览返回源快照 `revision`、旧绑定和候选项目及可见范围。审核映射 JSON 包含 `revision`、`executorId`、`entries`。每条包含 `sourceId`、`projectId`、`visibilityRevision`、`kind`。`decision` 需要 `basis`，`state` 需要 `title` 和 `status`。`daily` 使用日期和迁移来源。审核歧义项时从列出的候选中确认目标。无候选、受保护、无法拆分、日期冲突和无权限的条目留在原处。
2. `plan` 返回台账和 `confirmation`。以同一映射和摘要执行 `apply`。两端源快照一致后，工具验证并发布 `before/`，再写入项目记录。进程中断后原命令可重试。已写入的目标须与确认结果相同，其余文件须与备份一致。遇到第三版或对端改动时，保留现状并停止，供重新审核。SQLite 文件只用作演练根目录下的进程锁。未发布的临时文件也在演练根目录内。
3. `apply` 达到 `staged` 后，核对台账与项目记录，将合成结果复制到演练 `peer/`，再执行 `cutover`。工具比较两端与计划的完整字节摘要。`policy` 指示项目读模式和用于兼容读取去重的来源 ID。
4. `rollback` 先暂停，再分别保存 `delta-local-<uuid>/` 和 `delta-peer-<uuid>/`，核对后恢复旧读模式并保留暂停。重试续用同一回退批次。两份源树和两端新增内容保留供人工核对。若备份与当前版本出现分歧，操作停止。演练覆盖进程中断恢复，断电持久性未验证。

## 主线接入

- V1 调度配置保存在设备侧。向 `createMemorySleepScheduler` 提供 `getDeviceId()`、`scheduledDeviceId`（默认 `mac-mini`）、`listProjects()`（返回可信 `{id, dir}`）及 `getSyncStatus()`。同步状态包含 Git sync 状态及 `busy`（工作树切换或 rebase）、`conflict` 和可用的在线信号。远端已配置时需在最近五分钟内成功同步，离线、忙碌或冲突时暂停写回。旧调用保留原有定时与可选语义路径。
- 主线负责按请求人校验权限。项目整理走 `previewForProject(projectId, dir, now)` 和 `runForProject(projectId, dir, trigger, now, canCommit)`。在稳定工作树内执行，并通过同步 `canCommit` 回调重查权限及迁移暂停状态。定时项目列表也应受迁移暂停状态约束。`onProjectChanged` 接续索引和同步通知，项目运行状态用 `status(id, "project")` 读取。两端手动整理仍各自使用本地锁，项目 Git 冲突处理由同步层负责。
- 主线实现新结构单写、旧结构兼容读。仅在对应项目记录通过当前权限和版本检查后，按台账来源 ID 去重。回退前保存两端增量，核对后再恢复写入。演练 CLI 的 `policy` 是状态契约的样例。将独立烟测接入 daemon 测试入口后再运行主烟测。
