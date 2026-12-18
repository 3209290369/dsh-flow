# dsh-flow 3.3.7 验证记录

日期：2026-12-17

## 内容

- `host-patch/reapply-host-patch.mjs`：在真实 pnpm 安装路径下改为动态解析 `@electron/asar`，修复原先相对路径导入失败的问题。
- 自动发现 DSH 安装目录：`DSH_RESOURCES_DIR` 环境变量 → `process.resourcesPath` → Windows 注册表卸载项 → 常见安装目录。
- 新增 `--dry-run`：只检查宿主锚点与补丁状态，不改写 `app.asar`。
- 同步 `app.asar.unpacked` 时仅覆盖内容有变化的文件；被 DSH 占用且内容一致的文件跳过，避免 `EPIPE/EBUSY`，内容不同时给出明确提示。
- 先前重复上传的 v2.1.0 / v2.0.0 的 `.zip` Release 附件已删除（内容与 `.tgz` 完全一致）。
- 宿主补丁改为插件加载时自动应用：`apply()` 在后台调用导出的 `reapplyHostPatch({auto:true})`，失败不影响插件其他功能，可通过 `DSH_FLOW_AUTO_PATCH=0` 关闭；状态文件记录 archive/size/mtime/payload hash，已打补丁或未变化时跳过，DSH 更新后自动重放。补丁在下次 DSH 启动后生效。
- `setup.js` 同步复制 `host-patch/` 到 vendor 目录。
- README 的行为章节版本号与验证记录链接更新为 3.3.7；新增 Node.js 版本要求：需要 Node.js 24+（`RegExp.escape`），`package.json` 增加 `engines.node: ">=24"`。
- 依赖发现增强：JS/TS/Vue 支持 `export ... from` 与静态模板字面量 `import()`/`require()`；Python 支持逗号多模块、`as`、括号/反斜杠续行及 `from . import a, b`；Rust 支持分组 `use` 展开、多级 `super::`、`self::`、`pub use`；分析器路径含不安全字符时跳过，依赖上限可通过 `DSH_FLOW_MAX_DEPENDENCIES` 配置（默认 8，最高 64）。
- 符号/行号聚焦读取增强：新增 `interface/struct/trait/enum/impl`、Go `type ... struct/interface`、生成器、Python `self.`/`?` 方法、Ruby `end` 块边界；行号支持 `第 N 行`、`line N`、`line: N`、`line# N`、`L123`（单文件），并从目标行前约 20 行开始读取。
- 覆盖率证据增强：新增 Go coverprofile 解析、ANSI 转义剥离、Cobertura 基于 `<method line-rate>` 的函数覆盖率；测试结果识别新增 Maven Surefire、dotnet、RSpec/Jasmine、Mocha、PHPUnit 的通过与失败输出，失败优先；回合结束可针对 Go/Ruby/PHP 修改匹配并运行定向测试。
- `flow.test.js` 新增依赖扫描、结构索引、英文行号聚焦、多框架测试结果识别、覆盖率解析和 Go 定向测试用例。
- 宿主补丁增加版本/哈希白名单与最小注入：`host-patch/compat.json` 限定宿主包 `@deepseek-ai/dsh-desktop`、版本白名单及原文件/补丁后 SHA-256；`host-patch/patch-lib.mjs` 校验版本、包名与原文件 hash，并只向原文件注入 `dsh-flow-continuation.snippet.js` 的辅助块和调用点替换，注入结果必须匹配白名单 `patchedSha256` 后才写回。版本或 hash 不匹配、锚点不匹配、已打补丁但 hash 不符时拒绝写入。
- 宿主补丁脚本在读写 archive 前后清理 `@electron/asar` 的按路径缓存，避免同一进程重放时读到过期 header；状态文件增加 `patchHash` 与 `manifestHash`。
- 新增恢复/卸载能力：`--restore`（支持 `--dry-run`、`--backup <path>`）从匹配宿主版本且原文件 hash 符合白名单的备份恢复 `app.asar` 及 `app.asar.unpacked`；无有效备份时可按补丁片段反向恢复并强制校验原始 hash；恢复后写入 restored 状态，插件加载时不会自动重打补丁。`setup.js disable` 在停用插件前自动尝试回滚，失败时提示手动运行 `--restore`。
- 并发与写盘安全：自动应用与恢复共用状态目录 `.lock` 锁，锁文件记录 PID、时间与随机 token；进程异常退出遗留且超过 stale 超时（默认 10 分钟，可用 `DSH_FLOW_HOST_PATCH_LOCK_TIMEOUT_MS` 或 `lockTimeoutMs` 覆盖）的锁会被自动清理并重试一次，释放时校验 token 避免误删他人新锁。补丁应用与恢复的所有 `app.asar` 写回改为同目录临时文件 + `fsync` + `rename` 原子替换，失败时清理临时文件并保持原归档不变。
- `@electron/asar` 加载回退与内置副本：新增 `host-patch/vendor`（裁剪后的 `@electron/asar` 4.3.4 及其运行时依赖，含许可证说明），`setup.js` 随插件复制该目录，`package.json` 的 `files` 包含该目录。`loadAsar()` 按 `DSH_FLOW_ASAR_MODULE` → 常规依赖解析 → 内置副本 → DSH/全局 profile/全局 npm/npm npx 缓存的顺序查找，外部依赖未安装时也能直接运行；同时导出了 `loadAsar()` 供验证。

