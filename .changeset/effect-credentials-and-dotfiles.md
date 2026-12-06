---
"@sealant/sdk": patch
---

`@sealant/sdk/effect` can now place a person's logins in a workspace and apply their dotfiles
without a Promise client per call. `putWorkspaceCredentials`, `pruneWorkspaceCredentials`,
`releaseWorkspaceCredentials` and `listWorkspaceCredentials` take and answer the same types as
`workspace.credentials`. `applyWorkspaceDotfiles` answers once the files are applied, as
`workspace.dotfiles.apply()` does, and `waitWorkspaceDotfilesBootstrap` follows the bootstrap to its
end. Each one acts for the fiber's `ActingOwner` and sends its `RequestPriority`, so one
`SealantLayer` serves every user. A live `putWorkspaceCredentials` asks the control plane about
placements at most once every 5 minutes per client.

`linkResourceWorkspaceOp` now fails with the `SchemaError` that names the bad alias, where it used
to fail with an unknown error that wrapped it.
