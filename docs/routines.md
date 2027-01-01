# Bot 受控定时任务 V1.1

在 Bot 的「定时」页新建任务，填写自然语言指令，选择排程、调度主机、上下文、模型与会话模式。「后台引擎」汇总当前设备已授权的 Bot 任务，可运行、启停并跳转编辑。运行记录含状态、时间、摘要和本机 T3 会话链接。外部反馈流水线、磁盘巡检、Memory Sleep 和 T3 原生任务各自使用原有入口。

## 定义与本机运行态

任务定义以 UTF-8 JSON 保存到 `~/.yotile/bots/<botId>/routines.json`。缺文件表示空列表。已配对设备可管理其可见 Bot 的任务。Bot Bearer 只能管理同一 Bot。凭据应留在本机已配置的 MCP、Skill 或触发器环境中。Git 同步会传递任务定义。两台设备并行编辑同一个文件发生 Git 冲突时，先解决冲突再恢复调度。

```json
{
  "version": 1,
  "routines": [{
    "id": "03dbb24b-4a92-401e-b2f7-3626f597f93e",
    "name": "每日项目巡检",
    "enabled": true,
    "schedule": { "type": "daily", "time": "09:00" },
    "schedulerDeviceId": "example-scheduler",
    "projectScope": null,
    "prompt": "查看发布记录，汇总上次运行以来的变化。",
    "execution": {
      "provider": "example-provider",
      "model": "example-model",
      "reasoningEffort": "medium",
      "freshSession": true,
      "silentWhenNoChange": true
    },
    "precheck": null,
    "createdAt": "2026-12-30T00:30:00.000Z",
    "updatedAt": "2026-12-30T00:30:00.000Z"
  }]
}
```

`projectScope: null` 使用 Bot 的私有指令与记忆。选择活动的 V1 项目时，daemon 每次读取前复核 Bot 授权，并附上资料卡、Pinned、有效决策和与任务相关的项目记忆。可选 `resourceId` 指向该项目的 Git 资源。daemon 使用已经确认且仍有效的本机绑定，缺少绑定时使用 Bot 目录。绑定失效会停止运行，重新确认后可继续。任务执行仍使用 T3 与提供商已有的工具和运行时权限。请在任务指令中写明允许的工具、目标和外部动作。

本机运行态默认位于 `~/.local/state/yotile-routines/state.json`，包括每个 Bot 与任务的最近 20 条运行、触发器状态和 T3 投递回执。它留在同步树外。启用 `freshSession` 时每次新开 T3 会话。关闭后复用该任务上一次的专用会话，变更授权、工作目录或执行模型后新开会话。若会话正在运行或等待输入，先在 T3 中处理。启用 `silentWhenNoChange` 后，提示词要求无变化时只回 `NO_CHANGE` 且不发外部通知。daemon 不展示该标记的摘要，仍保存运行结果。此约定由模型执行。

## 单主调度与回执

| 排程 | 选项 |
| --- | --- |
| 手动 | `{ "type": "manual" }` |
| 间隔 | `{ "type": "interval", "intervalMinutes": 30 }`，范围 5 至 10080 分钟 |
| 每日 | `{ "type": "daily", "time": "09:00" }` |
| 每周 | `{ "type": "weekly", "weekday": 1, "time": "09:00" }`，0 表示周日 |

只有启用且指定 `schedulerDeviceId` 等于本机 daemon `local.json.deviceId` 的任务可自动触发。各运行主机应使用唯一 ID。未设置主机时，任务只能手动启动。暂停关闭自动排程，仍可手动执行。每日和每周使用调度主机时间，同一天重复的夏令时分钟只运行一次。间隔从定义最后更新时间或最近一次领取的排程计算；手动运行不改变排程。daemon 仅领取当前分钟的槽位，停机或上次运行过久错过的槽位不会补跑。

T3 CLI 投递后，daemon 通过本机 T3 的只读运行投影判定结果，并在重启后继续跟踪回执。daemon 关闭时停止领取新任务，终止尚在执行的前置触发器，保留已投递的 T3 运行。如果 CLI 退出前未返回可核对的回执，运行记录会显示失败并保留本机占用，防止重复派发。核对 T3 历史后，如需解除占用，请先停止 daemon，备份运行态文件，仅清除该任务记录里 `phase` 为 `uncertain` 的 `active` 项，再启动。如果异常退出留下 `state.json.lock` 空目录，请在确认没有 daemon 正写入后删除该空目录。

本机可用环境变量指定路径。

| 变量 | 用途 |
| --- | --- |
| `YOTILE_ROUTINES_STATE_FILE` | 覆盖本机运行态路径，必须在 Bot 同步树之外 |
| `YOTILE_ROUTINES_T3_EXECUTABLE` | 指定本机 T3 CLI。默认从常用本机安装位置或 PATH 发现 `t3` |
| `YOTILE_ROUTINES_T3_BASE_DIR` | 指向运行中的 T3 数据目录，默认沿用 `T3CODE_HOME` 或 `~/.t3` |
| `YOTILE_ROUTINES_DISABLE_TIMER=1` | 关闭自动排程，保留手动运行和回执跟踪 |

## 编写前置触发器

在每台需要执行的主机把模块放入 `~/.yotile/routine-triggers/`，然后在任务中选择该相对路径。允许多级目录和 `.mjs` 扩展名。目录及文件必须归本机用户所有，不能由组或其他用户写入，也不能使用符号链接。入口文件须为普通单链接文件。模块在独立 Node 进程中以 daemon 用户权限执行，适用于本机所有者信任的代码。请对依赖使用同样的所有权和写权限规则。

```js
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function check({ routine, state, now }) {
  const current = (await readFile(join(homedir(), ".local/state/release/version"), "utf8")).trim();
  if (!current || current === state?.version) return { trigger: false };
  return {
    trigger: true,
    context: routine.name + " 在 " + now.toISOString() + " 检测到新版本 " + current,
    state: { version: current },
  };
}
```

`now` 是调度主机上的 `Date`。`state` 首次为 `null`。返回 `trigger: false` 时记录 `skipped`，直接结束且不调用模型。返回 `trigger: true` 时，可附加 `context` 文本。返回的 `state` 可选，必须可 JSON 序列化。跳过时与运行记录一并保存，触发时随 T3 投递回执保存。触发器应在 30 秒内结束。超时、异常、模块缺失或无效输出会记录为失败。触发器状态和上下文不应携带凭据。

## HTTP 接口

- `GET /bots/:botId/routines` 返回 `routines`、`deviceId`、`projects` 和 `precheckModules`。每条任务附加 `lastRun`、`recentRuns` 和 `running`。
- `POST /bots/:botId/routines` 创建任务。`PATCH /bots/:botId/routines/:routineId` 编辑或启停。提交定义字段，ID 和时间由 daemon 管理。
- `DELETE /bots/:botId/routines/:routineId` 删除任务。运行中或回执待核对时先处理该运行。
- `POST /bots/:botId/routines/:routineId/run` 接受空正文或 JSON `{ "skipPrecheck": true }`，立即返回 `202` 与 `runId`。同一任务已有运行时返回 `409`。
- 已配对设备可通过 `GET /bots/engines/status` 获取 `routines` 总览。
