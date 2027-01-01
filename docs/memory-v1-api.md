# V1 后端接线

接口使用 daemon 的 loopback 地址。JSON 请求发送 `Content-Type: application/json`，受控请求发送 `Authorization: Bearer <token>`。现有 Host、Origin 和 Fetch Metadata 守卫继续适用，预检允许 Authorization。

## 设备配置

| 配置 | 用途 |
| --- | --- |
| `YOTILE_BOTS_PROJECT_TOKENS` | JSON 对象，键是 Bot UUID，值是各 Bot 独立的本机凭据，允许 32–256 位 ASCII 字母、数字或 `._~-`。 |
| `YOTILE_BOTS_PROJECT_WRITES=1` | 开启受控写入，默认关闭。 |
| `YOTILE_BOTS_RULE_EDITORS` | 逗号分隔的全局规则和手册编辑者 Bot UUID，默认为空。 |
| `YOTILE_BOTS_MEMORY_V1=1` | 开启 V1 Sleep。`local.json.deviceId` 为 `mac-mini` 的设备负责周期整理。未切换时沿用旧 Bot 整理。 |

旧 Bot 凭据可在设置界面手动连接，只保留在页面内存。V1.0.1 的配对方式见下节。禁止把凭据放进提示词、URL、本地存储、日志或同步树。资源路径、接收状态和整理记录保存在本机 `local.json`。配置 Git 远端后，受控轮次和项目写入要求 Git 状态为 `idle` 且五分钟内成功同步。冲突返回 409，`GET /bots/sync` 返回 `conflict:null` 或 `{file,reason,local,remote}`，其中 `local` 和 `remote` 为提交 ID。

默认情况下，未连接的 Bot 详情只返回公开元数据与空正文。Bot 记忆、文件和更新接口使用对应 Bot 的凭据，工作区搜索限定在该 Bot、所属领域及加入的群。完整 Bot 记忆替换还须开启写闸并传 `confirmed:true`，变更 Pinned 另传 `confirmPinned:true`。旧安装如需在可信环境临时兼容旧私有管理接口，可以在未配置凭据时显式设置 YOTILE_BOTS_LEGACY_PRIVATE_API=1。该模式开放本地旧管理接口，配置 V1 凭据后自动禁用。

## 项目管理

下表路径以 `/bots/projects` 为前缀。GET 查询串带 `botId`，其他请求在 JSON 中传 `botId`，均须匹配凭据。除绑定候选核对外，写请求带 `confirmed:true`。

| 方法和路径 | 请求与响应 |
| --- | --- |
| GET 根路径 | `{projects,writesEnabled,sync}`，可加 `includeArchived=1`。 |
| POST 根路径 | `{botId,confirmed,project,confirmAccess?,confirmCrossSpace?}`。项目至少含 `id` 和 `name`。同 ID 同内容可重发，返回 201 和项目。 |
| GET `/:id` | 项目、`permission` 和 `revision`。 |
| PATCH `/:id` | POST 的外层字段加当前 `revision`，`project` 只传待改字段。前任移交后失去权限时返回 `{id,transferred:true}`。 |
| GET/PUT `/:id/documents/:type[/:key]` | `project`、`memory`、`people/:name` 使用 `content`，`decisions`、`state`、`daily/:YYYY-MM-DD` 使用完整 `entries`。 |
| GET `/:id/bindings/:resourceId` | `{projectId,resourceId,revision,binding,status}`，仅主责。 |
| POST `/:id/bindings/:resourceId` | `{botId,candidates}` 只读核对，额外返回 `match` 和 `candidates`。 |
| PUT `/:id/bindings/:resourceId` | `{botId,confirmed,revision,binding,confirmMismatch?}`。绑定及候选为 `{t3ProjectId,workspaceRoot}`。清除传 `binding:null`，仓库身份不符或无远端须额外确认。 |

项目字段为 `schemaVersion:1`、`id`、`name`、`slug`、`aliases`、`description`、`spaceId`、`ownerBotId`、`ownerSpaceId?`、`collaborators`、`status`、`resources`。项目和资源 ID 使用 UUID。协作者为 `{botId,permission,spaceId?}`，权限为 `read` 或 `contribute`。授权变化须 `confirmAccess:true`，跨域须 `confirmCrossSpace:true`。移交在同一请求更新主责和协作者列表。状态为 `active`、`paused` 或 `archived`，归档项目文档只读。资源为 `{id,type,key,purpose}`。`git` 键为 `host/owner/repo` 或 `name:本机候选名`，`link` 使用无凭据、查询串或片段的 HTTPS URL。

文档返回 `{projectId,type,path,revision,exists}` 和正文，首次保存也须使用读取时返回的版本。主责可写项目文档，贡献者可追加日志。项目 Pinned 变更须 `confirmPinned:true`。

