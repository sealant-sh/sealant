/**
 * Keeps Docker at what the rows say for resource instances: the Docker adapter's executor hooks
 * (attach on launch, detach on removal) and a tick (every 30 s in the worker) that restarts an
 * instance that ended on its own, stops one asked to stop, touches the last reach of every
 * instance a live executor reaches, stops one nobody reached for its idle time, and converges
 * every reach network. Each step reads what exists, so a tick after a crash finds what is left.
 */
import type {
  ResourceDomainRepoService,
  ResourceInstanceRepoService,
  ResourceLinkRepoService,
  ResourceNetworkRepoService,
  ResourceInstanceRecord,
  ResourceWorkspaceLink,
} from "@sealant/db";
import { Effect, Schema } from "effect";

import {
  type DockerExecutorNetworkHooks,
  ExecutorReachError,
} from "../runtime/docker-runtime-adapter.js";
import { makeResourceAccounting } from "./accounting.js";
import type { ResourceRuntime } from "./docker-resource-runtime.js";
import { desiredAttachments, idleVerdict, reaches } from "./reach.js";

/** A start that failed is not tried again until this long after it was recorded. */
const FAILED_START_BACKOFF_MS = 5 * 60_000;

export interface ResourceTickReport {
  readonly restarted: ReadonlyArray<string>;
  readonly stopped: ReadonlyArray<string>;
  readonly idleStopped: ReadonlyArray<string>;
  readonly reached: number;
  /** What went wrong, by step and instance key or executor; never an argv. */
  readonly problems: ReadonlyArray<string>;
}

/** A resource runtime's call (its `docker` CLI work) failed; `cause` is what it threw. */
export class ResourceRuntimeError extends Schema.TaggedError<ResourceRuntimeError>()(
  "ResourceRuntimeError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** A tick could not read what to converge (the instances, the links, the runtime's containers). */
export class ResourceTickError extends Schema.TaggedError<ResourceTickError>()(
  "ResourceTickError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export interface ResourceReconciler {
  readonly hooks: DockerExecutorNetworkHooks;
  readonly tick: (now?: Date) => Effect.Effect<ResourceTickReport, ResourceTickError>;
}

const message = (error: unknown) =>
  error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);

/** One call of the resource runtime, its failure typed. */
const runtimeCall = <A>(run: () => Promise<A>): Effect.Effect<A, ResourceRuntimeError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ResourceRuntimeError({ message: message(cause), cause }),
  });

const tickFailure = (cause: { readonly message: string }) =>
  new ResourceTickError({ message: cause.message, cause });

const reachFailure = (cause: { readonly message: string }) =>
  new ExecutorReachError({ message: cause.message, cause });

