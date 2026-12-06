---
"@sealant/sdk": patch
---

`@sealant/sdk/effect` can now create and stop a workspace, and read a run's record, without a
Promise client. `createWorkspace` takes the same options as `workspaces.create()`, sends the create
once and answers with what the control plane took, without waiting: `Workspaces.waitReady` waits for
the workspace. `stopWorkspace` takes the options `workspace.stop()` takes and answers the same
result. `runRecordCommands`, `runRecordTranscript` and `runRecordLoss` answer what
`run.record.commands()`, `.transcript()` and `.loss()` answer. Each one acts for the fiber's
`ActingOwner` and sends its `RequestPriority`, so one `SealantLayer` serves every user.

A session attachment that fails unexpectedly now keeps the defect behind it as the
`SessionAttachError`'s `cause`.
