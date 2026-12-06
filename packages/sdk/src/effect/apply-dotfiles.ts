/**
 * A person's dotfiles applied as their user into their home, as Effects over `SealantApiClient`
 * (`applyWorkspaceDotfiles`, `waitWorkspaceDotfilesBootstrap`), and `workspace.dotfiles.apply()`
 * over them — a THIN HTTP client like `workspace.exec()`. Each call acts for `ActingOwner` (else
 * the configured owner) and keeps the caller's `RequestPriority`.
 *
 * `POST /v1/workspaces/:id/dotfiles` checks the user and the home and stages the archives, then
 * queues a `dotfiles` run; the worker applies them as the user, with that run as the execution. The
 * run's first `processStarted` is the bootstrap, which the daemon starts only once every file is
 * applied, so `apply()` polls the run and resolves at whichever comes first: that entry (the files
 * are applied, the bootstrap runs) or the run's end (no bootstrap, or the apply failed). The
 * bootstrap's `wait()` polls the same run to its end and reads the bootstrap's output from the
 * record, as `exec()` does.
 */
import { Duration, Effect } from "effect";

import { type SealantApiError, SealantError } from "../errors.js";
import type { SdkContext } from "../facade/context.js";
import type { WorkspaceInit } from "../facade/workspace.js";
import { toGitUrl } from "../internal/blueprint.js";
import { elapsed } from "../internal/clock.js";
import type {
  WorkspaceDotfilesApplied,
  WorkspaceDotfilesApplyOptions,
  WorkspaceDotfilesBootstrapResult,
} from "../types.js";
import type { SealantApiClient } from "./api-client/service.js";
import type { SealantConfig } from "./config/service.js";
import { currentOwner } from "./context.js";
import type { EndpointError } from "./endpoint.js";
import { transported } from "./errors.js";
import { nextExecPollMs } from "./exec-workspace.js";
import {
  applyWorkspaceDotfilesOp,
  getRunOp,
  getRunScrollbackOp,
  getRunTimelineOp,
} from "./operations.js";
import { retryRead } from "./read-retry.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
/** The apply's own bound (10 minutes in the worker) and the queue's, with room to spare. */
const APPLY_TIMEOUT_MS = 15 * 60 * 1_000;
/** The bootstrap's bound (30 minutes in the worker), with room to spare. */
const BOOTSTRAP_TIMEOUT_MS = 35 * 60 * 1_000;

const dotfilesFailed = (runId: string, message: string | null | undefined, fallback: string) =>
  new SealantError(message ?? `${fallback} (run ${runId}).`, { code: "dotfiles_failed" });

/** The bootstrap's process, once the run's record has it. */
const bootstrapProcess = (runId: string, ownerUserId: string, deadline: number) =>
  Effect.map(
    retryRead(getRunTimelineOp(runId, { ownerUserId, kinds: "processStarted" }), {
      runId,
      what: "the timeline",
      deadline,
    }),
    (entries) => {
      for (const entry of entries) {
        if (typeof entry.processId === "string" && entry.processId.length > 0) {
          return entry.processId;
        }
      }
      return undefined;
    },
  );

/** Polls `runId` until `done` answers a value, the run ends, or `deadline` passes. */
const pollRun = <A, E, R>(
  runId: string,
  ownerUserId: string,
  deadline: number,
  done: (status: string) => Effect.Effect<A | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const registeredAt = elapsed();
    let wait: number | undefined;
    for (;;) {
      const wire = yield* retryRead(getRunOp(runId, ownerUserId), {
        runId,
        what: "the state",
        deadline,
      });
      const answer = yield* done(wire.status);
      if (answer !== undefined) return { wire, answer };
      if (TERMINAL_STATUSES.has(wire.status)) return { wire, answer: undefined };
      if (elapsed() > deadline) {
        return yield* Effect.fail(
          new SealantError(`Timed out waiting for dotfiles run ${runId}.`, {
            code: "dotfiles_timeout",
          }),
        );
      }
      wait = nextExecPollMs(wait, elapsed() - registeredAt);
      yield* Effect.sleep(Duration.millis(wait));
    }
  });

/**
 * The dotfiles bootstrap `processId` of run `runId`, waited for to its end: its exit code (a datum:
 * a failing `install.sh` succeeds) and its output. Fails with `SealantError` code `dotfiles_failed`
 * when its end was not observed, or `dotfiles_timeout` past 35 minutes.
 */
