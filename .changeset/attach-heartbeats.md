---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

`Sessions.attach` now notices a control plane that vanished without closing the socket (a host lost,
a network cut) and attaches again from where the output stopped. Before, it waited until the
operating system gave up on the connection, often 15 minutes. The attach socket sends a new
`{"t":"heartbeat"}` text frame every 30 seconds (`sessionAttachHeartbeatFrameSchema`). Once the SDK
has seen one on a connection, 90 seconds with nothing arriving counts as a cut. Against an older
control plane, which sends no heartbeats, a quiet session stays attached as before. Older SDKs skip
the new frame.

A single `write()` larger than 1 MiB to an attached session now reaches it whole. Before, a write
over sealantd's 8 MiB frame limit dropped the session's connection to its daemon while the write
reported success.
