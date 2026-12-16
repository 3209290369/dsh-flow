# dsh-flow 3.0.0 验证记录

日期：2026-12-16

## 本轮完成项

1. **首次渐进读取取消**：首次 `flow_read` 的 abort signal 会立即终止游标控制器和后台读取；测试验证取消状态与底层信号中止。
2. **编辑和任务切换立即清理**：新用户回合、编辑/写入/补丁、压缩和清除进度会重置当前 Agent 的活动游标。游标仍保留 epoch 检查，阻止迟到结果重新入队。
3. **语言和动态依赖增强**：
   - Python AST 使用真实解释器验证。
   - JavaScript/TypeScript 支持项目 TypeScript Compiler API；同时解析 source map 的本地源文件，未安装 TypeScript 时仍能读取 source map。本机实际 source map 验证得到 `src/a.js`。
   - Go 使用 `go list -deps`，Rust 使用 `cargo metadata`，缺失工具链时保留静态扫描。
   - 同一会话中观测到的读取转移一次后即可参与动态候选；解析出的覆盖率文件会进入下一轮依赖扩展候选。
4. **计划和依赖审计**：检测重复项、验证项没有传递依赖对应开发项、缺少文件、缺少测试、缺少覆盖率、覆盖率未绑定测试，以及不安全的自动验收。
5. **严格自动验收**：`autoAccept` 必须同时配置测试命令、`coverageRequired`、数值型 `minimumCoverage` 和目标文件；语义验收不能只凭模型声明自动通过。
6. **计划评测工具**：新增 `plan-eval.mjs`、`eval/plan-cases.json` 和 `npm run eval:plan`，统计预期发现、漏报和误报。`--recorded <JSONL>` 可回放显式导出的 `{goal,plan}` 会话，不在后台收集用户请求。
7. **未来源工具流适配器**：`stream-adapter.js` 支持 `tools.executeStream` 的 `{callId,delta|result,final}` 异步事件；宿主没有该接口时退回批量结果。当前安装的 DSH 没有这个 API，因此仍使用游标渐进读取；宿主函数签名和实际流式交付尚未修改。

## 自动化结果

- `npm test`：124 项通过。
- `npm run eval:plan`：6 个确定性计划样例全部符合预期。
- Python AST 与 JavaScript source map 适配器在本机使用真实 Python/Node 执行验证。
- 本机没有 Go 命令，也没有安装 TypeScript 包；Go、TypeScript 包解析和 Rust 分支验证了输出解析与回退，未声称真实项目运行通过。
- 未获得可用模型凭据，因此真实 DSH 模型会话的拆解准确率仍未测量；评测器可以回放后续显式导出的真实会话。

## 宿主边界

插件代码无法修改运行中的 DSH `tools.execute` 协议。3.0.0 已准备可消费异步事件流的适配层，但真正的单次工具调用 token 级交付仍需 DSH 宿主提供 `tools.executeStream` 或等价接口，并在宿主中传递背压、取消和最终结果。
