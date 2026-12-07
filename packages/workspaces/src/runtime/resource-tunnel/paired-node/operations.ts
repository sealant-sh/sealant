import { randomUUID } from "node:crypto";

import type { CredentialCipherService } from "@sealant/credentials";
import type { ComputeNodeTunnel } from "@sealant/db";
import { Effect, Exit, Result } from "effect";

import { NodeOwnershipError } from "../../../nodes/index.js";
import { sealTunnelKeyPairs } from "../crypto.js";
import { buildPairedNodeLocalGatewayConfig } from "../local-gateway.js";
import {
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
} from "../network-policy.js";
import {
  buildTunnelSealContext,
  generateAndSealTunnelKeys,
  unsealTunnelRowKeys,
} from "./custody.js";
import { settleTeardownRow, type PairedNodeTunnelReconcilerDeps } from "./reconcile.js";
import { pushConfigureTunnelRpc } from "./rpc.js";
import {
  PairedNodeResourceTunnelError,
  type PairedNodeResourceTunnelStatus,
  type PreparedPairedNodeResourceTunnel,
  type PreparePairedNodeResourceTunnelInput,
} from "./service.js";

export interface TunnelOperationDeps extends PairedNodeTunnelReconcilerDeps {
  readonly cipher: CredentialCipherService;
  readonly assertOwner: (
    nodeId: string,
    ownerUserId: string,
  ) => Effect.Effect<void, PairedNodeResourceTunnelError>;
  readonly toStatus: (row: ComputeNodeTunnel) => Effect.Effect<PairedNodeResourceTunnelStatus>;
  readonly trackRevocation: <A, E, R>(
    nodeId: string,
    run: (wasRevoked: () => boolean) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

const mapStorageError = () =>
  new PairedNodeResourceTunnelError({
    code: "storage-failed",
    message: "Failed to persist paired-node resource tunnel custody state.",
  });

const mapPolicyError = (error: { readonly message: string }) =>
  new PairedNodeResourceTunnelError({
    code: "invalid-policy",
    message: error.message,
  });

const isForeignGatewayHost = (controllerHostId: string | undefined, rowHostId: string): boolean =>
  controllerHostId !== undefined && controllerHostId !== rowHostId;

const aliasesEqual = (
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean => {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (a.length !== b.length) return false;
  return a.every((alias, idx) => b[idx] === alias);
};

/**
 * Resumes a staged pending key rotation for `current` (caller must hold `withRunLock(current.runId)`).
 * Ensures the server gateway with `replaceOnRekey: true` (healing any interruption between old
 * container removal and new startup), pushes `resource-tunnel.configure` with the pending generation
 * and latest aliases to the connected PC, and commits ONLY on verified ack.
 */
const resumePendingRotationLocked = (
  deps: TunnelOperationDeps,
  current: ComputeNodeTunnel,
): Effect.Effect<ComputeNodeTunnel | undefined> =>
  Effect.gen(function* () {
    if (current.state !== "active" || current.pendingKeyGeneration === null) {
      return undefined;
    }
    if (isForeignGatewayHost(deps.gatewayController.gatewayHostId, current.gatewayHostId)) {
      return undefined;
    }
    if (!(yield* deps.wssClient.isConnected(current.nodeId))) {
      return undefined;
    }
    const pendingKeys = yield* unsealTunnelRowKeys({
      cipher: deps.cipher,
      row: current,
      pending: true,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (pendingKeys === undefined) return undefined;

    const ensuredResult = yield* Effect.result(
      Effect.uninterruptible(
        deps.gatewayController.ensureGateway({
          runId: current.runId,
          nodeId: current.nodeId,
          ownerUserId: current.ownerUserId,
          workspaceId: current.workspaceId,
          reservationId: current.reservationId,
          gatewayHostId: current.gatewayHostId,
          keyGeneration: pendingKeys.keyGeneration,
          gatewayPrivateKey: pendingKeys.gateway.privateKey,
          gatewayPublicKey: pendingKeys.gateway.publicKey,
          clientPublicKey: pendingKeys.peer.publicKey,
          reachSubnet: current.reachSubnet,
          gateway: { host: current.gatewayHost, port: current.gatewayPort },
          replaceOnRekey: true,
        }),
      ),
    );
    if (Result.isFailure(ensuredResult)) return undefined;
    const ensured = ensuredResult.success;

    const peerConfigResult = yield* Effect.result(
      buildPairedNodeLocalGatewayConfig({
        runId: current.runId,
        nodeId: current.nodeId,
        streamId: current.streamId,
        keyGeneration: pendingKeys.keyGeneration,
        gatewayPublicKey: pendingKeys.gateway.publicKey,
        clientPublicKey: pendingKeys.peer.publicKey,
        clientPrivateKey: pendingKeys.peer.privateKey,
        reachSubnet: ensured.reachSubnet,
        aliases: ensured.aliases,
      }),
    );
    if (Result.isFailure(peerConfigResult)) return undefined;

    const pushResult = yield* Effect.result(
      pushConfigureTunnelRpc({
        wssClient: deps.wssClient,
        ownerUserId: current.ownerUserId,
        peerConfig: peerConfigResult.success,
      }),
    );
    if (Result.isFailure(pushResult)) return undefined;

    const now = yield* deps.currentDate;
    const committed = yield* deps.tunnelsRepo
      .commitPendingRotation({
        runId: current.runId,
        expectedPendingKeyGeneration: pendingKeys.keyGeneration,
        peerAckedAliases: ensured.aliases,
        now,
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (committed === null) return undefined;

    const aliasesChanged = !aliasesEqual(committed.aliasesJson, ensured.aliases);
    const endpointChanged =
      ensured.gateway.host !== committed.gatewayHost ||
      ensured.gateway.port !== committed.gatewayPort;
    if (aliasesChanged || endpointChanged) {
      const updated = yield* deps.tunnelsRepo
        .updateActiveConfig({
          runId: committed.runId,
          aliases: ensured.aliases,
          gatewayHost: ensured.gateway.host,
          gatewayPort: ensured.gateway.port,
          now,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return updated ?? committed;
    }
    return committed;
  });

/**
 * Prepares (or idempotently updates) a paired-node resource tunnel:
 * - Allocates a collision-free host UDP port in Postgres and persists the durable `preparing` row
 *   with an expiring lease and immutable `(runId, nodeId, workspaceId, streamId)` BEFORE any
 *   Docker or paired-PC mutation so crashes/cancellations can never orphan gateways or collide ports.
 * - Any failure/interruption after host mutation transitions the row to `teardown_pending` and
 *   settles BOTH Docker gateway removal and PC teardown durably under the per-run lock.
 */
export const prepareTunnelOperation = (
  deps: TunnelOperationDeps,
  input: PreparePairedNodeResourceTunnelInput,
): Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError> =>
  deps.withRunLock(
    input.runId,
    deps.trackRevocation(input.nodeId, (wasRevoked) =>
      Effect.gen(function* () {
        yield* deps.assertOwner(input.nodeId, input.ownerUserId);
        const validatedInputSubnet =
          input.reachSubnet === undefined
            ? undefined
            : (yield* validateReachSubnet(input.reachSubnet).pipe(Effect.mapError(mapPolicyError)))
                .cidr;
        const validatedInputAliases =
          input.aliases === undefined
            ? undefined
            : yield* validateResourceAliases(input.aliases).pipe(Effect.mapError(mapPolicyError));
        const validatedInputGateway =
          input.gateway === undefined
            ? undefined
            : yield* validateGatewayRelayEndpoint(input.gateway).pipe(
                Effect.mapError(mapPolicyError),
              );

        const existing = yield* deps.tunnelsRepo
          .getByRunId(input.runId)
          .pipe(Effect.mapError(mapStorageError));

        if (existing !== undefined) {
          if (existing.state !== "active") {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: `Resource tunnel for run '${input.runId}' is in state '${existing.state}' and cannot be reused.`,
            });
          }
          if (
            existing.nodeId !== input.nodeId ||
            existing.ownerUserId !== input.ownerUserId ||
            (validatedInputSubnet !== undefined && existing.reachSubnet !== validatedInputSubnet)
          ) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: `Resource tunnel for run '${input.runId}' is already bound to a different node, owner, or subnet.`,
            });
          }
          if (isForeignGatewayHost(deps.gatewayController.gatewayHostId, existing.gatewayHostId)) {
            return yield* new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Resource gateway belongs to a different gateway host.",
            });
          }
          // If an earlier key rotation is still pending, resume it FIRST and NEVER fall back to
          // ensuring the gateway with the previous generation if the rotation cannot finish!
          let currentRow = existing;
          if (existing.pendingKeyGeneration !== null) {
            const resumed = yield* resumePendingRotationLocked(deps, existing);
            if (resumed === undefined) {
              return yield* new PairedNodeResourceTunnelError({
                code: "configure-failed",
                message:
                  "Pending resource tunnel key rotation could not complete; refusing to fall back to the previous key generation.",
              });
            }
            currentRow = resumed;
          }
          const opened = yield* unsealTunnelRowKeys({ cipher: deps.cipher, row: currentRow });
          const ensured = yield* Effect.uninterruptible(
            deps.gatewayController.ensureGateway({
              runId: currentRow.runId,
              nodeId: currentRow.nodeId,
              ownerUserId: currentRow.ownerUserId,
              workspaceId: currentRow.workspaceId,
              reservationId: currentRow.reservationId,
              gatewayHostId: currentRow.gatewayHostId,
              keyGeneration: currentRow.keyGeneration,
              gatewayPrivateKey: opened.gateway.privateKey,
              gatewayPublicKey: currentRow.gatewayPublicKey,
              clientPublicKey: currentRow.clientPublicKey,
              reachSubnet: currentRow.reachSubnet,
              // Omit stale stored aliases so `docker-gateway` always derives & validates fresh links.
              ...(validatedInputAliases === undefined ? {} : { aliases: validatedInputAliases }),
              gateway: validatedInputGateway ?? {
                host: currentRow.gatewayHost,
                port: currentRow.gatewayPort,
              },
              replaceOnRekey: false,
            }),
          );
          const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
            runId: currentRow.runId,
            nodeId: currentRow.nodeId,
            streamId: currentRow.streamId,
            keyGeneration: currentRow.keyGeneration,
            gatewayPublicKey: currentRow.gatewayPublicKey,
            clientPublicKey: currentRow.clientPublicKey,
            clientPrivateKey: opened.peer.privateKey,
            reachSubnet: ensured.reachSubnet,
            aliases: ensured.aliases,
          }).pipe(Effect.mapError(mapPolicyError));

          if (input.pushToNode !== false) {
            yield* pushConfigureTunnelRpc({
              wssClient: deps.wssClient,
              ownerUserId: input.ownerUserId,
              peerConfig,
            });
          }
          if (wasRevoked()) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Compute node was revoked while preparing its resource tunnel.",
            });
          }
          const now = yield* deps.currentDate;
          const updated =
            (yield* deps.tunnelsRepo
              .updateActiveConfig({
                runId: currentRow.runId,
                aliases: ensured.aliases,
                gatewayHost: ensured.gateway.host,
                gatewayPort: ensured.gateway.port,
                now,
              })
              .pipe(Effect.mapError(mapStorageError))) ?? currentRow;
          const finalRow =
            input.pushToNode === false
              ? updated
              : ((yield* deps.tunnelsRepo
                  .markPeerAliasesAcked({
                    runId: updated.runId,
                    aliases: ensured.aliases,
                    now,
                  })
                  .pipe(Effect.mapError(mapStorageError))) ?? updated);
          yield* deps.ensureCarrierForRow(finalRow);
          return {
            status: yield* deps.toStatus(finalRow),
            gatewayPrivateKey: opened.gateway.privateKey,
            peerConfig,
          } satisfies PreparedPairedNodeResourceTunnel;
        }

