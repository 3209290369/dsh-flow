# dsh-flow 3.4.2 verification

## Changes

- Added an explicit lifecycle disposer in `index.js` (`apply` registers it with `ctx.effect`; `install` returns an idempotent `stop()`):
  - `registerHostConcurrency` and `registerLiveModelLimit` now return disposers that remove their listeners, wake queued host tool/model requests instead of stranding them, and reset module-level counters and continuation state.
  - `registerHostPatchControl` returns a disposer that unregisters `/dsh-flow/host-patch`; route registration is tracked through `scope.effect` or `ctx.effect` and still removed in the fallback path without `inject`/`effect`.
  - `runtime-trace.js` tracks active releases and exports `releaseAllRuntimeTraceEnvironments()`; disposing the plugin restores `NODE_OPTIONS`, `DSH_FLOW_TRACE_BASE`, `DSH_FLOW_TRACE_ROOT`, `PYTHONPATH`, `RUBYLIB`, `RUBYOPT`, and `PHP_INI_SCAN_DIR` immediately, even if `tools/post-execute` never runs.
  - In-flight `agent/pre-step`, `agent/turn-stopping`, `tools/pre-execute`, and `tools/post-execute` callbacks short-circuit after disposal, so late completions cannot inject summaries or tracking hints.

## Automated tests

- Result (Node.js 24.20.0): **209 tests, 207 pass, 0 fail, 2 skipped** (Ruby/PHP interpreter-specific runtime-hook tests skipped because those interpreters are not installed).
- Added tests:
  - disabling via `apply(ctx)` removes all listeners and the host-patch route, and a pre-step handler captured before disposal returns the untouched decision;
  - disposing while a shell trace is active restores every tracked environment variable immediately;
  - disposing the model concurrency limiter unblocks queued requests and leaves no listener;
  - disposing the tool concurrency limiter unblocks queued tool calls and resets state;
  - route cleanup works in the fallback context without `inject`/`effect`.

## Boundary

- Disabling the plugin cannot retract an already-started DSH turn: the host owns that model request and continues running it unless the user stops it. Previously injected context remains in old session history, and a workspace named `dsh-flow-demo` is only a folder label left by the demo, not plugin activity.
- New turns/sessions after disable have no `flow_*` tools, plugin hooks, tracing environment, HTTP route, or concurrency limiting.