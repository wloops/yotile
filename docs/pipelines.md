# 外部反馈流水线

流水线由 Yotile Bots daemon 托管。缺少配置文件或 `enabled` 字段的值不为 `true` 时，daemon 跳过调度，凭据和模型不会为定时执行而加载。已配置的流水线仍可在后台引擎查看设置。配置默认在 `~/.yotile/pipelines.json`，可通过 `YOTILE_BOTS_PIPELINES_CONFIG` 指定位置。daemon 启动时读取本机文件，界面保存设置时热更新。使用 [示例配置](pipelines.example.json) 在同步树外创建私有文件。

## 配置

| 字段 | 用途 |
| --- | --- |
| `enabled` | 显式启用。示例默认为关闭。 |
| `schedulerDeviceId` | 从定时主机的 `~/.yotile/local.json` 复制 `deviceId`。只有完全匹配的主机安装定时器，其他主机通过 HTTP 或 CLI 手动运行。省略时仅提供手动运行。 |
| `intervalSeconds` | 轮询周期，默认 1800 秒，接受 30 至 86400 的整数。首轮在一个周期后执行。 |
| `stateDir` | 默认 `~/.local/state/feedback-pipeline`。状态、运行锁和截图保存在本机，目录必须在 Bot 同步树外。 |
| `gateway` | 回环地址的 OpenAI 兼容 Chat Completions URL、小模型名及可选凭据。模型无法完成有效分诊时保留消息供重试。 |
| `pipelines[].id` | 稳定且唯一的流水线 ID。更换外部登记目标或本机项目绑定时分配新 ID。 |
| `pipelines[].botId` | 本机 Bot UUID。HTTP 请求的已配对设备需要拥有此 Bot 的权限。 |
| `pipelines[].enabled` | 省略时启用定时调度。设为 `false` 可暂停该流水线的定时调度，仍可手动演练或运行。 |
| `pipelines[].projectName` | 传给模型的项目名称。 |
| `pipelines[].adapter` | 本机适配器名称。使用 `module` 指定模块相对路径，使用 `options` 传入适配器参数。 |
| `pipelines[].t3` | T3 CLI 的绝对路径 `executable`、T3 数据目录 `baseDir`、基线 `baseRef`、`provider`、`model` 与必跑验收命令 `checkCommands`。 |

使用 `t3.projectKey` 时，项目键必须出现在该 Bot 的 `bot.json` 项目关联中，本机 `local.json.projectPaths` 的同一键提供原生 T3 项目 ID 和实际仓库路径。有 V1 项目绑定时，可改用 `t3.yotileProjectId` 和 `t3.resourceId`。后一种方式需要活跃项目的主责 Bot 和已确认的本机 Git 绑定。启动前用 Node 自带的 SQLite 只读查询 T3 数据目录下的 `userdata/statev2.sqlite` 项目表，并核对该 ID 对应的仓库真实路径。T3 CLI 使用绑定的工作目录、原生项目 ID 和显式 `--worktree`、`--branch` 参数。

T3 线程接收 Bot 的指令、记忆、工作态和近期笔记。迁移台账标记的旧副本在项目模式下会被过滤。V1 绑定同时提供该项目的资料卡、Pinned、有效决策和当前任务。可用 `t3.memoryFiles` 或 `t3.projectMemoryDirs` 指定本机补充资料。同步树内只接受当前 Bot 的 `INSTRUCTIONS.md` 和 `MEMORY.md`，以及属于目标且 Bot 当前有权访问的项目目录。补充资料和截图作为只读上下文。Bot 记忆读取不需要修改同步树。

凭据可以来自 `credential.env` 指定的环境变量，或来自 `credential.file` 指定的外部 JSON。用 `{ "path": "…", "key": "…" }` 读取顶层字符串，或用 `{ "path": "…", "mcpServer": "…", "header": "Authorization" }` 从 Magpie 等客户端的 `mcp[].headers` 中读取。直接迁移旧的内联值时也支持私有配置中的 `credential.value`，解析顺序为环境变量、内联值、外部文件。用 `optional: true` 表示凭据可缺省。运行响应只提供统计和状态，后台引擎另提供经过筛选的巡检对象和可编辑字段。

## CLI 与 HTTP

~~~sh
node scripts/pipelines.mjs --once --dry-run --lookback-hours 24 --config ~/.yotile/pipelines.json
node scripts/pipelines.mjs --once --pipeline example-feedback
~~~

CLI 每次运行一轮。首次轮询默认回看一小时，正常运行后沿用水位。演练显式指定 `--lookback-hours` 时可扩大读取历史，仍跳过 `seenIds` 和待恢复消息。反馈流水线演练会读取外部接口、验证截图、调用本机分诊网关并预览工单与线程数量。它不保存附件、状态或锁，不创建或评论工单，不调用 T3。它可能消耗上游读取和模型额度。

