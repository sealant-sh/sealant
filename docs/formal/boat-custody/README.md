# Boat custody: model-checked

Two TLA+ models of how sealant keeps track of what it makes in a Boat account, checked with tlx. The
`boat-custody` skill (`.agents/skills/boat-custody/SKILL.md`) says how to run them, read a result
and keep them in step with the code. This file is the record: what is verified, under which bounds
and assumptions, and what the check found.

Confirmed against the code at `dd39b9de` (main, 2026-11-13), and the run ledger's create, replay and
never-created rules again at sealant#648 (SLNT-825), which fixed P1-A. Read again at `66a93649`
(SLNT-1318, 2026-11-24): the runtime-instance repository gained two statements over the host VM disk
columns only (`recordHostVmDisk`, `listHostVmBaseImages`) and one over `capture_claimed_at`
(`markCaptureClaimed`), plus the runner's egress written with the disks, which no Boat step reads or
writes; no model change. Read again at `e71c0dcd` (SLNT-1377, 2026-11-26), with sealant#641's hunks
in the covered files, which no one had read against the models before: #641's run reservation
refuses two more cases before it inserts the run (the account's wallet unresolved, the image made in
another wallet), and the full check's `start` now reads the account row `FOR SHARE` in the insert's
transaction and refuses with `wallet-changed` before anything starts, which is `CStart` with one
more refusal (it checks the wallet, not the key, so P2-A stays open). The rest of #641 names a
wallet on each request, below the models' one Boat, or is the `unreachable` absence under "Not
covered". sealant#701 passes the attempt's control scope through the build job and the
runtime-instance writes; SLNT-1377 runs the build job under its delivery's span with spans named for
the build and the launch. Neither changes a guard, an order or a covered column; no model change.
Read again at `393ff282` (SLNT-1387, 2026-11-28), with SLNT-1397's hunks: the launch records its
span's trace context with its first runtime-row write, and the stop links to it; no model change
("Covered hunks read without a model change"). Read again at `eeafaddb` (SLNT-1406, 2026-11-28): the
covered files' spans were renamed or dropped (the run and account repositories' methods make no
span; `vm.ts`, `removal.ts` and `convergence.ts` name theirs `sealant.boat.*`) and nothing else in
them changed; no model change. Read again at `f86ab004` (SLNT-1414, 2026-11-28): `boat-assembly.ts`
passes the worker's `daemonTelemetry` config to `BoatRuntimeAdapter` and `BoatAccountRouterAdapter`,
and `adapter.ts` calls `withLaunchTelemetry` on launch input before building `bootEnv`; no guard,
order or covered column changed, so no model change. `f86ab004` was a commit of that pull request's
own branch, gone with the branch at its squash merge, so `sync` names the squash commit on main,
`99e025de`, whose covered files are the same byte for byte (SLNT-1424). Read again at `4f2d4d3c`
(the worker runtime rebuild, 2026-11-29): `process-workspace-stop.ts` lost its Promise wrapper (the
worker calls `processWorkspaceStopEffect` directly), and `process-workspace-build-job.ts` hands the
launch the fiber's `AbortSignal` in its hooks, which `BoatRuntimeAdapter` does not read; no guard,
order or covered column changed, so no model change. Read again at `059c35a3` (SLNT-1440,
2026-11-29): `BoatRuntimeAdapter` now reads that signal, and an abort is `LCrash`; the worker builds
Boat on its layer graph with the same statements in the same order; no model change ("Covered hunks
read without a model change"). Read again at `eea3c55c` (2026-11-29):
`process-workspace-build-job.ts` reads the launch's attempt and workspace for Kubernetes labels
through `fallingBackTo`, which falls back as before on a failure, logs a defect, and lets an
interruption through; no guard, order or covered column changed, so no model change. Read again at
`bd50c80f` (2026-11-29): `BoatRuntimeAdapter`'s `stop`, `inspect`, `recover` and `locate` take the
caller's `AbortSignal` and interrupt their step when it aborts, as its launch already did: an abort
is the worker's crash at that step (`LCrash`, and for a removal the lapse of its claim, `RLapse`).
`boat-assembly.ts` reads the install's Boat names through `readBoatInstallNames` on the assembly's
repositories, the same reads; `accounts.ts` and `key-proof.ts` run their store calls with the
process's observers (`runObservedPromise`); `workspace-runtime-instances.ts` changed its service id
and `process-workspace-build-job.ts` records the launch identity on the job's own context;
`process-workspace-stop.ts` hands the runtime calls the fiber's signal. No guard, order or covered
column changed, so no model change. Read again at `4cc62cbf` (2026-11-30): `removal.ts` gives up its
deletion claim when the `DELETE` ends without Boat's answer by a defect or an interruption too, not
only a typed failure, which is the unanswered `RDelete` going to `RLapse` the model already takes;
`process-workspace-build-job.ts` records a launch that dies as failed (retained once its executor
started) as it did a typed failure, and logs a dead heartbeat or deadline watch, which leaves the
launch lease alone; no guard, order or covered column changed, so no model change. Run with tlx at
the commit `docs/formal/tlx.sh` pins, which gives TLC's verdicts and counts on every case ("The
checker" below). Read again for SLNT-1464 (2026-12-02): `boat-assembly.ts` keeps each account's Boat
owners and image catalogs in keyed layer maps that build them on first use and release them after
ten idle minutes, instead of building them once into scopes of its own, and an account whose removal
finished is dropped from the map; `adapter.ts` runs each step on a layer of those owners rather than
a built context; `process-workspace-build-job.ts` lost its Promise wrapper. Every SQL statement and
Boat call, and their guards and order, are as before; a released account's in-memory turns and
hosted-access cache go only when no call holds its owners. No model change. Changed for SLNT-1479
(2026-12-03): a stop that finds a run still `pending` under its launch with no VM on record no
longer runs `markStopped`. It records the stop request and leaves the run to the launch, which hands
the run to a stop once it records a VM; a run whose launch ended with none is recorded stopped as
before. In the model, `StopJobReads` goes to `left` for such a run and runs again once a VM is on
record or the launch has ended. A stop therefore no longer makes `launchInFlight` false, and P1-A's
cases reach their schedule through one lapsed lease instead (`MaxLapses = 1`). `sync` moves to
`9f4638c2`, that change's code. Read again for SLNT-1522 (2026-12-05): Boat's `get` and `create`
fail with a typed `BoatAllocationError` where they failed untyped, and the convergence nudge and the
stop's runtime calls with a typed wrapper; each failure leads where it did (`orElseSucceed`, the
`unavailable` outcome), and the repositories' changes are types only. No statement, call, guard or
order changed; no model change. `sync` moves to `5e232f04`. Read again at `a70eb23c` (SLNT-1526,
2026-12-05): the run, account and runtime-instance repositories split into smaller services
(`boat-runs/`, `boat-accounts/`, `workspace-runtime-instances/`), each statement moved verbatim into
one of them, and their callers yield the piece that owns each statement; the Boat catalog is opened
over a target tag instead of an options argument. No guard, order or covered column changed; no
model change. Read again at `e1eabd5a` (SLNT-1529, 2026-12-05): `vm.ts` split into `vm/` (the
create's resolution, a launch's preparation, presence and the sweep of unresolved creates) and the
worker's `boat-assembly.ts` into `boat/` (`sweepKeyProofs` in `key-checks/`, `reconcileRemovals` in
`removals/`), each function moved verbatim with only its callees renamed to the piece that now owns
them. No statement, call, guard or order changed; no model change. Read again at `84886054`
(SLNT-1530, 2026-12-05): the Promise code that ran its store calls through the process's global
observers (`runObservedPromise`) or a layer provided per call now takes a runner its Effect-built
owner captured once (`FiberSet.makeRuntimePromise`): `accounts.ts` and `key-proof.ts` take their
repositories' runner, `adapter.ts` runs each step through the stack's runner on the account's owners
from the keyed map, and `process-workspace-build-job.ts` runs the launch's hooks on the launch's own
scope. The same statements and calls run in the same order under the same guards; a step still
running when its owner's scope closes is interrupted, which the model already takes as the worker's
crash at that step (`LCrash`, and for a removal its claim lapsing, `RLapse`). No model change. Read
again at `d039cc6e` (SLNT-1532, 2026-12-05): the API's settings moved from a module-level `env` to
the `ApiEnv` service, so `boat-accounts.module.ts` yields it where it read the credential key and
the deployment label (`installDeployment` reads the stored label through the same
`installDeployment` statement first, then takes the setting over it, as before), and
`process-workspace-build-job.ts` takes the operator's recovery-boot images as an option instead of
reading them from the process. No statement, call, guard or order changed; no model change. Read
again at `ecb938d6` (SLNT-1535, 2026-12-05): `removal.ts`, `convergence.ts` and `boat-key-proofs.ts`
each split into a `service.ts` (tag, errors, types) and a `layer.ts` (`make` and the layers, renamed
`layer` and `layerNoDeps`), every statement moved verbatim; `boat-key-proofs`' error helper moved
out of `make` unchanged; a removal's `lapseDeletionClaim` after an unanswered `DELETE` now logs its
failure at Warn instead of dropping it silently, and still never fails the removal. The other
covered files changed only their import paths. No statement, call, guard or order changed; no model
change. `sync` moves to `ecb938d6`. Read again at `d427780b` (SLNT-1542, 2026-12-05): the covered
files decode with Effect `Schema` instead of zod, one call for one call (`parse` becomes
`Schema.decodeUnknownSync`, `safeParse` becomes `Schema.decodeUnknownResult`), over the same shapes
and with the same branch taken on a refusal; a Boat launch diagnostic names a refused decode
`SchemaError`. No statement, call, guard or order changed; no model change. `sync` moves to
`d427780b`. Read again at `1840c7ed` (SLNT-1531, 2026-12-05): the Boat adapter's calls, the full
check (`proveBoatKey`, `sweepBoatKeyProofs`), the account directory's reads and the worker's key
checks and removals are effects instead of Promises run through a captured runner, each statement
and Boat call in its order. The full check's cleanup runs after its body however the body ends
(`onExit`), interruption included; an interruption stops the body only where a failed or unanswered
step already could, so the cleanup and the sweep see nothing new. The API's route runs the check on
a detached fiber it joins, so a dropped request still lets the check finish, as the Promise did. No
statement, call, guard or order changed; no model change. `sync` moves to `1840c7ed`. Read again for
SLNT-1547 (2026-12-05): the covered hunks rename service ids, log a forked fiber's failure, take the
account directory's and key checks' services without the capturing fiber's scope
(`captureServices`), read a removal's wallets eight at a time instead of all at once, and let a
defect past the typed fallback of the launch ownership renewal; the build job's lease now stops a
build once its last renewal may have lapsed, an image build's claim no model step reads. No
statement, call, guard or order changed; no model change. `sync` moves to `14b5a946`. Read again at
`3ec0ce3d` (SLNT-1549, 2026-12-05): the covered errors (`BoatRunStoreError`,
`BoatAccountStoreError`, `BoatKeyProofStoreError`, `BoatAllocationError`, `BoatAdapterError`,
`BoatRemovalError`, `BoatConvergenceError`, `BoatApiError`) became `Schema.TaggedError`s built from
their fields, with the same codes and messages; the run, runtime-instance and build-job repositories
and `vm/` decode their rows and inputs with `Schema.decodeUnknownEffect` onto the same errors (a
value that does not decode now fails typed where two of them died, and writes nothing either way);
`key-proof.ts` decodes its snapshot name in its effect. No statement, call, guard, order or covered
column changed; no model change. Read again at `299d590c` (SLNT-1556, 2026-12-06): the build job,
the stop job and the Boat account routes in the covered files recover from typed failures only
(`Effect.catch` where `Effect.catchCause` was), so a defect or an interruption there now ends the
job or request instead of choosing the same fallback; that is a crash at that step, which the models
already allow at every step. The Boat key check names its failure as a typed error. No statement,
call, guard, order or covered column changed; no model change. Read again at `ffa00af1` (SLNT-1567,
2026-12-06): `removal/layer.ts`'s discharge and `convergence/layer.ts`'s release of ended pins take
only a typed failure as "not settled yet" (`Effect.result` where `Effect.exit` took any cause), so a
defect or an interruption now ends the pass instead of waiting for the next one; that is a crash at
that step, which the models already allow. No statement, Boat call, guard, order or covered column
changed; no model change. `sync` moves to `ffa00af1`. Read again at `9e921cd0` (SLNT-1583,
2026-12-07): `process-workspace-build-job.ts` selects `passThroughLaunchMaterialStager` only when
`prepared.adapterId === "paired-node"`, leaving Boat launches, launch-lease renewal, and every
covered Boat statement, call, guard, order and column unchanged; no model change. `sync` moves to
`9e921cd0`. Read again at `eb6453b6` (2026-12-23): `process-workspace-stop.ts` no longer reads a
login back out of a running runtime before its drain (the credential sync-back is gone, with its
option and the `drainedBefore` it read), one daemon exec fewer before the drain claim and never a
ledger transaction, observation or removal; no model change. `sync` moves to `eb6453b6`.

