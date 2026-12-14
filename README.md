# dsh-flow

dsh-flow is a workflow plugin for DeepSeek Harness (DSH) that reduces redundant operations and helps tasks resume across sessions.

- Prefetches relevant files and adds their contents to the current model request.
- Reads files in parallel and deduplicates identical content.
- Detects repeated operations and retries transient batch read errors.
- Saves task progress locally and restores it when the same session resumes.
- Monitors tool activity and reminds the agent to verify changes.
- Activates automatically without additional commands.
