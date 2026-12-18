# dsh-flow 3.4.3 verification

- Full same-content files deduplicate even when `flow_read` receives an explicit `limit`; explicit offset reads continue to return requested text.
- A complete page anchor is compared against the remainder of a budget-clipped duplicate; exact copies return a `reuse` reference, while mismatches and redacted reads remain clipped and are never referenced.
- Budget clipping ends at a complete numbered line and reports the absolute next line, preventing repeated or skipped lines during continuation.
- Automatic prefetch follows Ruby `require_relative` and PHP `require __DIR__` dependencies.
- Direct `flow_read` calls also discover and return those Ruby/PHP local dependencies.
- Direct regression coverage verifies safe bounded dependency expansion; Ruby and PHP runtime-hook checks require those interpreters on `PATH`.
- The installer copies the runtime, evaluation fixtures and verification documents into a custom profile containing spaces; the installed entry point imports successfully.
- Both deterministic plan evaluation cases (6/6) and recorded session evaluation cases (3/3) pass from the tarball and after `setup.js` installation.
- Full Node test suite auto-detected Ruby and PHP outside PATH: 221 tests, 221 passed, 0 failed, 0 skipped.
- Ruby runtime hook passed for `require_relative` parent-child tracing.
- PHP runtime hook passed for `include` parent-child tracing.
- Static Ruby/PHP dependency scanning, automatic prefetch, and direct `flow_read` dependency expansion tests passed.
