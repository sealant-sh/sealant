import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ComputeNodesRepo, type ComputeNodeRepoError } from "@sealant/db";
import { Clock, Effect, Layer, Redacted } from "effect";

import {
  DEFAULT_NODE_PAIRING_TTL_SECONDS,
  MAX_NODE_PAIRING_TTL_SECONDS,
  NODE_BEARER_TOKEN_PREFIX,
  NODE_PAIRING_CODE_PREFIX,
  NodeAuthRefusedError,
  NodeNotFoundError,
  NodePairingInvalidError,
  NodePairingService,
  NodePairingStoreError,
  type NodePairingServiceShape,
} from "./service.js";

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const mapStoreError = (cause: ComputeNodeRepoError): NodePairingStoreError =>
  new NodePairingStoreError({ message: cause.message, cause });

const normalizeName = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 120) return undefined;
  return trimmed;
};

const clampTtlSeconds = (raw: number | undefined): number => {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_NODE_PAIRING_TTL_SECONDS;
  const whole = Math.floor(raw);
  if (whole < 30) return 30;
  if (whole > MAX_NODE_PAIRING_TTL_SECONDS) return MAX_NODE_PAIRING_TTL_SECONDS;
  return whole;
};

export const make: Effect.Effect<NodePairingService["Service"], never, ComputeNodesRepo> =
  Effect.gen(function* () {
    const repo = yield* ComputeNodesRepo;
    const clock = yield* Clock.Clock;

    const currentDate = Effect.map(clock.currentTimeMillis, (ms) => new Date(ms));

    return NodePairingService.of({
      createPairing: Effect.fn("sealant.node.create_pairing")(function* (input) {
        const name = normalizeName(input.name);
        if (name === undefined) {
          return yield* new NodePairingInvalidError({
            reason: "invalid-name",
            message: "Node name must be between 1 and 120 non-whitespace characters.",
          });
        }
        const scope = input.scope ?? "personal";
        const organizationId = input.organizationId ?? null;
        if (scope === "organization" && (organizationId === null || organizationId.trim() === "")) {
          return yield* new NodePairingInvalidError({
            reason: "invalid-scope",
            message: "Organization-scoped compute nodes require a non-empty organizationId.",
          });
        }
        const now = yield* currentDate;
        const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
        const expiresAt = new Date(now.getTime() + ttlSeconds * 1_000);
        const pairingId = `npair_${randomUUID()}`;
        const rawCode = `${NODE_PAIRING_CODE_PREFIX}${randomBytes(24).toString("base64url")}`;
        const codeHash = sha256Hex(rawCode);

        const created = yield* repo
          .createPairing({
            id: pairingId,
            ownerUserId: input.ownerUserId,
            scope,
            organizationId,
            name,
            codeHash,
            expiresAt,
          })
          .pipe(Effect.mapError(mapStoreError));

        return {
          pairingId: created.id,
          ownerUserId: created.ownerUserId,
          scope: created.scope,
          organizationId: created.organizationId,
          name: created.name,
          code: Redacted.make(rawCode),
          expiresAt: created.expiresAt,
        };
      }),

      exchangePairing: Effect.fn("sealant.node.exchange_pairing")(function* (input) {
        const rawCode = Redacted.value(input.code).trim();
        if (!rawCode.startsWith(NODE_PAIRING_CODE_PREFIX) || rawCode.length < 24) {
          return yield* new NodePairingInvalidError({
            reason: "invalid-code",
            message: "Pairing code is invalid.",
          });
        }
        let nameOverride: string | undefined;
        if (input.name !== undefined) {
          nameOverride = normalizeName(input.name);
          if (nameOverride === undefined) {
            return yield* new NodePairingInvalidError({
              reason: "invalid-name",
              message: "Node name must be between 1 and 120 non-whitespace characters.",
            });
          }
        }

        const now = yield* currentDate;
        const nodeId = `node_${randomUUID()}`;
        const tokenId = `ntok_${randomUUID()}`;
        const rawToken = `${NODE_BEARER_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
        const tokenHash = sha256Hex(rawToken);
        const codeHash = sha256Hex(rawCode);

        const result = yield* repo
          .consumePairingAndCreateNode({
            codeHash,
            nodeId,
            tokenId,
            tokenHash,
            ...(nameOverride === undefined ? {} : { nameOverride }),
            now,
          })
          .pipe(Effect.mapError(mapStoreError));

        if (result.outcome === "not-found") {
          return yield* new NodePairingInvalidError({
            reason: "invalid-code",
            message: "Pairing code is invalid.",
          });
        }
        if (result.outcome === "already-used") {
          return yield* new NodePairingInvalidError({
            reason: "already-used",
            message: "Pairing code has already been used.",
          });
        }
        if (result.outcome === "revoked") {
          return yield* new NodePairingInvalidError({
            reason: "revoked",
            message: "Pairing code has been revoked.",
          });
        }
        if (result.outcome === "expired") {
          return yield* new NodePairingInvalidError({
            reason: "expired",
            message: "Pairing code has expired.",
          });
        }

        return {
          node: result.node,
          tokenId: result.token.id,
          token: Redacted.make(rawToken),
        };
      }),

      authenticateNodeToken: Effect.fn("sealant.node.authenticate_token")(function* (token) {
        const raw = Redacted.value(token).trim();
        if (raw.length === 0) {
          return yield* new NodeAuthRefusedError({
            reason: "missing",
            message: "Compute node bearer token is required.",
          });
        }
        if (!raw.startsWith(NODE_BEARER_TOKEN_PREFIX)) {
          return yield* new NodeAuthRefusedError({
            reason: "invalid",
            message: "Compute node bearer token is invalid or revoked.",
          });
        }
        const now = yield* currentDate;
        const active = yield* repo
          .getActiveTokenByHash({ tokenHash: sha256Hex(raw), now })
          .pipe(Effect.mapError(mapStoreError));
        if (active === undefined) {
          return yield* new NodeAuthRefusedError({
            reason: "invalid",
            message: "Compute node bearer token is invalid or revoked.",
          });
        }

        yield* repo
          .touchTokenLastUsed({ tokenId: active.token.id, at: now })
          .pipe(Effect.mapError(mapStoreError));

        return {
          nodeId: active.node.id,
          ownerUserId: active.node.ownerUserId,
          scope: active.node.scope,
          organizationId: active.node.organizationId,
          tokenId: active.token.id,
          name: active.node.name,
        };
      }),

      assertNodeOwner: Effect.fn("sealant.node.check_owner")(function* (input) {
        const node = yield* repo.getNodeForOwner(input).pipe(Effect.mapError(mapStoreError));
        if (node === undefined || node.revokedAt !== null) {
          return yield* new NodeNotFoundError({
            nodeId: input.nodeId,
            message: `Compute node '${input.nodeId}' was not found.`,
          });
        }
        return node;
      }),

      getNode: Effect.fn("sealant.node.read_node")(function* (input) {
        const node = yield* repo.getNodeForOwner(input).pipe(Effect.mapError(mapStoreError));
        if (node === undefined) {
          return yield* new NodeNotFoundError({
            nodeId: input.nodeId,
            message: `Compute node '${input.nodeId}' was not found.`,
          });
        }
        return node;
      }),

      listNodes: Effect.fn("sealant.node.list_nodes")(function* (ownerUserId, options) {
        return yield* repo
          .listNodesForOwner(ownerUserId, options)
          .pipe(Effect.mapError(mapStoreError));
      }),

      revokeNode: Effect.fn("sealant.node.revoke_node")(function* (input) {
        const at = yield* currentDate;
        const revoked = yield* repo
          .revokeNodeForOwner({
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
            at,
          })
          .pipe(Effect.mapError(mapStoreError));
        if (revoked === null) {
          return yield* new NodeNotFoundError({
            nodeId: input.nodeId,
            message: `Compute node '${input.nodeId}' was not found.`,
          });
        }
        return revoked;
      }),

      revokeAllOwnerNodes: Effect.fn("sealant.node.revoke_owner_nodes")(function* (ownerUserId) {
        const at = yield* currentDate;
        return yield* repo
          .revokeAllNodesForOwner({ ownerUserId, at })
          .pipe(Effect.mapError(mapStoreError));
      }),
    } satisfies NodePairingServiceShape);
  });

export const layerNoDeps: Layer.Layer<NodePairingService, never, ComputeNodesRepo> = Layer.effect(
  NodePairingService,
  make,
);

export const layer: Layer.Layer<NodePairingService, never, ComputeNodesRepo> = layerNoDeps;