| 记录 | 字段 |
| --- | --- |
| 决策 | `{id,date,conclusion,basis,status,supersedes}`。状态为 `active` 或 `superseded`，以 UUID 列表记录替代，保留原结论和依据。 |
| 工作态 | `{id,date,title,detail,status}`。完成后保留 `done` 条目。 |
| 每日记录 | `{id,date,source,text}`。日期与文档一致，新增记录的来源为当前 Bot UUID。 |

## 轮次准备与 ACK

- 私聊和远端使用 `POST /bots/:botId/turn`。请求含 `environmentId`、`threadId`、原生 T3 `projectId`、`contextVersion:1`、`contextEpoch`，可选 `remote:true`、`query` 和 `signals`。远端使用 canonical T3 Bot 项目 ID `yotile-bot-project-<botUuid>`。
- 群聊使用 `POST /bots/rooms/:roomId/prepare-turn`，另传 `botId`。先通过现有 lane 接口保存目标环境、原生 T3 项目和线程，准备时传同一三元组。服务端按当前群成员的授权交集过滤项目。同一领域的群规则还要求所有成员属于该领域。响应保留 `room`、`roomContext`、`userPrompt`、`latestSeq`、`deltaCount`。换话题采用新 lane。
- V1 的 /bots/:botId/turn 收到 channel:"schedule" 返回 403，无快照、分块或交付 ID。以前准备的定时回执也不能确认或授权写入。V1.1 受控任务使用独立的 [Bot 定时任务接口](routines.md)。
- `signals` 支持 `primaryProjectId`、`relatedProjectIds`、`referencedProjectId`、`taskId`、`continuation`、`newTopic`、`history`。项目信号用 **Yotile 项目 UUID**，与顶层 **原生 T3 projectId** 独立。信号只影响焦点，权限由服务端确定。

通用响应含 `instructions`、`revision`、`recall`、`recallHits`、`recallMode`。已鉴权并协商分块时额外返回 `context:{version:1,deliveryId,blocks,diagnostics}`。块字段为 `{kind,action,revision,text,reason}`，类型为 `core`、`project`、`working`、`recall` 和 `runtime`。按返回顺序发送 `replace`、`clear` 和 `append` 的文本。`reuse` 无正文。收到分块时只附块文本。无凭据时返回公共快照，`recall` 为空，群聊额外保留群消息增量。已鉴权旧客户端省略 `contextVersion`，得到按相同权限过滤的快照。

实际送达后，同一 Bot 凭据向 `POST /bots/context/ack` 发送 `{deliveryId}`，成功返回 `{acknowledged:true}`。未送达、取消或失败时留待重试。当前交付无短 ACK 期限，ACK 可重发。下一次准备使前一交付过期，迟到 ACK 返回 `409 CONTEXT_SUPERSEDED`。Provider 上下文重置、切换或无法确认保留时更换 `contextEpoch`，未确认接收时会恢复必要块。

`409 CONTEXT_ISOLATION_REQUIRED` 要求全新隔离线程，历史回放和附加记录也要受当前范围约束。更改代次或提交 `isolated:true` 不能解除。已鉴权 409 应直接展示或走明确恢复流程。服务端按当前授权控制后续披露，先前交付的副本和本机文件访问由客户端及运行环境处理。

## 写入、手册和 Sleep

- 对话写项目文档时，PUT 附已 ACK 的 `deliveryId`。服务端重查身份、范围、主项目和文档版本。参考项目限读。管理界面按项目 ACL、确认和版本写入。
- `PUT /bots/:botId/memory/pinned` 发送 `{fact,revision,confirmed:true,confirmPinned:true,deliveryId?}`。版本来自 `GET /bots/:botId/memory/overview` 的 `memoryRevision`。对话附已 ACK 的私聊 `deliveryId`。旧 `/turn` 内联 `remember` 返回 403。
- `GET /bots/playbooks` 返回 `{playbooks:[{id,name,trigger,revision,entry}]}`。`GET /bots/playbooks/:id` 返回 Markdown `content`、版本和标题字段。ID 为 `dispatch`、`quality`、`memory`、`cleanup`、`schedule`，`shared` 对应全局规则。PUT 发送 `{content,expectedRevision,confirmed:true}`，限配置的编辑者。普通手册须保留 `id`、`name`、`trigger` 文件头。仅索引变化刷新核心。旧 `/bots/shared` 读取保留。配置 V1 凭据后，其 PUT 同样校验权限、确认和 `revision`。
- 项目 Sleep 路径为 `/bots/projects/:id/sleep/:operation`。`status`、`preview` 使用 GET 并带 `botId`，预览返回 `revision`。`run` 使用 POST，发送 `{botId,confirmed:true,revision}`，返回 `{run,status}`。启用 V1 Sleep 和写闸后，活跃项目主责可执行。提交前重查项目、正文版本、权限和同步状态。

