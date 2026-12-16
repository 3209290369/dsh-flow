# dsh-flow 3.3.2 验证记录

日期：2026-12-16

## 适配器改进

- TypeScript 在未安装 TypeScript 包时尝试项目内 esbuild 构建元数据作为回退；读取 tsconfig `references` 并为每个引用项目尝试模块解析。
- Python 按平台依次尝试可用解释器，保留最后一次不可用原因。
- 分析器子进程执行失败时不再静默变成空依赖，`analyzerStatus` 记录 `unavailable/empty/ok`，状态会随 `flow_progress load` 的自动统计暴露。
- 调用方未提供源文本时，缓存指纹通过工作区文件读取计算，避免只按 epoch 刷新。
- Go 仍为 package 级文件集合；Rust 仍为当前 package 的 target 根加静态模块扫描，不宣称为符号级依赖图。

## 宿主补丁改进

- 仅在工具批次 `result.concluded === false` 时预取 continuation。
- 注入正文明确给出更新后的 `remaining` 数值。
- 按 cursor 去重，同一批次最多每个 cursor 预取一份，总注入上下文最多 8 条。
- 使用 DSH 已支持的普通 `user` 来源，不再依赖自定义 source kind。
- 修改安装在 `D:\DSH\resources\app.asar` 的 `dsh-agent-loop`；原始 `app.asar` 与 `app.asar.unpacked` 保留在 `D:\HUAWEI\Documents\工作\dsh-host-backup`。

## 验证

- `npm test`：126 项通过。
- `npm run eval:plan`：6/6；`npm run eval:recorded`：3/3。
- Node 语法检查通过，包含宿主补丁文件和内嵌 TypeScript 分析脚本。