        // Reserve a collision-free streamId directly on the authoritative WSS hub.
        const streamId = yield* deps.wssClient
          .reserveResourceTunnelStreamId({
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
          })
          .pipe(
            Effect.mapError((error) =>
              error instanceof NodeOwnershipError
                ? new PairedNodeResourceTunnelError({
                    code: "unauthorized",
                    message: "Compute node is not owned by the acting owner or is revoked.",
                  })
                : new PairedNodeResourceTunnelError({
                    code: "offline",
                    message: "Compute node is offline.",
                  }),
            ),
          );

        const reservationId = randomUUID();
        const workspaceId = input.workspaceId ?? input.runId;
        const provisionalSubnet = validatedInputSubnet ?? "10.255.255.0/27";
        const initialKeys = yield* generateAndSealTunnelKeys({
          cipher: deps.cipher,
          runId: input.runId,
          nodeId: input.nodeId,
          ownerUserId: input.ownerUserId,
          reservationId,
          streamId,
          keyGeneration: 1,
          reachSubnet: provisionalSubnet,
        });

        const gatewayHostId = deps.gatewayController.gatewayHostId ?? "default";
        const gatewayHost =
          validatedInputGateway?.host ?? deps.gatewayController.relayHost ?? "127.0.0.1";

        // Allocate a collision-free UDP listen port and persist the `preparing` row with an
        // expiring lease BEFORE any Docker or paired-PC mutation.
        let preparingRow = yield* deps.tunnelsRepo
          .createPreparing({
            runId: input.runId,
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            workspaceId,
            reservationId,
            streamId,
            keyGeneration: 1,
            reachSubnet: provisionalSubnet,
            aliases: validatedInputAliases ?? [],
            gatewayHostId,
            gatewayHost,
            ...(validatedInputGateway?.port === undefined
              ? {}
              : { gatewayPort: validatedInputGateway.port }),
            gatewayPublicKey: initialKeys.gateway.publicKey,
            clientPublicKey: initialKeys.peer.publicKey,
            sealedKeys: initialKeys.sealedKeys,
            now: yield* deps.currentDate,
          })
          .pipe(Effect.mapError(mapStorageError));

