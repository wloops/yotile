# 本机磁盘与 T3 日志巡检

适用于 macOS 和 Linux，依赖 Node.js 与系统工具。每台机器按自己的配置和本地时区运行。扫描目标卷、T3 worktree、开发缓存和过期轮转日志，报告中的 worktree 供人工复查。常规巡检更新本地文本报告、JSONL 趋势和运行状态。趋势每月保留最近一次采样。

## 启用

1. 将 [maintenance.example.json](maintenance.example.json) 复制到本机的 `~/.yotile/maintenance.json`。daemon 和 CLI 也可通过 `YOTILE_BOTS_MAINTENANCE_CONFIG` 指定文件。
2. 运行 `node scripts/disk-check.mjs --dry-run` 检查标准输出。演练不写报告、趋势、状态或锁，也不删除日志。临时配置可加 `--config FILE`。
3. 将 `diskCheck.enabled` 设为 `true`，在该机器的维护窗口重启 Yotile Bots daemon。核对首次报告后，在同一维护窗口切换掉重复的旧调度。

配置缺失或 `enabled` 未明确设为 `true` 时，daemon 不启动巡检。配置在启动时读取，首次定时执行在下一个排定时间。已配置的主机可先在「后台引擎」点击「扫描并刷新报告」，暂停排程时也能刷新。daemon 每次在独立子进程中扫描，15 分钟超时，单实例运行。独立 CLI 总是执行一次，`--once` 可显式表达一次性运行。

## 配置

- 周调度使用 `{"type":"weekly","weekday":0,"hour":4,"minute":0}`，`weekday` 的 0 代表周日。间隔调度使用 `{"type":"interval","intervalHours":24}`，支持 1 至 744 小时。
- `extraWorktreeDirs` 在 `~/.t3/worktrees` 之外追加目录，`worktreeDirs` 可替换默认列表。新增额外 worktree 或缓存路径时，保存和扫描都会检查每级路径并拒绝符号链接。每个目录检查本身及下两层的 Git 工作区。发现仓库配置定义外部过滤或 diff 命令时，报告保留目录体积，并用 `skipped_custom_filter` 标注工作区状态。
- `extraCachePaths` 接受名称到路径的映射。将 `defaultCaches` 设为 `false` 时仅测量显式配置的缓存。报告中的目录可能重叠，体积不能直接相加。
- 路径使用绝对路径或 `~/`。`volume` 默认是主目录所在卷。可用空间低于 `thresholdGiB`（默认 30）时，报告标记低空间，达到阈值加 `hysteresisGiB`（默认 2）时恢复。
- 报告和趋势默认位于 `~/.local/state/yotile-disk-report.txt` 和 `~/.local/state/yotile-disk-trends.jsonl`。`statePath` 默认是 `~/.local/state/yotile-disk-state.json`，常规运行用同目录中的 `<statePath>.lock` 互斥。异常退出遗留空锁目录时，确认该配置没有巡检在运行后可移除它。每台机器使用独立的本地输出路径。
- 输出父目录须属于当前用户，且不得是符号链接或允许组和其他用户写入。写入前复核目录和文件身份，首次创建采用排他发布。
- `cleanClosedRotatedLogs: false` 为默认值。显式开启后，定时巡检仅清理默认 `~/.t3/userdata/logs` 下已超过 `logRetentionDays`（默认 7 天）的 `desktop.trace.ndjson.N` 和 `server.trace.ndjson.N`。逐文件重新检查进程占用、路径和文件身份。日志目录及其 T3 父目录须属于当前用户，且不得是符号链接或允许组和其他用户写入。自定义 `t3LogsDir` 仅供巡检。若 macOS 的 `lsof` 或 Linux 的 `/proc` 无法完整检查进程，报告会记下跳过原因。