以下接口沿用 daemon 的 loopback、Host、Origin、Fetch Metadata 和设备签名校验。使用现有设备身份为实际方法、路径及原始正文签名，参见 [设备配对](memory-v1-api.md#v101-本机配对与聊天记忆)。

| 方法和路径 | 行为 |
| --- | --- |
| GET `/bots/:botId/pipelines/:id/status` | 读取调度资格、水位、已见和待恢复计数，最近一次正式运行结果，以及本 daemon 会话中的最近一次演练时间。 |
| POST `/bots/:botId/pipelines/:id/run` | 手动运行一轮，返回结果汇总。正文可为空或为 JSON 对象，支持 `dryRun` 和 `lookbackHours`。 |
| PATCH `/bots/:botId/pipelines/:id` | 保存单条流水线设置。签名请求须包含 `confirmed: true`，写盘后即时生效。 |
| PATCH `/bots/engines/pipelines/global` | 保存共享轮询周期和调度主机，原子写入配置后立即重建定时器。 |
| GET `/bots/engines/status` | 返回当前主机、设备范围内的流水线和 Memory Sleep 摘要，以及本机磁盘巡检状态。 |

未签名请求为 401，Bot 权限不足为 403。流水线未启用或不属于目标 Bot 时为 404。daemon 正在运行另一轮，或当前配置无法核实历史状态归属时为 409。状态归属校验失败的响应只含错误，不含历史统计。返回 200 时检查各流水线的 `error` 字段或分页截断状态。

### 后台引擎与 Bot「定时」页

两处使用同一张流水线卡片，展示适配器提供的来源与目标，以及绑定项目、执行模型和基线。设置可修改当前流水线的 `enabled`、`projectName`、`t3.model`、`t3.baseRef` 和适配器公开的 `options` 字段。

全局排程接口接受 `intervalSeconds`（30–86400 的整数）、`schedulerToThisHost`、可选的 `revision` 和 `confirmed: true`。将 `schedulerToThisHost` 设为 `true` 选定本机，设为 `false` 取消定时调度，省略则保留当前主机。返回 `{ ok, intervalSeconds, schedulerDeviceId, isSchedulerHost, revision }`。总览的 `pipelinesGlobal` 提供 `{ enabled, intervalSeconds, schedulerDeviceId, isSchedulerHost, revision }`，未配置时为 `null`。任一设置版本过期或本机配置已变更时返回 409。

单条流水线的扩展设置需要总览提供的 `revision`，仅修改 `enabled` 时仍可省略。来源和目标由适配器通过 `targets` 与 `bindings` 提供。凭据、模块、状态目录、网关及 T3 本机绑定和执行参数由本机配置文件管理。两类设置均以 `0600` 原子写盘。

正式运行的 `lastRun` 持久化在 `state.json`，包含开始、结束、成功标记和错误。`lastRunAt` 和 `lastRunOk` 随正式运行更新，演练只更新当前 daemon 中的 `lastDryRunAt`。水位按流水线 ID 保存。

配对设备可管理全局流水线排程和本机 Memory Sleep 设置，单 Bot Bearer 令牌调用这两个设置接口或旧版 Bot Sleep 设置接口时返回 403。逐条流水线及历史读取仍按 Bot 授权。通过 `PATCH /bots/engines/memory-sleep` 传 `dailyTime`（本机 24 小时制）和 `confirmed: true` 即可修改每日整理时间。总览按设备授权返回 `recentRuns` 和按开始时间聚合的 `batches`，批次包含目标、完成时间、成功与失败数量和各目标明细。单条和批次归档计数均包含语义归档。

## 自定义适配器

把模块放在 `~/.yotile/pipeline-adapters/`，例如 `example/inbox.mjs`。将下方模块保存到该位置，并将示例 URL 换成支持 `since` 查询参数、返回 `{ messages }` 的服务。设置 `adapter` 为本地名称，`module` 为相对目录的模块路径。目录链和模块必须归 daemon 当前用户所有并禁止组及其他用户写入。入口及目录拒绝符号链接和目录穿越。适配器是本机用户授权的 Node 代码，其依赖也须由本机用户信任。入口校验不提供进程隔离。模块应使用传入的 `fetch`、`credential`，并将文件保存和 T3 启动交给引擎。

~~~js
export function createAdapter(options, { fetch, credential }) {
  return {
    identity: options.url,
    source: '示例收件箱',
    async poll({ floor }) {
      const key = await credential(options.credential);
      const url = new URL(options.url);
      url.searchParams.set('since', new Date(floor).toISOString());
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) throw new Error('读取示例收件箱失败');
      const { messages } = await response.json();
      return { messages };
    },
  };
}
~~~

可选的同步纯函数 `describeConfig(options)` 接收不含凭据的选项副本，可返回以下公开信息。引擎可在没有网络或凭据的情况下读取元数据。省略此函数的模块仍显示适配器名、本地执行对象和引擎设置。

