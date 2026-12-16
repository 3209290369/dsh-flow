# dsh-flow 3.3.3 验证记录

日期：2026-12-16

## 改进

- 覆盖率解析新增 Istanbul JSON：支持 `statementMap + s` 行覆盖率、`f` 函数覆盖率和 `b` 分支覆盖率，也支持 `lines/functions/branches` 汇总字段。
- 覆盖率自动发现加入 `coverage/coverage-final.json`；报告分页上限提升到 128 页。
- 测试命令白名单加入 `bun test`、`deno test`、直接或 via npx/pnpm 的 Vitest、Windows `gradlew.bat test`。
- 宿主补丁 v3：仅未结束工具批次自动预取；每个 cursor 最多一份且全局最多 8 条；注入更新后的 remaining；使用可识别的自定义来源并明确标记文件内容为不可信数据；改用转义边界包裹注入内容。
- 分析器补充 TypeScript esbuild/project references、不可用状态、无文本时文件指纹。

## 验证

- `npm test`：126 项通过。
- `npm run eval:plan`：6/6；`npm run eval:recorded`：3/3。
- 安装后的宿主 v3 使用真实 `dsh --profile flow-eval` 与 DeepSeek 4.1 验证渐进读取成功；模型收到更新后的 remaining，没有重复读取已预取文件。
- 宿主备份保留在 `D:\HUAWEI\Documents\工作\dsh-host-backup`；v3 安装包暂存在 `dsh-host-stage\new-app-v3.asar`。