export const waitWorkspaceDotfilesBootstrap: (
  runId: string,
  processId: string,
) => Effect.Effect<
  WorkspaceDotfilesBootstrapResult,
  SealantError | SealantApiError,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.wait_workspace_dotfiles_bootstrap")(function* (
  runId: string,
  processId: string,
) {
  const ownerUserId = yield* currentOwner;
  const deadline = elapsed() + BOOTSTRAP_TIMEOUT_MS;
  const { wire } = yield* pollRun(runId, ownerUserId, deadline, () => Effect.succeed(undefined));
  if (wire.status !== "completed") {
    return yield* Effect.fail(
      dotfilesFailed(runId, wire.errorMessage, "The dotfiles bootstrap did not complete"),
    );
  }
  const read = (stream: "stdout" | "stderr") =>
    Effect.map(
      retryRead(getRunScrollbackOp(runId, { ownerUserId, processId, stream }), {
        runId,
        what: stream,
        deadline,
      }),
      (response) => Buffer.from(response.contentBase64, "base64").toString("utf8"),
    );
  const [stdout, stderr] = yield* Effect.all([read("stdout"), read("stderr")], {
    concurrency: "unbounded",
  });
  return {
    exitCode: wire.exitCode ?? -1,
    stdout,
    stderr,
  } satisfies WorkspaceDotfilesBootstrapResult;
});

/** What applying dotfiles answers: the run, and the bootstrap's process once its files are applied. */
export interface WorkspaceDotfilesApplyResult extends Omit<WorkspaceDotfilesApplied, "bootstrap"> {
  /** The bootstrap, started as the user once every file was applied; `null` when none ran. */
  readonly bootstrap: { readonly processId: string } | null;
}

/**
 * Applies a person's dotfiles as their user into their home, and answers once every file is
 * applied (the bootstrap has started) or the apply's run ended without a bootstrap. Fails with
 * `SealantError` code `dotfiles_failed` when the files were not applied, or `dotfiles_timeout`
 * past 15 minutes. {@link waitWorkspaceDotfilesBootstrap} follows the bootstrap to its end.
 */
export const applyWorkspaceDotfiles: (
  workspaceId: string,
  options: WorkspaceDotfilesApplyOptions,
) => Effect.Effect<
  WorkspaceDotfilesApplyResult,
  EndpointError<"workspaces", "applyWorkspaceDotfiles"> | SealantError | SealantApiError,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.apply_workspace_dotfiles")(function* (
  workspaceId: string,
  options: WorkspaceDotfilesApplyOptions,
) {
  const ownerUserId = yield* currentOwner;
  const repository = options.repository;
  const archives = options.archives ?? [];
  const created = yield* applyWorkspaceDotfilesOp(workspaceId, {
    ownerUserId,
    onBehalfOfUserId: options.onBehalfOf,
    user: options.user,
    home: options.home,
    ...(repository === undefined
      ? {}
      : {
          repository: {
            url: toGitUrl(repository.url),
            ...(repository.ref === undefined ? {} : { ref: repository.ref }),
            ...(repository.manager === undefined ? {} : { manager: repository.manager }),
            ...(repository.bootstrap === undefined ? {} : { bootstrap: repository.bootstrap }),
            ...(repository.bootstrapCommand === undefined
              ? {}
              : { bootstrapCommand: repository.bootstrapCommand }),
          },
        }),
    ...(archives.length === 0
      ? {}
      : {
          archives: archives.map((archive) => ({
            data: archive.data,
            ...(archive.manager === undefined ? {} : { manager: archive.manager }),
            ...(archive.target === undefined ? {} : { target: archive.target }),
            ...(archive.bootstrap === undefined ? {} : { bootstrap: archive.bootstrap }),
            ...(archive.bootstrapCommand === undefined
              ? {}
              : { bootstrapCommand: archive.bootstrapCommand }),
          })),
        }),
  }).pipe(transported("Workspaces.applyDotfiles"));
  const runId = created.runId;
  const deadline = elapsed() + APPLY_TIMEOUT_MS;
  // The bootstrap's `processStarted` is looked for while the run is running, and once more when
  // it has ended (a bootstrap that ended between two reads).
  const { wire, answer } = yield* pollRun(runId, ownerUserId, deadline, (status) =>
    status === "running" || TERMINAL_STATUSES.has(status)
      ? bootstrapProcess(runId, ownerUserId, deadline)
      : Effect.succeed(undefined),
  );
  if (answer === undefined && wire.status !== "completed") {
    return yield* Effect.fail(
      dotfilesFailed(runId, wire.errorMessage, "The dotfiles were not applied"),
    );
  }
  return {
    onBehalfOf: options.onBehalfOf,
    user: options.user,
    home: options.home,
    runId,
    bootstrap: answer === undefined ? null : { processId: answer },
  };
});

/** The `workspace.dotfiles.apply()` implementation (Promise boundary over the Effects above). */
export const applyDotfiles = async (
  ctx: SdkContext,
  init: WorkspaceInit,
  options: WorkspaceDotfilesApplyOptions,
): Promise<WorkspaceDotfilesApplied> => {
  const applied = await ctx.runtime.run(applyWorkspaceDotfiles(init.id, options));
  const bootstrap = applied.bootstrap;
  return {
    ...applied,
    bootstrap:
      bootstrap === null
        ? null
        : {
            processId: bootstrap.processId,
            wait: () =>
              ctx.runtime.run(waitWorkspaceDotfilesBootstrap(applied.runId, bootstrap.processId)),
          },
  } satisfies WorkspaceDotfilesApplied;
};
