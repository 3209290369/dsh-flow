# dsh-flow

dsh-flow helps DeepSeek Harness read files and track work within a session.

- Prefetches files when the request identifies them clearly.
- Reads files in parallel, skips duplicate paths in a batch, and retries temporary read errors.
- Tracks tool calls, failures, repeated operations, and edits locally.
- Restores a progress summary when a session resumes and adds a summary after context compression.
- Groups verification reminders across edits and recognizes common test commands.
