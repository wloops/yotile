# PM-041 · 群聊范围变化及原生定时

最终 V1 的调度范围见 [PM-049](049-v1-schedule-boundary.md)。

群聊项目 ACL 的交集只能过滤新分块。旧线程里的 Provider 会话、历史消息、附件及后台补发都可能保留之前的接收范围。原生调度也可以绕过 Web 的轮次准备。

群聊升级后使用新的 lane ID。成员、领域或归档状态变化时更换接收代次。历史、搜索、附件和模型注入过滤旧范围，发布由 daemon 重查原轮次、当前成员、项目权限和 ACK。后台补发须匹配准备时的用户消息 ID。定时任务触发前准备受控分块并创建新 Provider 上下文，匹配运行完成后发送 ACK。

合成回归见 scripts/smoke-daemon.mjs、roomRuntime.test.ts 和 ScheduledTaskService.test.ts。