        let committed = false;
        let hostMutated = false;
        let peerContacted = false;

        const rollbackPrepare = Effect.gen(function* () {
          yield* deps.carrier.release(input.runId).pipe(Effect.ignore);
          if (!hostMutated && !peerContacted) {
            yield* deps.tunnelsRepo.abortPrepare(input.runId).pipe(Effect.ignore);
            return;
          }
          // Transition the preparing row to `teardown_pending` and settle BOTH sides while STILL
          // holding `withRunLock(input.runId)` so gateway removal never races with revocation.
          const pendingRow = yield* deps.tunnelsRepo
            .markTeardownPending({
              runId: input.runId,
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              now: yield* deps.currentDate,
            })
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (pendingRow !== null) {
            yield* settleTeardownRow(deps, pendingRow, {
              notifyNode: peerContacted,
            }).pipe(Effect.ignore);
          }
        });

        return yield* Effect.gen(function* () {
          hostMutated = true;
          const ensured = yield* Effect.uninterruptible(
            deps.gatewayController.ensureGateway({
              runId: input.runId,
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              workspaceId,
              reservationId,
              gatewayHostId: preparingRow.gatewayHostId,
              keyGeneration: 1,
              gatewayPrivateKey: initialKeys.gateway.privateKey,
              gatewayPublicKey: initialKeys.gateway.publicKey,
              clientPublicKey: initialKeys.peer.publicKey,
              ...(validatedInputSubnet === undefined ? {} : { reachSubnet: validatedInputSubnet }),
              ...(validatedInputAliases === undefined ? {} : { aliases: validatedInputAliases }),
              gateway: { host: preparingRow.gatewayHost, port: preparingRow.gatewayPort },
              replaceOnRekey: false,
            }),
          );

          const finalSealedKeys =
            ensured.reachSubnet === provisionalSubnet
              ? initialKeys.sealedKeys
              : yield* sealTunnelKeyPairs({
                  cipher: deps.cipher,
                  context: buildTunnelSealContext({
                    runId: input.runId,
                    nodeId: input.nodeId,
                    ownerUserId: input.ownerUserId,
                    reservationId,
                    streamId,
                    keyGeneration: 1,
                    reachSubnet: ensured.reachSubnet,
                    gatewayPublicKey: initialKeys.gateway.publicKey,
                    clientPublicKey: initialKeys.peer.publicKey,
                  }),
                  gateway: initialKeys.gateway,
                  peer: initialKeys.peer,
                }).pipe(
                  Effect.mapError(
                    () =>
                      new PairedNodeResourceTunnelError({
                        code: "key-custody-failed",
                        message: "Failed to seal WireGuard tunnel keypairs.",
                      }),
                  ),
                );

          const updatedPreparing = yield* deps.tunnelsRepo
            .updatePreparingEndpoint({
              runId: input.runId,
              reachSubnet: ensured.reachSubnet,
              aliases: ensured.aliases,
              gatewayHost: ensured.gateway.host,
              gatewayPort: ensured.gateway.port,
              sealedKeys: finalSealedKeys,
              now: yield* deps.currentDate,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (updatedPreparing === null) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Resource tunnel was cancelled or revoked during preparation.",
            });
          }
          preparingRow = updatedPreparing;

          const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
            runId: preparingRow.runId,
            nodeId: preparingRow.nodeId,
            streamId: preparingRow.streamId,
            keyGeneration: 1,
            gatewayPublicKey: preparingRow.gatewayPublicKey,
            clientPublicKey: preparingRow.clientPublicKey,
            clientPrivateKey: initialKeys.peer.privateKey,
            reachSubnet: preparingRow.reachSubnet,
            aliases: preparingRow.aliasesJson,
          }).pipe(Effect.mapError(mapPolicyError));

          yield* deps.ensureCarrierForRow(preparingRow);
          if (input.pushToNode !== false) {
            peerContacted = true;
            yield* pushConfigureTunnelRpc({
              wssClient: deps.wssClient,
              ownerUserId: input.ownerUserId,
              peerConfig,
            });
          }

          if (wasRevoked()) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Compute node was revoked while preparing its resource tunnel.",
            });
          }

          const activeRow = yield* deps.tunnelsRepo
            .commitPrepared({
              runId: preparingRow.runId,
              reachSubnet: ensured.reachSubnet,
              aliases: ensured.aliases,
              peerAckedAliases: input.pushToNode === false ? null : ensured.aliases,
              gatewayHost: ensured.gateway.host,
              gatewayPort: ensured.gateway.port,
              now: yield* deps.currentDate,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (activeRow === null) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Resource tunnel was cancelled or revoked before commit.",
            });
          }
          committed = true;

          return {
            status: yield* deps.toStatus(activeRow),
            gatewayPrivateKey: initialKeys.gateway.privateKey,
            peerConfig,
          } satisfies PreparedPairedNodeResourceTunnel;
        }).pipe(
          Effect.onExit((exit) =>
            !committed || Exit.isFailure(exit) ? rollbackPrepare : Effect.void,
          ),
        );
      }),
    ),
  );