export const makeResourceReconciler = (input: {
  readonly repo: ResourceInstanceRepoService;
  readonly links: ResourceLinkRepoService;
  readonly network: ResourceNetworkRepoService;
  readonly budgets?: ResourceDomainRepoService;
  readonly runtime: ResourceRuntime;
  /** External executors count as reached, but keep ownership of their network convergence. */
  readonly externalReach?: Effect.Effect<readonly ResourceWorkspaceLink[], ResourceTickError>;
}): ResourceReconciler => {
  const { repo, links, network, runtime } = input;
  const accounting =
    input.budgets === undefined ? undefined : makeResourceAccounting(repo, input.budgets);

  /** Start one instance and record what the runtime saw. */
  const start = (instance: ResourceInstanceRecord) =>
    Effect.gen(function* () {
      const executors = yield* links.linkedExecutors(instance.resourceDomainId);
      const admitted = accounting === undefined ? instance : yield* accounting.admit(instance);
      const result = yield* runtimeCall(() =>
        runtime.up(admitted, desiredAttachments(executors, [admitted])),
      );
      if (result.state.kind === "running" && accounting !== undefined)
        yield* accounting.created(admitted);
      yield* repo.recordObserved(instance.id, result.state, {
        ...(result.startedAt === undefined ? {} : { startedAt: result.startedAt }),
        ...(result.volumes === undefined ? {} : { volumes: result.volumes }),
      });
      return result.state;
    });

  const hooks: DockerExecutorNetworkHooks = {
    launched: ({ runId, executor }) =>
      Effect.gen(function* () {
        if (runId === undefined) return;
        const link = yield* links.linkOfRun(runId);
        if (link === undefined) return;
        const instances = yield* repo.list(link.resourceDomainId, { archived: false });
        yield* runtimeCall(() =>
          runtime.attachExecutor(executor, desiredAttachments([{ ...link, executor }], instances)),
        );
      }).pipe(Effect.mapError(reachFailure)),
    removed: (executor) =>
      runtimeCall(() => runtime.detachExecutor(executor)).pipe(Effect.mapError(reachFailure)),
  };

  const tick = (now = new Date()) =>
    Effect.gen(function* () {
      const problems: Array<string> = [];
      const restarted: Array<string> = [];
      const stopped: Array<string> = [];
      const idleStopped: Array<string> = [];
      /** One step whose failure is a problem of the tick, never its end. */
      const attempt = <E extends { readonly message: string }>(
        what: string,
        step: Effect.Effect<unknown, E>,
      ) =>
        step.pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            Effect.sync(() => {
              problems.push(`${what}: ${message(error)}`);
            }),
          ),
        );

      const [instances, executors, observed] = yield* Effect.all(
        [
          repo.listLive().pipe(Effect.mapError(tickFailure)),
          links.linkedExecutors().pipe(Effect.mapError(tickFailure)),
          runtimeCall(() => runtime.observe()).pipe(Effect.mapError(tickFailure)),
        ],
        { concurrency: "unbounded" },
      );
      const external = input.externalReach === undefined ? [] : yield* input.externalReach;
      const running: Array<ResourceInstanceRecord> = [];
      for (const instance of instances) {
        if (runtime.workspaceReach === false && instance.spec.reach === undefined) continue;
        if (instance.spec.reach?.kind === "caller") {
          yield* attempt(
            `caller ${instance.key}`,
            repo.withLock(
              `${instance.resourceDomainId}:${instance.key}`,
              // A provider call is not stopped half-way, by shutdown either.
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const current = yield* repo.get(instance.resourceDomainId, instance.key);
                  if (current === undefined) return;
                  if (current.desired === "running") {
                    yield* start(current);
                    restarted.push(current.key);
                  } else if (current.desired === "stopped") {
                    yield* runtimeCall(() => runtime.stop(current));
                    if (accounting !== undefined) yield* accounting.stopped(current);
                    if (current.stopReason !== null)
                      yield* repo.recordObserved(current.id, {
                        kind: "stopped",
                        at: now.toISOString(),
                        reason: current.stopReason,
                      });
                  } else {
                    yield* runtimeCall(() => runtime.archive(current));
                    if (accounting !== undefined) yield* accounting.stopped(current, true);
                    yield* repo.recordObserved(current.id, {
                      kind: "archived",
                      at: now.toISOString(),
                    });
                  }
                }),
              ),
            ),
          );
          continue;
        }
        const container = observed.get(instance.id);
        if (instance.desired === "running") {
          if (container?.running === true) {
            running.push(instance);
            continue;
          }
          const backingOff =
            instance.observed.kind === "failed" &&
            now.getTime() - instance.observedAt.getTime() < FAILED_START_BACKOFF_MS;
          if (backingOff) continue;
          // Ended on its own (or never started): start it again, with the guard put back.
          yield* attempt(
            `restart ${instance.key}`,
            Effect.gen(function* () {
              if (container !== undefined) {
                yield* repo.recordObserved(instance.id, {
                  kind: "exited",
                  at: now.toISOString(),
                  exitCode: container.exitCode,
                });
              }
              const state = yield* start(instance);
              restarted.push(instance.key);
              if (state.kind === "running") running.push({ ...instance, startedAt: now });
            }),
          );
        } else if (container?.running === true) {
          yield* attempt(
            `stop ${instance.key}`,
            runtimeCall(() => runtime.stop(instance)).pipe(
              Effect.tap(() => Effect.sync(() => stopped.push(instance.key))),
            ),
          );
        }
      }

      const reached = running.filter((instance) =>
        [...executors, ...external].some((executor) => reaches(executor, instance)),
      );
      yield* attempt(
        "touch reached",
        repo.touchReached(
          reached.map(({ id }) => id),
          now,
        ),
      );

      const stillRunning: Array<ResourceInstanceRecord> = [];
      for (const instance of running) {
        if (reached.includes(instance) || idleVerdict(instance, false, now).kind !== "stop") {
          stillRunning.push(instance);
          continue;
        }
        yield* attempt(
          `idle stop ${instance.key}`,
          Effect.gen(function* () {
            const reason = { kind: "idle" } as const;
            yield* repo.setDesired(instance.id, { kind: "stop", reason });
            yield* runtimeCall(() => runtime.stop(instance));
            yield* repo.recordObserved(instance.id, {
              kind: "stopped",
              at: now.toISOString(),
              reason,
            });
            idleStopped.push(instance.key);
          }),
        );
      }

      yield* attempt(
        "converge reach",
        Effect.gen(function* () {
          const known = yield* network.networks("reach");
          yield* runtimeCall(() =>
            runtime.converge({
              desired: desiredAttachments(executors, stillRunning),
              liveExecutors: [...new Set(executors.map(({ executor }) => executor))],
              knownExecutors: known.map(({ owner }) => owner),
            }),
          );
        }),
      );
      return {
        restarted,
        stopped,
        idleStopped,
        reached: reached.length,
        problems,
      } satisfies ResourceTickReport;
    });

  return { hooks, tick };
};