- `adapterLabel` 为可读名称。
- `bindings` 为只读的 `{ label, value }` 数组。
- `targets` 为 `{ role, label, value }` 数组，`role` 取 `source`、`destination` 或 `scope`。使用适配器自己的来源别名即可。
- `optionSchema` 为 `{ key, label, type, options?, placeholder?, help?, affectsIdentity? }` 数组。支持 `string`、`select`、`stringList` 和 `keywordGroups`。`select` 提供 `{ value, label }` 选项。用于目标归属的字段必须标记 `affectsIdentity: true`。
- `optionValues` 只需要返回公开字段的当前值。公开 schema 的编辑字段应以原配置键为索引。适配器可提供同步的 `validateConfig(options)` 检查公开字段的组合。自定义适配器的目的地、URL 和 `affectsIdentity` 字段在本机文件维护。首次通过 HTTP 保存其公开选项时，引擎记录原本机配置中的 HTTP(S) origin，并限制适配器经 `context.fetch` 访问这些 origin。目的地通过代码推导时，可在流水线本机配置中以 `credentialOrigins` 声明允许的 origin。若本机调整来源或凭据，按需更新或移除原 `httpCredentialOrigins` 绑定后重新加载。

- `createAdapter(options, context)` 可返回 Promise。每轮创建实例，`identity` 是稳定的来源和目标标识。适配器变更目标时应更换流水线 ID。可选 `source` 用于提示词。
- `poll({ state, floor, now, lookbackHours })` 必须读完整个增量，返回 `{ messages, state?, pages?, truncated? }`。时间下限 `floor` 为毫秒且包含该时刻。未读完时设置 `truncated: true`。可选 `state` 返回无凭据的标量字段，保留键为 `seenIds`、`issues`、`threads`、`pending`、`lastSeenAt`、`initialFrom`、`binding`、`sources`、`directSources`、`pendingInvestigations` 和 `lastRun`。可实现 `validateState(state)` 用于核对旧目标。
- 多频道适配器可实现 `pollSources({ authorize })`，返回 `[{ id, name, poll? }]`。也可提供 `sourceNames` 和`resolveSource(name)`，由引擎根据名称解析稳定来源 ID。引擎向每个来源的 `poll` 传入独立的 `state`、`floor`、`sourceId` 与 `authorize`；如条目未提供读取函数，则调用适配器的 `poll`。
- 直连来源通过 `directSources: [{ id, name, connectedAt? }]` 和 `pollDirect(id, cursor, now, authorize)` 接入。时间下限为 `cursor.lastSeenAt ?? cursor.connectedAt`。适配器须核实来源、权限并标记应忽略的内容。直连游标保留接入时间、累计计数和同时间戳去重摘要。分诊仍要求能校验的业务原文和消息 ID。
- 多来源消息在各自目录保存附件。`readAttachment(ref, { state, sourceId })` 可按来源读取，也可由轮询结果提供范围已固定的 `readAttachment`。普通轮询的状态字段规则适用于各来源，另保留 `name` 和`legacyBatchKeys`。
- 版本 1 的历史必须匹配当前流水线绑定。已有单来源历史可由适配器指定 `legacySourceId`，将其关联到已发现的同一来源并保留待恢复批次的原始 ID。
- 消息格式为 `{ id, createdAt, sender, senderId, text, images }`。`id` 使用源端稳定 ID，最多 128 个 ASCII 字母、数字、下划线或短横线。`createdAt` 使用带时区的 ISO 时间，`images` 为字符串引用数组，无图片时传空数组。可加布尔值 `ignored` 或 `truncated`。前者跳过分诊，后者表示单条消息被源端截断。
- 可选 `planIssue({ batch, triage, attachments, issues, pipelineId })` 仅做读取和查重，返回含 `action` 的 JSON 计划。`review` 只保留人工核对，可带 `relatedIssue: { id, key }`。`create` 或 `append` 需提供 `applyIssue(plan, { recovering, batchId })`，返回 `{ id, key? }`。用 `batchId` 派生外部幂等键。恢复时先查询该键，确认已有结果便直接返回。
- `context.fetch` 在读取和演练阶段只允许 GET、HEAD，拒绝重定向。只有执行工单计划期间允许写请求，每次写请求发出前会复查 Bot 权限和当前项目绑定。`context.dryRun` 标记演练。`context.credential(spec)` 解析凭据并加入日志脱敏。适配器不得把凭据、回复令牌或带凭据 URL 放入返回内容或自行记录到日志。
- 可选 `tracker` 实现[共享 Tracker 契约](proposals/004-controlled-feedback-and-delivery-pipelines.md#1-共用执行护栏与-tracker-契约)。配置 Tracker 时，需求和咨询登记后交棒给主责 Bot，疑似缺陷进入隔离排查，报告回写原工单。省略 Tracker 时，引擎仍可通过 `planIssue` 和 `applyIssue` 登记工单。

## 切换适配器

1. 暂停原调度并等待在途运行结束，备份配置与状态。原水位、工单索引和待恢复记录随原适配器绑定保留。
2. 更换模块或目标时分配新的流水线 ID。确认新适配器的起始读取范围，使用 `--once --dry-run` 检查预览，并核对可能与原工单重叠的反馈。
3. 确认项目绑定及凭据范围后启用新配置。首轮结束后核对水位、工单和线程回执。