/**
 * Rotates WireGuard keys atomically across BOTH the server-side Docker gateway (`replaceOnRekey:
 * true`) and the paired PC, retaining pending keys in Postgres so a lost ack or offline PC
 * resumes and converges automatically on retry or reconnect.
 */
export const rotateTunnelKeysOperation = (
  deps: TunnelOperationDeps,
  input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly pushToNode?: boolean;
  },
): Effect.Effect<PairedNodeResourceTunnelStatus, PairedNodeResourceTunnelError> =>
  deps.withRunLock(
    input.runId,
    deps.trackRevocation(input.nodeId, (wasRevoked) =>
      Effect.gen(function* () {
        yield* deps.assertOwner(input.nodeId, input.ownerUserId);
        const existing = yield* deps.tunnelsRepo
          .getByRunId(input.runId)
          .pipe(Effect.mapError(mapStorageError));
        if (existing === undefined || existing.state !== "active") {
          return yield* new PairedNodeResourceTunnelError({
            code: "not-found",
            message: `No active resource tunnel found for run '${input.runId}'.`,
          });
        }
        if (existing.nodeId !== input.nodeId || existing.ownerUserId !== input.ownerUserId) {
          return yield* new PairedNodeResourceTunnelError({
            code: "unauthorized",
            message: "Compute node is not owned by the acting owner or is revoked.",
          });
        }
        if (isForeignGatewayHost(deps.gatewayController.gatewayHostId, existing.gatewayHostId)) {
          return yield* new PairedNodeResourceTunnelError({
            code: "gateway-failed",
            message: "Resource gateway belongs to a different gateway host.",
          });
        }

        const now = yield* deps.currentDate;
        let stagedRow = existing;
        if (stagedRow.pendingKeyGeneration === null) {
          const nextGen = existing.keyGeneration + 1;
          const generated = yield* generateAndSealTunnelKeys({
            cipher: deps.cipher,
            runId: existing.runId,
            nodeId: existing.nodeId,
            ownerUserId: existing.ownerUserId,
            reservationId: existing.reservationId,
            streamId: existing.streamId,
            keyGeneration: nextGen,
            reachSubnet: existing.reachSubnet,
          });
          const staged = yield* deps.tunnelsRepo
            .stagePendingRotation({
              runId: existing.runId,
              nodeId: existing.nodeId,
              ownerUserId: existing.ownerUserId,
              expectedKeyGeneration: existing.keyGeneration,
              pendingKeyGeneration: nextGen,
              pendingGatewayPublicKey: generated.gateway.publicKey,
              pendingClientPublicKey: generated.peer.publicKey,
              pendingSealedKeys: generated.sealedKeys,
              now,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (staged === null) {
            return yield* new PairedNodeResourceTunnelError({
              code: "not-found",
              message: `Resource tunnel '${input.runId}' was closed before key rotation began.`,
            });
          }
          stagedRow = staged;
        }

        const pendingKeys = yield* unsealTunnelRowKeys({
          cipher: deps.cipher,
          row: stagedRow,
          pending: true,
        });

        // 1. Replace and verify the server-side WireGuard gateway with the new generation first.
        const ensured = yield* Effect.uninterruptible(
          deps.gatewayController.ensureGateway({
            runId: stagedRow.runId,
            nodeId: stagedRow.nodeId,
            ownerUserId: stagedRow.ownerUserId,
            workspaceId: stagedRow.workspaceId,
            reservationId: stagedRow.reservationId,
            gatewayHostId: stagedRow.gatewayHostId,
            keyGeneration: pendingKeys.keyGeneration,
            gatewayPrivateKey: pendingKeys.gateway.privateKey,
            gatewayPublicKey: pendingKeys.gateway.publicKey,
            clientPublicKey: pendingKeys.peer.publicKey,
            reachSubnet: stagedRow.reachSubnet,
            gateway: { host: stagedRow.gatewayHost, port: stagedRow.gatewayPort },
            replaceOnRekey: true,
          }),
        );

        const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
          runId: stagedRow.runId,
          nodeId: stagedRow.nodeId,
          streamId: stagedRow.streamId,
          keyGeneration: pendingKeys.keyGeneration,
          gatewayPublicKey: pendingKeys.gateway.publicKey,
          clientPublicKey: pendingKeys.peer.publicKey,
          clientPrivateKey: pendingKeys.peer.privateKey,
          reachSubnet: ensured.reachSubnet,
          aliases: ensured.aliases,
        }).pipe(Effect.mapError(mapPolicyError));

        // 2. Push and verify the new generation on the paired PC before committing.
        //    When `pushToNode === false`, keep the pending rotation staged (never commit unacked).
        if (input.pushToNode === false) {
          return yield* deps.toStatus(stagedRow);
        }
        yield* pushConfigureTunnelRpc({
          wssClient: deps.wssClient,
          ownerUserId: input.ownerUserId,
          peerConfig,
        });

        if (wasRevoked()) {
          return yield* new PairedNodeResourceTunnelError({
            code: "unauthorized",
            message: "Compute node was revoked during tunnel key rotation.",
          });
        }

        // 3. Both sides applied and verified -> atomically commit the new generation.
        const commitTime = yield* deps.currentDate;
        const committed = yield* deps.tunnelsRepo
          .commitPendingRotation({
            runId: stagedRow.runId,
            expectedPendingKeyGeneration: pendingKeys.keyGeneration,
            peerAckedAliases: ensured.aliases,
            now: commitTime,
          })
          .pipe(Effect.mapError(mapStorageError));
        if (committed === null) {
          return yield* new PairedNodeResourceTunnelError({
            code: "not-found",
            message: `Resource tunnel '${input.runId}' was closed before key rotation committed.`,
          });
        }
        const finalRow =
          !aliasesEqual(committed.aliasesJson, ensured.aliases) ||
          ensured.gateway.host !== committed.gatewayHost ||
          ensured.gateway.port !== committed.gatewayPort
            ? ((yield* deps.tunnelsRepo
                .updateActiveConfig({
                  runId: committed.runId,
                  aliases: ensured.aliases,
                  gatewayHost: ensured.gateway.host,
                  gatewayPort: ensured.gateway.port,
                  now: commitTime,
                })
                .pipe(Effect.mapError(mapStorageError))) ?? committed)
            : committed;

        yield* deps.ensureCarrierForRow(finalRow);
        return yield* deps.toStatus(finalRow);
      }),
    ),
  );

