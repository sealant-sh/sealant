/**
 * Unit and integration tests for `PairedNodeRuntimeAdapter` (ADR 0030, SLNT-1583):
 * - strict `ActingOwner === node.ownerUserId` fail-closed enforcement across all operations
 * - fail-closed `unsupported-runtime` refusal when `host-vm` is requested/required on a Docker-only node
 * - full lifecycle (`launch`, `inspect`, `locate`, `recover`, two-phase `stop`, `watchExits`)
 * - multiplexed `openControlChannel` and `openForwardChannel` Node `Duplex` bridges
 * - `sealantTargetForRuntimeInstance` `"paired-node"` target resolution & fail-closed owner check
 */
import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import { ComputeNodesRepoMemory, ControlPlaneEventBusLayer } from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Deferred, Duration, Effect, Exit, Layer, Queue, Result, Schema, Scope } from "effect";

import {
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssHub,
  NodeWssHubLayer,
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  type NodeCapabilities,
  type NodeFrame,
  type NodeMultiplexedStream,
  type NodeSocket,
} from "../../nodes/index.js";
import { ConnectMaterialError } from "../../sealantd/runtime/service.js";
import { sealantTargetForRuntimeInstance } from "../../sealantd/target.js";
import { LaunchHookError, LaunchRetainedError } from "../launch-retention.js";
import {
  runtimeAdapterBlueprintSchema,
  type RuntimeAdapterBlueprint,
  type RuntimeAdapterExitEvent,
} from "../runtime-adapter.js";
import { nodeStreamToDuplex } from "./duplex.js";
import * as PairedNodeRuntimeAdapterLayer from "./layer.js";
import {
  PairedNodeRuntimeAdapter,
  formatPairedNodeEndpoint,
  formatPairedNodeResourceId,
  type PairedNodeOwnerResolver,
} from "./service.js";

