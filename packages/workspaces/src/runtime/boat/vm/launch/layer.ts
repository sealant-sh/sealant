import type { CredentialCipher } from "@sealant/credentials";
import {
  BoatRunCreateRepo,
  BoatRunCreateRepoLayer,
  BoatRunLaunchRepo,
  BoatRunLaunchRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  BoatRunStoreError,
  type SealantDB,
} from "@sealant/db";
import {
  boatExecutionTargetSchema,
  boatRunInputSchema,
  type BoatRunInput,
} from "@sealant/validators";
import { Uuid } from "@sealant/validators/schema";
import { Cause, Clock, Effect, Exit, Layer, Schedule, Schema } from "effect";

import { safeCommandTail } from "../../../../images/boat/command-diagnostics.js";
import { boatSandboxIdSchema } from "../../config.js";
import * as BoatGuestBindingLayer from "../../execution/binding/layer.js";
import { BoatGuestBinding } from "../../execution/binding/service.js";
import type { BoatGuestTransportService } from "../../execution/transport.js";
import { boatLaunchDiagnostic, type BoatLaunchDiagnostic } from "../../launch-diagnostics.js";
import { BoatAllocationProvider } from "../../provider.js";
import * as BoatVmCreateLayer from "../create/layer.js";
import { BoatVmCreate } from "../create/service.js";
import * as BoatVmPresenceLayer from "../presence/layer.js";
import { BoatVmPresence } from "../presence/service.js";
import {
  BoatAllocationError,
  CREATING,
  CurrentPrepareTrace,
  attempt,
  decode,
  hash,
  ownedBy,
  provider,
  traced,
  type PrepareAttempt,
  type PrepareCall,
  type PrepareTrace,
} from "../shared.js";
import { BoatVmLaunch } from "./service.js";

/**
 * How long a launch's VM preparation may take, every attempt and the waits between them, unless
 * Boat is still copying the snapshot onto a VM it reports usable and that copy is moving.
 */
const PREPARE_BUDGET_MS = 120_000;
/**
 * The longest VM preparation waits for Boat to finish copying a snapshot onto the VM, while the
 * copy keeps moving (SLNT-1397). A VM from a large or newly built snapshot can take longer than
 * {@link PREPARE_BUDGET_MS}; the workspace's Docker cannot mount its overlays until the copy ends.
 * Under the SDK's ten minutes for a whole start, with room for readiness after it.
 */
const HYDRATION_LIMIT_MS = 6 * 60_000;
/** How long Boat's copy may go without progress before preparation stops waiting for it. */
const HYDRATION_STALL_MS = 90_000;

/**
 * When VM preparation stops waiting, in ms since it started: {@link PREPARE_BUDGET_MS}, or, while
 * Boat's copy of the snapshot onto a usable VM keeps moving, {@link HYDRATION_STALL_MS} after it
 * last moved, never past {@link HYDRATION_LIMIT_MS}.
 */
const prepareDeadlineMs = (trace: PrepareTrace) =>
  trace.progress === undefined
    ? PREPARE_BUDGET_MS
    : Math.max(
        PREPARE_BUDGET_MS,
        Math.min(HYDRATION_LIMIT_MS, trace.progress.atMs + HYDRATION_STALL_MS),
      );

/** A duration in ms, in seconds to one decimal, for a log line. */
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const describeAttempt = (entry: PrepareAttempt, index: number) =>
  `attempt ${index + 1}: VM ${entry.sandboxState ?? "unread"}, hydrated ${
    entry.hydrated === undefined ? "unknown" : String(entry.hydrated)
  }${
    entry.hydration === undefined
      ? ""
      : ` (${entry.hydration.phase}${entry.hydration.percent === null ? "" : ` ${entry.hydration.percent} %`})`
  }; ${
    entry.calls.length === 0
      ? "no Boat call"
      : entry.calls
          .map((call) => `${call.step} ${call.ms} ms${call.interrupted ? " (still running)" : ""}`)
          .join(", ")
  }`;

/** The agent manifest digest the installation receipt recorded: what every bind request names. */
const manifestOf = (input: BoatRunInput) => {
  const publication = input.publication;
  const receipt = Schema.decodeUnknownSync(
    Schema.Struct({
      version: Schema.Literal(4),
      agent: Schema.Struct({
        manifestDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      }),
    }),
  )(JSON.parse(publication.evidence.receipt));
  if (
    hash(publication.evidence.receipt) !== publication.evidence.receiptHash ||
    publication.snapshot.receiptHash !== publication.evidence.receiptHash
  )
    throw new Error("receipt-mismatch");
  return receipt.agent.manifestDigest;
};