## 自动化

- Node.js 24.20.0：`npm test`：142 项通过（含上述新增用例）。
- 宿主补丁单测：白名单版本/包名/原文件 hash/已打补丁 hash 校验与拒绝路径，以及最小注入锚点、hash 校验与拒绝重复注入。
- 临时模拟 `app.asar`（原始文件 hash `0fd3fdba...`）集成验证：最小注入后目标 hash 等于 `patchedSha256`（`33be0158...`），其他文件保持不变；二次 auto 调用返回 `up-to-date`；未知版本和同版本不同内容均被拒绝且 archive hash 不变。
- 对本机已安装 DSH `0.3.0-rc.2` 的 `D:\DSH\resources\app.asar` 运行 `--dry-run`：白名单校验通过并报告 `alreadyPatched:true`。
- 恢复集成验证（临时模拟 `app.asar`）：`--restore --dry-run` 不改写归档；从备份恢复后目标 hash 回到原始 hash 且其他文件保持不变；删除备份后反向恢复路径同样通过校验；再次恢复返回 `not-patched`；恢复后插件 auto 调用返回 `restored` 不重打补丁。对本机 DSH 运行 `--restore --dry-run` 返回 `method:"reverse", wouldRestore:true`（未实际修改用户 DSH）。
- 并发与原子替换单测：原子替换后目标内容更新、临时文件清理且无残留；未过期锁使 auto 应用与恢复均返回 `reason:"locked"`；把锁时间戳调旧后超过 stale 超时会被清理并继续流程，结束后锁文件不残留。
- 内置 `@electron/asar` 单测：在包目录没有 `node_modules` 的情况下，`loadAsar()` 使用内置副本完成 `createPackageWithOptions` 打包和 `extractFile` 读取；外部配置路径不存在时仍自动回退。无外部依赖直接运行 `node host-patch/reapply-host-patch.mjs --dry-run` 与 `--restore --dry-run` 均退出码 0，分别报告 `alreadyPatched:true` 与 `method:"reverse", wouldRestore:true`（未改写 DSH）。
- Node.js 22.23.2：因缺少 `RegExp.escape`，130 项中 16 项失败（说明 Node.js 24+ 为硬性要求）。
- 全新 profile 从 Release URL 安装 3.3.6：安装成功，`dsh-flow` 模块可加载（`apply/inject/install/name`）。
- 在全新 profile 的 `node_modules\dsh-flow\host-patch` 下实际运行 `reapply-host-patch.mjs`（DSH 正在运行）：`--dry-run` 通过，完整重放返回 `ok:true`。
- 外置 `@electron/asar` 缺失时自动加载随插件内置的副本完成打包/读取；恢复/卸载、锁超时与真实 DSH 归档副本端到端流程见下文。

## 真实 DSH 归档副本端到端验证

- 以 `setup.js` 将插件安装到隔离的临时 DSH profile：确认外部 `@electron/asar` 不存在，仅使用随插件复制的 `host-patch/vendor` 内置副本。
- 复制本机真实 `D:\DSH\resources\app.asar`（223,428,720 字节）及 `app.asar.unpacked` 到隔离目录，先通过 `--restore` 反向还原到白名单原始状态：`targetSha256=0fd3fdba...`，`alreadyPatched:false`。
- 在隔离 HOME 下直接加载已安装插件的 `index.js` 并调用 `apply()`，后台自动补丁完整执行：输出 `宿主补丁已自动应用`，状态文件记录 `ok:true, patched:true, hostVersion:"0.3.0-rc.2", sourceSha256:0fd3fdba..., targetSha256:33be0158...`，并生成 `app.asar.before-reapply-*` 备份；再次加载命中已打补丁状态并跳过，无告警。
- 通过 `--restore` 从该备份恢复后，目标文件 hash 回到 `0fd3fdba...`，`alreadyPatched:false`；临时目录已清理，原始 `D:\DSH\resources\app.asar` 未被修改（仍为已打补丁状态）。