## 迁移与回退

[合成演练](proposals/001-memory-v1-rehearsal.md) 只接收隔离临时双副本。daemon 使用本机 `local.json.memoryV1` 的 `{readMode,paused,ledger}`。暂停期间阻断旧记忆写入、项目写入与同步发布，并暂停整理。项目模式下，私聊只在本轮主项目获授权、可见范围匹配且目标记录版本一致时去重。目标变化且仍有项目权限时可用旧资料核对。撤权后，旧来源退出轮次召回，不依赖项目焦点或现有目标版本。已迁移旧文档保留读取，文档写入走对应项目接口。显式 Bot Pinned 保持 Bot 归属。

## 集成时的兼容与隔离

- 默认安装的未鉴权私聊使用公共快照。可信单用户旧安装可显式开启 YOTILE_BOTS_LEGACY_PRIVATE_API=1，已有 V1 接收记录或项目数据时不恢复旧私聊快照。兼容快照保留人设、Bot 记忆和词法召回，且不写入公共启动文件。Git 远端不可达、工作树稳定且无冲突时，普通未鉴权私聊仍可进行，受控上下文和写入须待授权重新核实。
- 群聊使用 v2 lane。成员、领域或归档状态变化后切换接收代次，原文保留在仓库，API 历史、检索、附件和模型注入按当前接收范围过滤。旧版未经验证的 Bot 回复不进入群聊历史视图或模型。已交付的副本无法由 daemon 撤回。
- 群聊准备须提交实际用户消息 ID userMessageId，返回一次发布回执 replyReceipt。Bot 回复须提交该回执、同一用户消息 ID、源线程和带 lane-run: 前缀的去重键。已鉴权轮次还须先 ACK，发布时再次核对范围。未启用 V1 的群聊可使用带 room-public-v1 标记的公共快照。后台补发只能使用仍可核对的本轮回执。
- Bot 定时页可查看、暂停或删除旧任务。T3 原生服务、旧绑定、已排队运行和历史回放独立于 Yotile 的拒绝逻辑。上线前由任务所有者在每台运行设备核对关联 Bot 项目、永久线程和群聊 lane 的计时、手动触发、Webhook 及排队或恢复状态。依赖受控上下文的旧任务及在途运行应先处理。V1.1 再接入独立执行线程与发送前核权。普通原生调度和 Memory Sleep 均沿用原有路径。
- 已有 Bot 可由本机所有者交互运行 node scripts/provision-bot-identity.mjs，提供实际 Bot 数据目录、独立 local.json 路径和 Bot UUID。将一次性显示的凭据填入对应 Bot 设置。数据库只保留摘要。新建 Bot 的页面会自动连接创建响应里的一次性凭据并绑定；页面重载后可通过 CLI 重新签发。受控记忆写入仍需开启写闸。
- 受控群聊 API 的列表按请求成员限域，详情、媒体和修改需要当前成员凭据。浏览器只在 loopback 请求头传凭据。消息和媒体上传包含 expectedAudienceEpoch。跨代次的上传与消息应重新确认。
- 群聊沉淀只产生候选项目摘要，用户在项目设置显式保存。聊天命令的写入方式见下节。

## V1.0.1 本机配对与聊天记忆

- 本机所有者交互执行 node scripts/pair-device.mjs，参数为 Bot 数据目录及本机 local.json 的绝对路径。在 Bot 侧栏的「本机设备配对」填入生成的五分钟一次性码。前端使用 Web Crypto 生成不可导出的 P-256 私钥，存于本客户端来源的 IndexedDB。daemon 在本机状态保存公钥与登记的 Bot ID；同一已配对客户端新建的 Bot 自动加入。现有 Bot 各自的项目 ACL 和群成员检查仍然适用。
- 同一客户端、浏览器配置和来源在刷新及重启后复用配对。另一台机器、同机另一浏览器配置、清空站点数据或切换来源都需要独立配对。「撤销此客户端配对」使 daemon 拒绝该公钥。设备认证使用短期单次挑战签名，绑定方法、路径和正文。它不隔离能操控同一浏览器来源或直接读取、修改 daemon 文件的同用户进程。
- 从 Bot 私聊发送「记住：Bot：内容」直接追加 Bot Pinned。「记住：项目 项目名：内容」仅对唯一、可写且没有其他协作者的项目直接追加；涉及其他成员或归属不明确时在聊天中选择范围确认。群聊不走此写入入口。写入前校验绑定、当前范围、写闸、同步和文档版本，成功回执显示目标和文档。拒绝或失败时可以从聊天提示重试。