## The two promises

**The run ledger** (`BoatRunLedger.tla`). sealant never records a Boat run as absent
(`never-created`, `not-found`, `deletion-completed`), and so never stops tracking it, while Boat may
hold a VM for it. The harm: a session VM has no auto-stop, so it bills by the second with nothing in
sealant that will ever delete it. Invariant `NoForgottenVM`.

**The full check's ledger** (`BoatKeyProof.tla`). Whatever a full check of a Boat key made (a
throwaway VM and a saved snapshot) is eventually deleted, on every path, and the account's key is
never erased or replaced while something the check made still exists. The harm: a saved snapshot
holds one of the account's ten included slots, or bills by the day, for ever; a VM bills until its
15-minute auto-stop and then stays as a stopped sandbox. Invariants `NothingLeftWhenSettled`,
`KeyKeptWhileLeftover`; liveness `EventuallyDeleted`.

## Findings

The check found seven schedules that broke a promise at `dd39b9de`. P1-A, the one that mattered most
(its trigger is an owner stopping a workspace in the second its VM is being asked for), is fixed:
its case now passes, and `ledger-broken-no-replay-mark` keeps the code before the fix as a broken
variant that must fail. The other six break a promise on main; the model finds each one, and each
has its own case in `cases/` that is expected to fail until the code changes. Three need no silence
of Boat's; three do (marked), and one of those (P1-C) needs a Boat behaviour the docs arguably rule
out. For each but P2-D a proposed fix is expressed in the model, and the `-fixes` cases pass with
every schedule on (P2-D's silence aside): within these bounds these are the only breaks.

### P1-A (fixed by sealant#648, SLNT-825): a stopped launch recorded never-created while the sweep's replay made the VM

Case `ledger-finding-replay-during-first-create`, now expected to pass. The code before the fix is
`ledger-broken-no-replay-mark`, which must fail. Needed no silence of Boat's.

What could be lost: a VM billing by the second without end, which nothing in sealant would ever find
again (nothing in sealant looks for Boat VMs it has no row for). The ordering, at `dd39b9de`:

1. A launch wins `issueCreate` and sends the first create.
2. The owner stops the workspace. The stop route accepts a stop once the run's pending runtime row
   exists, and the stop job (`processWorkspaceStop`) finds no VM on record (`resource_id` null), so
   it skips the adapter and runs `markStopped`: `status = 'stopped'`, guarded only on
   `status <> 'stopped'`. The launch goes on. (A launch whose lease lapsed, because its worker
   stalled or could not reach the database for the two minutes of `DEFAULT_LAUNCH_LEASE_MS`, gets to
   the same place: `ledger-lease-lapse` turns both on.) Since SLNT-1479 a stop leaves a launch with
   no VM on record `pending`, so only the lapsed lease is left, and the P1-A cases take that way in.
3. A VM sweep reads the run: `launchInFlight` (status `pending` and a live lease) is false, so
   `resolve` loads it as `issued`.
4. Boat refuses the first create for a reason in `DEFINITE_REFUSALS` (the plan's running limit,
   say). `firstCreateRejected` holds, and the launch commits `recordNeverCreated`.
5. The sweep's discovery finds no VM; the run is inside its 23-hour window, so it replays the create
   under the same key. `resolve` did not read the row again before it sent. Boat has released the
   failed key ("within about 2 minutes", api/v1.md) and the limit has room again: the replay makes
   the VM.
6. The sweep's `adopt` is refused: the row is absent. Nothing lists the run again.

A second form needed a silence: the sweep's replay reaches Boat first and makes the VM, and the
launch's first create, now a second request under a linked key, is refused for the limit that VM
just filled (if Boat checks limits before it looks up the key).

How likely it was: rare, but its trigger is ordinary: a stop in the second or so a first create
takes. Beyond it, a sweep must load the run in that window (one runs every 30 s), the refusal must
be one whose cause can clear in seconds (a running limit or billing), and the replay must land after
Boat released the key and before anything else takes the slot.

The fix (`MarkReplayBeforeSend`, now `CodeMarkReplayBeforeSend` on main): `resolve` marks the row
before it sends any replay, launch or sweep alike (`markReplay`: `replay_issued_at`,
`WHERE absent_at IS NULL`), and sends nothing on a row already absent. The first create's refusal
records never-created through `recordFirstCreateRefused`, whose `WHERE` adds
`replay_issued_at IS NULL`. The two statements compete on the row and whichever commits first wins:
a marked replay keeps the run tracked, so the sweep adopts the VM it makes and the stop removes it;
a recorded absence stops the replay, so Boat makes nothing. The `-fixes` and `ledger-lease-lapse`
cases check it with a lapsed lease too. `allocation.db.test.ts` drives both orders through the real
ledger and the real sweep on the fake Boat, for a stop and for a lapsed lease.

### P1-B: a 404 read before the VM was seen created is committed after it (silence)

Case `ledger-finding-404-while-creating`. Needs Boat to answer `GET` 404 for a VM it is still
creating, which `observe` (vm.ts) already treats as possible.

1. The owner stops a workspace while its VM is still being created (the launch has adopted it).
2. One observer of the run's VM (the launch's `drive`, or the stop's removal or recovery) reads it:
   404, Boat cannot read it yet.
3. Boat finishes creating it. Another observer reads it past creation; `seen` sets
   `created_seen_at`.
4. The first observer runs `recordNotFound` with its 404. Its guard is
   `created_seen_at IS NOT NULL`, which now holds: absence `not-found` is committed for a VM that is
   running.

How likely: very rare. The gap between one observer's `GET` and its `UPDATE` is milliseconds and
must straddle the moment Boat reports the VM created, and Boat must 404 a VM it is creating at all.
Cost: one VM billing without end, which nothing in sealant will find.

Proposed fix (`NotFoundNeedsSeenBeforeGet`): `observe` counts a 404 only if the row it read before
the `GET` already had `created_seen_at` (or `recordNotFound` guards on `created_seen_at` being older
than the `GET`).

### P1-C: a replay refused for its source snapshot when Boat holds the VM (silence)

Case `ledger-finding-snapshot-before-key`. Needs Boat to check a replay's source snapshot before it
looks up the key, and the snapshot to be deleted inside the listing lag. The docs' "Each retry with
the same account, key and request body returns that same sandbox" arguably rules the first out, and
`replayRejected` is written on that reading; Boat has not said. Ask Boat before acting on this one.

1. The first create makes the VM but answers 5xx ("a `5xx` after boat accepted the sandbox").
2. The launch retries: the label listing has not caught up, so it replays.
3. The source snapshot is deleted meanwhile, by Boat removing an unpaid extra or by a person.
   (sealant's own image retention, sealant#639, keeps any image a run still pins.)
4. Boat answers the replay `snapshot_not_found`. `replayRejected` holds, and the launch commits
   `recordNeverCreated`.

How likely: very low, and nil if Boat looks up the key first. Cost: as P1-B.

Proposed fix: no refusal of a replay proves absence (`ReplayRejectedKinds = {}` in the model). A run
whose snapshot is truly gone keeps replaying until its window closes and is held
`create-unresolved`.

### P2-A: a removal or rotation commits between the full check's account read and its ledger row

Case `proof-finding-start-race`. Needs no silence of Boat's.

1. The owner asks to rotate the key (or remove the account); `proofLeftovers` reads no check.
2. The owner, or another session, asks for a full check: `proveBoatAccount` reads the account (not
   being removed) and opens its key.
3. `rotate` commits. Its `NOT EXISTS (outstanding proofs)` sees none: the check has no row yet. (For
   removal: `requestRemoval` and `finishRemoval` commit; `finishRemoval` counts no check and erases
   the key.)
4. The check's `start` inserts its row (it reads nothing of the account) and the check creates its
   VM, and later its snapshot, with the key it opened.
5. After a rotation to another Boat account's key (accepted when the account had no runs or images
   to compare against), the sweep's deletes answer 404 and it settles the row; after a removal the
   sweep has no key at all. If the check's own cleanup did not finish, its VM and snapshot stay.

How likely: very rare: the gap is the few milliseconds between the route's account read and the
insert, and an owner must act on the account in it. The invariant breaks as soon as the check makes
something under a key the account no longer has; a leak also needs the check's own cleanup to fail,
since it still holds the old key. (If Boat answers 403 rather than 404 for another account's VM id,
the sweep stays pending on that VM instead of settling; the label search and the snapshot delete
still answer empty and 404.) Removal is narrower still: both `requestRemoval` and the worker's
`finishRemoval` count must fall in the gap. Cost: a saved snapshot for ever, a stopped VM.

Proposed fix (`StartChecksAccount`): `start` inserts only for an account not being removed whose key
revision is still the one the check opened, reading the account row `FOR SHARE` as a run's `reserve`
does, so `rotate` and `finishRemoval` serialize with it.

### P2-B: the check outlives its 15-minute claim and the sweep settles from a stale copy

Case `proof-finding-claim-overlap`. Needs no silence of Boat's.

1. A check starts, and its API process pauses for 15 minutes before it writes `create_issued_at`.
2. The claim passes. The sweep's `toSweep` copies the row: nothing issued.
3. The check resumes, writes `create_issued_at`, sends the create, and dies.
4. The sweep, working from its copy, finds nothing to delete and settles the row. `settle` is an
   unguarded `UPDATE`.
5. Boat makes the VM. Nothing will ever delete it.

The same overlap strands a snapshot when the check pauses between `saveIssued` and sending the save:
the sweep's delete by name answers 404 before the save lands. A form with no stall and no fault
exists too. A check can simply be slow: with every call near its 90 s timeout and its 180 s waits,
its worst case is about 20 minutes. By then the save loop's deadline (`until`, set after the create)
has passed, so it leaves at once with the snapshot still `saving`; the cleanup's delete then gets
Boat's documented `409 save_in_progress` and the check marks the snapshot left. But the sweep took
the row over at 15 minutes and settled it, and `finish` changes nothing on a settled row, so the
snapshot is tracked by no one.

How likely: rare. It needs a stalled API process, or a Boat slow on every call. Cost: as P2-A.

Proposed fix (`FenceCheckOnRow` with `SnapshotLag`): the check's `createIssued` and `saveIssued`
`UPDATE`s require `finished_at IS NULL` and stop the check when they hit no row; `settle` requires
`create_issued_at` and `save_issued_at` to be what the pass read; and see P2-C.

### P2-C: a save sealant gave up on lands after the check's delete answered 404

Case `proof-finding-late-save`. Needs Boat to commit a save after sealant's call ended without an
answer, and after a later `DELETE` of the name was answered 404. The docs say a save answers `202`
at once with the snapshot `saving`, and a `DELETE` while saving answers 409, so this needs Boat to
be slow to register a request it already received, or a connection reset with the request handled
later. Boat does not rule either out; it is an assumption about Boat, not about the code.

1. The check sends the save. The call ends without an answer (its 90 s timeout).
2. The cleanup deletes the snapshot by name. Boat has not registered the save yet and answers 404,
   which `deleteSnapshot` takes for done; `snapshot_deleted_at` is written.
3. Boat registers the save: the snapshot exists.
4. The check deletes its VM and finishes with nothing pending. The snapshot stays for ever.

How likely: rare (Boat slower than 90 s to register a save). Cost: a saved snapshot for ever.

Proposed fix (`SnapshotLag`): a snapshot `DELETE`'s 404 counts as deleted only once the save was
issued ten minutes ago, as the VM's empty label search already does
(`BOAT_KEY_PROOF_LISTING_LAG_MS`). Before that the check leaves `cleanup_pending` and the sweep
looks again.

### P2-D: the check's delete takes a 404 for a VM still being created (silence)

Case `proof-finding-404-while-creating`. Needs Boat to answer `GET` 404 for a VM it is creating.

1. The check's create reply is lost; its cleanup finds the VM by its label while Boat is still
   creating it.
2. `deleteVm` sends `DELETE`; the call ends unanswered and Boat did not act on it.
3. The poll's `GET` answers 404 for the VM still being created, which `deleteVm` takes for done.
4. The check finishes with nothing pending. The VM starts, bills 15 minutes, and stays stopped.

Proposed fix: count the poll's 404 only after Boat answered the `DELETE` with its operation.

## How the models were checked against the code

Each action names the code it stands for (the coverage record is in the skill). An independent
review read every action against the code and tried to refute each finding: it confirmed that the
code can take every step of all seven, and found one gap that changed a verdict. The stop job's
`markStopped` makes `launchInFlight` false while a launch runs, which the first model left out; with
it modelled, P1-A needs an owner's stop rather than a two-minute stall. It also pointed out that
Boat answers a `DELETE` of a snapshot still saving with `409 save_in_progress`, now in the model,
which gives P2-B its form without a stall.

### Covered hunks read without a model change

- SLNT-1320 (egress proxies), `process-workspace-build-job.ts`: the build job reads the workspace's
  pinned network policy (`workspace_egress_policies`) right after it parses the spec, before runtime
  selection and before any `boat_runs` statement or Boat call. A Boat workspace that would need an
  egress proxy is refused by selection. The launch input gains an `egressProxy` hook, and brokered
  placeholders join the staged secret env; both reach only proxy-backed Docker launches. Round 1 of
  its review added one more read in the same place (the workspace's stored host revocations, from
  `workspace_egress_revocations`) and a proxy launch for host-vm workspaces; neither touches a Boat
  run. No covered function's statements, their order, or the Boat answers they act on changed, so no
  action moved. `sync` stays where it was: sealant#641's hunks are still unread against the models.
- SLNT-1332 (executor control scopes), `process-workspace-build-job.ts` and
  `workspace-runtime-instances.ts`: the build job reads its attempt's `control_scope` right after
  the pinned policy, before runtime selection and before any `boat_runs` statement or Boat call.
  Boat gives its executors no control scope, so selection refuses a Boat launch that names one or
  asks for `runtime.executorSockets`. The scope the runtime mounted rides the existing runtime-row
  writes (`upsertRuntimeInstance`, `identifyStrandedLaunch`) as one more column, which no Boat step
  reads or writes. Round 1 of its review made selection hand back the blueprint the build and launch
  use, retargeted to the runtime that took a preferred runtime's fallback, so a fallback onto Boat
  reaches Boat as the `boat` blueprint it would be if Boat were asked for. Round 2 sent every way
  the build phase ends (a native snapshot, a reused plan, a fresh build) through one helper that
  carries the scope to the launch; the Boat path's statements are unchanged. No covered statement,
  its order, or a Boat answer it acts on changed, so no action moved, and `sync` stays.
- SLNT-1397 (Boat sessions that never start), `vm.ts`, `api.ts` and `adapter.ts`: VM preparation
  still retries a VM Boat reports `hydrated: false`, but its 120 s now runs on, up to 6 minutes, for
  as long as Boat's `hydration` progress on a usable VM keeps moving. A deadline fiber raced against
  the retries replaces the flat timeout. The model has no time: `LObserveWrite`'s `creating` answer
  is already an allocation-pending retry with no bound but `MaxRetries`, and a longer wait is more
  of the same retry. Each retry is still `drive` from the top, reading the row again, and
  `runs.seen`'s `created_seen_at` still follows the state alone. The diagnostic's new fields and
  `BoatAdapterError`'s sentence are neither a statement nor a Boat call. No action moved, and `sync`
  stays.
- SLNT-1387 (a launch's trace, linked from later work), `process-workspace-build-job.ts`,
  `process-workspace-stop.ts` and `workspace-runtime-instances.ts`: the launch's first
  `upsertRuntimeInstance` (the `pending` row with its lease) also writes the launching span's W3C
  context (`launch_traceparent`, `launch_tracestate`), two columns no Boat step reads or writes. The
  stop reads nothing new: after its `getRuntimeInstanceByRunId` it adds a span link from the row it
  already read, and its Promise boundary runs under the delivery's span (or a span of its own) with
  the process's observers. Spans and links are neither a statement nor a Boat call, and no guard,
  order or Boat answer changed. No action moved. With SLNT-1397's hunks above, every covered hunk
  since `e71c0dcd` is read, so `sync` moves to `393ff282`.
- SLNT-1440 (Boat on the worker's layer graph), `adapter.ts` and `boat-assembly.ts`: the adapter
  runs on a `Context` of its account's owners instead of a `ManagedRuntime`, and the assembly builds
  those owners, the tunnel carrier and the catalogs in scopes of the worker's graph over its one
  pool; the statements and Boat calls are the same, in the same order. `launch` now honours its
  hooks' `AbortSignal`: an abort interrupts the step in flight (VM preparation, readiness, the
  control read) and starts no later one. That is `LCrash`: the launch ends between two steps, a
  request it sent may still reach Boat (`create` is never aborted), and its lease goes as a crash's
  does (`LeaseLapses`); the VM sweep and convergence then settle the run as they do after a crash.
  `inspect` now throws a defect and passes an interruption through instead of answering `running`;
  either ends the inspection between `IGet` and `IObserveWrite`, as its own timeout already could,
  and every caller takes a failed inspection for one that observed nothing. `sweepKeyProofs` reads
  the same `BoatKeyProofRepo`, built once instead of per pass. No guard, order or Boat answer
  changed; no action moved. `sync` moves to `059c35a3`.

## Each property fails on a broken variant

| Property                 | Broken variant (case)                                                                                                                                   | What the model finds                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NoForgottenVM`          | `ledger-broken-pre634`: vm.ts before sealant#634's review round, where a replay refused for `DEFINITE_REFUSALS` recorded never-created                  | The first create makes the VM but answers 5xx; the listing lags; the replay is refused `api_key_expired`; `recordNeverCreated` (14 steps). The reviewer's leak.                  |
| `NoForgottenVM`          | `ledger-broken-no-replay-mark`: vm.ts before sealant#648 (SLNT-825), with no `markReplay` and the first create's refusal recorded whatever a sweep sent | The launch's lease lapses while its first create is out; a sweep loads it, finds no VM and is about to replay; the refusal records never-created; the replay makes the VM. P1-A. |
| `KeyKeptWhileLeftover`   | `proof-broken-pre638`: removal and rotation before sealant#638's review round, which never read `boat_key_proofs`                                       | A check creates its VM; the owner rotates the key meanwhile (8 steps). The reviewer's finding.                                                                                   |
| `NothingLeftWhenSettled` | `proof-broken-no-listing-lag`: the sweep trusts an empty label search at once                                                                           | The check's create reply is lost and it dies; the sweep's search, before the list shows the VM, settles the row (14 steps).                                                      |
| `EventuallyDeleted`      | `proof-broken-no-pending-live`: `finish` never sets `cleanup_pending`                                                                                   | The check's cleanup misses its VM and finishes clean; no sweep looks again; the account can then be removed.                                                                     |

The skill's own run on a scratch change (`running-limit` added to what `replayRejected` treats as
definite) failed `ledger` with the same leak as the review's, and passed again once the change was
dropped.

## Bounds

Run ledger: one run (one idempotency key, so at most one VM); one launch with one drive retry (two
in `ledger-lease-lapse`); one VM sweep (two in `ledger-two-sweeps`); the stop job; the stop's
removal; the convergence sweep; one other observer (`inspect` for a ready run, recovery for a
stopping one); at most three creates sent, one reply lost after Boat acted, one crash of the launch,
one stop request at any point, the 23-hour window closing once, and in `ledger-lease-lapse` and the
`-fixes` case one lapse of a live launch's lease. Sweeps and the removal may end a pass at any step,
any number of times. A call may end unanswered before Boat acted on it, any number of times.

Full check: one stored account; one check; one sweep; one removal; one rotation; at most two Boat
faults in all (refusals or lost replies), one crash of the check, two sweep passes ending halfway
(one in liveness).

## Assumptions

- Boat never makes a second VM under an idempotency key it linked to one, and sealant sends no
  replay once its 23-hour window has closed (Boat keeps keys 24 hours). The model does not let Boat
  forget a key.
- A refusal Boat answers with its own code means it made nothing ("Create that failed before the
  sandbox existed"). A 5xx Boat sent no code with is `no-answer`: it may have made the VM.
- Boat's `GET` 404 for a VM it reported past creation means the VM is gone, and a `DELETE` Boat
  accepted ends the VM's billing at once (data-retention/delete.md).
- Time, where the code relies on it: a request reaches Boat within its timeout or never; the check
  does not pause ten minutes between writing `create_issued_at` (or `save_issued_at`) and sending;
  Boat's list shows a VM within ten minutes of making it. `LagPasses` and `ClaimPasses` in
  `BoatKeyProof.tla` encode these.
- Postgres: each statement is atomic and a guarded `UPDATE` serializes on its row. A transaction's
  separate `SELECT` and `UPDATE` are two steps (read committed): `finishRemoval` is.
- One clock in the full check. Its claim (`claimed_until`) and its `create_issued_at` are written by
  the API process's clock and compared with the worker's (`toSweep`, the listing lag). A skew of Δ
  between the two hosts shortens the claim and the lag by Δ; at about ten minutes it is
  `proof-broken-no-listing-lag`. The run ledger uses the database's clock throughout.
- The full check's `definiteRefusal` takes any refusal with a Boat code as "no VM", rate limits and
  no-machine included (the launch keeps those ambiguous). That holds while Boat never sends a coded
  5xx after accepting a sandbox; the model's Boat never pairs a refusal with a VM.

## Boat's silences

Where the docs say nothing, a constant lets the adversary do either. Main's own reading is the
`ledger` and `proof` cases; the `finding` cases turn one silence on.

| Silence                                                                  | Constant                   | What depends on it                                              |
| ------------------------------------------------------------------------ | -------------------------- | --------------------------------------------------------------- |
| Boat checks limits, billing or a trial before it looks up a replay's key | `LimitCheckedBeforeKey`    | Nothing on main (on in every case); P1-A's second form (fixed). |
| Boat checks a replay's source snapshot before its key                    | `SnapshotCheckedBeforeKey` | P1-C                                                            |
| `GET` answers 404 for a VM Boat is still creating                        | `GetMay404WhileCreating`   | P1-B, P2-D                                                      |
| A failed create's key is released "within about 2 minutes"               | (any moment in the model)  | P1-A's main form (fixed)                                        |

## Not covered

- Rotating a stored account to another Boat account's key while it has runs. Workers re-read the key
  revision every 10 s (`BoatAccountDirectory`, `revisionCheckMs`), so a launch can create with the
  old key after the new one is stored, and the new key's reads answer 404 for that VM. The suggested
  next target.
- Image builds and their saved snapshots (`images/boat/`), image retention (sealant#639), and what
  is released after an absence (the tunnel, the gateway, the publication pin).
- That a stopped run's VM is eventually deleted (a liveness property of the run ledger). By design
  some VMs are kept (a FINAL not confirmed) or held for an operator.
- Two runs sharing an account's limits, the install's own key (`default`), a second check of the
  same account (a unique index on unfinished rows prevents it).
- The `unreachable` absence sealant#641 added (a run made before sealant recorded wallets, whose VM
  is in no wallet the key can bill) and the wallet each request names. `recordObjectWallet` records
  such a run absent, and a full check, image or build recorded unreachable no longer holds the key
  (`proofOutstanding`, the removal count, `heldImages`). For those rows sealant stops tracking what
  Boat may still hold in a wallet the key cannot list: a deliberate choice, since sealant can
  neither reach nor delete it there, and one the models leave out. SLNT-947 keeps that absence only
  for a key that cannot list its wallets; under a complete list Boat's 404 under every wallet is the
  run ledger's own `not-found` absence.
- The TypeScript itself. The models are written by hand; they are as close to the code as the
  coverage record in the skill says, at the commit above.

## The checker

tlx checks both models, on a developer's machine, in CI and nightly (SLNT-1081). It is a TLA+
checker written in Rust that reads the same `.tla` and `.cfg` files as TLC; `check.sh` runs it with
`-tlc`, its mode that promises TLC's verdicts, counts and depth, and `trace.mjs` reads its
counterexamples as it reads TLC's.

tlx is version 0.1, with no releases, from [tlaplus-x/tlx](https://github.com/tlaplus-x/tlx).
`docs/formal/tlx.sh` pins the commit (`8d5f082b0f`) and builds it the first time a `check.sh` needs
it, into `~/.cache/sealant/tlx/<commit>/`: a few minutes with cargo, or with the Rust of the nixpkgs
this repository's `flake.lock` pins when there is no cargo. It needs a C compiler as `cc`, then and
when it checks. CI caches the build by the commit. `TLX=<path>` runs another build.

TLC 2.19 (TLA+ tools 1.7.4) stays for a cross-check by hand: `check.sh --engine tlc` (or
`FORMAL_ENGINE=tlc`) runs the same cases on it. Nothing scheduled runs it.

Every case that must pass pins its distinct-state count (`\* states:` in its `.cfg`), and ends `ok`
only when the verdict and the count both match, so a checker that passes over a different state
space fails the run. A passing case explores every reachable state, so its count is the same on
every run and under either checker. A case that must fail pins no count: it runs on every core, and
the workers race after the violation, so its count changes from run to run.

Compared on 2026-11-17 (SLNT-1081), at main `da895e73`: TLC from the nightly run of every bound on a
hosted runner's four cores, tlx on a 32-core machine with four workers. Every case gave the same
verdict, and every case that must pass reached the same count. The cases that must fail, run with
one worker under both checkers, reached the same count too, except `proof-broken-no-pending-live`.

| Case                                        | TLC (nightly) | tlx (4 workers) | Distinct states (both) |
| ------------------------------------------- | ------------: | --------------: | ---------------------: |
| `ledger`                                    |         270 s |            15 s |              9,438,957 |
| `ledger-finding-replay-during-first-create` |         514 s |            29 s |             16,606,292 |
| `proof`                                     |           8 s |             0 s |                911,328 |
| `proof-live`                                |          23 s |             1 s |                550,736 |
| `ledger-fixes` (deep)                       |          60 m |           225 s |            106,211,449 |
| `ledger-lease-lapse` (deep)                 |          79 m |           303 s |            136,278,796 |
| `ledger-two-sweeps` (deep)                  |         126 m |           377 s |            193,555,722 |
| `proof-fixes` (deep)                        |         131 s |             8 s |             17,369,788 |
| `proof-fixes-live` (deep)                   |         837 s |            10 s |             10,343,551 |
| whole `check.sh --deep` (20 cases)          |        ~4.9 h |          16 min |                        |

Since SLNT-1479 a stop leaves a launching run with no VM `pending`, and the P1-A cases take one
lapsed lease, so the run-ledger counts moved (tlx, 2026-12-03): `ledger` 1,168,610,
`ledger-finding-replay-during-first-create` 46,537,542, `ledger-fixes` 65,058,211,
`ledger-lease-lapse` 84,026,904 and `ledger-two-sweeps` 30,692,928. Each case's `.cfg` pins the
current count.

On a hosted runner's four cores, where the nightly runs, tlx takes about 30 minutes for this model's
`--deep` and about a minute and a half for capture-removal's.

`proof-broken-no-pending-live`, the one case that must fail a temporal property, fails
`EventuallyDeleted` under both, with a counterexample of 19 states in which the check's VM is left
with nobody to delete it. The two traces differ, and so do the counts. TLC checks liveness on the
state space it has found so far, partway through the search (at 43,749 states, a few seconds in),
and stops at the first violation. tlx explores every reachable state first (449,912) and then
checks. TLC's count on this case therefore depends on when its periodic check runs: 52,833, 56,243
and 57,640 in three runs.

## In CI

A pull request that touches a path in `COVERAGE` (or the models) runs the fast cases in CI's
`formal` job, on tlx at the pinned commit and a hosted runner's four cores, with the drift guard:
the job fails when covered code changed and neither a model nor `sync` did. `formal-nightly.yml`
runs `--deep` every night. Locally, `pnpm verify formal` does what the PR job does.