export const make: Effect.Effect<
  BoatVmLaunch["Service"],
  never,
  | BoatRunRepo
  | BoatRunCreateRepo
  | BoatRunLaunchRepo
  | BoatAllocationProvider
  | BoatVmCreate
  | BoatVmPresence
  | BoatGuestBinding
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const creates = yield* BoatRunCreateRepo;
  const launches = yield* BoatRunLaunchRepo;
  const account = yield* BoatAllocationProvider;
  const { api, deploymentId } = account;
  const ours = ownedBy(account);
  const creating = yield* BoatVmCreate;
  const presences = yield* BoatVmPresence;
  const binding = yield* BoatGuestBinding;

  /** A launch's drive: the VM on record, read from Boat, bound to its current boot, exchanged. */
  const drive = Effect.fn("sealant.boat.acquire_vm")(function* (input: BoatRunInput) {
    let run = yield* creating.resolve(input.consumer.runId, input);
    if (run.sandboxId === null)
      return yield* Effect.fail(new BoatAllocationError({ code: "allocation-pending" }));
    const sandboxId = yield* decode(boatSandboxIdSchema)(run.sandboxId);
    // Read through `observe`: it records what Boat said, the one source of presence.
    const presence = yield* presences
      .observe(run)
      .pipe(Effect.mapError(() => new BoatRunStoreError({ code: "unavailable" })));
    if (presence.kind === "absent")
      return yield* Effect.fail(
        new BoatAllocationError({
          code: "allocation-held",
          diagnostic: {
            step: "observe-sandbox",
            errorClass: "BoatAllocationError",
            code: "sandbox-absent",
          },
        }),
      );
    if (presence.kind === "unknown")
      return yield* Effect.fail(
        presence.reason === "foreign"
          ? new BoatAllocationError({
              code: "target-mismatch",
              diagnostic: {
                step: "observe-sandbox",
                errorClass: "BoatAllocationError",
                code: "target-mismatch",
              },
            })
          : new BoatAllocationError({
              code: "provider-unavailable",
              diagnostic: boatLaunchDiagnostic(presence.error, "observe-sandbox"),
            }),
      );
    const observed = presence.sandbox;
    const trace = yield* CurrentPrepareTrace;
    const current = trace?.attempts.at(-1);
    if (trace !== undefined && current !== undefined) {
      current.sandboxState = observed.state;
      if (observed.hydrated !== undefined) current.hydrated = observed.hydrated;
      const hydration = observed.hydration ?? undefined;
      if (hydration !== undefined && observed.hydrated === false && !CREATING.has(observed.state)) {
        current.hydration = { phase: hydration.phase, percent: hydration.percent };
        // Progress is any change in what Boat reports of the copy: its step, its count, its share.
        const key = `${hydration.phase}|${hydration.entriesDone}|${hydration.percent ?? ""}`;
        if (trace.progress?.key !== key) trace.progress = { key, atMs: current.atMs };
      }
    }
    const observationDiagnostic: BoatLaunchDiagnostic = {
      step: "observe-sandbox",
      errorClass: "BoatAllocationError",
      sandboxState: observed.state,
      ...(observed.hydrated === undefined ? {} : { hydrated: observed.hydrated }),
    };
    if (
      observed.autoStop.kind !== "disabled" ||
      observed.snapshots !== true ||
      observed.monitoring !== false
    ) {
      if (run.target === null) yield* creates.hold(run.runId, "lifetime-unverified");
      return yield* Effect.fail(
        new BoatAllocationError({
          code: "allocation-held",
          diagnostic: {
            ...observationDiagnostic,
            code: "allocation-held",
          },
        }),
      );
    }
    // Boat reports a VM usable before every file of its snapshot is on its disk (`hydrated`). The
    // workspace's own Docker cannot mount overlays on its data root until then (SLNT-1397: the
    // readiness probe's `docker run` fails with `invalid argument`), so the launch waits for it.
    if (!["ready", "idle", "running"].includes(observed.state) || observed.hydrated === false)
      return yield* Effect.fail(
        new BoatAllocationError({
          code: "allocation-pending",
          diagnostic: {
            ...observationDiagnostic,
            code: "allocation-pending",
          },
        }),
      );
    if (!(yield* runs.isActive(run.runId)))
      return yield* Effect.fail(
        new BoatAllocationError({
          code: "allocation-held",
          diagnostic: {
            ...observationDiagnostic,
            code: "run-stopped",
          },
        }),
      );
    const reply = yield* traced(
      "read-boot-id",
      provider("read-boot-id", () =>
        api.execute(sandboxId, "/usr/bin/cat /proc/sys/kernel/random/boot_id", {
          timeoutSeconds: 10,
        }),
      ),
    );
    const bootId = yield* Effect.try({
      try: () => {
        if (
          reply.exitCode !== 0 ||
          reply.timedOut ||
          reply.stdout.length > 64 ||
          reply.stderr !== ""
        )
          throw new Error();
        // A pure read of one line inside this `try`: its refusal shares the command's diagnostic.
        return Schema.decodeUnknownSync(Uuid)(reply.stdout.trim());
      },
      catch: (error) =>
        new BoatAllocationError({
          code: "invalid-input",
          diagnostic: {
            ...boatLaunchDiagnostic(error, "read-boot-id"),
            command: {
              exitCode: reply.exitCode,
              timedOut: reply.timedOut,
              stdoutTail: safeCommandTail(reply.stdout),
              stderrTail: safeCommandTail(reply.stderr),
            },
          },
        }),
    });
    if (run.target !== null && run.target.bootId !== bootId)
      return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
    if (run.target === null)
      run = yield* launches.bind(
        run.runId,
        yield* decode(boatExecutionTargetSchema)({
          deploymentId,
          workspaceId: run.workspaceId,
          runId: run.runId,
          runtimeInstanceId: run.runId,
          launchAttemptId: run.launchAttemptId,
          sourceId: run.publicationId,
          sandboxId,
          diskLineage: run.diskLineage,
          bootId,
          manifestDigest: run.manifestDigest,
        }),
      );
    if (run.target === null)
      return yield* Effect.fail(new BoatAllocationError({ code: "allocation-pending" }));
    yield* traced("bind-exchange", binding.exchange(run.target));
    return run.target;
  });
  // Create is an asynchronous acceptance (202). The row is read again on each attempt, so a retry
  // never replays issuance from what an earlier attempt read. Each attempt is traced: what Boat
  // said of the VM and how long each call took, logged as it ends, and the step the budget ran
  // out in names the timeout (SLNT-958).
  const prepared = (input: BoatRunInput) =>
    Effect.gen(function* () {
      const runId = input.consumer.runId;
      const trace: PrepareTrace = { startedAt: yield* Clock.currentTimeMillis, attempts: [] };
      const once = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        trace.attempts.push({ atMs: now - trace.startedAt, calls: [] });
        const index = trace.attempts.length - 1;
        return yield* drive(input).pipe(
          Effect.onExit((exit) => {
            const entry = trace.attempts[index];
            return entry === undefined || Exit.hasInterrupts(exit)
              ? Effect.void
              : Effect.logDebug(
                  `Boat launch · run ${runId}: VM preparation ${describeAttempt(entry, index)}; ${
                    Exit.isSuccess(exit) ? "prepared" : "not yet"
                  }.`,
                );
          }),
        );
      });
      // Stops the preparation at its deadline, which moves while Boat's copy of the snapshot onto
      // a usable VM keeps moving: it sleeps to the deadline it reads, and reads it again on waking.
      const deadline = Effect.gen(function* () {
        for (;;) {
          const elapsed = (yield* Clock.currentTimeMillis) - trace.startedAt;
          const at = prepareDeadlineMs(trace);
          if (elapsed >= at) return yield* Effect.fail(new Cause.TimeoutError());
          yield* Effect.sleep(at - elapsed);
        }
      });
      return yield* once.pipe(
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          // The deadline bounds the attempts; these are the answers worth another one.
          while: (error) =>
            error instanceof BoatAllocationError &&
            error.code === "allocation-pending" &&
            // A create whose outcome is unknown: the next attempt discovers or replays it.
            (error.diagnostic?.step === "create" ||
              (error.diagnostic?.step === "observe-sandbox" &&
                ((error.diagnostic.sandboxState !== undefined &&
                  CREATING.has(error.diagnostic.sandboxState)) ||
                  error.diagnostic.hydrated === false))),
        }),
        // How long Boat took to give a usable VM and to finish copying its snapshot in (SLNT-1397):
        // one line per launch, so a slow start shows without debug logging.
        Effect.tap(() =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const usable = trace.attempts.find(
              (entry) => entry.sandboxState !== undefined && !CREATING.has(entry.sandboxState),
            );
            const copying = trace.attempts.some((entry) => entry.hydrated === false);
            const copied = trace.attempts.find((entry) => entry.hydrated === true);
            yield* Effect.logInfo(
              `Boat launch · run ${runId}: VM prepared in ${seconds(now - trace.startedAt)} over ${trace.attempts.length} attempt${trace.attempts.length === 1 ? "" : "s"}${
                usable === undefined
                  ? ""
                  : `; Boat first reported it ${usable.sandboxState} at ${seconds(usable.atMs)}`
              }${
                copied === undefined
                  ? ""
                  : copying
                    ? `, its snapshot copied in at ${seconds(copied.atMs)}`
                    : ", its snapshot already copied in"
              }.`,
            );
          }),
        ),
        Effect.provideService(CurrentPrepareTrace, trace),
        Effect.raceFirst(deadline),
        Effect.catchIf(Cause.isTimeoutError, (error) =>
          Effect.gen(function* () {
            const elapsed = (yield* Clock.currentTimeMillis) - trace.startedAt;
            // The step the budget ran out in: a call still running, or else the last one made
            // (the attempts were waiting a second between them).
            const last = trace.attempts.at(-1);
            const call = last?.calls.at(-1);
            const step = call?.step ?? "observe-sandbox";
            const where =
              call === undefined
                ? "before any Boat call"
                : call.interrupted
                  ? `while ${step} was still running after ${call.ms} ms`
                  : `between attempts, the last ending at ${step}`;
            const slowest = trace.attempts
              .flatMap((entry) => entry.calls)
              .reduce<PrepareCall | undefined>(
                (worst, next) => (worst === undefined || next.ms > worst.ms ? next : worst),
                undefined,
              );
            // What Boat last said of the VM, so the launch's failure can say it in words.
            const seen = trace.attempts.findLast((entry) => entry.sandboxState !== undefined);
            const budget = prepareDeadlineMs(trace);
            const copy =
              trace.progress === undefined
                ? ""
                : budget >= HYDRATION_LIMIT_MS
                  ? ` (Boat was still copying the snapshot in; ${HYDRATION_LIMIT_MS / 1000} s is the most it waits for that)`
                  : ` (Boat's copy of the snapshot in made no progress for ${HYDRATION_STALL_MS / 1000} s)`;
            yield* Effect.logWarning(
              `Boat launch · run ${runId}: VM preparation ran out of its ${Math.round(budget / 1000)} s at ${step}, ${where}${copy}; ${trace.attempts.length} attempt${trace.attempts.length === 1 ? "" : "s"}${
                slowest === undefined ? "" : `, slowest call ${slowest.step} ${slowest.ms} ms`
              }. Last attempts: ${trace.attempts
                .slice(-3)
                .map((entry, offset) =>
                  describeAttempt(entry, Math.max(trace.attempts.length - 3, 0) + offset),
                )
                .join(" | ")}.`,
            );
            return yield* Effect.fail(
              new BoatAllocationError({
                code: "allocation-pending",
                diagnostic: {
                  ...boatLaunchDiagnostic(error, step),
                  ...(seen?.sandboxState === undefined ? {} : { sandboxState: seen.sandboxState }),
                  ...(seen?.hydrated === undefined ? {} : { hydrated: seen.hydrated }),
                  ...(seen?.hydration === undefined
                    ? {}
                    : {
                        hydration: {
                          phase: seen.hydration.phase,
                          ...(seen.hydration.percent === null
                            ? {}
                            : { percent: seen.hydration.percent }),
                        },
                      }),
                  waitedSeconds: Math.round(elapsed / 1000),
                },
              }),
            );
          }),
        ),
      );
    });
  const prepare = Effect.fn("sealant.boat.prepare_vm")(function* (raw: BoatRunInput) {
    const input = yield* decode(boatRunInputSchema)(raw);
    if (!ours({ deploymentId: input.deploymentId, accountId: input.accountId ?? null }))
      return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
    const manifestDigest = yield* attempt(() => manifestOf(input));
    const existing = yield* runs.get(input.consumer.runId);
    if (existing === undefined) {
      yield* creates.reserve(input, manifestDigest);
      return yield* prepared(input);
    }
    // Retries may not substitute another source, scope, workspace or launch.
    if (!(yield* creates.sameLaunch(input, manifestDigest)))
      return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
    return yield* prepared(input);
  });
  return BoatVmLaunch.of({ prepare });
});

/** Open assembly for tests that bring their own repositories, provider and exchange owner. */
export const layerNoDeps: Layer.Layer<
  BoatVmLaunch,
  never,
  | BoatRunRepo
  | BoatRunCreateRepo
  | BoatRunLaunchRepo
  | BoatAllocationProvider
  | BoatVmCreate
  | BoatVmPresence
  | BoatGuestBinding
> = Layer.effect(BoatVmLaunch, make);

/**
 * Owns its repositories, the create, the presence and the bind exchange; the worker supplies
 * the account's provider, the cipher and the authenticated guest transport.
 */
export const layer: Layer.Layer<
  BoatVmLaunch,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider | BoatGuestTransportService
> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      BoatRunRepoLayer.layer,
      BoatRunCreateRepoLayer.layer,
      BoatRunLaunchRepoLayer.layer,
      BoatVmCreateLayer.layer,
      BoatVmPresenceLayer.layer,
      BoatGuestBindingLayer.layer,
    ),
  ),
);
