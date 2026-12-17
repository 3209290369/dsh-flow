# dsh-flow 3.3.11 verification

## Goal

Remove the need to type “读取…文件” or an explicit file name before the plugin can prefetch relevant code.

## Changes

- Implicit discovery in `workflow.js`:
  - `discoverIdentifiers()` extracts up to 3 quoted, `camelCase`, `snake_case`, `$`-prefixed, or distinctive lowercase identifiers and searches them with DSH `grep`; matching non-sensitive source files (up to 3) are selected.
  - `discover()` accepts natural feature/debug questions without a leading “修复/排查” command; unique keyword matches are prefetched, ambiguous matches are still skipped.
  - `discoverWorkspace()` falls back to root source files (1–4 files) for small projects on a strong code/debug/test question.
  - `strongCodeIntent` was tightened to code/debug/test terms so generic English question words do not trigger reads.
  - `noImplicitRead` blocks explicit no-read and sensitive-data requests without blocking ordinary “如何/如果/怎么用” questions.

## Automated tests

Command (Node.js 24):

```powershell
& 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe' --test flow.test.js
```

Result: **195 tests, 193 passed, 0 failed, 2 skipped**.

New tests cover:

- Identifier `grep` auto-prefetch (“cartTotal 是怎么实现的？” → reads `calc.js`; a following poem request reads nothing).
- Natural feature question without command prefix (“登录页面为什么点击没反应” → unique `login.js`).
- Small workspace root fallback (“这个项目为什么测试失败” → reads `math.js`, `calc.js`, `calc.test.js`).

## Real DSH check

- Synced `setup.js` into `~/.dsh/profiles/desktop/vendor/dsh-flow` (version 3.3.11) and restarted DSH.
- Created a fresh DSH session in the `dsh-flow-demo` workspace and sent the natural question **“cartTotal 是怎么实现的？”** — no “读取”, no file name.
- Result: automatic discovery ran (`prefetchTurns: 1`, `prefetchFiles: 3`, `batchReads: 3`, `prefetched: 3` in the session's auto log). The model answered with exact `cartTotal` / `add` / `reduce` implementation details from the workspace files.
- Persisted session (`session-4b6d2e6e-2972-4b13-87df-34c398850b1f`) verified: the original user message has `source.kind = "user"`, length 17, and text exactly `cartTotal 是怎么实现的？`; the prefetched data arrived as a separate `source.kind = "dsh-flow"` context message with summary `已速读 3 个文件`. The user bubble was not modified.