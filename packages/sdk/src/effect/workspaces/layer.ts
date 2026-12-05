import { Duration, Effect, Layer, Stream } from "effect";
import type { HttpClient } from "effect/http";

import { READY_TIMEOUT_MS, STOP_TIMEOUT_MS } from "../../internal/workspace-phase.js";
import * as SealantApiClientLayer from "../api-client/layer.js";
import { CurrentRequestPriority, SealantApiClient } from "../api-client/service.js";
import { SealantConfig } from "../config/service.js";
import { currentOwner } from "../context.js";
import { SealantWaitTimeoutError, transported } from "../errors.js";
import * as SealantEventsLayer from "../events/layer.js";
import { SealantEvents } from "../events/service.js";
import { Workspaces, type ExecAsUserOptions, type ExecOptions } from "./service.js";
import { awaitReady, awaitStopped, workspaceChanges } from "./wait.js";

const millis = (input: Duration.Input): number =>
  Duration.toMillis(Duration.fromInputUnsafe(input));

export const make: Effect.Effect<
  Workspaces["Service"],
  never,
  SealantApiClient | SealantEvents | SealantConfig
> = Effect.gen(function* () {
  const client = yield* SealantApiClient;
  const events = yield* SealantEvents;
  const config = yield* SealantConfig;
  const owner = currentOwner.pipe(Effect.provideService(SealantConfig, config));
  const withClient = Effect.provideService(SealantApiClient, client);

  const create = Effect.fnUntraced(function* (
    request: Parameters<Workspaces["Service"]["create"]>[0],
    options?: Parameters<Workspaces["Service"]["create"]>[1],
  ) {
    const ownerUserId = yield* owner;
    const idempotencyKey = options?.idempotencyKey ?? request.idempotencyKey;
    return yield* client.workspaces
      .createWorkspace({
        payload: { ...request, ownerUserId },
        // The header makes the create safe to retry across a connection reset.
        headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
      })
      .pipe(transported("Workspaces.create"));
  });

  const get = Effect.fnUntraced(function* (workspaceId: string) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .getWorkspace({ params: { workspaceId }, query: { ownerUserId } })
      .pipe(transported("Workspaces.get"));
  });

  const list = Effect.fnUntraced(function* (
    query: Parameters<Workspaces["Service"]["list"]>[0] = {},
  ) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .listWorkspaces({ query: { ...query, ownerUserId } })
      .pipe(transported("Workspaces.list"));
  });

  const stop = Effect.fnUntraced(function* (
    workspaceId: string,
    request: Parameters<Workspaces["Service"]["stop"]>[1] = {},
  ) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .stopWorkspace({ params: { workspaceId }, payload: { ...request, ownerUserId } })
      .pipe(
        Effect.provideService(CurrentRequestPriority, "interactive"),
        transported("Workspaces.stop"),
      );
  });

  const restart = Effect.fnUntraced(function* (
    workspaceId: string,
    request: Parameters<Workspaces["Service"]["restart"]>[1] = {},
  ) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .restartWorkspace({ params: { workspaceId }, payload: { ...request, ownerUserId } })
      .pipe(
        Effect.provideService(CurrentRequestPriority, "interactive"),
        transported("Workspaces.restart"),
      );
  });

  const bind = Effect.fnUntraced(function* (
    workspaceId: string,
    request: Parameters<Workspaces["Service"]["bind"]>[1],
  ) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .bindWorkspace({ params: { workspaceId }, payload: { ...request, ownerUserId } })
      .pipe(transported("Workspaces.bind"));
  });

  const exec = Effect.fnUntraced(function* (workspaceId: string, options: ExecOptions) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .execWorkspace({
        params: { workspaceId },
        payload: { ownerUserId, commands: options.commands },
      })
      .pipe(transported("Workspaces.exec"));
  });

  const execAsUser = Effect.fnUntraced(function* (workspaceId: string, options: ExecAsUserOptions) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .execWorkspaceAsUser({
        params: { workspaceId },
        payload: { ownerUserId, commands: options.commands, user: options.user },
      })
      .pipe(transported("Workspaces.execAsUser"));
  });

  const execSync = Effect.fnUntraced(function* (workspaceId: string, options: ExecOptions) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .execWorkspaceSync({
        params: { workspaceId },
        payload: { ownerUserId, commands: options.commands },
      })
      .pipe(transported("Workspaces.execSync"));
  });

  const execSyncAsUser = Effect.fnUntraced(function* (
    workspaceId: string,
    options: ExecAsUserOptions,
  ) {
    const ownerUserId = yield* owner;
    return yield* client.workspaces
      .execWorkspaceSyncAsUser({
        params: { workspaceId },
        payload: { ownerUserId, commands: options.commands, user: options.user },
      })
      .pipe(transported("Workspaces.execSyncAsUser"));
  });

  const waitReady = Effect.fn("sealant.sdk.wait_workspace_ready")(function* (
    workspaceId: string,
    options: Parameters<Workspaces["Service"]["waitReady"]>[1] = {},
  ) {
    const ownerUserId = yield* owner;
    const wakeups = yield* events.watch({ ownerUserId, workspaceId });
    return yield* awaitReady(wakeups, {
      workspaceId,
      ownerUserId,
      readyTimeoutMs:
        options.readyTimeout === undefined ? READY_TIMEOUT_MS : millis(options.readyTimeout),
      imageBuildTimeoutMs:
        options.imageBuildTimeout === undefined ? undefined : millis(options.imageBuildTimeout),
    }).pipe(withClient, transported("Workspaces.waitReady"));
  }, Effect.scoped);

  const waitStopped = Effect.fn("sealant.sdk.wait_workspace_stopped")(function* (
    workspaceId: string,
    options: Parameters<Workspaces["Service"]["waitStopped"]>[1] = {},
  ) {
    const ownerUserId = yield* owner;
    const timeoutMs = options.timeout === undefined ? STOP_TIMEOUT_MS : millis(options.timeout);
    const wakeups = yield* events.watch({ ownerUserId, workspaceId });
    const observed = yield* awaitStopped(wakeups, {
      workspaceId,
      ownerUserId,
      timeoutMs,
      // Retained: the executor ended and is kept for recovery; nothing will remove it now.
      kept: (details) => details.status === "retained",
    }).pipe(withClient, transported("Workspaces.waitStopped"));
    if (observed.kind === "unsettled") {
      return yield* new SealantWaitTimeoutError({
        operation: "Workspaces.waitStopped",
        code: "workspace_stop_timeout",
        timeoutMs,
        message: `Workspace ${workspaceId} was still ${observed.details.status} ${Duration.format(Duration.millis(timeoutMs))} after the wait started.`,
      });
    }
    return observed.details;
  }, Effect.scoped);

  const changes = (workspaceId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ownerUserId = yield* owner;
        const wakeups = yield* events.watch({ ownerUserId, workspaceId });
        return workspaceChanges(wakeups, get(workspaceId));
      }),
    );

  return Workspaces.of({
    create,
    get,
    list,
    stop,
    restart,
    bind,
    exec,
    execAsUser,
    execSync,
    execSyncAsUser,
    waitReady,
    waitStopped,
    changes,
  });
});

export const layerNoDeps: Layer.Layer<
  Workspaces,
  never,
  SealantApiClient | SealantEvents | SealantConfig
> = Layer.effect(Workspaces, make);

export const layer: Layer.Layer<Workspaces, never, SealantConfig | HttpClient.HttpClient> =
  layerNoDeps.pipe(Layer.provide([SealantEventsLayer.layer, SealantApiClientLayer.layer]));
