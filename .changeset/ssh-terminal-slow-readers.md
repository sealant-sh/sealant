---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

sealant pins sealantd `0.21.0-next.238`, and a workspace terminal over SSH keeps up with a slow
reader.

- **A terminal over SSH sends all of its output to a client that reads slowly or pauses.** An
  interactive shell and `ssh -t host cmd` now hold the command back while the client catches up.
  Before, a client a few MB behind lost the rest of the output, and ssh still exited 0.
- **A workspace on an older sealantd keeps its terminal output too.** Against sealantd
  `0.21.0-next.235` to `.237`, which cannot hold a terminal back, the gateway reads the terminal
  without pacing, as it did before `0.21.0-next.235`.
- **An SSH channel that sealantd cuts off says so.** When sealantd ends a channel's output early,
  the client reads why on stderr, and the command exits 1 instead of 0.