POSIX `unlink` 按目录项删除。进程可能在最后一次检查后打开文件，同一用户的进程也可能在检查与删除之间重命名目录项。现有 Node/POSIX 接口无法将这两项检查与删除合为一个原子操作。需要避开并发打开或重命名时，保持清理关闭，在 T3 停止写入的维护窗口人工处理。

## 本机 HTTP

沿用 daemon 的 `YotileDevice` 签名流程。使用 `GET /bots/device/challenge` 取得一次性挑战，对实际方法、路径和正文签名。已配对设备可直接管理本机巡检。单 Bot Bearer 令牌调用设置或运行接口时返回 403。

| 方法和路径 | 行为 |
| --- | --- |
| `GET /bots/maintenance/disk-check/status` | 返回排程、`activeRunId`、`lastRun`、`reportVersion`、`reportScan` 和 `stateError`，签名设备的 `canCleanLogs` 为 `true`。 |
| `GET /bots/maintenance/disk-check/report` | 返回 `{ report, reportVersion, reportScan, generatedAt }`。原文为最多 256 KiB 的 UTF-8 字符串，各字段来自同一版报告。 |
| `PATCH /bots/maintenance/disk-check` | 接受设置和 `confirmed: true`，以 `0600` 原子替换本机配置并即时重排。 |
| `POST /bots/maintenance/disk-check/run` | 接受 `mode`，返回 `202 { accepted: true, runId, mode }`。可用 `runId` 与状态中的 `activeRunId`、`lastRun.runId` 关联。 |

`lastRun` 包含完成时间 `finishedAt` 与错误 `error`，成功时错误为 `null`。状态文件尚未创建时 `reportScan` 和 `stateError` 均为 `null`。读取失败时 `stateError` 提供错误状态。报告和状态正在切换版本时，报告接口返回 409，可重试读取。升级前的无版本状态仍可查看摘要。刷新一次后，报告接口即可返回原文与对应摘要。worktree 路径、分支及缓存目录保留名称，显示时过滤控制字符。

- `mode: "dry-run"` 仅演练。报告、趋势、状态及日志文件均保持原状。
- `mode: "report"` 只读检查日志、缓存和 worktree，刷新本机报告、趋势与状态。已暂停排程时也可运行。
- `mode: "clean-logs"` 重新逐文件核验，仅清理默认目录中已过期且未占用的 T3 轮转日志，同时刷新报告。手动清理要求已启用巡检且请求包含 `confirmed: true`。定时清理由 `cleanClosedRotatedLogs` 控制。

旧请求省略模式时仍支持 `dryRun`。省略 `dryRun` 或传 `true` 为演练。传 `false` 沿用本机清理配置并要求确认。已有巡检运行时返回 `409`。

设置允许编辑 `enabled`、`schedule`、`thresholdGiB`、`hysteresisGiB`、`cleanClosedRotatedLogs`、`logRetentionDays`、`defaultCaches`、`extraWorktreeDirs`、`extraCachePaths` 和 `duTimeoutSec`。卷、基础 worktree 根目录、日志目录和输出路径由本机配置文件管理。旧配置中的 `allowHttpApply` 可保留，解析时忽略。

## 磁盘安全瘦身干跑

诊断 JSON 逐项输出。资产证据中的线程、运行和 Git 列表各显示至多 12 条，omitted 记录省略数量，分级仍检查全部条目。大 SQLite 快照在私有临时目录重放已提交 WAL 并校验，需要足够的临时磁盘空间。

运行 `node scripts/cleanup-evidence.mjs`，从本机 T3 环境标识、V2 SQLite 投影、Git 注册工作树与 Yotile 备份生成 JSON。隔离样本可传 `--home <目录>`。该入口只向标准输出写报告，现有日报和排程独立运行。

