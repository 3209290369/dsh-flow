# dsh-flow 3.4.4 verification

- Full same-content files deduplicate even when `flow_read` receives an explicit `limit`; explicit offset reads continue to return requested text.
- A complete page anchor is compared against the remainder of a budget-clipped duplicate; exact copies return a `reuse` reference, while mismatches and redacted reads remain clipped and are never referenced.
- Budget clipping ends at a complete numbered line and reports the absolute next line, preventing repeated or skipped lines during continuation. When the first numbered line fits within a bounded extension (at most 5000 characters), the full first line is kept so continuation still resumes at the next line; an even longer line keeps the original quota, sets `partialLine`, and never fabricates a next line number.
- Streaming progressive reads collapse complete duplicates and reuse previously delivered complete text with the same `sameTextAs`/`reuse` semantics as the cursor path; progressive reads only create content anchors when an item is actually delivered. Explicit `offset` reads always return the requested text; explicit `limit` reads still collapse same-content files but skip incremental delta reuse.
- `resetReadCursors` removes persisted cursor checkpoints for the cleared session, so a cursor cancelled by a new turn, a task switch, or an edit cannot be resumed from disk afterwards. Cursor restoration also ignores checkpoints racing with a reset and requires a session ID.
- Automatic prefetch follows Ruby `require_relative` and PHP `require __DIR__` dependencies.
- Direct `flow_read` calls also discover and return those Ruby/PHP local dependencies, including when the main file result is a `reuse`, reconstructed `parts` delta, or `sameTextAs` reference resolved against the current path.
- Direct regression coverage verifies safe bounded dependency expansion; Ruby and PHP runtime-hook checks require those interpreters on `PATH`.
- The installer copies the runtime, evaluation fixtures and verification documents into a custom profile containing spaces; the installed entry point imports successfully.
- Both deterministic plan evaluation cases (6/6) and recorded session evaluation cases (3/3) pass from the tarball and after `setup.js` installation.
- Task context summaries retain only the goal, constraints, modified files, pending verification, unresolved failures, and unresolved acceptance items needed to continue the task.
- Full Node test suite auto-detected Ruby and PHP outside PATH: 229 tests, 229 passed, 0 failed, 0 skipped.
- Ruby runtime hook passed for `require_relative` parent-child tracing.
- PHP runtime hook passed for `include` parent-child tracing.
- Static Ruby/PHP dependency scanning, automatic prefetch, and direct `flow_read` dependency expansion tests passed.