/**
 * Reconciles one active tunnel toward a connected PC:
 * 1. If a pending key rotation is staged (e.g. PC was offline or interrupted during rekey),
 *    resumes and commits it BEFORE any ordinary refresh.
 * 2. Otherwise, if `peerAckedAliasesJson` lags behind `aliasesJson` (e.g. a link update arrived
 *    while the PC was offline or an earlier configure RPC failed), pushes `resource-tunnel.configure`
 *    and stamps `peerAckedAliasesJson` ONLY on verified ack.
 */
export const syncActiveTunnelToPeerOperation = (
  deps: TunnelOperationDeps,
  row: ComputeNodeTunnel,
): Effect.Effect<void> =>
  deps.withRunLock(
    row.runId,
    Effect.gen(function* () {
      const current = yield* deps.tunnelsRepo
        .getByRunId(row.runId)
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (current === undefined || current.state !== "active") return;
      if (!(yield* deps.wssClient.isConnected(current.nodeId))) return;

      if (current.pendingKeyGeneration !== null) {
        yield* resumePendingRotationLocked(deps, current);
        return;
      }

      if (aliasesEqual(current.peerAckedAliasesJson, current.aliasesJson)) {
        return;
      }

      const opened = yield* unsealTunnelRowKeys({ cipher: deps.cipher, row: current }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (opened === undefined) return;

      const peerConfigResult = yield* Effect.result(
        buildPairedNodeLocalGatewayConfig({
          runId: current.runId,
          nodeId: current.nodeId,
          streamId: current.streamId,
          keyGeneration: current.keyGeneration,
          gatewayPublicKey: current.gatewayPublicKey,
          clientPublicKey: current.clientPublicKey,
          clientPrivateKey: opened.peer.privateKey,
          reachSubnet: current.reachSubnet,
          aliases: current.aliasesJson,
        }),
      );
      if (Result.isFailure(peerConfigResult)) return;

      const pushed = yield* Effect.result(
        pushConfigureTunnelRpc({
          wssClient: deps.wssClient,
          ownerUserId: current.ownerUserId,
          peerConfig: peerConfigResult.success,
        }),
      );
      if (Result.isSuccess(pushed)) {
        yield* deps.tunnelsRepo
          .markPeerAliasesAcked({
            runId: current.runId,
            aliases: current.aliasesJson,
            now: yield* deps.currentDate,
          })
          .pipe(Effect.ignore);
      }
    }),
  );

/**
 * Re-applies live resource links (`desiredAttachments`) to every active paired-node gateway
 * belonging to `workspaceId`, preserving staged pending rotations and only stamping peer-acked
 * aliases once the paired PC explicitly acknowledges `resource-tunnel.configure`.
 */
export const refreshWorkspaceLinksOperation = (
  deps: TunnelOperationDeps,
  workspaceId: string,
): Effect.Effect<number> =>
  Effect.gen(function* () {
    const activeRows = yield* deps.tunnelsRepo
      .listActiveForWorkspace(workspaceId)
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    let refreshed = 0;
    for (const row of activeRows) {
      yield* deps
        .withRunLock(
          row.runId,
          Effect.gen(function* () {
            const current = yield* deps.tunnelsRepo.getByRunId(row.runId);
            if (current === undefined || current.state !== "active") return;
            if (isForeignGatewayHost(deps.gatewayController.gatewayHostId, current.gatewayHostId)) {
              return;
            }

            // Never downgrade a gateway with a staged pending rotation back to its old generation!
            if (current.pendingKeyGeneration !== null) {
              const resumed = yield* resumePendingRotationLocked(deps, current);
              if (resumed !== undefined) {
                yield* deps.ensureCarrierForRow(resumed).pipe(Effect.ignore);
                refreshed += 1;
              }
              return;
            }

            const opened = yield* unsealTunnelRowKeys({ cipher: deps.cipher, row: current });
            const ensured = yield* Effect.uninterruptible(
              deps.gatewayController.ensureGateway({
                runId: current.runId,
                nodeId: current.nodeId,
                ownerUserId: current.ownerUserId,
                workspaceId: current.workspaceId,
                reservationId: current.reservationId,
                gatewayHostId: current.gatewayHostId,
                keyGeneration: current.keyGeneration,
                gatewayPrivateKey: opened.gateway.privateKey,
                gatewayPublicKey: current.gatewayPublicKey,
                clientPublicKey: current.clientPublicKey,
                reachSubnet: current.reachSubnet,
                gateway: { host: current.gatewayHost, port: current.gatewayPort },
                replaceOnRekey: false,
              }),
            );
            const aliasesChanged = !aliasesEqual(current.aliasesJson, ensured.aliases);
            const endpointChanged =
              ensured.gateway.host !== current.gatewayHost ||
              ensured.gateway.port !== current.gatewayPort;
            const now = yield* deps.currentDate;
            if (aliasesChanged || endpointChanged) {
              const updated = yield* deps.tunnelsRepo.updateActiveConfig({
                runId: current.runId,
                aliases: ensured.aliases,
                gatewayHost: ensured.gateway.host,
                gatewayPort: ensured.gateway.port,
                now,
              });
              if (updated !== null && endpointChanged) {
                yield* deps.ensureCarrierForRow(updated);
              }
            }

            // Push to PC whenever `peerAckedAliasesJson` does not match `ensured.aliases`; only
            // stamp `peerAckedAliasesJson` on a verified configure ack so offline/failed pushes
            // automatically converge on reconnect or the next sweep.
            const needsPeerSync = !aliasesEqual(current.peerAckedAliasesJson, ensured.aliases);
            if (needsPeerSync && (yield* deps.wssClient.isConnected(current.nodeId))) {
              const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
                runId: current.runId,
                nodeId: current.nodeId,
                streamId: current.streamId,
                keyGeneration: current.keyGeneration,
                gatewayPublicKey: current.gatewayPublicKey,
                clientPublicKey: current.clientPublicKey,
                clientPrivateKey: opened.peer.privateKey,
                reachSubnet: ensured.reachSubnet,
                aliases: ensured.aliases,
              });
              const pushed = yield* Effect.result(
                pushConfigureTunnelRpc({
                  wssClient: deps.wssClient,
                  ownerUserId: current.ownerUserId,
                  peerConfig,
                }),
              );
              if (Result.isSuccess(pushed)) {
                yield* deps.tunnelsRepo
                  .markPeerAliasesAcked({
                    runId: current.runId,
                    aliases: ensured.aliases,
                    now: yield* deps.currentDate,
                  })
                  .pipe(Effect.ignore);
              }
            }
            refreshed += 1;
          }),
        )
        .pipe(Effect.ignore);
    }
    return refreshed;
  });
