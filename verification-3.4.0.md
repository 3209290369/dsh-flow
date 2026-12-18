# dsh-flow 3.4.0 verification

## Goals

1. Remove the command-line dependency for rolling back the legacy host patch: add a one-click rollback button in the DSH Plugins detail page.
2. Remove the requirement to restart DSH after applying/undoing the host patch: deliver all former host-patch capabilities in the live plugin runtime so no host patch is needed at all.

## Changes

- `host-stream.js`: progressive single-call reads now publish `tools/stream` items directly on the agent dispatcher when no legacy bridge is present; `hostStreamingAvailable()` defaults to true unless `DSH_FLOW_HOST_SINGLE_CALL=0`.
- `host-runtime.js` (new):
  - registers the process-wide model concurrency limit on DSH's public `llm/stream` waterfall (`DSH_FLOW_MAX_MODEL_CONCURRENCY`, default 2, range 1–8);
  - provides continuation-ahead prefetch at `agent/pre-step` for `flow_read` / `flow_read_next` results, with per-agent cursor dedupe and suppression when a legacy host patch already injected `dsh-flow-continuation`.
- `index.js`: removed the background `autoPatchHost()` app.asar patcher; installs the live model limiter and runtime continuation and hosts the rollback route.
- `host-patch-control.js` (new): registers `GET/POST /dsh-flow/host-patch` on DSH `webServer` (waits for the optional service through `ctx.inject(['webServer'], ...)`).
  - `GET`: dry-run status (clean / legacy patch present / pending restore) plus live runtime stats; always `requiresRestart:false`.
  - `POST {"action":"restore"}`: on Windows running inside Electron, immediately schedules the exit-time restore helper (the running host holds `app.asar` open, so an in-place rename returns `EPERM`); elsewhere it calls the verified `restoreHostPatch()` directly.
  - `scheduleDeferredRestore()` spawns a detached helper that waits for the DSH host process to exit, retries transient `EPERM/EBUSY` while shutdown completes, restores the verified original archive, and clears the pending marker. `restoreHostPatch()` verifies the result against the manifest whitelist and falls back to reverse patching when older backups themselves contain an older patch; unpacked comparison now uses a size+mtime fast path before hashing.
- `client.js` (new): browser-side lazy-CJS module registering into `plugins.detail.actions`. On the `dsh-flow` plugin detail page it shows the host status and, when a legacy patch is present, a **“一键回滚宿主补丁”** button that calls the control route and updates status in place, including the pending-restore message.
- `package.json`: version 3.4.0, `./client` export, `dsh.client` web inject, new files published.
- `setup.js`: copies new files to the installed profile.

## Automated tests

Command (Node.js 24):

```powershell
& 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe' --test flow.test.js
```

New/updated tests cover:

- plugin load does not modify a fixture `app.asar` (even with `DSH_FLOW_AUTO_PATCH=1`);
- default progressive read streams all items in one call without a host bridge and emits `tools/stream`;
- live `llm/stream` limiter enforces the concurrency limit and queues requests;
- runtime continuation prefetch reads the next item, injects `dsh-flow-continuation`, dedupes cursors, and skips when a legacy patch already injected it;
- control route status, restore success (`requiresRestart:false`), locked conflict (409), invalid action (400), EPERM fallback scheduling deferred restore, pending status/error reporting, and immediate Windows scheduling;
- client bundle registers the `plugins.detail.actions` slot with component `dsh-flow-host-patch`.

Result (Node.js 24.20.0): **202 tests, 200 pass, 0 fail, 2 skipped** (the two interpreter-specific Ruby/PHP runtime-hook tests are skipped because those interpreters are not installed).

## Real DSH validation

- Synced 3.4.0 to `~/.dsh/profiles/desktop/vendor/dsh-flow` and restarted DSH.
- Verified the Plugins detail page for `dsh-flow` renders the status text (“检测到旧版宿主补丁，可一键回滚…无需重启 DSH”) and the **“一键回滚宿主补丁”** button (the first attempt exposed a missing `webServer` lookup causing HTTP 404; fixed with `ctx.inject(['webServer'], ...)` and confirmed on the real page).
- Clicked the real button. On Windows the running DSH process holds `app.asar` open, so immediate rename returns `EPERM`; the plugin then scheduled the detached helper (`--deferred-restore <host pid>`), wrote the pending marker, and the page switched to the pending message.
- After closing the DSH processes, the helper automatically restored `D:\DSH\resources\app.asar`. The target file hash became `0fd3fdba8bc06c1b88e364495b93ee19809f6ea55eb9d00ab52268b2dc3c14d0` (the manifest's original source hash) and no longer contains the `dsh-flow` patch marker; `host-patch-state.json` reports `patched:false, restored:true`; the lock and pending marker were removed.
- Relaunched DSH on the restored archive; the desktop processes and host web server started normally with the plugin enabled. The clean status response, immediate runtime takeover, and no-restart behavior are covered by the automated handler/runtime tests above; the desktop automation session was interrupted by repeated Escape cancellations before re-opening the detail page after restart.