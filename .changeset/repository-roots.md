---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

A capture-sourced workspace can hold several repositories, each saved, restored and leased on its
own (sealantd ADR-0016). Workspaces now run sealantd 0.22.0-next.250.

- `capture.status()` and `capture.flush()` list each repository's own status in `roots`. `pending`,
  `pendingBulk`, `pendingBytes` and `stagedBytes` are then sums over every root, and `complete` is
  true only when every root is saved.
- `capture.replan()` says what happened to each repository in `repositories`: `unchanged`,
  `materialised`, `adopted`, `resumed`, `stopped` or `failed`, with an `errorCode` such as
  `not_a_repository`. One that failed fails neither the call nor another root.
- `PlanRepository`, `planRepositorySchema`, `planRepositoriesSchema` and `planReadsRepositories` are
  the contract of the `repositories` a session channel answers on `plan.get`. Answer them only when
  `planReadsRepositories(request)` is true.
- `stop({ completion })` is ignored while the executor's last report says a repository is not saved:
  the attestation names only the main worktree's capture.

Without repositories, every answer is as before.
