/**
 * What every piece of a Boat run's VM shares: the allocation's failures and its sweep's report,
 * what Boat's answers prove, and the trace a launch's preparation keeps of its calls. The pieces
 * are the VM's presence (`presence/`), the resolution of its create (`create/`), a launch's
 * preparation (`launch/`) and the sweep of unresolved creates (`reconciler/`).
 *
 * Never two VMs for one run. Create is issued once, by the launch that wins `create_issued_at`.
 * After that a VM is only ever found by the run's labels and adopted, or create is replayed under
 * the same idempotency key while Boat still holds the key. Past that window nothing is replayed:
 * discovery keeps looking and the run is held as `create-unresolved`.
 *
 * Absence comes from Boat alone: a typed 404 for a VM Boat had reported past creation, or sealant's
 * own record that create was never issued or was refused under the run's key. Never elapsed time,
 * a launch error or a lease.
 */
import { createHash } from "node:crypto";

import type { BoatFailureKind } from "@sealant/api-contracts";
import type { BoatRunRepo, BoatRunStoreError } from "@sealant/db";
import type { BoatRun, BoatRunAbsentBasis } from "@sealant/validators";
import { Clock, Context, Effect, Exit, Schema } from "effect";

import type { BoatSandbox } from "../api.js";
import type { BoatApiError, BoatResult } from "../config.js";
import type { BoatGuestBindingService } from "../execution/binding/service.js";
import {
  boatLaunchDiagnostic,
  boatLaunchSummary,
  type BoatLaunchDiagnostic,
  BoatLaunchDiagnosticField,
} from "../launch-diagnostics.js";

/** No provider response text crosses this failure boundary. Uncertain allocations remain pinned. */
export class BoatAllocationError extends Schema.TaggedError<BoatAllocationError>()(
  "BoatAllocationError",
  {
    code: Schema.Literals([
      "invalid-input",
      "provider-unavailable",
      "allocation-pending",
      "allocation-held",
      "source-mismatch",
      "target-mismatch",
    ]),
    diagnostic: Schema.optional(BoatLaunchDiagnosticField),
  },
) {
  override get message(): string {
    return `Boat allocation: ${this.code}${boatLaunchSummary(this.diagnostic)}`;
  }
}
/** What a launch's preparation can fail with: its own refusals, the store, the bind exchange. */
export type Failure =
  | BoatAllocationError
  | BoatRunStoreError
  | Effect.Error<ReturnType<BoatGuestBindingService["exchange"]>>;

/**
 * One bounded page of the runs whose create is not resolved (`BoatRunRepo.listUnresolved`). The
 * caller retains next and wraps to the beginning only at the end.
 */
export interface BoatVmSweep {
  readonly entries: readonly {
    readonly runId: string;
    readonly outcome: "bound" | "pending" | "held" | "unavailable" | "deleted";
    /** Why a held run is held, where its row says. */
    readonly held?: NonNullable<BoatRun["heldReason"]>;
  }[];
  readonly next?: string;
}

/**
 * The sweep's entries an operator should hear about now. A read that failed (`unavailable`) and a
 * launch Boat holds more than one VM for (`allocation-conflict`) are said on every pass. Any other
 * held run stays as it is with nothing for anyone to do this pass (a create unresolved past Boat's
 * key retention, a run stopped before its create): it is said when first met and then once a
 * period (`due`). A launch still being created (`pending`) is never one of them.
 */
export const boatAllocationObligations = (
  entries: BoatVmSweep["entries"],
  due: (runId: string) => boolean,
): BoatVmSweep["entries"] =>
  entries.filter(
    (entry) =>
      entry.outcome === "unavailable" ||
      (entry.outcome === "held" && (entry.held === "allocation-conflict" || due(entry.runId))),
  );

/** What Boat says about one run's VM right now. Only `absent` is terminal. */
export type BoatPresence =
  | { readonly kind: "present"; readonly sandbox: BoatSandbox }
  | { readonly kind: "absent"; readonly basis: BoatRunAbsentBasis }
  | {
      readonly kind: "unknown";
      /**
       * `unreadable`: Boat did not answer conclusively. `creating`: a 404 before Boat ever reported
       * the VM past creation. `foreign`: Boat returned a VM without this launch's exact labels.
       * `no-sandbox`: the launch has no VM identity to read.
       */
      readonly reason: "unreadable" | "creating" | "foreign" | "no-sandbox";
      /** Boat's own answer, for diagnostics; never response text. */
      readonly error?: BoatApiError;
    };

/**
 * How long after issuance create may be replayed under the same idempotency key: inside Boat's
 * 24-hour key retention, with an hour of margin for clock skew between the database and Boat.
 */
export const BOAT_CREATE_REPLAY_WINDOW_MS = 23 * 60 * 60_000;

/**
 * Boat's states while it is still accepting an asynchronous create (202, then `provisioned` and
 * `cloning`). A VM read only in these states may not be readable yet, so a 404 for it is unknown.
 */
export const CREATING: ReadonlySet<BoatSandbox["state"]> = new Set([
  "init",
  "provisioning",
  "provisioned",
  "cloning",
]);

/**


/** A create whose outcome sealant could not read at all. */
export const uncertainCreate: BoatLaunchDiagnostic = {
  step: "create",
  errorClass: "BoatAllocationError",
  code: "allocation-pending",
};

/**
 * Boat's refusals of a launch's first create that prove it made no VM: the key, its permissions,
 * the account, billing and plan limits. The first create under a key is the only one sent with
 * it, so a refusal of it leaves nothing. A rate limit, a missing machine or no answer stay
 * ambiguous: the launch retries them.
 */
