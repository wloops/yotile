# V1.0.1 双机记忆迁移操作说明

Mac mini 与 Fedora 分别执行。工具只打开本机显式指定的 Bot Git 工作区、本机状态和日志。跨设备通过可信渠道传递命令输出的 JSON 回执，并经正常 Git 流程发布 Bot 数据。本机状态、日志、恢复目录和凭据留在原设备。当前验证范围是临时合成 Git 双端。

## 维护窗口与计划

1. 另行批准维护窗口。两端刷新上游并同步到同一提交。确认 daemon、自动同步、定时任务和其他写者均已停止、在途操作已排空，阻止自动重启，并持续持有数据和状态的本机独占访问。无法确认就停止。工具锁仅排斥本机其他迁移工具进程，回执依赖操作员确认及传输渠道的真实性。
2. 各端准备私有 0700 日志目录和 0600 的本机状态文件，确认当前操作系统身份对工作区、状态所在目录和日志目录有操作权限。使用无别名的绝对路径和普通独立 Git clone。工具验证工作区字节和已刷新的本地上游，不访问网络。已追踪的普通文件（包括 PNG、其他资产）按原始字节计算 Git blob 哈希和 Git 可执行位，仅解析受管记忆与注册文本。非追踪的普通 .DS_Store、Bot 的普通 AGENTS.md、普通 CLAUDE.md 或指向 AGENTS.md 的标准链接不计入快照。未知未追踪内容和异常链接会阻断。
3. 先在两端运行 preflight，参数与 prepare 相同，但省略 --exclusive。它不写入，用于提前确认权限、文件类型和 Git 基线。已配置跟踪分支时使用它，未配置时只接受本机已刷新且明确的 origin/main。缺少引用会在停机前提示。每端设 ROLE 为 primary 或 peer。准备命令备份本机正文和状态，在隔离目录中恢复并核对备份，再设置本机旧读暂停。只有已落实停机独占才传入 --exclusive。

~~~sh
args=(--role "$ROLE" --root "$BOTS_ROOT" --local-state "$LOCAL_STATE" --journal "$JOURNAL")
node scripts/migration-ops.mjs prepare "${args[@]}" --exclusive > "$PREPARED"
~~~

把对端 PREPARED 回执交给主端。以只读预览为依据，显式列出每个待注册的旧绑定。按原 Bot 主责和同一领域注册，协作者为空。没有安全条目的项目可仅注册。本机工作区路径继续由各端通过既有配置确认。未绑定项目的 Bot 知识保留原处。

~~~json
{
  "projects": [{"botId":"11111111-1111-4111-8111-111111111111","bindingKey":"example.com/team/alpha"}],
  "entries": [
    {"botId":"11111111-1111-4111-8111-111111111111","bindingKey":"example.com/team/alpha","kind":"daily","date":"2026-01-01","line":3},
    {"botId":"11111111-1111-4111-8111-111111111111","bindingKey":"example.com/team/alpha","kind":"learned","date":"2026-01-01","line":9},
    {"botId":"11111111-1111-4111-8111-111111111111","bindingKey":"example.com/team/alpha","kind":"state","date":"2026-01-01","line":3,"title":"已审核任务","status":"active"}
  ]
}
~~~

每条须是唯一明确提及所选旧绑定名称的单行列表项。Daily 使用文件日期，Learned 区段内有原日期的条目写入同日项目 Daily，保留来源。State 需要原日期、标题和明确的 active 或 done 状态。Pinned、歧义、混合、多行、缺日期、临时和过时内容保留旧结构。未标注的过时或混合语义由审核人判断。

~~~sh
node scripts/migration-ops.mjs plan "${args[@]}" --mapping "$MAPPING" --incoming "$PEER_PREPARED" > "$PLAN"
~~~

plan 零写入。逐项核对原文、日期、目标、权限及引用。报告省略正文和本机配置，包含双方窗口、Git 和字节版本、项目和权限版本及稳定来源、目标 ID。计划会预估双方写入台账后的状态、所有阶段日志及备份容量，并验证跨机回执上限。授权人审核后记录 confirmation。版本或映射改变需重新确认。

## 应用、切换与回退

~~~sh
node scripts/migration-ops.mjs apply "${args[@]}" --mapping "$MAPPING" --incoming "$PEER_PREPARED" --confirm "$CONFIRM" --exclusive > "$APPLIED"
~~~

只有主端执行 apply。核对文件清单后按独立授权发布主端迁移提交，对端快进。工具不提交、推送或拉取。保持两端停机。两端用同一主端 APPLIED 短回执执行 cutover，安装相同台账并保持暂停。对端必须加 --mapping 并用本机备份基线、快进后的 Git 内容和同一份审核映射重算，确认摘要不匹配即拒绝。各阶段回执限制 4 KiB。映射按文件经已授权的加密传输渠道交接，另行核对确认摘要。避免将映射、日志或备份贴入聊天。各端核对项目、可见性及同日未迁移记录后，用对端 CUTOVER 回执执行 resume，交换 ACTIVE 回执。两端都成功后才能正常启动包含逐条搜索修复的 daemon。旧文件 GET 保留原文，已迁移旧文件的整份覆盖和删除仍受保护。工具不改写入闸。

~~~sh
# 对端另加 --mapping "$MAPPING"
node scripts/migration-ops.mjs cutover "${args[@]}" --incoming "$APPLIED" --confirm "$CONFIRM" --exclusive > "$LOCAL_CUTOVER"
node scripts/migration-ops.mjs resume "${args[@]}" --incoming "$OTHER_CUTOVER" --confirm "$CONFIRM" --exclusive > "$LOCAL_ACTIVE"
~~~

回退时先重新停机、核实独占。每端在本机保存并核对切换后增量，交换备份回执后才能执行 rollback。恢复 legacy 读策略并保持暂停，Git 内容与两端新增数据留在原处。核对增量和项目可见性后，恢复写入另行确认。

~~~sh
node scripts/migration-ops.mjs backup-rollback "${args[@]}" --confirm "$CONFIRM" --exclusive > "$LOCAL_BACKUP"
node scripts/migration-ops.mjs rollback "${args[@]}" --incoming "$OTHER_BACKUP" --confirm "$CONFIRM" --exclusive > "$LOCAL_ROLLBACK"
~~~

发生冲突或出现第三版本时，保留工作区、原始回执和日志并停止发布。可在同一维护窗口重跑已中断阶段。未切换的批次可根据本机备份单独审核撤销，禁止覆盖新增内容。本机备份以可逆编码保存全树文件字节与 Git 模式（包含二进制），并逐文件恢复、复验 Git blob 哈希和模式。这是工作树快照，Git 历史、Git 模式以外的文件属性及生成文件另由原工作区和外部备份保留。尚未验证断电恢复。

## 执行身份

经单独授权的维护人员可在各自服务器通过既有 SSH 或本地终端，以实际拥有维护权限的操作系统账户执行本机离线 CLI。它直接操作停机快照，不调用 Bot HTTP API 或 Desktop IPC，也不建立、代签或转发设备身份。桌面和 daemon 的配对、Bearer、项目 ACL 和写闸继续由各自产品入口执行。没有某端的操作系统访问授权时，由该端操作员执行并交接短回执。
