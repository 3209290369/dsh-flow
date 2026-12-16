# dsh-flow 3.3.5 验证记录

日期：2026-12-16

## 流式入口

- 新增 `flowReadStream` 异步生成器：产出 `start`、逐文件 `item`、异常 `error` 事件，供未来 DSH `executeStream` 宿主直接消费。
- 内部复用现有后台并行调度、游标、去重和取消机制；旧宿主继续使用 `flow_read` / `flow_read_next` 游标。
- 当前 DSH 宿主已安装 continuation 预取补丁，按完整文件 item 交付模型；模型供应商仍只接收完整工具结果消息。

## 验证

- 新增 `flowReadStream` 顺序与事件类型测试通过。
- 原渐进游标与取消测试继续通过。
