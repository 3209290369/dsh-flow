# dsh-flow 3.3.4 验证记录

日期：2026-12-16

## 改进

- 宿主 v4 容忍工具结果中附加的提醒文本：先整段解析，再从后向前解析完整 JSON 行。
- 分析器 `unavailable` 状态会附加到预取结果提示中，模型无需主动调用 load 就能知道已退回静态扫描。
- 测试命令白名单支持 `npm/pnpm/yarn/bun run test:*` 自定义脚本名。
- 覆盖率支持 Istanbul coverage-final JSON，并扩大自动发现与读取页数。

## 验证

- 目标回归：覆盖率解析、验证命令、分析器适配器通过。
- 宿主 v4 安装后 `dsh --version` 返回 `0.3.0-rc.2`。
- 原始宿主备份仍保留在 `D:\HUAWEI\Documents\工作\dsh-host-backup`。
