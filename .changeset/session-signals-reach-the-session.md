---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

Signalling a session now reaches it, and a session's run no longer claims an exit code it never had.

- **Session signals work.** `POST /v1/sessions/:sessionId/signal` and the attach socket's `signal`
  frame (`session.signal(n)` in the SDK) now deliver the signal to the session's program. Before,
  they were sent where sealantd does not keep sessions, and as numbers sealantd reads differently,
  so SIGTERM (15) was refused and others did nothing. Signals are still named by their POSIX number
  on Linux: 1 (SIGHUP), 2 (SIGINT), 3 (SIGQUIT), 9 (SIGKILL), 10 (SIGUSR1), 12 (SIGUSR2), 15
  (SIGTERM), 18 (SIGCONT) or 19 (SIGSTOP). Any other number is refused with a 400, or an `error`
  frame on the attach socket, instead of failing inside the workspace.
- **A run says how its session ended.** `Run` has a new optional `exitSignal`: the POSIX number of
  the signal that ended the run's program, such as 1 when a session was closed. A run ended by a
  signal has no `exitCode`; before, it read as `exitCode: 0`. A session closed before its exit was
  recorded now leaves its run completed with neither, instead of `exitCode: 0`.
