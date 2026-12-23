import { describe, expect, it } from "@effect/vitest";
import { ComputeNodesRepoMemory } from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";

import * as NodePairingServiceLayer from "./layer.js";
import {
  NodeAuthRefusedError,
  NodeNotFoundError,
  NodePairingInvalidError,
  NodePairingService,
} from "./service.js";

const makeTestLayer = () =>
  NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(ComputeNodesRepoMemory.layerMemory));

describe("NodePairingService", () => {
  it.effect("pairs a node once, authenticates its bearer token, and rejects replay", () =>
    Effect.gen(function* () {
      const pairing = yield* NodePairingService;

      const created = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        organizationId: "org_acme",
        name: "alice-workstation",
      });
      expect(Redacted.value(created.code).startsWith("slnt_pair_")).toBe(true);

      const exchanged = yield* pairing.exchangePairing({ code: created.code });
      expect(exchanged.node.ownerUserId).toBe("usr_alice");
      expect(exchanged.node.organizationId).toBe("org_acme");
      expect(exchanged.node.name).toBe("alice-workstation");
      expect(Redacted.value(exchanged.token).startsWith("slnt_node_")).toBe(true);

      // Replay fails closed.
      const replay = yield* Effect.flip(pairing.exchangePairing({ code: created.code }));
      expect(replay).toBeInstanceOf(NodePairingInvalidError);
      if (replay instanceof NodePairingInvalidError) {
        expect(replay.reason).toBe("already-used");
      }

      // Token authenticates cleanly.
      const authed = yield* pairing.authenticateNodeToken(exchanged.token);
      expect(authed.nodeId).toBe(exchanged.node.id);
      expect(authed.ownerUserId).toBe("usr_alice");
      expect(authed.organizationId).toBe("org_acme");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("expires pairing codes after TTL and refuses invalid/revoked tokens fail-closed", () =>
    Effect.gen(function* () {
      const pairing = yield* NodePairingService;

      const created = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        name: "laptop",
        ttlSeconds: 60,
      });

      yield* TestClock.adjust("61 seconds");

      const expired = yield* Effect.flip(pairing.exchangePairing({ code: created.code }));
      expect(expired).toBeInstanceOf(NodePairingInvalidError);
      if (expired instanceof NodePairingInvalidError) {
        expect(expired.reason).toBe("expired");
      }

      const missing = yield* Effect.flip(pairing.authenticateNodeToken(Redacted.make("")));
      expect(missing).toBeInstanceOf(NodeAuthRefusedError);

      const bogus = yield* Effect.flip(
        pairing.authenticateNodeToken(Redacted.make("slnt_node_not-a-real-token")),
      );
      expect(bogus).toBeInstanceOf(NodeAuthRefusedError);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("enforces strict owner-scoped access and revokes credentials atomically", () =>
    Effect.gen(function* () {
      const pairing = yield* NodePairingService;

      const created = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        name: "alice-pc",
      });
      const exchanged = yield* pairing.exchangePairing({ code: created.code });

      // Bob cannot see, assert ownership of, or revoke Alice's node.
      const foreignGet = yield* Effect.flip(
        pairing.getNode({ nodeId: exchanged.node.id, ownerUserId: "usr_bob" }),
      );
      expect(foreignGet).toBeInstanceOf(NodeNotFoundError);

      const foreignAssert = yield* Effect.flip(
        pairing.assertNodeOwner({ nodeId: exchanged.node.id, ownerUserId: "usr_bob" }),
      );
      expect(foreignAssert).toBeInstanceOf(NodeNotFoundError);

      const foreignRevoke = yield* Effect.flip(
        pairing.revokeNode({ nodeId: exchanged.node.id, ownerUserId: "usr_bob" }),
      );
      expect(foreignRevoke).toBeInstanceOf(NodeNotFoundError);

      // Alice revokes -> token immediately rejected and assertNodeOwner fails closed.
      const revoked = yield* pairing.revokeNode({
        nodeId: exchanged.node.id,
        ownerUserId: "usr_alice",
      });
      expect(revoked.status).toBe("revoked");

      const authed = yield* Effect.flip(pairing.authenticateNodeToken(exchanged.token));
      expect(authed).toBeInstanceOf(NodeAuthRefusedError);

      const afterRevoke = yield* Effect.flip(
        pairing.assertNodeOwner({ nodeId: exchanged.node.id, ownerUserId: "usr_alice" }),
      );
      expect(afterRevoke).toBeInstanceOf(NodeNotFoundError);

      // Owner-wide revocation invalidates outstanding unconsumed pairing codes too.
      const pending = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        name: "alice-pending-laptop",
      });
      yield* pairing.revokeAllOwnerNodes("usr_alice");
      const revokedExchange = yield* Effect.flip(pairing.exchangePairing({ code: pending.code }));
      expect(revokedExchange).toBeInstanceOf(NodePairingInvalidError);
      if (revokedExchange instanceof NodePairingInvalidError) {
        expect(revokedExchange.reason).toBe("revoked");
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces organization-scoped node visibility and isolation while keeping personal nodes single-owner",
    () =>
      Effect.gen(function* () {
        const pairing = yield* NodePairingService;

        // Organization scope without organizationId fails closed with invalid-scope.
        const missingOrg = yield* Effect.flip(
          pairing.createPairing({
            ownerUserId: "usr_alice",
            scope: "organization",
            name: "bad-org-node",
          }),
        );
        expect(missingOrg).toBeInstanceOf(NodePairingInvalidError);
        if (missingOrg instanceof NodePairingInvalidError) {
          expect(missingOrg.reason).toBe("invalid-scope");
        }

        const personalPair = yield* pairing.createPairing({
          ownerUserId: "usr_alice",
          scope: "personal",
          organizationId: "org_acme",
          name: "alice-personal-mac",
        });
        const personalNode = (yield* pairing.exchangePairing({ code: personalPair.code })).node;
        expect(personalNode.scope).toBe("personal");

        const orgPair = yield* pairing.createPairing({
          ownerUserId: "usr_alice",
          scope: "organization",
          organizationId: "org_acme",
          name: "acme-team-mac",
        });
        const orgNode = (yield* pairing.exchangePairing({ code: orgPair.code })).node;
        expect(orgNode.scope).toBe("organization");
        expect(orgNode.organizationId).toBe("org_acme");

        const otherOrgPair = yield* pairing.createPairing({
          ownerUserId: "usr_charlie",
          scope: "organization",
          organizationId: "org_other",
          name: "other-org-mac",
        });
        const otherOrgNode = (yield* pairing.exchangePairing({ code: otherOrgPair.code })).node;

        // Bob listing with org_acme sees acme-team-mac, NEVER alice-personal-mac or other-org-mac.
        const bobVisible = yield* pairing.listNodes("usr_bob", { organizationId: "org_acme" });
        expect(bobVisible.map((n) => n.id)).toEqual([orgNode.id]);

        // Bob without organizationId sees none of Alice's nodes.
        expect(yield* pairing.listNodes("usr_bob")).toEqual([]);

        // Bob with org_acme can access acme-team-mac, but NEVER alice-personal-mac or other-org-mac.
        const allowedOrg = yield* pairing.assertNodeOwner({
          nodeId: orgNode.id,
          ownerUserId: "usr_bob",
          organizationId: "org_acme",
        });
        expect(allowedOrg.id).toBe(orgNode.id);

        const deniedPersonal = yield* Effect.flip(
          pairing.assertNodeOwner({
            nodeId: personalNode.id,
            ownerUserId: "usr_bob",
            organizationId: "org_acme",
          }),
        );
        expect(deniedPersonal).toBeInstanceOf(NodeNotFoundError);

        const deniedOtherOrg = yield* Effect.flip(
          pairing.assertNodeOwner({
            nodeId: otherOrgNode.id,
            ownerUserId: "usr_bob",
            organizationId: "org_acme",
          }),
        );
        expect(deniedOtherOrg).toBeInstanceOf(NodeNotFoundError);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
