# 081 · CLI 反馈交棒

独立运行流水线时，CLI 漏传了 daemon 的 notify 回调，导致工单登记后停在 transitioned。两处入口共用主责会话解析和回执检查。回归测试用临时数据库验证已有会话收到一次 message.dispatch，重跑仍保持 notified，并检查投递前绑定变化会阻止发送。
