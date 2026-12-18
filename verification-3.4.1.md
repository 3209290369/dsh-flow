# dsh-flow 3.4.1 verification

## Changes

- Added `progress-store.js`:
  - Derives a workspace share key from a normalized hash of `agent.session.header.cwd` (Windows path separators/case normalized; raw cwd, raw session ID, and file bodies are not stored in the shared files).
  - Shared manual notes: `~/.dsh/plugin-data/dsh-flow/projects/<project-hash>.notes.json` (locked + atomic rename). Entries include `taskId` and a bounded task brief; loading prefers matching task brief/task ID, then the most recent note in the workspace. Sessions with no `cwd` keep the legacy per-session `<session-hash>.json` behavior, and legacy session notes are migrated on first save.
  - Shared task progress: `projects/<project-hash>.progress.json` stores the sanitized task snapshot (brief, constraints, plan, files, evidence, verification state), pending count, and bounded history. Writes merge history by task key under a separate lock.
  - `hydrateSharedProgress()` imports the workspace snapshot only when the new session has no local checkpoint. It does not copy session-specific tool counters. Continuation messages use the normal summary path, and notes are read from the shared store.
- Updated `tracker.js`:
  - New sessions in the same workspace inherit shared progress/history on first state load; unrelated new tasks archive the imported task into that session’s history without injecting its summary.
  - Every dirty checkpoint save mirrors a snapshot to the workspace progress file; `clear` also removes the workspace progress/notes files and any pending lock is released.
  - Automatic recovery summary and `manual()` include the bounded task brief so notes map to the right task.
- Updated `workflow.js`:
  - `flow_progress save/load/clear` routes through `progress-store.js`; tool description documents workspace sharing.
  - `flow_progress.clear` through the tracker removes workspace shared progress and notes.

## Automated tests

- Existing suite: all previous tests pass without changes except the new setup copy dependency is included in the installer test fixture.
- Added tests:
  - notes shared between two session IDs with the same cwd (including Windows backslash normalization), isolated across different cwds, latest-workspace fallback for a new task ID, and cleared across sessions;
  - automatic new-session restoration of task brief, modified file focus, pending state, history and saved note when continuing; different workspace does not inherit it; `flow_progress clear` prevents later sessions from seeing the shared progress/notes.

Result (Node.js 24.20.0): **204 tests, 202 pass, 0 fail, 2 skipped** (Ruby/PHP interpreter-specific runtime-hook tests skipped because those interpreters are not installed).

## Boundary

- Sharing is scoped to the same normalized workspace directory (`cwd`). Different workspaces remain isolated; agents/sessions without `cwd` keep the legacy per-session storage.
- A workspace’s latest snapshot is whichever session last saved a dirty checkpoint; concurrent sessions in the same workspace share the history union but the current active task snapshot follows the last writer.
- Only sanitized task metadata and manual notes are shared; tool counters and raw prompts/file bodies remain session-local/not stored.