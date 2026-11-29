---
"@sealant/api-contracts": minor
---

Add `POST /v1/workspaces/:id/exec-sync` and `POST /v1/workspaces/:id/exec-sync-as-user`: an exec
answered in its request once its run settles, with each command's exit code and the first 64 KiB of
its stdout and stderr (`execWorkspaceSyncResponseSchema`, `truncated` when some was left out).
Nothing is queued, so a short command such as `git status` takes one request instead of an exec and
a poll. The run is recorded as every exec run is. The routes refuse `user` the way `/exec` and
`/exec-as-user` do, and the system index reports them as `features.execSync`.
