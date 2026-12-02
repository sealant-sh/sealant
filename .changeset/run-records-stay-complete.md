---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

A run's record now reads whole and settles correctly.

- **The whole record.** `run.record.replay()`, `commands()`, `transcript()`, `timeline()`,
  `summary()` and `stream()` follow the timeline page by page to its end. Before, they stopped at
  the server's first page, so a run with more than 500 events lost the rest without saying so.
- **No made-up exit code.** Updating a run to `completed` without an `exitCode` now records that
  nothing recorded how it ended, instead of `exitCode: 0`. A completion reported for a run that has
  already failed, such as one whose worker was lost, leaves it failed and answers it as it stands.
- **Interactive runs settle on their own.** A session whose program exited, or whose workspace
  stopped, settles its run in the background, without waiting for a client to read or close it.
- **Recorded session output keeps its journal sequences.** Output read from the run's record for a
  cursor older than the daemon's journal keeps each record's own sequence, and names output the
  record does not hold as `skipped` (`event: skipped` on the output stream) rather than sending an
  empty chunk or renumbering what follows.
- **Retained workspaces list.** A workspace whose status is `retained` no longer fails validation of
  the workspace list in the web app.
