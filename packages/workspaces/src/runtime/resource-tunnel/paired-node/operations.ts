import { randomUUID } from "node:crypto";

import type { CredentialCipherService } from "@sealant/credentials";
import type { ComputeNodeTunnel } from "@sealant/db";
import { Effect, Exit } from "effect";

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
  readonly inFlightPreparesMutable: Set<string>;
  readonly assertOwner: (
    nodeId: string,
    ownerUserId: string,
  ) => Effect.Effect<void, PairedNodeResourceTunnelError>;
  readonly toStatus: (row: ComputeNodeTunnel) => Effect.Effect<PairedNodeResourceTunnelStatus>;
  readonly withRunLock: <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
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

/**
 * Prepares (or idempotently updates) a paired-node resource tunnel:
 * - Persists the durable `preparing` row with immutable `(runId, nodeId, workspaceId, streamId)`
 *   BEFORE any Docker or paired-PC mutation so crashes/cancellations can never orphan gateways.
 * - Any failure/interruption after host mutation transitions the row to `teardown_pending` and
 *   settles BOTH Docker gateway removal and PC teardown durably.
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
          const opened = yield* unsealTunnelRowKeys({ cipher: deps.cipher, row: existing });
          const ensured = yield* deps.gatewayController.ensureGateway({
            runId: existing.runId,
            nodeId: existing.nodeId,
            ownerUserId: existing.ownerUserId,
            workspaceId: existing.workspaceId,
            reservationId: existing.reservationId,
            keyGeneration: existing.keyGeneration,
            gatewayPrivateKey: opened.gateway.privateKey,
            gatewayPublicKey: existing.gatewayPublicKey,
            clientPublicKey: existing.clientPublicKey,
            reachSubnet: existing.reachSubnet,
            aliases: validatedInputAliases ?? existing.aliasesJson,
            gateway: validatedInputGateway ?? {
              host: existing.gatewayHost,
              port: existing.gatewayPort,
            },
            replaceOnRekey: false,
          });
          const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
            runId: existing.runId,
            nodeId: existing.nodeId,
            streamId: existing.streamId,
            keyGeneration: existing.keyGeneration,
            gatewayPublicKey: existing.gatewayPublicKey,
            clientPublicKey: existing.clientPublicKey,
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
            yield* deps.revokeNode(input.nodeId);
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Compute node was revoked while preparing its resource tunnel.",
            });
          }
          const updated =
            (yield* deps.tunnelsRepo
              .updateActiveConfig({
                runId: existing.runId,
                aliases: ensured.aliases,
                gatewayHost: ensured.gateway.host,
                gatewayPort: ensured.gateway.port,
                now: yield* deps.currentDate,
              })
              .pipe(Effect.mapError(mapStorageError))) ?? existing;
          yield* deps.ensureCarrierForRow(updated);
          return {
            status: yield* deps.toStatus(updated),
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

        // Persist the `preparing` row with immutable gateway identity BEFORE any host/PC mutation
        // so crashes or cancellations can always find and clean up both sides durably.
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
            gatewayHost: validatedInputGateway?.host ?? "127.0.0.1",
            gatewayPort: validatedInputGateway?.port ?? 61_512,
            gatewayPublicKey: initialKeys.gateway.publicKey,
            clientPublicKey: initialKeys.peer.publicKey,
            sealedKeys: initialKeys.sealedKeys,
            now: yield* deps.currentDate,
          })
          .pipe(Effect.mapError(mapStorageError));

        let committed = false;
        let hostMutated = false;
        let peerContacted = false;
        deps.inFlightPreparesMutable.add(input.runId);

        const rollbackPrepare = Effect.gen(function* () {
          yield* deps.carrier.release(input.runId).pipe(Effect.ignore);
          if (!hostMutated && !peerContacted) {
            yield* deps.tunnelsRepo.abortPrepare(input.runId).pipe(Effect.ignore);
            return;
          }
          // Transition the preparing row to `teardown_pending` and settle BOTH sides; if either
          // Docker removal or PC teardown is temporarily unavailable, the durable row stays
          // `teardown_pending` until resync/reconnect finishes cleanup.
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
          const ensured = yield* deps.gatewayController.ensureGateway({
            runId: input.runId,
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            workspaceId,
            reservationId,
            keyGeneration: 1,
            gatewayPrivateKey: initialKeys.gateway.privateKey,
            gatewayPublicKey: initialKeys.gateway.publicKey,
            clientPublicKey: initialKeys.peer.publicKey,
            ...(validatedInputSubnet === undefined ? {} : { reachSubnet: validatedInputSubnet }),
            ...(validatedInputAliases === undefined ? {} : { aliases: validatedInputAliases }),
            ...(validatedInputGateway === undefined ? {} : { gateway: validatedInputGateway }),
            replaceOnRekey: false,
          });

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
            Effect.sync(() => {
              deps.inFlightPreparesMutable.delete(input.runId);
            }).pipe(
              Effect.andThen(!committed || Exit.isFailure(exit) ? rollbackPrepare : Effect.void),
            ),
          ),
        );
      }),
    ),
  );

/**
 * Rotates WireGuard keys atomically across BOTH the server-side Docker gateway (`replaceOnRekey:
 * true`) and the paired PC, retaining pending keys in Postgres so a lost ack retries idempotently.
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
            message: "Resource tunnel does not belong to the acting owner.",
          });
        }

        let stagedRow = existing;
        if (stagedRow.pendingKeyGeneration === null) {
          const nextGeneration = existing.keyGeneration + 1;
          const generated = yield* generateAndSealTunnelKeys({
            cipher: deps.cipher,
            runId: existing.runId,
            nodeId: existing.nodeId,
            ownerUserId: existing.ownerUserId,
            reservationId: existing.reservationId,
            streamId: existing.streamId,
            keyGeneration: nextGeneration,
            reachSubnet: existing.reachSubnet,
          });
          const persisted = yield* deps.tunnelsRepo
            .stagePendingRotation({
              runId: existing.runId,
              nodeId: existing.nodeId,
              ownerUserId: existing.ownerUserId,
              expectedKeyGeneration: existing.keyGeneration,
              pendingKeyGeneration: nextGeneration,
              pendingGatewayPublicKey: generated.gateway.publicKey,
              pendingClientPublicKey: generated.peer.publicKey,
              pendingSealedKeys: generated.sealedKeys,
              now: yield* deps.currentDate,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (persisted === null) {
            return yield* new PairedNodeResourceTunnelError({
              code: "not-found",
              message: `No active resource tunnel found for run '${input.runId}'.`,
            });
          }
          stagedRow = persisted;
        }

        const pendingKeys = yield* unsealTunnelRowKeys({
          cipher: deps.cipher,
          row: stagedRow,
          pending: true,
        });
        const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
          runId: stagedRow.runId,
          nodeId: stagedRow.nodeId,
          streamId: stagedRow.streamId,
          keyGeneration: pendingKeys.keyGeneration,
          gatewayPublicKey: pendingKeys.gateway.publicKey,
          clientPublicKey: pendingKeys.peer.publicKey,
          clientPrivateKey: pendingKeys.peer.privateKey,
          reachSubnet: stagedRow.reachSubnet,
          aliases: stagedRow.aliasesJson,
        }).pipe(Effect.mapError(mapPolicyError));

        // 1. Replace/rekey and verify the authoritative server-side gateway FIRST.
        yield* deps.gatewayController.ensureGateway({
          runId: stagedRow.runId,
          nodeId: stagedRow.nodeId,
          ownerUserId: stagedRow.ownerUserId,
          workspaceId: stagedRow.workspaceId,
          reservationId: stagedRow.reservationId,
          keyGeneration: pendingKeys.keyGeneration,
          gatewayPrivateKey: pendingKeys.gateway.privateKey,
          gatewayPublicKey: pendingKeys.gateway.publicKey,
          clientPublicKey: pendingKeys.peer.publicKey,
          reachSubnet: stagedRow.reachSubnet,
          aliases: stagedRow.aliasesJson,
          gateway: { host: stagedRow.gatewayHost, port: stagedRow.gatewayPort },
          replaceOnRekey: true,
        });

        // 2. Push and verify the new generation on the paired PC before committing.
        if (input.pushToNode !== false) {
          yield* pushConfigureTunnelRpc({
            wssClient: deps.wssClient,
            ownerUserId: input.ownerUserId,
            peerConfig,
          });
        }

        if (wasRevoked()) {
          yield* deps.revokeNode(input.nodeId);
          return yield* new PairedNodeResourceTunnelError({
            code: "unauthorized",
            message: "Compute node was revoked during tunnel key rotation.",
          });
        }

        // 3. Both sides applied and verified -> atomically commit the new generation.
        const committed = yield* deps.tunnelsRepo
          .commitPendingRotation({
            runId: stagedRow.runId,
            expectedPendingKeyGeneration: pendingKeys.keyGeneration,
            now: yield* deps.currentDate,
          })
          .pipe(Effect.mapError(mapStorageError));
        if (committed === null) {
          return yield* new PairedNodeResourceTunnelError({
            code: "not-found",
            message: `Resource tunnel '${input.runId}' was closed before key rotation committed.`,
          });
        }

        yield* deps.ensureCarrierForRow(committed);
        return yield* deps.toStatus(committed);
      }),
    ),
  );

/**
 * Re-applies live resource links (`desiredAttachments`) to every active paired-node gateway
 * belonging to `workspaceId` and updates the paired PC's alias list if online.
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
            const opened = yield* unsealTunnelRowKeys({ cipher: deps.cipher, row: current });
            const ensured = yield* deps.gatewayController.ensureGateway({
              runId: current.runId,
              nodeId: current.nodeId,
              ownerUserId: current.ownerUserId,
              workspaceId: current.workspaceId,
              reservationId: current.reservationId,
              keyGeneration: current.keyGeneration,
              gatewayPrivateKey: opened.gateway.privateKey,
              gatewayPublicKey: current.gatewayPublicKey,
              clientPublicKey: current.clientPublicKey,
              reachSubnet: current.reachSubnet,
              gateway: { host: current.gatewayHost, port: current.gatewayPort },
              replaceOnRekey: false,
            });
            const aliasesChanged =
              ensured.aliases.length !== current.aliasesJson.length ||
              ensured.aliases.some((alias, idx) => current.aliasesJson[idx] !== alias);
            const endpointChanged =
              ensured.gateway.host !== current.gatewayHost ||
              ensured.gateway.port !== current.gatewayPort;
            if (aliasesChanged || endpointChanged) {
              const updated = yield* deps.tunnelsRepo.updateActiveConfig({
                runId: current.runId,
                aliases: ensured.aliases,
                gatewayHost: ensured.gateway.host,
                gatewayPort: ensured.gateway.port,
                now: yield* deps.currentDate,
              });
              if (updated !== null && endpointChanged) {
                yield* deps.ensureCarrierForRow(updated);
              }
            }
            if (aliasesChanged && (yield* deps.wssClient.isConnected(current.nodeId))) {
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
              yield* pushConfigureTunnelRpc({
                wssClient: deps.wssClient,
                ownerUserId: current.ownerUserId,
                peerConfig,
              }).pipe(Effect.ignore);
            }
            refreshed += 1;
          }),
        )
        .pipe(Effect.ignore);
    }
    return refreshed;
  });
