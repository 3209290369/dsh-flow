# dsh-flow 3.3.0 验证记录

日期：2026-12-16

## 自动化检查

- `npm test`：126 项通过。
- `npm run eval:plan`：6 个确定性计划样例通过。
- `npm run eval:recorded`：3 个真实 DSH 会话导出的计划样例通过。
- 安装辅助脚本会复制全部运行时模块并实际导入副本。

## 真实 DSH 模型会话

- 独立 profile：`flow-eval`，只增加 `dsh-our-free-model 3.1.0` 与本地 dsh-flow 包；没有修改 desktop profile。
- 模型：`deepseek-v4.1-flash-free`，经 `dsh-our-free-model` provider 路由。
- 评测项目：5 个脱敏文件，包含 2 个源码文件、2 个测试文件和 package.json。
- 会话 1：明确要求使用 `flow_read(progressive:true)` 读取五个文件并生成含逐文件覆盖率的计划。5 个文件由初始结果和 4 次 `flow_read_next` 完整交付；计划生成了文件、测试、依赖、`coverageRequired` 和 `minimumCoverage`。
- 会话 2：要求禁止读取或修改文件，只生成三阶段计划；模型没有读取文件，两个开发项可并行，测试项依赖两者。
- 会话 3：要求先修改 a.js，再修改 b.js，再补测试并运行 npm test；模型生成五项依赖计划且没有设置 `autoAccept`。
- 脱敏后的 `{goal,plan}` 记录保存在 `eval/recorded-deepseek-v4.1-flash.jsonl`，没有记录凭据或私人项目。

## 真实会话发现并修复的问题

- 游标 `remaining` 原先使用读取完成数，多个文件已完成但尚未交付时会错误显示 0；现在按已交付数计算，队列中的文件不会丢失。
- `flow_read_next` 原先被 DSH post-execute 当作普通非读取工具而使 epoch 失效，第二次继续读取得到 stale；现在与读取工具同组处理，且相同游标的正常续读不计入 repeated/retry。
- 验证命令白名单原先拒绝 `node --test --experimental-test-coverage`；现在接受 Node 覆盖率参数，同时继续拒绝 shell 控制符。
- 计划审计原先把“补充 tests/a.test.js”误判为验证步骤，并把“汇总结果”误判为无文件开发项；现在按动作语义区分开发、验证和报告任务。

## 未在本机实测的工具链

- Python AST 与 JavaScript source map 使用真实解释器执行成功。
- 本机没有 Go、cargo 或项目 TypeScript 包；这些适配器验证了输出解析、超时和静态回退，尚不能声称真实项目适配成功。
- 当前 DSH 没有 `tools.executeStream`；插件只包含事件流适配器，实际交付仍使用验证成功的游标协议。