- `assets` 包含红黄绿诊断。`candidates` 按体积降序列出绿灯与黄灯项目。`approvable` 表示黄灯已通过硬校验，可以人工移入回收区。空间合计不会重复计算工作树内的产物。
- 已合入的证据来自注册仓库的默认远程分支跟踪引用与 Git 祖先关系。未合入或缺少结单证据的干净空闲工作树可人工批复。进程可见性不足时保留人工批复，暂停自动回收与到期删除。已检测到进程占用时阻止清理。
- `recovery` 显示迁移点、权威库 WAL、当前 schema 可用热备数和最新可用热备。现存备份缺少证明升级后连续稳定运行的来源时标黄，人工审批仍受硬校验约束。
- 执行器可用 `createCleanupInspector(options)` 按资产所属环境实时复检。回收区复检以原路径核对线程，以实际路径核对 Git、资源身份和占用。`safe` 是证据结果，执行授权由执行器独立核验。

展开报告可查看工作区、缓存与大目录。「复制清理提示词给 Bot / AI」使用最新已保存的报告摘要，复制主机标识、空间指标、报告引用，以及每类最多 100 个条目的编号、类别、体积和 Git 状态。默认报告以 `~/.local/state/yotile-disk-report.txt` 引用，自定义报告以本机 `diskCheck.reportPath` 配置项引用。具体路径、分支名称和诊断留在本机报告中。提示词要求在本机按编号逐项核对，给出预计回收空间并等待确认。刷新旧报告可生成对应编号。

## 回归记录

巡检初稿会把 Linux 上无法读取的进程描述符当作进程已退出。这使权限受限和进程确实退出的两种情况得到同一个清理结果。现在仅将消失的进程或描述符视为正常变化，权限错误、隐藏的进程以及不完整的 `lsof` 清单都会跳过清理。清理前再次核对日志与父目录的身份。在测试中覆盖权限或可见性不足、目录与文件被替换，以及 HTTP 设备签名失效的情况。

## T3 资产回收

本机 Owner 可手动将绿灯和可批复黄灯资产移入同盘回收区。未提交或未跟踪的改动、活跃进程和线程、Git 操作、注册项目根目录及仍被引用的 Git 目录均受保护。只有被 Git 忽略、具备未改动的重建依据、且通过内容安全检查的产物才能单独判为绿灯。产物的重建依据来自受跟踪的构建声明，或者依赖清单和锁文件。工作树的结单等待期和合并状态仍用于整棵工作树分级。缺失或无法探测的注册路径会单独告警。

自动回收默认关闭，独立于磁盘巡检和 SQLite 日常热备。开启后，每次扫描逐个复检并处理绿灯资产，覆盖所有符合归属与安全条件的本机项目。关闭后停止自动移入和到期释放。默认允许具有本机管理权限的已配对桌面客户端管理清理。可通过 `YOTILE_BOTS_CLEANUP_OWNER_DEVICE_ID` 指定一个本机已配对设备的 UUID，将权限限定为该设备。无效的非空值会停用清理服务。电脑端签名请求沿用本机设备验签，Hub 中继无权访问回收接口。启用自动清理的设备被撤销或失去清理权限后，原有自动清理授权失效。

设备签名接口位于 `/bots/maintenance/cleanup`。GET 读取最近的证据与本机账本。POST 子路径 `/settings` 用 `{enabled, confirmed: true}` 保存总开关。旧客户端附带的项目列表和批次上限会被忽略。`/approve` 接收实时复检合格的逐项绿灯或可批复黄灯操作。`/restore` 和 `/release` 通过记录 ID 操作，立即释放需要明确二次确认。证据未就绪时停止资产操作。

账本和审计保存在 `~/.yotile/cleanup/lifecycle.sqlite`。移入项位于同一文件系统上的 `~/.yotile/cleanup/quarantine/<ID>/<原目录名>`。电脑端从账本中的待通知项展示 48 小时倒计时。原路径已占用时恢复中止，人工恢复后的同一证据不会自动重入回收区。操作中断或释放复检失败后显示 `needs-review`，保留账本和目前的资产位置供核对。