const decodeRpcReq = Schema.decodeUnknownSync(
  Schema.Struct({
    method: Schema.String,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

class FakeAdapterSocket extends EventEmitter implements NodeSocket {
  bufferedAmount = 0;
  readyState = 1;
  private readonly onFrame: (frame: NodeFrame, push: (f: NodeFrame) => void) => void;

  constructor(onFrame: (frame: NodeFrame, push: (f: NodeFrame) => void) => void) {
    super();
    this.onFrame = onFrame;
  }

  pushToHub = (frame: NodeFrame): void => {
    if (this.readyState === 1) {
      this.emit("message", encodeNodeFrame(frame), true);
    }
  };

  send(data: Uint8Array, cb?: (error?: Error | null) => void): void {
    if (this.readyState !== 1) {
      cb?.(new Error("socket closed"));
      return;
    }
    cb?.(null);
    const decoded = decodeNodeFrame(data);
    if (decoded.ok) {
      this.onFrame(decoded.frame, this.pushToHub);
    }
  }

  ping(): void {
    if (this.readyState === 1) {
      this.emit("pong");
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  terminate(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from("terminated"));
  }
}

const createFakeNodeSocket = (
  onFrame: (frame: NodeFrame, push: (f: NodeFrame) => void) => void,
) => {
  const socket = new FakeAdapterSocket(onFrame);
  return { socket, pushToHub: socket.pushToHub };
};

const makeTestLayer = (ownerResolver?: PairedNodeOwnerResolver) => {
  const backing = Layer.mergeAll(
    ComputeNodesRepoMemory.layerMemory,
    ControlPlaneEventBusLayer.layerMemory,
  );
  const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
  const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
  const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
  const shared = Layer.mergeAll(pairingLayer, hubLayer, clientLayer);
  const adapterLayer =
    ownerResolver === undefined
      ? PairedNodeRuntimeAdapterLayer.layer
      : PairedNodeRuntimeAdapterLayer.layerWith({ ownerResolver });
  return adapterLayer.pipe(Layer.provideMerge(shared));
};

const makeBlueprint = (
  nodeId: string,
  extra?: {
    readonly nodeOrganizationId?: string;
    readonly nodeRuntime?: "docker" | "host-vm";
    readonly requireVmIsolation?: boolean;
    readonly captureSource?: boolean;
  },
): RuntimeAdapterBlueprint =>
  Schema.decodeUnknownSync(runtimeAdapterBlueprintSchema)({
    version: "1",
    sources: {
      workspace:
        extra?.captureSource === true
          ? {
              kind: "capture",
              endpoint: "https://mend.example.com/session/s1",
              worktreeId: "wt_1",
            }
          : { kind: "git", provider: "generic", url: "https://example.test/repo.git" },
    },
    harness: { id: "claude-code" },
    customization: { enableSealantd: true },
    runtime: {
      nodeId,
      ...(extra?.nodeOrganizationId === undefined
        ? {}
        : { nodeOrganizationId: extra.nodeOrganizationId }),
      ...(extra?.nodeRuntime === undefined ? {} : { nodeRuntime: extra.nodeRuntime }),
    },
    ...(extra?.requireVmIsolation === true
      ? {
          networkPolicy: {
            mode: "standard" as const,
            requireVmIsolation: true,
            policyHash: "a".repeat(64),
          },
        }
      : {}),
    target: {
      os: { family: "ubuntu", mode: "prefer" },
      runtime: { family: "paired-node", mode: "require" },
    },
    lifecycle: {
      startup: { foreground: { kind: "command", run: "sleep infinity", shell: "bash" } },
    },
  });

const ociPublication = {
  kind: "oci" as const,
  publicationId: "pub_paired_1",
  image: {
    repository: "sealant/ubuntu",
    tag: "latest",
    reference: "sealant/ubuntu:latest",
    digest: `sha256:${"a".repeat(64)}`,
    digestReference: `sealant/ubuntu@sha256:${"a".repeat(64)}`,
  },
  evidence: {},
};

const pairAndConnect = (input: {
  readonly ownerUserId: string;
  readonly scope?: "personal" | "organization";
  readonly organizationId?: string;
  readonly capabilities?: NodeCapabilities;
  readonly onFrame: (frame: NodeFrame, push: (f: NodeFrame) => void) => void;
}) =>
  Effect.gen(function* () {
    const pairing = yield* NodePairingService;
    const hub = yield* NodeWssHub;
    const minted = yield* pairing.createPairing({
      ownerUserId: input.ownerUserId,
      name: `${input.ownerUserId}-pc`,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
    });
    const exchanged = yield* pairing.exchangePairing({ code: minted.code });
    const fake = createFakeNodeSocket(input.onFrame);
    yield* Effect.forkScoped(
      hub
        .attachConnection({
          nodeId: exchanged.node.id,
          ownerUserId: exchanged.node.ownerUserId,
          scope: exchanged.node.scope,
          organizationId: exchanged.node.organizationId,
          socket: fake.socket,
        })
        .pipe(logFailure("PairedNodeRuntimeAdapter test attachConnection failed")),
    );
    yield* Effect.sleep(Duration.millis(20));
    if (input.capabilities !== undefined) {
      fake.pushToHub({
        kind: "event",
        streamId: 0,
        payload: encodeJsonPayload({
          type: "heartbeat",
          capabilities: input.capabilities,
        }),
      });
      yield* Effect.sleep(Duration.millis(20));
    }
    return { node: exchanged.node, pushToHub: fake.pushToHub };
  });

const dockerOnlyCaps: NodeCapabilities = {
  runtimes: ["docker"],
  os: "linux",
  arch: "x86_64",
  cpuCount: 16,
  memoryBytes: 64 * 1024 ** 3,
  diskFreeBytes: 500 * 1024 ** 3,
  cachedImageDigests: [],
  nodeAgentVersion: "0.1.0",
};

const dockerAndVmCaps: NodeCapabilities = {
  ...dockerOnlyCaps,
  runtimes: ["docker", "host-vm"],
};

describe("PairedNodeRuntimeAdapter", () => {
  it.live(
    "enforces strict owner isolation, fails closed on missing host-vm, and completes full lifecycle",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const rpcCalls: Array<{
            readonly method: string;
            readonly params?: Readonly<Record<string, unknown>> | undefined;
          }> = [];
          const { node, pushToHub } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            capabilities: dockerOnlyCaps,
            onFrame: (frame, push) => {
              if (frame.kind === "rpc-request") {
                const req = decodeRpcReq(decodeJsonPayload(frame.payload));
                rpcCalls.push({ method: req.method, params: req.params });
                if (req.method === "launch") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        resourceId: "ctr_local_42",
                        reference: ociPublication.image.digestReference,
                        status: "ready",
                      },
                    }),
                  });
                } else if (req.method === "inspect") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        state: "running",
                      },
                    }),
                  });
                } else if (req.method === "locate") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        resourceId: "ctr_local_42",
                        reference: ociPublication.image.digestReference,
                      },
                    }),
                  });
                } else if (req.method === "recover") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        outcome: "restarted",
                      },
                    }),
                  });
                } else if (req.method === "stop") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
                  });
                }
              } else if (frame.kind === "control-data" || frame.kind === "forward-data") {
                // Echo back payload bytes on multiplexed streams.
                push({
                  kind: frame.kind,
                  streamId: frame.streamId,
                  payload: frame.payload,
                });
              }
            },
          });

          const paired = yield* PairedNodeRuntimeAdapter;
          const rawAdapter = paired.adapter;
          const aliceAdapter = paired.forOwner("usr_alice");
          const bobAdapter = paired.forOwner("usr_bob");

          // 1. Missing owner (no bound owner & no principalId) fails closed on launch.
          const missingOwnerLaunch = yield* Effect.result(
            rawAdapter.launch({
              runId: "run_no_owner",
              blueprint: makeBlueprint(node.id),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(missingOwnerLaunch)).toBe(true);

          // 2. Foreign owner (Bob) fails closed on Alice's node across launch, control, and forward.
          const bobLaunch = yield* Effect.result(
            bobAdapter.launch({
              runId: "run_bob",
              blueprint: makeBlueprint(node.id),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(bobLaunch)).toBe(true);

          const bobControl = yield* Effect.result(
            paired.openControlChannel({
              nodeId: node.id,
              ownerUserId: "usr_bob",
              resourceId: "ctr_local_42",
              runId: "run_bob",
            }),
          );
          expect(Result.isFailure(bobControl)).toBe(true);

          const bobForward = yield* Effect.result(
            paired.openForwardChannel({
              nodeId: node.id,
              ownerUserId: "usr_bob",
              resourceId: "ctr_local_42",
              port: 3000,
              protocol: "tcp",
            }),
          );
          expect(Result.isFailure(bobForward)).toBe(true);

          // 3. Explicit host-vm or requireVmIsolation on a Docker-only node fails closed with unsupported-runtime.
          const vmLaunch = yield* Effect.result(
            aliceAdapter.launch({
              runId: "run_vm_refused",
              blueprint: makeBlueprint(node.id, { requireVmIsolation: true }),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(vmLaunch)).toBe(true);
          if (Result.isFailure(vmLaunch)) {
            expect(vmLaunch.failure.message).toContain("host-vm");
          }

          const explicitVmLaunch = yield* Effect.result(
            aliceAdapter.launch({
              runId: "run_vm_explicit_refused",
              blueprint: makeBlueprint(node.id, { nodeRuntime: "host-vm" }),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(explicitVmLaunch)).toBe(true);
          if (Result.isFailure(explicitVmLaunch)) {
            expect(explicitVmLaunch.failure.message).toContain("host-vm");
          }

          // 4. Alice's launch succeeds (using principalId on rawAdapter), fires onStarted, and returns paired resourceId + node:// endpoint.
          const startedEvents: Array<{ readonly resourceId: string; readonly endpoint?: string }> =
            [];
          const launched = yield* rawAdapter.launch(
            {
              runId: "run_alice_1",
              principalId: "usr_alice",
              blueprint: makeBlueprint(node.id),
              publication: ociPublication,
            },
            {
              onStarted: (identity) =>
                Effect.sync(() => {
                  startedEvents.push({
                    resourceId: identity.resourceId,
                    ...(identity.endpoint === undefined ? {} : { endpoint: identity.endpoint }),
                  });
                }),
            },
          );
          const expectedResourceId = formatPairedNodeResourceId(node.id, "ctr_local_42");
          const expectedEndpoint = formatPairedNodeEndpoint(node.id, "ctr_local_42");
          expect(launched.adapter).toBe("paired-node");
          expect(launched.resourceId).toBe(expectedResourceId);
          expect(launched.endpoint).toBe(expectedEndpoint);
          expect(launched.status).toBe("ready");
          expect(startedEvents).toEqual([
            { resourceId: expectedResourceId, endpoint: expectedEndpoint },
          ]);

          // 5. Inspect, locate, and recover through owner-scoped adapter.
          if (
            aliceAdapter.inspect === undefined ||
            aliceAdapter.locate === undefined ||
            aliceAdapter.recover === undefined ||
            aliceAdapter.watchExits === undefined
          ) {
            throw new Error(
              "Expected paired-node adapter to implement inspect/locate/recover/watchExits",
            );
          }
          const inspected = yield* aliceAdapter.inspect({
            resourceId: expectedResourceId,
          });
          expect(inspected).toEqual({ state: "running" });

          const located = yield* aliceAdapter.locate({ runId: "run_alice_1" });
          expect(located?.resourceId).toBe(expectedResourceId);

          const recovered = yield* aliceAdapter.recover({
            runId: "run_alice_1",
            resourceId: expectedResourceId,
          });
          expect(recovered).toEqual({ outcome: "restarted" });

          // 6. Control and forward Duplex bridges echo bytes over NodeWssHub.
          const controlDuplex = yield* paired.openControlChannel({
            nodeId: node.id,
            ownerUserId: "usr_alice",
            resourceId: "ctr_local_42",
            runId: "run_alice_1",
          });
          const controlEcho = yield* Effect.promise(
            () =>
              new Promise<Uint8Array>((resolve, reject) => {
                controlDuplex.once("data", (chunk: Buffer) => resolve(new Uint8Array(chunk)));
                controlDuplex.once("error", reject);
                controlDuplex.write(new Uint8Array([1, 2, 3, 4]));
              }),
          );
          expect([...controlEcho]).toEqual([1, 2, 3, 4]);

          const forwardDuplex = yield* paired.openForwardChannel({
            nodeId: node.id,
            ownerUserId: "usr_alice",
            resourceId: "ctr_local_42",
            port: 8080,
            protocol: "tcp",
          });
          const forwardEcho = yield* Effect.promise(
            () =>
              new Promise<Uint8Array>((resolve, reject) => {
                forwardDuplex.once("data", (chunk: Buffer) => resolve(new Uint8Array(chunk)));
                forwardDuplex.once("error", reject);
                forwardDuplex.write(new Uint8Array([5, 6, 7]));
              }),
          );
          expect([...forwardEcho]).toEqual([5, 6, 7]);

          // 7. watchExits forwards node `runtime-exit` events with formatted paired resourceId.
          const exitQueue = yield* Queue.unbounded<RuntimeAdapterExitEvent>();
          yield* aliceAdapter.watchExits({
            onExit: (event) => {
              Queue.offerUnsafe(exitQueue, event);
            },
          });
          pushToHub({
            kind: "event",
            streamId: 0,
            payload: encodeJsonPayload({
              type: "runtime-exit",
              resourceId: "ctr_local_42",
              state: "exited",
              exitCode: 0,
            }),
          });
          const observedExit = yield* Queue.take(exitQueue);
          expect(observedExit.resourceId).toBe(expectedResourceId);
          expect(observedExit.result).toEqual({ state: "exited", exitCode: 0 });

          // 8. Two-phase stop sends phase: "end" then phase: "remove".
          yield* aliceAdapter.stop({
            resourceId: expectedResourceId,
            phase: "end",
          });
          yield* aliceAdapter.stop({
            resourceId: expectedResourceId,
            phase: "remove",
          });
          const stopPhases = rpcCalls
            .filter((call) => call.method === "stop")
            .map((call) => call.params?.["phase"]);
          expect(stopPhases).toEqual(["end", "remove"]);

          // 9. Target derivation requires ownerUserId and pairedNodeControl (fails closed otherwise).
          expect(
            sealantTargetForRuntimeInstance(
              {
                runId: "run_alice_1",
                adapter: "paired-node",
                resourceId: expectedResourceId,
                endpoint: expectedEndpoint,
              },
              {
                pairedNodeControl: ({ nodeId, ownerUserId, resourceId, runId }) =>
                  paired
                    .openControlChannel({ nodeId, ownerUserId, resourceId, runId })
                    .pipe(Effect.orDie),
              },
            ),
          ).toBeUndefined();

          const derivedTarget = sealantTargetForRuntimeInstance(
            {
              runId: "run_alice_1",
              ownerUserId: "usr_alice",
              adapter: "paired-node",
              resourceId: expectedResourceId,
              endpoint: expectedEndpoint,
            },
            {
              pairedNodeControl: ({ nodeId, ownerUserId, resourceId, runId }) =>
                paired
                  .openControlChannel({ nodeId, ownerUserId, resourceId, runId })
                  .pipe(Effect.orDie),
            },
          );
          expect(derivedTarget?.kind).toBe("duplex");

          // 10. Persisted runtime-instance row WITHOUT ownerUserId resolves owner via pairedNodeResolveOwner,
          //     opening a working duplex for Alice and failing closed for foreign/missing owners.
          const openControlOption = ({
            nodeId,
            ownerUserId,
            resourceId,
            runId,
          }: {
            readonly nodeId: string;
            readonly ownerUserId: string;
            readonly resourceId: string;
            readonly runId: string;
          }) =>
            paired
              .openControlChannel({ nodeId, ownerUserId, resourceId, runId })
              .pipe(
                Effect.mapError(
                  (cause) => new ConnectMaterialError({ message: cause.message, cause }),
                ),
              );

          const resolvedTarget = sealantTargetForRuntimeInstance(
            {
              runId: "run_alice_1",
              adapter: "paired-node",
              resourceId: expectedResourceId,
              endpoint: expectedEndpoint,
            },
            {
              pairedNodeControl: openControlOption,
              pairedNodeResolveOwner: ({ runId }) =>
                Effect.succeed(runId === "run_alice_1" ? "usr_alice" : undefined),
            },
          );
          expect(resolvedTarget?.kind).toBe("duplex");
          if (resolvedTarget?.kind === "duplex") {
            const resolvedDuplex = yield* resolvedTarget.open;
            const pingEcho = yield* Effect.promise(
              () =>
                new Promise<Uint8Array>((resolve, reject) => {
                  resolvedDuplex.once("data", (chunk: Buffer) => resolve(new Uint8Array(chunk)));
                  resolvedDuplex.once("error", reject);
                  resolvedDuplex.write(new Uint8Array([42, 43]));
                }),
            );
            expect([...pingEcho]).toEqual([42, 43]);
          }

          const foreignResolvedTarget = sealantTargetForRuntimeInstance(
            {
              runId: "run_alice_1",
              adapter: "paired-node",
              resourceId: expectedResourceId,
              endpoint: expectedEndpoint,
            },
            {
              pairedNodeControl: openControlOption,
              pairedNodeResolveOwner: () => Effect.succeed("usr_bob"),
            },
          );
          expect(foreignResolvedTarget?.kind).toBe("duplex");
          if (foreignResolvedTarget?.kind === "duplex") {
            const failed = yield* Effect.result(foreignResolvedTarget.open);
            expect(Result.isFailure(failed)).toBe(true);
            if (Result.isFailure(failed)) {
              expect(failed.failure).toBeInstanceOf(ConnectMaterialError);
            }
          }

          const missingResolvedTarget = sealantTargetForRuntimeInstance(
            {
              runId: "run_unknown",
              adapter: "paired-node",
              resourceId: expectedResourceId,
              endpoint: expectedEndpoint,
            },
            {
              pairedNodeControl: openControlOption,
              pairedNodeResolveOwner: () => Effect.succeed(undefined),
            },
          );
          expect(missingResolvedTarget?.kind).toBe("duplex");
          if (missingResolvedTarget?.kind === "duplex") {
            const failed = yield* Effect.result(missingResolvedTarget.open);
            expect(Result.isFailure(failed)).toBe(true);
            if (Result.isFailure(failed)) {
              expect(failed.failure).toBeInstanceOf(ConnectMaterialError);
            }
          }
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.live("allows explicit host-vm launch when the connected node advertises host-vm", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let receivedRuntime: string | undefined;
        const { node } = yield* pairAndConnect({
          ownerUserId: "usr_alice",
          capabilities: dockerAndVmCaps,
          onFrame: (frame, push) => {
            if (frame.kind === "rpc-request") {
              const req = decodeRpcReq(decodeJsonPayload(frame.payload));
              if (req.method === "launch") {
                const rt = req.params?.["runtime"];
                receivedRuntime = typeof rt === "string" ? rt : undefined;
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({
                    ok: true,
                    result: {
                      resourceId: "vm_local_1",
                      reference: ociPublication.image.digestReference,
                      status: "ready",
                    },
                  }),
                });
              }
            }
          },
        });

        const paired = yield* PairedNodeRuntimeAdapter;
        const result = yield* paired.forOwner("usr_alice").launch({
          runId: "run_vm_ok",
          blueprint: makeBlueprint(node.id, { nodeRuntime: "host-vm" }),
          publication: ociPublication,
        });
        expect(receivedRuntime).toBe("host-vm");
        expect(result.resourceId).toBe(formatPairedNodeResourceId(node.id, "vm_local_1"));
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.live(
    "refuses docker + requireVmIsolation and refuses host-vm when node capabilities are unknown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Connected node that has NOT yet advertised capabilities (capabilities === null).
          const { node } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            onFrame: () => {},
          });
          const paired = yield* PairedNodeRuntimeAdapter;
          const aliceAdapter = paired.forOwner("usr_alice");

          // 1. nodeRuntime: "docker" + requireVmIsolation: true is refused by supports() and launch().
          const conflictingBlueprint = makeBlueprint(node.id, {
            nodeRuntime: "docker",
            requireVmIsolation: true,
          });
          const support = aliceAdapter.supports({ blueprint: conflictingBlueprint });
          expect(support.supported).toBe(false);
          const conflictLaunch = yield* Effect.result(
            aliceAdapter.launch({
              runId: "run_conflict",
              blueprint: conflictingBlueprint,
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(conflictLaunch)).toBe(true);

          // 2. host-vm or requireVmIsolation on a node with unknown capabilities fails closed.
          const unknownCapsVm = yield* Effect.result(
            aliceAdapter.launch({
              runId: "run_unknown_caps_vm",
              blueprint: makeBlueprint(node.id, { nodeRuntime: "host-vm" }),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(unknownCapsVm)).toBe(true);
          if (Result.isFailure(unknownCapsVm)) {
            expect(unknownCapsVm.failure.message).toContain("host-vm");
          }
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.live(
    "fails closed on unbound stop/inspect/recover/locate without owner and resolves owner via ownerResolver",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let recoveredSecretEnv: unknown;
          let recoveredBoot: unknown;
          const { node } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            capabilities: dockerOnlyCaps,
            onFrame: (frame, push) => {
              if (frame.kind !== "rpc-request") return;
              const req = decodeRpcReq(decodeJsonPayload(frame.payload));
              if (req.method === "inspect") {
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result: { state: "running" } }),
                });
              } else if (req.method === "recover") {
                recoveredSecretEnv = req.params?.["secretEnv"];
                recoveredBoot = req.params?.["daemonRecoveryBoot"];
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result: { outcome: "restarted" } }),
                });
              } else if (req.method === "locate") {
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({
                    ok: true,
                    result: {
                      resourceId: "ctr_owned",
                      reference: ociPublication.image.digestReference,
                    },
                  }),
                });
              } else if (req.method === "stop") {
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
                });
              }
            },
          });

          const resourceId = formatPairedNodeResourceId(node.id, "ctr_owned");

          // 1. Unbound adapter WITHOUT ownerResolver fails closed on every lifecycle method.
          const noResolver = yield* PairedNodeRuntimeAdapterLayer.make;
          expect(
            Result.isFailure(yield* Effect.result(noResolver.adapter.stop({ resourceId }))),
          ).toBe(true);
          expect(
            Result.isFailure(yield* Effect.result(noResolver.adapter.inspect!({ resourceId }))),
          ).toBe(true);
          expect(
            Result.isFailure(
              yield* Effect.result(noResolver.adapter.recover!({ runId: "run_1", resourceId })),
            ),
          ).toBe(true);
          expect(
            Result.isFailure(yield* Effect.result(noResolver.adapter.locate!({ runId: "run_1" }))),
          ).toBe(true);

          // 2. Unbound adapter WITH ownerResolver returning foreign owner (Bob) fails closed.
          const foreignResolver = yield* PairedNodeRuntimeAdapterLayer.makeWith({
            ownerResolver: () => Effect.succeed("usr_bob"),
          });
          expect(
            Result.isFailure(yield* Effect.result(foreignResolver.adapter.stop({ resourceId }))),
          ).toBe(true);

          // 3. Unbound adapter WITH authoritative ownerResolver returning Alice succeeds and forwards
          //    secretEnv + daemonRecoveryBoot on recover().
          const resolved = yield* PairedNodeRuntimeAdapterLayer.makeWith({
            ownerResolver: ({ runId, resourceId: rid }) =>
              Effect.succeed(
                runId === "run_alice_owned" || rid === resourceId ? "usr_alice" : undefined,
              ),
          });
          expect(yield* resolved.adapter.inspect!({ resourceId })).toEqual({ state: "running" });
          expect((yield* resolved.adapter.locate!({ runId: "run_alice_owned" }))?.resourceId).toBe(
            resourceId,
          );
          expect(
            yield* resolved.adapter.recover!({
              runId: "run_alice_owned",
              resourceId,
              secretEnv: { SEALANT_CAPTURE_TOKEN: "tok_secret" },
              daemonRecoveryBoot: true,
            }),
          ).toEqual({ outcome: "restarted" });
          expect(recoveredSecretEnv).toEqual({ SEALANT_CAPTURE_TOKEN: "tok_secret" });
          expect(recoveredBoot).toBe(true);
          expect((yield* resolved.adapter.stop({ resourceId })).outcome).toBe("stopped");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.live(
    "applies preservation policy on post-start hook failure: cleans up git workspaces, retains capture workspaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const stoppedResources: Array<string> = [];
          let launchSeq = 0;
          const { node } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            capabilities: dockerOnlyCaps,
            onFrame: (frame, push) => {
              if (frame.kind !== "rpc-request") return;
              const req = decodeRpcReq(decodeJsonPayload(frame.payload));
              if (req.method === "launch") {
                launchSeq += 1;
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({
                    ok: true,
                    result: {
                      resourceId: `ctr_fail_${launchSeq}`,
                      reference: ociPublication.image.digestReference,
                      status: "ready",
                    },
                  }),
                });
              } else if (req.method === "stop") {
                const rid = req.params?.["resourceId"];
                if (typeof rid === "string") stoppedResources.push(rid);
                push({
                  kind: "rpc-response",
                  streamId: frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
                });
              }
            },
          });

          const paired = yield* PairedNodeRuntimeAdapter;
          const aliceAdapter = paired.forOwner("usr_alice");

          // 1. Git-sourced workspace: onStarted failure triggers remote stop cleanup.
          const gitFailed = yield* Effect.result(
            aliceAdapter.launch(
              {
                runId: "run_git_fail",
                blueprint: makeBlueprint(node.id),
                publication: ociPublication,
              },
              {
                onStarted: () =>
                  Effect.fail(
                    new LaunchHookError({
                      message: "db write failed",
                      cause: new Error("db write failed"),
                    }),
                  ),
              },
            ),
          );
          expect(Result.isFailure(gitFailed)).toBe(true);
          expect(stoppedResources).toEqual(["ctr_fail_1"]);

          // 2. Capture-sourced workspace: onStarted failure retains remote executor (LaunchRetainedError)
          //    and does NOT call remote stop!
          const captureFailed = yield* Effect.result(
            aliceAdapter.launch(
              {
                runId: "run_capture_fail",
                blueprint: makeBlueprint(node.id, { captureSource: true }),
                publication: ociPublication,
              },
              {
                onStarted: () =>
                  Effect.fail(
                    new LaunchHookError({
                      message: "db write failed",
                      cause: new Error("db write failed"),
                    }),
                  ),
              },
            ),
          );
          expect(Result.isFailure(captureFailed)).toBe(true);
          if (Result.isFailure(captureFailed)) {
            expect(captureFailed.failure.cause).toBeInstanceOf(LaunchRetainedError);
          }
          expect(stoppedResources).toEqual(["ctr_fail_1"]);

          // 3. Git-sourced workspace: onReady failure runs failLaunch/cleanup EXACTLY ONCE (no duplicate).
          const readyFailed = yield* Effect.result(
            aliceAdapter.launch(
              {
                runId: "run_ready_fail",
                blueprint: makeBlueprint(node.id),
                publication: ociPublication,
              },
              {
                onReady: () =>
                  Effect.fail(
                    new LaunchHookError({
                      message: "ready hook failed",
                      cause: new Error("ready hook failed"),
                    }),
                  ),
              },
            ),
          );
          expect(Result.isFailure(readyFailed)).toBe(true);
          expect(stoppedResources).toEqual(["ctr_fail_1", "ctr_fail_3"]);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.live("nodeStreamToDuplex settles in-flight _write callback exactly once on scope close", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      const incoming = yield* Queue.bounded<Uint8Array>(4);
      const mockStream: NodeMultiplexedStream = {
        nodeId: "node_duplex",
        streamId: 7,
        kind: "control",
        incoming,
        write: () => Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never)),
        close: () => Effect.void,
      };

      const streamScope = yield* Scope.make();
      const duplex = yield* nodeStreamToDuplex(mockStream).pipe(
        Effect.provideService(Scope.Scope, streamScope),
      );
      // Attach an error listener so Node's EventEmitter does not throw on destroy(err).
      duplex.on("error", () => {});

      const callbackResults: Array<Error | null | undefined> = [];
      const callbackDone = yield* Deferred.make<void>();
      duplex.write(new Uint8Array([1, 2, 3]), (err) => {
        callbackResults.push(err);
        Deferred.doneUnsafe(callbackDone, Exit.void);
      });

      // Wait until the underlying Effect write fiber is actually suspended inside stream.write.
      yield* Deferred.await(writeStarted);

      // Interrupt the scope mid-write: _write's callback must still settle exactly once!
      yield* Scope.close(streamScope, Exit.void);
      yield* Deferred.await(callbackDone).pipe(Effect.timeout(Duration.seconds(2)));
      yield* Effect.sleep(Duration.millis(20));

      expect(callbackResults).toHaveLength(1);
      expect(callbackResults[0]).toBeInstanceOf(Error);
    }),
  );

  it.live(
    "allows organization-scoped node launches only when nodeOrganizationId matches and preserves personal isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { node: orgNode } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            scope: "organization",
            organizationId: "org_team",
            capabilities: dockerOnlyCaps,
            onFrame: (frame, push) => {
              if (frame.kind === "rpc-request") {
                const req = decodeRpcReq(decodeJsonPayload(frame.payload));
                if (req.method === "launch") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        resourceId: "ctr_org_1",
                        reference: ociPublication.image.digestReference,
                        status: "ready",
                      },
                    }),
                  });
                } else if (req.method === "stop") {
                  push({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
                  });
                }
              }
            },
          });

          const { node: personalNode } = yield* pairAndConnect({
            ownerUserId: "usr_alice",
            scope: "personal",
            organizationId: "org_team",
            capabilities: dockerOnlyCaps,
            onFrame: () => {},
          });

          const paired = yield* PairedNodeRuntimeAdapter;
          const bobAdapter = paired.forOwner("usr_bob");

          // Bob without nodeOrganizationId is refused on orgNode.
          const missingOrg = yield* Effect.result(
            bobAdapter.launch({
              runId: "run_org_missing",
              blueprint: makeBlueprint(orgNode.id),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(missingOrg)).toBe(true);

          // Bob with wrong nodeOrganizationId is refused on orgNode.
          const wrongOrg = yield* Effect.result(
            bobAdapter.launch({
              runId: "run_org_wrong",
              blueprint: makeBlueprint(orgNode.id, { nodeOrganizationId: "org_other" }),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(wrongOrg)).toBe(true);

          // Bob with matching nodeOrganizationId is still refused on Alice's personal node.
          const personalBlocked = yield* Effect.result(
            bobAdapter.launch({
              runId: "run_personal_blocked",
              blueprint: makeBlueprint(personalNode.id, { nodeOrganizationId: "org_team" }),
              publication: ociPublication,
            }),
          );
          expect(Result.isFailure(personalBlocked)).toBe(true);

          // Bob with matching nodeOrganizationId succeeds on Alice's org-scoped node.
          const launched = yield* bobAdapter.launch({
            runId: "run_org_ok",
            blueprint: makeBlueprint(orgNode.id, { nodeOrganizationId: "org_team" }),
            publication: ociPublication,
          });
          expect(launched.resourceId).toBe(formatPairedNodeResourceId(orgNode.id, "ctr_org_1"));
          yield* bobAdapter.stop({ resourceId: launched.resourceId });
        }),
      ).pipe(
        Effect.provide(
          makeTestLayer(({ runId, resourceId }) =>
            Effect.succeed(
              runId === "run_org_ok" || resourceId?.endsWith(":ctr_org_1") ? "usr_bob" : undefined,
            ),
          ),
        ),
      ),
  );
});
