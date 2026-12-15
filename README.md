# dsh-flow

北辰中转站邀请链接：[https://beichenapi.com/register?aff=ZCS8UAQ6LFQJ](https://beichenapi.com/register?aff=ZCS8UAQ6LFQJ)

dsh-flow is a workflow plugin for DeepSeek Harness. It automatically reads relevant files, tracks work, and restores task progress in the same session.

- Short questions can run without a saved checkpoint. Edits, failed operations, and test runs enable detailed tracking.
- Follow-up questions retain the active task. Returning to a previous task restores its pending edits and notes. A turn number or a unique modified file can identify an older task. Switching tasks resets file suggestions.
- Automatic reads go through DSH. Parallel batches skip duplicate paths, retry temporary errors once, and limit text to 16,000 characters. A low estimated context balance reduces the budget or stops prefetching.
- An unchanged full read can refer to the previous result in the same turn after DSH rereads the file. An explicit offset or limit requests the content again.
- Test summaries distinguish passing, failing, skipped, and inconclusive runs. Targeted checks use matching folders and unique module names to associate tests with files. Skipped, filtered, or cancelled tests and edits made during a run keep work pending. A suite result does not establish code coverage.
- Local checkpoints retain the active task and up to 12 previous tasks per session. The plugin records message references, file names, tool names, error codes, counters, and a fingerprint of the latest failed operation for retry matching. It retrieves the original request from DSH history. A backup retains the previous checkpoint.
- Optional notes are stored separately by task. The flow_progress tool loads the current report or clears progress for the session. Concurrent writers synchronize updates to the same session. Late edits are associated with their original task while it remains in history.

The local data directory is ~/.dsh/plugin-data/dsh-flow. Timings can overlap. Same-step reads do not establish concurrent execution, and character counts do not measure token savings.
