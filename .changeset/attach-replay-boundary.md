---
"@sealant/api-contracts": patch
"@sealant/sdk": patch
---

`Sessions.attach` now says where the replay of a session's output ends. The attach socket opens with
a `ready` frame carrying the journal sequence the session's next record took when you attached, and
`AttachedSession.replayTarget` resolves to it: once `output` has delivered or skipped the records
before it, the replay has caught up. Compare it with chunk sequences, not with a run's
`outputHighWater`, which counts every event of the run. It is `None` against a control plane that
does not send `ready`, and for a settled session replayed from the run's record, whose output ends
with `end`.
