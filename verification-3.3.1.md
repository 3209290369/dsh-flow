# dsh-flow 3.3.1 验证记录

日期：2026-12-16

## 适配器修复

- Python `from package import submodule` 现在无论绝对或相对导入，都会把导入名作为子模块候选检查。
- TypeScript 从当前文件目录向上寻找最近的 `tsconfig.json`，并限制配置位于工作区内；基础解析选项不再被缺失字段覆盖。
- `parseAnalyzerOutput` 可从带警告或附加日志的输出中提取 JSON 数组/对象，失败才回退静态扫描。
- Rust `cargo metadata` 结果只保留当前文件所属 package 的 target，不再把 workspace 其他 crate 的根文件当成依赖。
- Go 模板同时收集 `GoFiles`、`CgoFiles`、`TestGoFiles`、`XTestGoFiles`；返回值仍是包级文件集合，不是单文件调用图。
- 分析器缓存同时校验任务 epoch 和输入文本 SHA-256 指纹，外部内容变化会重新分析。

## 验证

- `npm test`：126 项通过。
- 新增断言覆盖 Rust workspace package 过滤、带噪声日志的 JSON 提取、内容指纹缓存失效。
- 本机没有 Go、cargo 或项目 TypeScript 包；这三类适配器仍只验证输出解析和静态回退，不能宣称真实工具链实测。

## DSH 宿主检查

- 已检查 `dsh-agent-loop/lib/index.js`：工具批量执行结果在 972–984 行附近交给后续步骤，工具结果支持 `additionalContexts` 并进入下一模型步骤收件箱。
- 已检查 `dsh-tools`：`tools/post-execute` 的 `additionalContexts` 会被标准化并传到 Agent 循环。
- 没有修改已安装的 `app.asar`。当前 DSH 正有待安装更新，直接修改打包宿主会被更新覆盖，并可能破坏完整性和现有运行会话。宿主级自动 continuation 需要把补丁提交给 DSH 源码维护者。
