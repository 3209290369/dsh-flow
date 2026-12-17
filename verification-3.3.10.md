# dsh-flow 3.3.10 验证记录

日期：2026-12-17

## 3.3.10 变更

- 预取文件数据和任务进度/恢复摘要不再追加到用户消息正文。改为单独的 `user/message` 上下文消息：`source = { kind: "dsh-flow", form: "notice", summary: "..." }`，正文仍以纯文本发送给模型。
- DSH 桌面端将非 `source.kind === "user"` 的消息渲染为可折叠的“上下文注入”行，而不是用户气泡。预取摘要显示“已速读 N 个文件”，任务恢复显示“已恢复历史任务进度与备注”（无备注时为“已恢复历史任务进度”）。
- 原始用户消息保持单个文本块不变，不再出现预取 JSON 或恢复摘要污染气泡；复制、编辑、标题生成和搜索行为不受影响。
- 新增 `context-message.js` 并纳入打包与 `setup.js` 安装文件列表。

## 自动化结果

使用 DSH 自带 Node.js 24.22.3 运行 `node --test flow.test.js`：

- **192 项测试，190 项通过、0 项失败、2 项跳过**（仅 Ruby/PHP 解释器不可用导致的两项既有用例跳过）。
- 测试断言已更新为检查：原始用户消息内容长度保持为 1 且对象未被修改；注入内容位于独立的 `dsh-flow` 上下文消息中；`source.form === "notice"`、`summary` 正确；`id` 为字符串。

## 真实 DSH 桌面验证

环境同 3.3.9：`D:\DSH\DeepSeek Harness.exe`（Electron 44.11.5，Node 24.22.3，hostVersion 0.3.0-rc.2）。

1. 安装 3.3.10 到本机 profile 并重启 DSH 后，在 `dsh-flow-demo` 会话发送“请读取 math.js，解释 add 的实现。”。
2. 对话界面中该用户气泡只显示原始文本“请读取 math.js，解释 add 的实现。”，不再包含预取的 JSON 或“以下是本次速读的文件数据…”提示；模型仍正确读取 `math.js` 并回答。
3. 从 `~/.dsh/sessions/.../session.v4.jsonl.zstd` 解压核对持久化事件：
   - 原始用户消息为 `source.kind = "user"`，正文仅“请读取 math.js，解释 add 的实现。”；
   - 紧随其后的是独立的 `user/message`，`source = { kind: "dsh-flow", form: "notice", summary: "已速读 1 个文件" }`，内容包含完整的预取文件数据。
4. 再发送“回到之前修复 add 函数的任务，请用 flow_progress 读取已保存的任务进度并复述备注，然后结束。”：用户气泡同样只显示原始请求；会话事件中原始用户消息保持干净，紧随其后的独立上下文消息为 `source = { kind: "dsh-flow", form: "notice", summary: "已恢复历史任务进度与备注" }`，含脱敏任务摘要和已保存备注。模型正常复述备注。
5. 预览确认新消息在界面中不再产生巨大的用户气泡文本；历史旧消息保持原样（无法追溯修改已落盘的旧事件），新轮次起生效。