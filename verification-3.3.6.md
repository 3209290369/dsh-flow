# dsh-flow 3.3.6 验证记录

日期：2026-12-17

## 内容

- 项目测试运行器检测层及 review 集成。
- 依赖扫描大上限、可配置深度和文件数。
- TypeScript/Go/Rust 真实工具链集成测试入口与 CI 安装配置。
- benchmark 增加大文件、慢文件、抖动、临时错误、权限拒绝、永久超时、多 Agent 并发与 soak 汇总。
- 游标检查点持久化与跨实例恢复。
- 宿主补丁重放工具和宿主 v4 continuation 补丁。

## 自动化

- `npm test`：130 项通过。
- TypeScript/Go/Rust 真实工具链集成验证：本机 TypeScript 5.9.3 与 Rust cargo 实测通过，Go 因本机未安装而跳过（相关扫描与解析覆盖已并入随包发布的 `flow.test.js`）。
- `npm run eval:plan`：6/6；`npm run eval:recorded`：3/3。
- `DSH_BENCH_ITERATIONS=3 bench.ps1`：baseline、duplicates、large、slow、jitter、transient-error、permission-denied、permanent-timeout、multi-agent 和 soak 均运行完成。
