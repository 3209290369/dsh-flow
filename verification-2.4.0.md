# dsh-flow 2.4.0 验证记录

日期：2026-12-16

## 已完成的代码改进

- 结束前定向测试识别 `.ts` 源文件，并以 Node 内置 type stripping 执行唯一匹配的 `.test.ts` / `.spec.ts`。不对 `.tsx` 自动运行，避免缺少项目运行器时误报。
- JavaScript、TypeScript 相对导入和 Python 相对导入可规范化工作区内的 `..` 路径；解析结果越出工作区根目录时丢弃。
- 进度统计新增预取后续重读率、未观察到后续重读率和预测文件重读率。它们只反映工具事件，不代表模型实际使用了正文。
- README 明确文件读取并发与 DSH 跨会话模型请求并发的边界；插件无法控制账户级模型并发限制。

## 自动化检查

- `npm test`：95 项通过。
- 使用 Node v24.20.0 对临时 `.test.ts` 文件实际执行 `node --experimental-strip-types --test --test-isolation=none`：1 项通过。
- 新增覆盖 TypeScript 定向测试命令、工作区内回退导入、越界导入拒绝、预取反馈率，以及通过 `DSH_PROFILE_DIR` 指定独立安装目录。
- 既有测试仍覆盖依赖递归、敏感路径跳过、并发读取、内容去重、进度恢复、验收证据及测试中断处理。
- 新增 GitHub Actions 的 Linux、macOS、Windows 与 Node 22/24 测试矩阵；该远端矩阵尚未运行，需在 GitHub 工作流中验证。

## 未验证事项

- 本次未触发真实模型请求，因此没有新的 DSH 端到端回归结果。近期 `Concurrency limit exceeded for account` 属于宿主模型请求层，不能由 dsh-flow 的文件读取队列修复。
- TypeScript 定向执行依赖 Node 支持 `--experimental-strip-types`；旧版 Node 会报告测试失败，用户可升级 Node 或手动运行项目测试脚本。
- TypeScript `paths` 别名、任意包 `exports`、语义依赖发现和真实覆盖率仍不在自动解析保证范围内。
