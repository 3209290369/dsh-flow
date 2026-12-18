# dsh-flow 3.3.9 验证记录

日期：2026-12-17

## 3.3.9 变更

- Cordis 严格上下文兼容：`index.js`、`workflow.js` 通过新增的 `tokenMeterOf(ctx)`（存在 `ctx.get` 时调用 `ctx.get('tokenMeter')`，否则回退 `ctx.tokenMeter`）读取可选服务。修复插件在真实 DSH 0.3.0-rc.2 中启动时失败并显示“启动时没能加载”的问题（原错误：`cannot get property "tokenMeter" without inject`）。
- 多扩展名路径解析：`read-request.js` 的显式路径解析支持 `calc.test.js` 等带多个扩展名的文件名，并保留边界，避免被截断成不存在的 `test.js`。
- Electron asar 宿主补丁：`host-patch/reapply-host-patch.mjs` 检测到运行于 Electron 且 asar 感知时，自动用 `process.execPath` 启动子进程（注入 `ELECTRON_RUN_AS_NODE=1`、`ELECTRON_NO_ASAR=1`、`DSH_FLOW_HOST_PATCH_CHILD=1`）重跑自身；补丁应用与恢复均走该桥接，CLI 新增 `--auto` / `--force`。修复真实 DSH 中插件内自动补丁找不到/读不了 `D:\DSH\resources\app.asar` 的问题。
- 回滚命令自动定位宿主：`--restore` 会从最近一次 `host-patch-state.json` 的 `archive` 路径发现安装目录，终端直接运行无需再手动设置 `DSH_RESOURCES_DIR`（首次运行前或自定义安装仍可设置该环境变量）。
- 按任务描述回档：回到历史任务时，除轮次编号、唯一修改文件外，还会用请求中的特征词匹配历史任务摘要/约束/计划，选择最匹配的旧任务并恢复其脱敏摘要、关键约束和 `flow_progress` 备注；匹配不唯一时不猜测。
- Node.js 运行时要求仍为 `>=24`（`engines.node` 和加载时显式校验），版本号升至 3.3.9。

## 真实 DSH 桌面验收（Windows）

环境：`D:\DSH\DeepSeek Harness.exe`（Electron 44.11.5，Node 24.22.3），DSH hostVersion `0.3.0-rc.2`，profile `~/.dsh/profiles/desktop`，工作区 `gui-workspace\dsh-flow-demo`。

1. 插件加载：修复 Cordis 服务读取后重启 DSH，插件市场条目显示“v3.3.8/3.3.9 · 本地开发 / 启用中”，不再出现“启动时没能加载”。
2. 安装即用的宿主补丁：重启后 `~/.dsh/plugin-data/dsh-flow/host-patch-state.json` 自动更新为 `ok:true, patched:true, hostVersion:"0.3.0-rc.2", archive:"D:\\DSH\\resources\\app.asar"`，无需手动运行补丁脚本。
3. 预取与多扩展名路径：在真实会话发送“请读取 math.js 和 calc.js，解释 cartTotal 的实现，并运行 calc.test.js 看看为什么失败。”；插件正确预取 `math.js`、`calc.js`、`calc.test.js`，模型识别 `add` 写成减法并运行测试。再次发送任务消息时 `calc.test.js` 被完整保留，不再误读 `test.js`。
4. 任务进度保存：发送要求调用 `flow_progress` 保存进度的消息，插件在 `~/.dsh/plugin-data/dsh-flow/<session-hash>.json` 写入当前任务备注，模型回复“已保存”。
5. 切换任务后回档：先发送“换个任务：帮我写一句关于秋天的短诗，不要读取任何文件。”，再发送“回到之前修复 add 函数的任务，请用 flow_progress 读取已保存的任务进度并复述其中的备注，然后结束。”；插件自动恢复旧任务摘要、关键约束和已保存备注，`flow_progress load` 返回目标/问题/下一步备注，模型准确复述。修复前该请求会新建任务并提示“当前任务没有保存备注”。
6. 回滚演练：`node host-patch/reapply-host-patch.mjs --restore --dry-run` 在未设置 `DSH_RESOURCES_DIR` 的情况下自动定位 `D:\DSH\resources\app.asar`，返回 `{"ok":true,"dryRun":true,"restore":true,"method":"reverse","wouldRestore":true}`。本次验收未执行真实写回/撤销，避免改动已打补丁的宿主归档。

## 自动化与命令结果

- 使用 DSH 自带 Node 24.22.3 运行 `node --test flow.test.js`：**192 项测试，190 项通过、0 项失败、2 项跳过**（仅 Ruby/PHP 解释器不可用导致的两项既有运行时 hook 用例跳过）。
- 新增测试覆盖：Cordis 严格上下文通过 `ctx.get('tokenMeter')` 读取可选服务；`calc.test.js` 等多扩展名路径解析；按历史任务描述返回并恢复该任务的 `flow_progress` 备注。
- 真实宿主子进程验证：以 `ELECTRON_RUN_AS_NODE=1` 调用源码 `reapplyHostPatch` 返回 `already-patched` 并正确识别 `D:\DSH\resources\app.asar`；随后 GUI 重启后状态文件自动刷新，证明插件内自动补丁链路可用。

## 已知体验边界

- 预取文件数据和历史任务恢复摘要目前作为附加文本追加到用户消息内容中，DSH 对话界面会把它们显示在用户气泡里，信息可见但视觉上较吵；不影响模型读取和功能正确性，后续可考虑改为宿主支持的独立上下文消息。
- 宿主补丁的回滚/停用仍是命令行操作（`--restore` 或 `node setup.js disable`），插件市场没有一键“回滚宿主补丁”按钮；停用插件或启用新补丁仍需按提示重启 DSH 生效。
- `flow_progress` 备注只保存文本摘要，不保存文件正文；跨会话（不同 session id）不共享任务进度。