# dsh-flow 3.3.7 验证记录

日期：2026-12-17

## 内容

- `host-patch/reapply-host-patch.mjs`：在真实 pnpm 安装路径下改为动态解析 `@electron/asar`，修复原先相对路径导入失败的问题。
- 自动发现 DSH 安装目录：`DSH_RESOURCES_DIR` 环境变量 → `process.resourcesPath` → Windows 注册表卸载项 → 常见安装目录。
- 新增 `--dry-run`：只检查宿主锚点与补丁状态，不改写 `app.asar`。
- 同步 `app.asar.unpacked` 时仅覆盖内容有变化的文件；被 DSH 占用且内容一致的文件跳过，避免 `EPIPE/EBUSY`，内容不同时给出明确提示。
- 先前重复上传的 v2.1.0 / v2.0.0 的 `.zip` Release 附件已删除（内容与 `.tgz` 完全一致）。

## 自动化

- `npm test`：130 项通过。
- 全新 profile 从 Release URL 安装 3.3.6：安装成功，`dsh-flow` 模块可加载（`apply/inject/install/name`）。
- 在全新 profile 的 `node_modules\dsh-flow\host-patch` 下实际运行 `reapply-host-patch.mjs`（DSH 正在运行）：`--dry-run` 通过，完整重放返回 `ok:true`。