export const DEFINITE_REFUSALS: ReadonlySet<BoatFailureKind> = new Set([
  "key-refused",
  "key-expired",
  "permission-missing",
  "sandbox-outside-key",
  "organization-mismatch",
  "account-suspended",
  "billing-required",
  "running-limit",
  "member-cap",
  "trial-restricted",
  "snapshot-allowance-full",
]);

/**
 * Boat refused a replay of a create for what the request itself names: its source snapshot is
 * gone. An earlier acceptance under the key would have been answered with its VM, so Boat holds
 * none. Nothing else proves that on a replay: Boat does not document that it looks the key up
 * before it checks limits, billing or the key itself, and a key can expire, or a running limit
 * fill, after Boat accepted the first create. Those stay ambiguous on a replay.
 */
export const replayRejected = (error: BoatApiError) =>
  error.status !== null &&
  error.status >= 400 &&
  error.status < 500 &&
  ["snapshot_not_found", "snapshot_data_expired"].includes(error.code);

/** Boat refused a launch's first create outright (`DEFINITE_REFUSALS`, or its source is gone). */
export const firstCreateRejected = (error: BoatApiError) =>
  replayRejected(error) ||
  (error.status !== null &&
    error.status >= 400 &&
    error.status < 500 &&
    error.boat !== undefined &&
    DEFINITE_REFUSALS.has(error.boat.kind));

export const notFound = (error: BoatApiError) =>
  error.status === 404 && ["not_found", "sandbox_not_found"].includes(error.code);

/** The committed absence, whoever wrote it. */
export const absence = (run: BoatRun) =>
  ({ kind: "absent", basis: run.absentBasis ?? "not-found" }) as const;

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const attempt = <A>(run: () => A) =>
  Effect.try({ try: run, catch: () => new BoatAllocationError({ code: "invalid-input" }) });
/** `input` decoded with `schema`; a value it refuses is invalid input. */
export const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (input: unknown): Effect.Effect<S["Type"], BoatAllocationError> =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError(() => new BoatAllocationError({ code: "invalid-input" })),
    );
/** A call to Boat whose answer, `ok` or Boat's own error, the caller reads itself. */
export const providerReply = <A>(
  step: BoatLaunchDiagnostic["step"],
  run: () => Promise<A>,
): Effect.Effect<A, BoatAllocationError> =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      new BoatAllocationError({
        code: "provider-unavailable",
        diagnostic: boatLaunchDiagnostic(error, step),
      }),
  });

export const provider = <A>(
  step: BoatLaunchDiagnostic["step"],
  run: () => Promise<BoatResult<A>>,
) =>
  providerReply(step, run).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(
            new BoatAllocationError({
              code: "provider-unavailable",
              diagnostic: boatLaunchDiagnostic(result.error, step),
            }),
          ),
    ),
  );
/** One Boat call a launch's VM preparation made: its step, how long it took, and whether the
 * preparation's budget ran out while it was still running. */
export interface PrepareCall {
  readonly step: BoatLaunchDiagnostic["step"];
  readonly ms: number;
  readonly interrupted: boolean;
}

/** One attempt of a launch's VM preparation: what Boat said of the VM, and the calls it made. */
export interface PrepareAttempt {
  /** When the attempt began, in ms since the preparation did. */
  readonly atMs: number;
  sandboxState?: BoatSandbox["state"];
  hydrated?: boolean;
  /** Boat's progress copying the snapshot onto the VM, as this attempt read it. */
  hydration?: { readonly phase: string; readonly percent: number | null };
  readonly calls: PrepareCall[];
}

/** A launch's VM preparation as it goes, attempt by attempt (SLNT-958). Steps, states, flags and
 * durations only: nothing a request or reply carried. */
export interface PrepareTrace {
  readonly startedAt: number;
  readonly attempts: PrepareAttempt[];
  /** The last progress Boat reported copying the snapshot in, and when it changed (ms since start). */
  progress?: { readonly key: string; readonly atMs: number };
}

export const CurrentPrepareTrace = Context.Reference<PrepareTrace | undefined>(
  "@sealant/workspaces/runtime/boat/vm/shared/CurrentPrepareTrace",
  { defaultValue: () => undefined },
);

/** Records `effect` as a call of `step` on the current attempt of a launch's preparation, if any. */
export const traced = <A, E, R>(
  step: BoatLaunchDiagnostic["step"],
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const entry = (yield* CurrentPrepareTrace)?.attempts.at(-1);
    if (entry === undefined) return yield* effect;
    const started = yield* Clock.currentTimeMillis;
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          entry.calls.push({ step, ms: now - started, interrupted: Exit.hasInterrupts(exit) });
        }),
      ),
    );
  });

/** The run, read afresh; an unknown run is refused as invalid input. */
export const loadRun = (runs: BoatRunRepo["Service"], runId: string) =>
  runs
    .get(runId)
    .pipe(
      Effect.flatMap((run) =>
        run === undefined
          ? Effect.fail(new BoatAllocationError({ code: "invalid-input" }))
          : Effect.succeed(run),
      ),
    );

/** Whether a run is this account's: created under it, so every call for it uses this key. */
export const ownedBy =
  (account: { readonly deploymentId: string; readonly accountId?: string | undefined }) =>
  (run: { readonly deploymentId: string; readonly accountId: string | null }) =>
    run.deploymentId === account.deploymentId && run.accountId === (account.accountId ?? null);
