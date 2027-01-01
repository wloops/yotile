# 004. 受控反馈与跨项目交付双流水线

> [!NOTE]
> 2026-12-31 定稿。Phase 1 实施反馈与隔离排查。Phase 2 定义跨项目交付的配置和授权契约。两条线以同一张工单衔接，修复与合并发布分别授权。

## 1. 共用执行护栏与 Tracker 契约

内核负责核对主机、Bot、项目授权和实际工作区，在异步步骤之后、每次外部写入和 T3 投递之前复核。持久化执行租约、幂等键和回执。授权漂移或回执无法核实则停在检查点，保留状态供核对。项目主责 Bot 决定调查与交付如何编排，以及何时向主人请求下一步授权。

Tracker 适配器绑定一个授权目标，提供五个原语。

| 原语 | 契约 |
| --- | --- |
| `getItem` | 回传目标工单及版本标识 |
| `createItem` | 按客户端幂等键登记并回传稳定工单 ID |
| `uploadAttachment` | 按幂等键上传原始文件并返回可引用的文件 ID |
| `appendComment` | 按幂等键向同一工单追加评论 |
| `transitionStage` | 将语义阶段映射到 Tracker 状态并做条件更新，回传是否推进及原因 |

六个语义阶段为 `triaged`、`investigated`、`needs_info`、`in_progress`、`in_review` 和 `completed`。适配器将语义阶段映射为 Tracker 状态。版本冲突或权限不足时保留失败原因与检查点。

## 2. 反馈与隔离排查（Phase 1）

本机自定义适配器读取反馈，流水线分诊查重、登记工单并隔离排查疑似缺陷。报告追加到原工单，随后交给项目主责 Bot。

- 每条流水线独立维护水位。适配器提供稳定消息 ID，并在将反馈交给引擎前筛掉无权共享的内容。工单与排查线程取得经过脱敏的业务证据，纯闲聊标记为 `ignore`。
- 需求和咨询登记后直接交棒。疑似缺陷在固定基线的隔离 worktree 或临时目录演练，允许写未跟踪的一次性复现脚本、启动使用本地或合成数据的演练库，以及通过已授权的只读入口查业务库、查日志和看页面。严禁修改业务仓库可提交代码、提交、推送、发起 PR、合并、部署、写生产库或发送外部消息。Codex 使用支持 worktree 写入与自动审批的运行模式。
- T3 登记运行后，流水线等待投影确认隔离 worktree 已就绪，再提交来源水位。准备失败时保留工单及运行回执，重试原运行。按项目、线程、消息和运行 ID 回收终态。
- 每次实际发送评论或更新阶段前，核验 worktree 归属、排查分支、基线提交、索引标记及受跟踪文件的实际内容，并检查本机已知的远端跟踪引用。生产零写入边界依赖只读凭据和环境授权。报告包含结论、事实证据、影响范围、修复方案、验收条件（AC）和证据缺口。按批次幂等追加原单评论。交棒通过既有主责 Bot 会话投递，重试时核对原目标和消息回执。
- 自定义 Tracker 通过 `uploadAttachment` 上传经验证的截图。上传失败时保留本机图片、已获文件 ID 和上传标识。重试复用已获文件 ID，附件齐全后才提交工单。
- 本线止于调查与登记。主责 Bot 收到待拍板摘要，确认后才可进入交付线。

## 3. 跨项目通用交付（Phase 2）

群聊单、私聊单和手工单均可由主责 Bot 发起交付。项目在共享 `project.json` 的 `delivery` 中声明目标环境、必跑检查、独立评审、授权规则和各步骤的执行方式。脚本步骤记录执行器、工作目录、参数、退出结果与证据。Runbook 步骤引用版本化文档，明确执行人、输入和验收证据。同一个流程可组合脚本和 Runbook。本机绑定仓库、执行器和环境凭据。

SQLite `delivery_runs` 保存授权与执行检查点，以及各步证据。主责 Bot 可根据项目配置重跑检查、补证、调整步骤或交给人工执行。每次对 Tracker 的推进以运行 ID 和检查点生成幂等键。

| 检查点示例 | 推进条件 |
| --- | --- |
| 待修复授权 | 确认工单、范围与 AC，取得修复授权 |
| 修复中 | 在授权范围内实现并提交候选版本 |
| 验证中 | 对候选 Commit SHA 执行项目必跑检查与独立评审 |
| 待合并发布授权 | 提交检查结果、评审意见、Commit SHA 和目标环境，单独申请放行 |
| 合并发布中 | 核验授权与实际 SHA、环境完全一致后执行合并发布 |
| 已交付 | 记录发布结果和验收证据，回写工单 |

修复授权仅覆盖实现与验证。合并发布授权强绑定 Commit SHA 和目标环境，任一变化均须重新审批。检查或审批失败时停在当前阶段，记录原因。

## 4. GitHub Issues 交付配置

在共享 `project.json` 中配置 `delivery`。将仓库、脚本、主机和环境替换为项目实际值。批准发布时选择环境 ID，并绑定当前候选提交。

```json
{
  "delivery": {
    "enabled": true,
    "tracker": {
      "adapter": "github",
      "repo": "wloops/yotile"
    },
    "baseRef": "origin/main",
    "reviewPolicy": "always",
    "checkCommands": ["pnpm test", "pnpm typecheck"],
    "environments": [
      {
        "id": "pilot-staging",
        "name": "试点验收环境",
        "hostId": "pilot-host",
        "deployCommand": "./scripts/deploy-staging.sh",
        "verifyCommands": ["./scripts/check-staging.sh"],
        "runbook": "执行仓库内 docs/runbooks/staging.md。使用合成数据核对核心流程和告警，记录复验结果后再结单。"
      }
    ]
  }
}
```

在主库守护进程的本机状态文件旁配置 `delivery-trackers.json`，也可用 `YOTILE_BOTS_DELIVERY_TRACKERS` 指定路径。使用相同的仓库名，并将顶层 UUID 换成项目 ID。

```json
{
  "00000000-0000-4000-8000-000000000001": {
    "adapter": "github",
    "repo": "wloops/yotile",
    "credential": { "gh": true }
  }
}
```

守护进程以自身运行用户读取 `gh auth token`，默认探测 `/opt/homebrew/bin/gh`、`/usr/local/bin/gh` 和 `/usr/bin/gh`。用 `ghExecutable` 指定的绝对路径也必须解析到受信安装位置，其中包括标准的 Homebrew Cellar 安装。环境凭据可用 `{ "env": "GITHUB_TOKEN" }` 配置，也可引用外部凭据文件。凭据需要目标仓库的 Issues 读写权限。API 默认使用 `https://api.github.com`，自定义 `apiOrigin` 必须是 HTTPS 源地址。

登记时可用 `123`、`#123` 或 `wloops/yotile#123`。请预建使用到的阶段标签。默认标签是 `yotile:triaged`、`yotile:investigated`、`yotile:needs-info`、`yotile:in-progress`、`yotile:in-review` 和 `yotile:completed`。项目可通过 `delivery.tracker.stageStatusMap` 覆盖标签名，`yotile:` 前缀和映射中的标签均由 Tracker 管理。批准修复后会发评并更新阶段标签。结单时会回写发布证据，更新阶段标签，再以 `completed` 原因关闭 Issue。回写中断后可用 `sync-tracker` 补齐，已存在的评论通过隐藏的幂等标记识别。

确认 GitHub 评论未送达后，可向 `sync-tracker` 提交 `{ "forceRetryUncertainComment": true }`。普通重试会先分页查找原标记，只有确认重试才可在标记缺失时重发已进入不确定状态的评论。
